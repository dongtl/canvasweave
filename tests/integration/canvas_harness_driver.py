"""Cross-service regression helper: no external model, no real project data."""
import json
import sqlite3
import sys
from urllib.parse import quote

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langgraph.checkpoint.sqlite import SqliteSaver
from pydantic import PrivateAttr

from agent.business import BusinessAPI
from agent.conversation import DeepConversation


def packets(messages):
    decoder = json.JSONDecoder()
    found = []
    for message in messages:
        if message.type != 'system':
            continue
        content = message.content
        text = content if isinstance(content, str) else '\n'.join(str(part.get('text', '')) for part in content if isinstance(part, dict))
        for offset, char in enumerate(text):
            if char != '{':
                continue
            try:
                value, _ = decoder.raw_decode(text[offset:])
            except ValueError:
                continue
            if isinstance(value, dict) and value.get('protocol') == 'canvas-context/1':
                found.append(value)
    return found


def main(url, checkpoint_path):
    api = BusinessAPI(url, 'canvas-test-token')
    observed = []

    def observe():
        data = api.canvas_context('project', node_ids=['src', 'grid', 'other'])
        observed.append(data)
        return json.dumps(data, ensure_ascii=False)

    @tool
    def simulate_manual_canvas_edit() -> str:
        """TEST ONLY: emulate human canvas saves through the public API."""
        snapshot = api.snapshot('project')
        response = api.client.patch('/api/tasks/project/graph', json={
            'expectedRevision': snapshot['task']['revision'],
            'operations': [
                {'type': 'update_node', 'id': 'src', 'data': {'inputsValues': {
                    'prompt': {'type': 'constant', 'content': 'USER_MANUAL_PROMPT_FINAL'}}}},
                {'type': 'remove_node', 'id': 'other'},
            ],
        })
        response.raise_for_status()
        current = response.json()
        slot = json.dumps(['src', 'images', 0], separators=(',', ':'))
        response = api.client.post('/api/tasks/project/canvas-images/'+quote(slot, safe='')+'/select', json={
            'requestId': 'manual-second-choice', 'expectedRevision': current['revision'],
            'expectedCurrentAssetId': 'replacement', 'assetId': 'two', 'assetVersion': 8,
        })
        response.raise_for_status()
        response = api.client.post('/api/tasks/project/workspace/entries', json={
            'kind': 'fact', 'title': '人工核对', 'content': 'WORKSPACE_FACT_FROZEN_TWO', 'refs': [],
        })
        response.raise_for_status()
        response = api.client.post('/api/tasks/project/chat', json={
            'message': 'USER_SUPPLEMENT_LAYOUT_ONLY', 'requestId': 'supplement-during-tool',
        })
        response.raise_for_status()
        return '手动画布修改已保存；未提交任何模型执行。'

    class CanvasModel(BaseChatModel):
        restored: bool = False
        _calls: int = PrivateAttr(default=0)

        @property
        def _llm_type(self):
            return 'offline-canvas-integration'

        def bind_tools(self, tools, **kwargs):
            return self

        def _generate(self, messages, **kwargs):
            self._calls += 1
            values = packets(messages)
            assert values, 'current canvas must reach actual model system request'
            view = values[-1]
            source = next(node for node in view['nodes'] if node['id'] == 'src')
            expected = 'USER_MANUAL_PROMPT_FINAL' if self.restored or self._calls > 1 else 'USER_MANUAL_PROMPT_1'
            assert source['configuration']['inputsValues']['prompt']['content'] == expected
            if self.restored or self._calls > 1:
                assert 'other' not in [node['id'] for node in view['nodes']]
                assert view['view']['taskRevision'] > 2
                snapshot = api.snapshot('project')
                selected = next(image for image in snapshot['canvasImages'] if image['nodeId'] == 'src' and image['index'] == 0)
                assert selected['current']['assetId'] == 'two'
                assert 'two' in json.dumps(source.get('currentSelection', source.get('selections', [])))
                assert any(row['text'] == 'USER_SUPPLEMENT_LAYOUT_ONLY' for row in view['userMessages']['items'])
                assert any(row['content'] == 'WORKSPACE_FACT_FROZEN_TWO' for row in view['workspace']['entries']['items'])
                answer = AIMessage(content='已按手动画布中的最新配置和选用继续；没有重新生成。')
            else:
                answer = AIMessage(content='', tool_calls=[{'name': 'simulate_manual_canvas_edit', 'args': {}, 'id': 'manual-edit'}])
            return ChatResult(generations=[ChatGeneration(message=answer)])

    def run(restored):
        connection = sqlite3.connect(checkpoint_path, check_same_thread=False)
        try:
            saver = SqliteSaver(connection)
            saver.setup()
            model = CanvasModel(restored=restored)
            result = DeepConversation(model, saver).respond(
                'project', 'restored-turn' if restored else 'first-turn',
                '继续使用当前图片排版' if restored else '先核对当前配置，再接续处理', [], [],
                [simulate_manual_canvas_edit], lambda event: None, lambda: None, observe=observe,
            )
            assert '最新配置' in result
            row = saver.get_tuple({'configurable': {'thread_id': 'project:deep-chat'}})
            assert row is not None
            for message in row.checkpoint['channel_values'].get('messages', []):
                assert '平台状态变化（数据' not in str(message.content)
                assert 'canvas-context/1' not in str(message.content), 'dynamic snapshots must not accumulate in persisted messages'
        finally:
            connection.close()

    run(False)
    run(True)
    assert len(observed) >= 3
    cursor = 0
    watermark = None
    events = []
    for _ in range(100):
        page = api.canvas_changes('project', after_sequence=cursor, through_sequence=watermark, limit=2)
        watermark = page.get('watermark', watermark)
        events.extend(page['events'])
        if not page['hasMore']:
            break
        assert page['nextSequence'] > cursor
        cursor = page['nextSequence']
    else:
        raise AssertionError('canvas history pagination did not terminate')
    raw = json.dumps(events, ensure_ascii=False)
    assert 'USER_MANUAL_PROMPT_FINAL' in raw
    assert 'other' in raw
    assert 'replacement' in raw
    api.client.close()
    print('CANVAS_HARNESS_INTEGRATION_OK')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
