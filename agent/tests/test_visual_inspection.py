"""Visual evidence is produced by a real model boundary, not an assistant claim."""
import base64
import io
import unittest
from types import SimpleNamespace
from PIL import Image
from langchain_core.messages import HumanMessage, AIMessage, ToolMessage
from langchain_core.messages import AIMessageChunk
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult

from agent.visual_inspection import VisualInspectionService, InspectionChatModel, VisualInspectionUnavailable


def image_block():
    out = io.BytesIO()
    Image.new('RGB', (16, 16), 'red').save(out, 'PNG')
    return {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,' + base64.b64encode(out.getvalue()).decode()}}


class CapturingModel:
    def __init__(self, answer='A red square', error=None):
        self.answer, self.error, self.seen = answer, error, []
    def invoke(self, messages, **kwargs):
        self.seen.append(messages)
        if self.error:
            raise self.error
        return AIMessage(content=self.answer, response_metadata={'request_id': 'vision-request'})
    def bind_tools(self, tools, **kwargs):
        return self


class VisualInspectionTests(unittest.TestCase):
    def service(self, model=None, persist=None):
        events = []
        model = model or CapturingModel()
        service = VisualInspectionService(model, {'id': 'vision-profile', 'model': 'vision-model',
            'provider': 'gemini', 'mode': 'direct', 'capabilities': {'vision': 'supported', 'maxInputImages': 3}},
            'snapshot-id', task_id='task', run_id='run',
            persist=persist or (lambda event: events.append(event)), ensure_running=lambda: None)
        return service, model, events

    def test_text_only_coordinator_gets_observation_and_vision_gets_actual_pixels(self):
        service, vision, events = self.service()
        main = CapturingModel('I used the visual observation')
        bridge = InspectionChatModel(main, service, mode='bridge')
        original = ToolMessage(content=[{'type': 'text', 'text': 'Selected V3'}, image_block()],
            tool_call_id='view-call', artifact={'assetId': 'source', 'version': 3})
        bridge.invoke([HumanMessage(content='Describe selected image'), original])
        self.assertIn('data:image/png;base64,', str(vision.seen[0]))
        self.assertNotIn('data:image/png;base64,', str(main.seen[0]))
        self.assertIn('A red square', str(main.seen[0]))
        self.assertIn('data:image/png;base64,', str(original.content))
        receipt = events[-1]['modelObservation']
        self.assertEqual(receipt['status'], 'observed')
        self.assertEqual(receipt['images'][0]['assetId'], 'source')
        self.assertEqual(receipt['images'][0]['version'], 3)
        self.assertEqual(receipt['snapshotId'], 'snapshot-id')

    def test_bridge_accepts_images_before_deepagents_can_scrub_them(self):
        service, _, _ = self.service()
        main = CapturingModel()
        main.profile = {'image_inputs': False, 'tool_calling': True}
        bridge = InspectionChatModel(main, service)
        self.assertTrue(bridge.profile['image_inputs'])
        self.assertTrue(bridge.bind_tools([]).profile['image_inputs'])
        self.assertFalse(main.profile['image_inputs'])
        audited = InspectionChatModel(main, service, mode='audit')
        self.assertFalse(audited.profile['image_inputs'])

    def test_declared_byte_pixel_and_count_budgets_block_before_any_call(self):
        for limits in ({'maxInputImages':None},{'maxPixels':100},{'maxImageBytes':10}):
            service,vision,events=self.service()
            service.profile['capabilities'].update(limits)
            with self.subTest(limits=limits),self.assertRaises(VisualInspectionUnavailable):
                service.inspect([image_block()],'Describe')
            self.assertEqual(vision.seen,[])
            self.assertEqual(events,[])

    def test_next_run_reuses_checkpoint_observation_without_new_visual_call(self):
        service,vision,_=self.service()
        main=CapturingModel('A recorded answer')
        original=ToolMessage(id='stable-tool-message',tool_call_id='view-once',content=[image_block()])
        reply=InspectionChatModel(main,service).invoke([original])
        next_service,next_vision,_=self.service(CapturingModel(error=RuntimeError('Offline now')))
        InspectionChatModel(main,next_service).invoke([original,reply,HumanMessage(content='Continue in text')])
        self.assertEqual(len(vision.seen),1)
        self.assertEqual(next_vision.seen,[])
        self.assertNotIn('data:image',str(main.seen[-1]))
        # An explicit new view action has a new message identity and must inspect again.
        with self.assertRaises(VisualInspectionUnavailable):
            InspectionChatModel(main,next_service).invoke([ToolMessage(id='new-view',tool_call_id='view-again',content=[image_block()])])

    def test_audited_same_model_call_keeps_tool_calls_and_records_without_extra_call(self):
        service,_,events=self.service()
        class ToolModel(CapturingModel):
            def invoke(self,messages,**kwargs):
                self.seen.append(messages)
                return AIMessage(content='',tool_calls=[{'id':'next','name':'read_document','args':{}}])
        model=ToolModel()
        reply=InspectionChatModel(model,service,mode='audit').invoke([HumanMessage(content=[image_block()])])
        self.assertEqual(reply.tool_calls[0]['name'],'read_document')
        self.assertEqual(len(model.seen),1)
        self.assertEqual(events[-1]['modelObservation']['submission'],'sent')
        self.assertEqual(events[-1]['modelObservation']['status'],'not_checked')

    def test_observation_is_cached_only_for_same_pixels_question_and_model_within_run(self):
        service, vision, events = self.service()
        first = service.inspect([image_block()], 'Describe')
        second = service.inspect([image_block()], 'Describe')
        third = service.inspect([image_block()], 'Compare colors')
        self.assertEqual(first['id'], second['id'])
        self.assertNotEqual(first['id'], third['id'])
        self.assertEqual(len(vision.seen), 2)

    def test_failed_or_unpersisted_visual_call_never_produces_observed_evidence(self):
        service, vision, events = self.service(CapturingModel(error=RuntimeError('provider failed')))
        with self.assertRaises(VisualInspectionUnavailable):
            service.inspect([image_block()], 'Describe')
        self.assertEqual(len(vision.seen), 1)
        self.assertFalse(any(e['modelObservation']['status'] == 'observed' for e in events))
        service, vision, _ = self.service(persist=lambda event: (_ for _ in ()).throw(RuntimeError('disk unavailable')))
        with self.assertRaises(VisualInspectionUnavailable):
            service.inspect([image_block()], 'Describe')
        self.assertEqual(vision.seen, [])

    def test_more_images_than_visual_limit_are_not_truncated_or_submitted(self):
        service, vision, events = self.service()
        with self.assertRaises(VisualInspectionUnavailable):
            service.inspect([image_block()] * 4, 'Compare all four')
        self.assertEqual(vision.seen, [])
        self.assertEqual(events, [])

    def test_bridge_preserves_streamed_tool_argument_fragments_and_usage(self):
        class StreamingModel(BaseChatModel):
            @property
            def _llm_type(self): return 'offline-tool-stream'
            def _generate(self, messages, **kwargs):
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content=''))])
            def _stream(self, messages, **kwargs):
                yield ChatGenerationChunk(message=AIMessageChunk(content='', tool_call_chunks=[
                    {'name': 'read_asset', 'args': '{"assetId":', 'id': 'call-one', 'index': 0}]))
                yield ChatGenerationChunk(message=AIMessageChunk(content='', tool_call_chunks=[
                    {'name': None, 'args': '"source"}', 'id': None, 'index': 0}],
                    usage_metadata={'input_tokens': 12, 'output_tokens': 5, 'total_tokens': 17}))
        service, _, _ = self.service()
        chunks = list(InspectionChatModel(StreamingModel(), service).stream([HumanMessage(content='Use a tool')]))
        combined = chunks[0]
        for chunk in chunks[1:]: combined += chunk
        self.assertEqual(combined.tool_calls, [{'name': 'read_asset', 'args': {'assetId': 'source'},
                                              'id': 'call-one', 'type': 'tool_call'}])
        self.assertEqual(combined.usage_metadata['total_tokens'], 17)


if __name__ == '__main__':
    unittest.main()
