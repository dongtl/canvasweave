"""Concurrent runs keep their own model choices and conversation protocols."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver
from pydantic import PrivateAttr

from agent.config import load_settings
from agent.models import ModelRegistry
from agent.model_runtime import build_model_bundle, activate_bundle
from agent.runtime import AgentRuntime
from agent.conversation import DeepConversation
from test_models import manifest


class RecordingChatModel(BaseChatModel):
    identity: str
    _seen: list = PrivateAttr(default_factory=list)
    @property
    def _llm_type(self):
        return 'offline-model-routing'
    def bind_tools(self, tools, **kwargs):
        return self
    def _generate(self, messages, **kwargs):
        self._seen.append(messages)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content=self.identity,
            additional_kwargs={'private_thinking_signature': 'old-provider-only'}))])


class ModelRuntimeTests(unittest.TestCase):
    def test_vision_capable_main_following_itself_is_still_audited_and_budgeted(self):
        from test_visual_inspection import image_block
        from agent.visual_inspection import VisualInspectionUnavailable
        registry,_=self.setup_registry()
        registry._profiles['chat']['capabilities'].update(vision='supported',maxInputImages=1)
        main=RecordingChatModel(identity='multimodal')
        bundle=build_model_bundle(registry,registry.resolve({'vision':'follow_main'},['main']),checkpointer=MemorySaver(),api=SimpleNamespace(conversation_event=lambda *a:None),ensure_running=lambda:None,emit=lambda e:None,task_id='t',run_id='r',client_factory=lambda *a:main)
        with bundle:
            with self.assertRaises(VisualInspectionUnavailable):bundle.main.invoke([HumanMessage(content=[image_block(),image_block()])])
        self.assertEqual(main._seen,[])
    def setup_registry(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        data = manifest()
        data['profiles'].append({'id': 'chat-b', 'connectionId': 'pictures', 'model': 'account-chat-b',
            'apiFlavor': 'gemini_generate_content', 'capabilities': {'tools': True, 'vision': False}})
        (root / 'profiles.json').write_text(json.dumps(data), encoding='utf-8')
        (root / '.env').write_text('MODEL_PROFILES_FILE=profiles.json\nTEST_MAIN_KEY=main-fixture\nTEST_IMAGE_KEY=vision-fixture\n', encoding='utf-8')
        with patch.dict(os.environ, {}, clear=True):
            settings = load_settings(root)
        return ModelRegistry(settings), settings

    def test_concurrent_runtime_properties_use_execution_local_model_and_credential(self):
        registry, _ = self.setup_registry()
        factory_calls = []
        def factory(profile, key):
            factory_calls.append((profile['model'], key))
            return RecordingChatModel(identity=profile['model'])
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.model = None
        barrier = threading.Barrier(2)
        def invoke(profile_id):
            bundle = build_model_bundle(registry, registry.resolve({'main': profile_id}, ['main']),
                checkpointer=MemorySaver(), api=SimpleNamespace(), ensure_running=lambda: None, emit=lambda e: None,
                task_id='task', run_id=profile_id, owner=runtime, client_factory=factory)
            with bundle, activate_bundle(bundle):
                barrier.wait(5)
                return runtime.model.invoke([HumanMessage(content='Text-only request')]).content
        with ThreadPoolExecutor(max_workers=2) as pool:
            outputs = list(pool.map(invoke, ['chat', 'chat-b']))
        self.assertEqual(outputs, ['account-chat', 'account-chat-b'])
        self.assertEqual(set(factory_calls), {('account-chat', 'main-fixture'), ('account-chat-b', 'vision-fixture')})
        self.assertIsNone(runtime.model)

    def test_local_operations_do_not_construct_missing_optional_models(self):
        registry, _ = self.setup_registry()
        calls = []
        bundle = build_model_bundle(registry, {'schemaVersion': 1, 'localOnly': True, 'profiles': {},
            'bindings': {}, 'catalogRevision': registry.revision}, checkpointer=MemorySaver(), api=SimpleNamespace(),
            ensure_running=lambda: None, emit=lambda e: None, client_factory=lambda p, k: calls.append(p))
        with bundle:
            self.assertIsNotNone(bundle.v2_executor)
        self.assertEqual(calls, [])

    def test_switching_main_imports_public_history_without_old_native_reasoning(self):
        registry, _ = self.setup_registry()
        checkpoints, models = MemorySaver(), {}
        def factory(profile, key):
            model = RecordingChatModel(identity=profile['model'])
            models[profile['model']] = model
            return model
        def bundle(selection):
            return build_model_bundle(registry, registry.resolve({'main': selection}, ['main']),
                checkpointer=checkpoints, api=SimpleNamespace(), ensure_running=lambda: None, emit=lambda e: None,
                task_id='task', run_id='run', client_factory=factory)
        with bundle('chat') as first:
            first.conversation.respond('task', 'r1', 'Keep version V3 selected', [], [], [], lambda e: None, lambda: None)
        history = [{'role': 'user', 'text': 'Keep version V3 selected', 'runId': 'r1'},
                   {'role': 'assistant', 'text': 'account-chat', 'runId': 'r1'},
                   {'role': 'user', 'text': 'Continue', 'runId': 'r2'}]
        with bundle('chat-b') as second:
            second.conversation.respond('task', 'r2', 'Continue', [], history, [], lambda e: None, lambda: None)
        sent = str(models['account-chat-b']._seen[0])
        self.assertIn('Keep version V3 selected', sent)
        self.assertNotIn('old-provider-only', sent)

    def test_image_only_selection_change_keeps_the_main_conversation_namespace(self):
        registry, _ = self.setup_registry()
        a = build_model_bundle(registry, registry.resolve(required=['main']), checkpointer=MemorySaver(),
            api=SimpleNamespace(), ensure_running=lambda: None, emit=lambda e: None)
        b = build_model_bundle(registry, registry.resolve({'imageGenerate': None, 'imageEdit': None}, ['main']),
            checkpointer=MemorySaver(), api=SimpleNamespace(), ensure_running=lambda: None, emit=lambda e: None)
        self.assertEqual(a.session_key, b.session_key)

    def test_returning_to_previous_model_keeps_intervening_public_turns_only(self):
        checkpoints=MemorySaver();seen=[]
        def turn(namespace,run,message,history):
            model=RecordingChatModel(identity='reply-'+namespace)
            DeepConversation(model,checkpoints,session_namespace=namespace).respond('task',run,message,[],history,[],lambda e:None,lambda:None)
            seen.append(model)
        turn('A','r1','First decision',[])
        history=[{'id':'u1','role':'user','text':'First decision','runId':'r1'},{'id':'a1','role':'assistant','text':'reply-A','runId':'r1'}]
        turn('B','r2','Use navy',history+[{'id':'u2','role':'user','text':'Use navy','runId':'r2'}])
        history += [{'id':'u2','role':'user','text':'Use navy','runId':'r2'},{'id':'a2','role':'assistant','text':'Confirmed navy while using B','runId':'r2'},{'id':'u3','role':'user','text':'Continue with A','runId':'r3'},{'id':'later','role':'user','text':'LATER_QUEUED_MUST_NOT_IMPORT','runId':'r4'}]
        turn('A','r3','Continue with A',history)
        sent=str(seen[-1]._seen[0])
        self.assertIn('Confirmed navy while using B',sent)
        self.assertNotIn('old-provider-only',sent)
        self.assertNotIn('LATER_QUEUED_MUST_NOT_IMPORT',sent)

    def test_execute_entrypoint_uses_captured_model_and_restores_runtime_defaults(self):
        from test_v2 import Business, node
        registry, settings = self.setup_registry()
        api = Business()
        runtime = AgentRuntime(settings, business=api,
            model_factory=lambda profile, key: RecordingChatModel(identity=profile['model']))
        self.addCleanup(runtime.close)
        graph = {'schemaVersion': 2, 'edges': [], 'nodes': [node('writer', 'llm',
            {'prompt': {'type': 'constant', 'content': 'Write a label'}}, {'modelId': 'default'})]}
        for index, selected in enumerate(('chat', 'chat-b')):
            result = runtime.execute({'task': {'id': 'task', 'graph': graph, 'revision': 1}, 'assets': [],
                'run': {'id': f'run-{index}', 'taskId': 'task', 'operation': 'execute',
                        'modelSnapshot': registry.resolve({'main': selected}, ['main'])}})
            self.assertEqual(result['status'], 'succeeded')
            self.assertEqual(api.node_runs[-1]['outputs']['text'], 'account-chat' if index == 0 else 'account-chat-b')
        self.assertIsNone(runtime.model)

    def test_llm_image_node_uses_vision_instead_of_text_only_coordinator(self):
        from agent.v2 import V2Executor
        from test_model_images import FIRST
        main, vision = RecordingChatModel(identity='main'), RecordingChatModel(identity='vision')
        executor = V2Executor(SimpleNamespace(asset=lambda *args: FIRST), main, vision_model=vision)
        result = executor._execute_builtin({'id': 'inspect', 'type': 'llm'}, {},
            {'prompt': 'Describe this picture', 'images': [{'assetId': 'source'}]}, 'task', {}, {}, {})
        self.assertEqual(result['text'], 'vision')
        self.assertEqual(main._seen, [])
        self.assertIn('data:image/jpeg;base64,', str(vision._seen[0]))

    def test_node_catalog_inside_run_uses_captured_image_model_limits_and_defaults(self):
        from agent.node_definitions import list_definitions, get_definition
        registry, _ = self.setup_registry()
        bundle = build_model_bundle(registry, registry.resolve(required=['imageGenerate']), checkpointer=MemorySaver(),
            api=SimpleNamespace(), ensure_running=lambda: None, emit=lambda e: None)
        with bundle, activate_bundle(bundle):
            definition = next(d for d in list_definitions() if d['type'] == 'image.generate')
            effective = get_definition('image.generate', 1)
        self.assertEqual(definition['capabilities']['imageConstraints']['maxReferenceImages'], 4)
        self.assertEqual(definition['defaults']['config']['size'], '1024x1024')
        self.assertEqual(effective['defaults']['config']['size'], '1024x1024')

    def test_legacy_manual_generation_does_not_reuse_another_models_cached_image(self):
        from agent.executor import Executor
        from test_model_images import FIRST
        from hashlib import sha256
        node = {'id': 'image', 'type': 'image', 'data': {'prompt': 'Create', 'sourceIds': [],
            'strategy': 'generate', 'title': 'Title', 'caption': 'Caption'}}
        inputs = {'prompt': 'Create', 'sourceIds': [], 'strategy': 'generate', 'title': 'Title', 'caption': 'Caption',
                  'feedback': None, 'repairRegion': None, 'baseAssetId': None}
        digest = sha256(json.dumps(inputs, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        assets = [{'id': 'old-layout', 'nodeId': 'image', 'kind': 'layout', 'version': 1,
            'metadata': {'inputHash': digest, 'modelReceipt': {'profileRevision': 'old-model'}}}]
        calls = []
        image_model = SimpleNamespace(profile_revision_for=lambda kind: 'new-model',
            generate=lambda *args, **kwargs: calls.append('generated') or FIRST,
            last_receipt={'profileRevision': 'new-model'})
        api = SimpleNamespace(asset=lambda *args: FIRST, claim_image_submission=lambda *args: True,
            upload=lambda task, raw, metadata: {'id': 'new-' + metadata['kind'], **metadata}, update_node=lambda *args: None)
        with patch('agent.executor.layout_card', side_effect=lambda raw, *args: raw):
            Executor(api, image_model)._image('task', node, {'assets': assets}, None)
        self.assertEqual(calls, ['generated'])

    def test_vision_node_receipt_keeps_asset_identity_version_and_original_hash(self):
        from agent.v2 import V2Executor
        from test_model_images import FIRST
        from hashlib import sha256
        registry,_=self.setup_registry();events=[]
        api=SimpleNamespace(asset=lambda *args:FIRST,conversation_event=lambda task,run,event:events.append(event))
        bundle=build_model_bundle(registry,registry.resolve(required=['vision']),checkpointer=MemorySaver(),api=api,
            ensure_running=lambda:None,emit=lambda e:None,task_id='task',run_id='run',
            client_factory=lambda profile,key:RecordingChatModel(identity=profile['model']))
        with bundle:
            bundle.v2_executor._execute_builtin({'id':'inspect','type':'llm'},{},
                {'prompt':'Inspect','images':[{'assetId':'source','version':3}]},'task',
                {'source':{'id':'source','version':3}},{},{})
        identity=events[-1]['modelObservation']['images'][0]
        self.assertEqual(identity['assetId'],'source');self.assertEqual(identity['version'],3)
        self.assertEqual(identity['sourceHash'],sha256(FIRST).hexdigest())

    def test_legacy_planner_does_not_replay_private_provider_history_after_model_switch(self):
        registry,settings=self.setup_registry();models={}
        def factory(profile,key):
            result=RecordingChatModel(identity=profile['model']);models[profile['model']]=result;return result
        runtime=AgentRuntime(settings,business=SimpleNamespace(),model_factory=factory)
        self.addCleanup(runtime.close);runtime._tools=lambda *args:[]
        for chosen in ('chat','chat-b'):
            bundle=build_model_bundle(registry,registry.resolve({'main':chosen},['main']),checkpointer=runtime.checkpointer,
                api=runtime.api,ensure_running=lambda:None,emit=lambda e:None,owner=runtime,client_factory=factory)
            with bundle,activate_bundle(bundle):
                runtime._invoke('task','Plan this','run-'+chosen,thread_key='shared-planner')
        self.assertNotIn('old-provider-only',str(models['account-chat-b']._seen[0]))


if __name__ == '__main__':
    unittest.main()
