"""Per-model capabilities; never confuse a character count with a model window."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from deepagents.middleware.summarization import SummarizationMiddleware

from .diagnostics import event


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

    def __init__(self, model, backend, capabilities: ModelContext | None = None, emit=None):
        self.capabilities = capabilities or ModelContext()
        self.emit = emit
        profile = getattr(model, 'profile', None) or {}
        # An SDK-recognized native model can supply its own total window.
        if self.capabilities.context_window_tokens is None and type(profile.get('max_input_tokens')) is int:
            self.capabilities = ModelContext(profile['max_input_tokens'], None, profile.get('max_output_tokens'), 'sdk-model-profile')
        super().__init__(model=model, backend=backend, trigger=None,
                         keep=('fraction', 0.5) if profile.get('max_input_tokens') else ('messages', 20),
                         trim_tokens_to_summarize=None, truncate_args_settings=None)

    def _input_budget(self, request):
        output = max([0, *[value for key in ('max_tokens', 'max_completion_tokens', 'max_output_tokens')
            if type(value := request.model_settings.get(key, getattr(request.model, key, None))) is int]])
        return self.capabilities.input_budget(output)

    def _offload_to_backend(self, backend, messages, session_id):
        path = super()._offload_to_backend(backend, messages, session_id)
        if path is None:
            # SDK otherwise proceeds even when the history archive failed.
            raise RuntimeError('上下文历史归档失败，已停止压缩以保留完整资料，请检查断点存储。')
        return path

    def _create_summary(self, messages):
        event('context.compaction_started', 'Compacting history with full source retained',
              operation='model_window_or_provider_overflow', messageCount=len(messages))
        if self.emit:
            self.emit({'type': 'status', 'text': '上下文需要压缩：历史已完整归档，可按需继续读取。'})
        result = super()._create_summary(messages)
        event('context.compaction_completed', 'History summary completed; original is readable', messageCount=len(messages))
        return result
