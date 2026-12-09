"""Per-model capabilities; never confuse a character count with a model window."""
from __future__ import annotations

import json
import re
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import httpx
from deepagents.middleware.summarization import SummarizationMiddleware, ContextOverflowError, _is_context_overflow
from langchain_core.messages import SystemMessage
from openai import APIConnectionError

from .diagnostics import event
from .canvas_context import canvas_data_block, canvas_value, canvas_projection_candidates
from .runtime_control import RunInterrupted


class CanvasContextBudgetError(RuntimeError):
    """The current authoritative controls cannot fit without losing facts."""


class ConversationContextError(ContextOverflowError):
    """The conversation model exhausted native context recovery."""


_UNSET = object()
_ARK_MESSAGE_TOKEN_LIMIT = re.compile(
    r'total tokens of image and text exceed max message tokens(?:\.(?: request id: [a-z0-9_-]{1,128})?)?',
    re.IGNORECASE | re.ASCII,
)


def _is_ark_message_token_limit(error):
    if isinstance(error, httpx.HTTPStatusError):
        try:
            body = error.response.json()
        except (ValueError, httpx.ResponseNotRead):
            return False
    else:
        body = getattr(error, 'body', None)
    if isinstance(body, dict):
        body = body.get('error', body)
        if not isinstance(body, dict):
            return False
        code, message = body.get('code'), body.get('message')
    else:
        code, message = getattr(error, 'code', None), getattr(error, 'message', None)
    return (code == 'InvalidParameter' and isinstance(message, str)
            and _ARK_MESSAGE_TOKEN_LIMIT.fullmatch(message.strip()) is not None)


def _is_wrapped_context_rejection(error):
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        if isinstance(error, ContextOverflowError):
            return True
        if isinstance(error, (RunInterrupted, httpx.RequestError, APIConnectionError, OSError)):
            return False
        status = (error.response.status_code if isinstance(error, httpx.HTTPStatusError)
                  else getattr(error, 'status_code', None))
        if status is not None:
            return _is_context_overflow(error) or status == 400 and _is_ark_message_token_limit(error)
        # Prefer an explicit cause and respect `raise ... from None`. A
        # stop, top-level rejection or transport error takes precedence over stale causes.
        error = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    return False


@contextmanager
def _adapt_provider_context_rejection():
    try:
        yield
    except Exception as error:
        if isinstance(error, ContextOverflowError) or not _is_wrapped_context_rejection(error):
            raise
        raise ContextOverflowError('The provider rejected the conversation input size') from None


@dataclass(frozen=True)
class ModelContext:
    context_window_tokens: int | None = None
    max_input_tokens: int | None = None
    max_output_tokens: int | None = None
    source: str = 'unknown'

    def profile(self):
        # LangChain calls the TOTAL window max_input_tokens; keep our separate
        # provider input ceiling outside that SDK field to avoid subtracting twice.
        return {key: value for key, value in {'max_input_tokens': self.context_window_tokens,
                                             'max_output_tokens': self.max_output_tokens}.items() if value is not None}

    def input_budget(self, output_tokens: int = 0):
        limits = [value for value in (self.max_input_tokens,
                  max(0, self.context_window_tokens - output_tokens) if self.context_window_tokens is not None else None)
                  if value is not None]
        return min(limits) if limits else None


def load_model_context(model_id: str, override_path: str = '') -> ModelContext:
    data = json.loads(Path(__file__).with_name('model_contexts.json').read_text(encoding='utf-8'))
    if override_path:
        overrides = json.loads(Path(override_path).read_text(encoding='utf-8-sig'))
        if not isinstance(overrides, dict): raise ValueError('Model context profiles must be a model-ID object')
        data.update(overrides)
    record = data.get(model_id)
    if record is None: return ModelContext()
    if not isinstance(record, dict): raise ValueError('Invalid model context profile')
    values = {key: record.get(key) for key in ('context_window_tokens', 'max_input_tokens', 'max_output_tokens')}
    if any(value is not None and (type(value) is not int or value <= 0) for value in values.values()):
        raise ValueError('Model token capabilities must be positive integers, not character counts')
    window = values['context_window_tokens']
    if window is not None and any(values[key] is not None and values[key] > window for key in ('max_input_tokens', 'max_output_tokens')):
        raise ValueError('Input/output capability cannot exceed the total context window')
    return ModelContext(**values, source=str(record.get('source') or 'administrator'))


class ModelContextMiddleware(SummarizationMiddleware):
    """Reuse SDK archive/recovery, replacing its universal 170k and 85% policies.

    The SDK counter is an estimate, including instructions and tool schemas;
    provider usage and overflow responses remain authoritative. No raw-message
    deletion or character-prefix truncation is performed by this adapter.
    """
    @property
    def name(self): return 'SummarizationMiddleware'

    def __init__(self, model, backend, capabilities: ModelContext | None = None, emit=None, *, current_data=None, refresh_data=None, standalone_request=None):
        self.capabilities = capabilities or ModelContext()
        self.emit = emit
        self.current_data = current_data
        self.refresh_data = refresh_data
        self.standalone_request = standalone_request
        profile = getattr(model, 'profile', None) or {}
        # An SDK-recognized native model can supply its own total window.
        if self.capabilities.context_window_tokens is None and type(profile.get('max_input_tokens')) is int:
            self.capabilities = ModelContext(profile['max_input_tokens'], None, profile.get('max_output_tokens'), 'sdk-model-profile')
        super().__init__(model=model, backend=backend, trigger=None,
                         keep=('fraction', 0.5) if profile.get('max_input_tokens') else ('messages', 20),
                         trim_tokens_to_summarize=None, truncate_args_settings=None)

    def _append_current_data(self, request, value):
        block = canvas_data_block(value)
        if not block:
            return request
        system = request.system_message
        if system is None:
            system = SystemMessage(content=block)
        else:
            content = system.content
            content = (content + block if isinstance(content, str) else
                       [*content, {'type': 'text', 'text': block}])
            system = system.model_copy(update={'content': content})
        return request.override(system_message=system)

    def _with_current_data(self, request, value=_UNSET, *, fit_messages=None):
        if value is _UNSET:
            value = self.current_data() if self.current_data else None
        value = canvas_value(value)
        if not value:
            return request
        budget = self._input_budget(request)
        if budget is None:
            return self._append_current_data(request, value)
        # Reserve the current human input intact. Native compaction continues to
        # own older messages and tool-tail recovery; this adapter never deletes
        # or inserts messages to make its projection fit.
        recent_user = next((message for message in reversed(request.messages) if message.type == 'human'), None)
        required_messages = [recent_user] if recent_user is not None else []
        minimum, smallest, smallest_count = None, None, None
        for candidate in canvas_projection_candidates(value):
            prepared = self._append_current_data(request, candidate)
            required_count = self._count_tokens(required_messages, prepared.system_message, prepared.tools)
            minimum = min(minimum, required_count) if minimum is not None else required_count
            count = (required_count if fit_messages is None else
                self._count_tokens(fit_messages, prepared.system_message, prepared.tools))
            if required_count <= budget and (smallest_count is None or count < smallest_count):
                smallest, smallest_count = prepared, count
            if count <= budget:
                return prepared
        if smallest is not None:
            # The current facts fit, while older native messages still need
            # compaction. Keep its own overflow/cutoff path in charge of them.
            return smallest
        raise CanvasContextBudgetError(
            f'CANVAS_CONTEXT_BUDGET_EXCEEDED: 当前输入预算 {budget} tokens；系统、工具、当前用户输入与不可省略的画布控制/引用至少需要 {minimum} tokens。'
            '请缩小任务范围或使用更大窗口；完整资料与关键事实已保留，本次模型请求未继续发送。')

    def _refresh_request(self, original, request):
        if not self.refresh_data:
            return request
        value = self.refresh_data()
        # A retry still has native effective/compacted messages. Replace only
        # our data region using the stable original system; do not reapply a
        # persisted summarization event to a shortened message list.
        refreshed = self._with_current_data(request.override(system_message=original.system_message), value,
            fit_messages=request.messages)
        if self._over_budget(refreshed):
            # Let the same native wrapper compact/archive the original history
            # and retain its own cutoff/replacement command. Its next handler
            # attempt revalidates the new state and counts it again.
            raise ContextOverflowError('Current canvas changed before dispatch; native history compaction is required for the refreshed request')
        return refreshed

    def _overflow_canvas_request(self, original, request):
        """Try a strictly smaller structured view after real provider rejection.

        This compares native token estimates without inventing an unknown model
        window. A further overflow enters the SDK's own archive/cutoff recovery.
        """
        value = self.current_data() if self.current_data else None
        stable = request.override(system_message=original.system_message)
        smallest = None
        smallest_count = self._count_tokens(request.messages, request.system_message, request.tools)
        for index, candidate in enumerate(canvas_projection_candidates(value)):
            if index == 0:
                continue
            candidate['coverage']['providerOverflowNarrowed'] = True
            prepared = self._append_current_data(stable, candidate)
            count = self._count_tokens(prepared.messages, prepared.system_message, prepared.tools)
            if count < smallest_count:
                smallest, smallest_count = prepared, count
        return smallest

    def wrap_model_call(self, request, handler):
        # Native counting, cutoff mapping, archive and overflow retries all see
        # this system input. No temporary message is inserted into SDK state.
        def dispatch(prepared):
            with _adapt_provider_context_rejection():
                return handler(prepared)

        narrowed = False
        def refreshed_handler(prepared):
            nonlocal narrowed
            refreshed = self._refresh_request(request, prepared)
            if narrowed:
                refreshed = self._overflow_canvas_request(request, refreshed) or refreshed
            try:
                return dispatch(refreshed)
            except Exception as original_error:
                if narrowed or self._input_budget(refreshed) is not None or not _is_context_overflow(original_error):
                    raise
                retry = self._overflow_canvas_request(request, self._refresh_request(request, prepared))
                if retry is None:
                    raise
                narrowed = True
                return dispatch(retry)
        try:
            if self.standalone_request and self.standalone_request():
                # The terminal middleware supplies its own bounded facts-only input.
                return dispatch(request)
            return super().wrap_model_call(self._with_current_data(request), refreshed_handler)
        except ContextOverflowError:
            raise ConversationContextError('Conversation context recovery exhausted') from None

    async def awrap_model_call(self, request, handler):
        async def dispatch(prepared):
            with _adapt_provider_context_rejection():
                return await handler(prepared)

        narrowed = False
        async def refreshed_handler(prepared):
            nonlocal narrowed
            refreshed = self._refresh_request(request, prepared)
            if narrowed:
                refreshed = self._overflow_canvas_request(request, refreshed) or refreshed
            try:
                return await dispatch(refreshed)
            except Exception as original_error:
                if narrowed or self._input_budget(refreshed) is not None or not _is_context_overflow(original_error):
                    raise
                retry = self._overflow_canvas_request(request, self._refresh_request(request, prepared))
                if retry is None:
                    raise
                narrowed = True
                return await dispatch(retry)
        try:
            if self.standalone_request and self.standalone_request():
                return await dispatch(request)
            return await super().awrap_model_call(self._with_current_data(request), refreshed_handler)
        except ContextOverflowError:
            raise ConversationContextError('Conversation context recovery exhausted') from None

    def _input_budget(self, request):
        output = max([0, *[value for key in ('max_tokens', 'max_completion_tokens', 'max_output_tokens')
            if type(value := request.model_settings.get(key, getattr(request.model, key, None))) is int]])
        return self.capabilities.input_budget(output)

    def fits_budget(self, request):
        budget = self._input_budget(request)
        return budget is None or self._count_tokens(request.messages, request.system_message, request.tools) <= budget

    def _offload_to_backend(self, backend, messages, session_id):
        path = super()._offload_to_backend(backend, messages, session_id)
        if path is None:
            # SDK otherwise proceeds even when the history archive failed.
            raise RuntimeError('上下文历史归档失败，已停止压缩以保留完整资料，请检查断点存储。')
        return path

    def _create_summary(self, messages):
        if self.refresh_data:
            self.refresh_data()
        event('context.compaction_started', 'Compacting history with full source retained',
              operation='model_window_or_provider_overflow', messageCount=len(messages))
        if self.emit:
            self.emit({'type': 'status', 'text': '上下文需要压缩：历史已完整归档，可按需继续读取。'})
        # The native summary uses its own model call and retry policy.
        with _adapt_provider_context_rejection():
            result = super()._create_summary(messages)
        event('context.compaction_completed', 'History summary completed; original is readable', messageCount=len(messages))
        return result

    async def _acreate_summary(self, messages):
        if self.refresh_data:
            self.refresh_data()
        with _adapt_provider_context_rejection():
            return await super()._acreate_summary(messages)
