"""Repair malformed tool-call envelopes without executing them or replaying effects."""
from __future__ import annotations

import uuid

from langchain.agents.middleware import AgentMiddleware, hook_config
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.types import Overwrite
from .diagnostics import event


class ModelOutputError(RuntimeError):
    """The model did not produce a usable answer or executable tool request."""


INVALID_FEEDBACK = (
    '该工具调用未执行：参数不是合法 JSON 对象。请根据工具参数说明重新提交完整 JSON，'
    '不要加入 JavaScript 表达式、标签或代码块。其他已有成功结果的工具不要重复调用。'
)


def _repair(message, completed_ids, *, historical=False):
    calls = [dict(call) for call in message.tool_calls]
    ids = {call['id'] for call in calls}
    errors = []
    for invalid in message.invalid_tool_calls:
        ident = invalid.get('id')
        if not ident or ident in ids:
            ident = 'invalid-' + uuid.uuid4().hex
        ids.add(ident)
        name = invalid.get('name') or 'invalid_tool_call'
        # These placeholders are already answered below; the graph never dispatches
        # them to tools. Raw malformed arguments are not forwarded or logged.
        calls.append({'name': name, 'args': {}, 'id': ident, 'type': 'tool_call'})
        if ident not in completed_ids:
            errors.append(ToolMessage(content=INVALID_FEEDBACK, tool_call_id=ident, name=name, status='error'))
    if historical:
        for call in message.tool_calls:
            if call['id'] not in completed_ids:
                errors.append(ToolMessage(content='上轮调用结果未确认，本次未重新执行。先读取任务和运行记录核实结果，不能盲目重放有副作用的操作。',
                                          tool_call_id=call['id'], name=call['name'], status='error'))
    additional = {key: value for key, value in message.additional_kwargs.items() if key not in {'tool_calls', 'function_call'}}
    repaired = message.model_copy(update={'tool_calls': calls, 'invalid_tool_calls': [], 'additional_kwargs': additional})
    return repaired, errors


class ToolOutputRecoveryMiddleware(AgentMiddleware):
    """Bound malformed-output repairs, not model tokens or valid tool execution."""
    def __init__(self, emit=None, max_invalid_responses=3):
        self.emit = emit
        self.max_invalid_responses = max_invalid_responses
        self.consecutive_invalid = 0

    def before_agent(self, state, runtime):
        # Older checkpoints can contain an orphan invalid call before the newly
        # appended user message. Insert its error in place; retain every historical
        # message and all successful tool results. Never rerun historical tools.
        messages = state.get('messages', [])
        completed = {m.tool_call_id for m in messages if isinstance(m, ToolMessage)}
        repaired_messages, changed = [], False
        for message in messages:
            if isinstance(message, AIMessage) and message.invalid_tool_calls:
                repaired, errors = _repair(message, completed, historical=True)
                repaired_messages.extend([repaired, *errors])
                changed = True
            else:
                repaired_messages.append(message)
        if changed:
            event('model.tool_history_repaired', 'Recovered malformed historical tool envelopes', operation='tool_output_repair')
            return {'messages': Overwrite(repaired_messages)}
        return None

    def before_model(self, state, runtime):
        if self.consecutive_invalid >= self.max_invalid_responses:
            # after_model has already persisted the paired correction messages,
            # so the next user turn can resume without a broken provider protocol.
            event('model.tool_repair_exhausted', 'Malformed tool output recovery exhausted',
                  level='warning', attempt=self.consecutive_invalid)
            raise ModelOutputError('模型连续返回无效工具参数，修正后仍未成功；本轮已明确停止，已有工具结果保留。')
        return None

    @hook_config(can_jump_to=['model'])
    def after_model(self, state, runtime):
        message = next((m for m in reversed(state.get('messages', [])) if isinstance(m, AIMessage)), None)
        if message is None:
            raise ModelOutputError('模型未返回可用消息，本轮未完成。')
        if message.invalid_tool_calls:
            self.consecutive_invalid += 1
            event('model.tool_output_invalid', 'Malformed tool arguments returned; not executed',
                  level='warning', attempt=self.consecutive_invalid,
                  invalidCallCount=len(message.invalid_tool_calls), validCallCount=len(message.tool_calls))
            repaired, errors = _repair(message, set())
            if self.emit:
                self.emit({'type': 'status', 'text': '模型工具参数格式无效，已反馈修正；无效调用未执行。'})
            result = {'messages': [repaired, *errors]}
            if not message.tool_calls:
                result['jump_to'] = 'model'
            return result
        self.consecutive_invalid = 0
        if not message.tool_calls:
            content = message.content
            text = content if isinstance(content, str) else ''.join(
                block.get('text', '') for block in content
                if isinstance(block, dict) and block.get('type') == 'text' and isinstance(block.get('text'), str))
            if not text.strip() or message.response_metadata.get('finish_reason') == 'tool_calls':
                raise ModelOutputError('模型未返回有效答复或可执行工具调用，本轮未完成；已有结果保留。')
        return None
