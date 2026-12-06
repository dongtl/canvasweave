"""Bounded, structured service diagnostics. Never pass payloads or credentials here."""
from __future__ import annotations

import contextvars
import json
import logging
import queue
import re
import sys
import traceback
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from logging.handlers import QueueHandler, QueueListener, RotatingFileHandler
from pathlib import Path

_request = contextvars.ContextVar('request_id', default=None)
_task = contextvars.ContextVar('task_id', default=None)
_run = contextvars.ContextVar('run_id', default=None)
_logger = logging.getLogger('media_agent')
_listener = None
_handlers = []
_queue_handler = None
_known_secrets = ()
_model_redactor = None
_resource_fields = {'skillId', 'resourceVersion', 'contentHash', 'offset', 'length', 'unit', 'generationMode'}
_tool_count_fields = {'attempt', 'invalidCallCount', 'validCallCount'}
_identity = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
_named_secret = re.compile(r'''(?i)\b(password|passwd|token|secret|api[_-]?key|authorization|credential)["']?\s*[:=]\s*(?:'[^']*'|"[^"]*"|[^\s,;}]+)''')
_userinfo = re.compile(r'(?i)\b(?:postgres(?:ql)?|https?)://[^\s/@]+@')
_urls = re.compile(r'https?://[^\s]+')
_relative_query = re.compile(r'(?<![A-Za-z0-9])(/[A-Za-z0-9_./%-]+\?)[^\s"\'<>]+')


def _redact_text(value):
    text = str(value)
    redactor = _model_redactor
    if redactor is not None:
        text = redactor(text)
    for secret in _known_secrets:
        text = text.replace(secret, '[REDACTED]')
    text = _named_secret.sub(lambda m: m.group(1) + '=[REDACTED]', text)
    text = _userinfo.sub(lambda m: m.group(0).split('://')[0] + '://[REDACTED]@', text)
    text = _urls.sub(lambda m: m.group(0).split('?', 1)[0] + '?[REDACTED]'
                     if '?' in m.group(0) else m.group(0), text)
    text = _relative_query.sub(lambda m: m.group(1) + '[REDACTED]', text)
    return text


def redact(value):
    return _redact_text(value)[:4000]


def public_diagnostic_text(text):
    safe = re.sub(r'(?i)\bBearer\s+[^\s,;]+|data:[^,\s]+;base64,[A-Za-z0-9+/=\r\n]+', '[REDACTED]', text)
    return _redact_text(safe).strip()


def safe_error(exc: BaseException):
    def extract(error, depth=0, sensitive=False):
        name = type(error).__name__
        provider = (type(error).__module__.startswith(('openai', 'anthropic'))
                    or name in {'APIStatusError', 'APIResponseValidationError', 'RateLimitError'})
        sensitive = sensitive or provider
        result = {'name': name, 'message': 'Provider request failed' if sensitive else redact(error)}
        status = getattr(error, 'status_code', None)
        if provider and isinstance(status, int):
            result['statusCode'] = status
        provider_id = getattr(error, 'request_id', None)
        if provider and isinstance(provider_id, str) and _identity.fullmatch(provider_id):
            result['providerRequestId'] = provider_id
        code = getattr(error, 'sqlstate', None) or getattr(error, 'code', None)
        if isinstance(code, (str, int)) and re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', str(code)):
            result['code'] = redact(code)
        if error.__traceback__:
            frames = traceback.extract_tb(error.__traceback__, limit=8)
            result['stack'] = redact('\n'.join(f'{frame.filename}:{frame.lineno} in {frame.name}'
                                                for frame in frames))
        cause = error.__cause__ or error.__context__
        if cause is not None and depth < 2:
            result['cause'] = extract(cause, depth + 1, sensitive)
        return result
    return extract(exc)


def request_id(value):
    return value if isinstance(value, str) and _identity.fullmatch(value) else str(uuid.uuid4())


def current_request_id():
    return _request.get()


@contextmanager
def request_context(rid=None, task_id=None, run_id=None):
    tokens = (_request.set(rid), _task.set(task_id), _run.set(run_id))
    try:
        yield
    finally:
        for var, token in zip((_request, _task, _run), tokens):
            var.reset(token)


class _JsonFormatter(logging.Formatter):
    def format(self, record):
        data = {'timestamp': datetime.fromtimestamp(record.created, timezone.utc).isoformat(timespec='milliseconds'),
                'level': 'warn' if record.levelno == logging.WARNING else record.levelname.lower(), 'service': 'agent',
                'event': record.event, 'message': redact(record.getMessage())}
        for key in (*_resource_fields, *_tool_count_fields, 'requestId', 'taskId', 'runId', 'nodeId', 'nodeType', 'nodeRunId', 'durationMs', 'error', 'method', 'path', 'status', 'model', 'operation', 'promptLength', 'size', 'referenceCount', 'providerRequestId', 'providerCode', 'param', 'contextWindowTokens', 'maxInputTokens', 'maxOutputTokens', 'inputTokens', 'outputTokens', 'messageCount'):
            value = getattr(record, key, None)
            if key in _tool_count_fields and type(value) is not int:
                continue
            if value is not None:
                data[key] = value
        return json.dumps(data, ensure_ascii=False, separators=(',', ':'))


class _BoundedQueueHandler(QueueHandler):
    dropped = 0

    def enqueue(self, record):
        try:
            self.queue.put_nowait(record)
        except queue.Full:
            # Diagnostics must never block execution or grow without bound.
            self.dropped += 1
            if self.dropped == 1 or self.dropped % 1000 == 0:
                sys.stderr.write(json.dumps({'timestamp': datetime.now(timezone.utc).isoformat(),
                    'level': 'warn', 'service': 'agent', 'event': 'logger.queue_overflow',
                    'message': 'Diagnostic records dropped', 'dropped': self.dropped}) + '\n')


def configure_logging(level='info', directory='logs', max_bytes=10485760, backup_count=5, secrets=(), model_redactor=None):
    global _listener, _handlers, _queue_handler, _known_secrets, _model_redactor
    close_logging()
    _known_secrets = tuple(s for s in secrets if isinstance(s, str) and s)
    _model_redactor = model_redactor
    path = Path(directory)
    console = logging.StreamHandler(sys.stdout)
    _handlers = [console]
    file_error = False
    try:
        path.mkdir(parents=True, exist_ok=True)
        _handlers.append(RotatingFileHandler(path / 'agent.log', maxBytes=max_bytes,
                                             backupCount=backup_count, encoding='utf-8'))
    except OSError:
        # An unavailable volume must not stop the API from starting.
        file_error = True
    for handler in _handlers:
        handler.setFormatter(_JsonFormatter())
    if file_error:
        warning = logging.LogRecord('media_agent', logging.WARNING, __file__, 0,
                                    'Log file unavailable; using stdout', (), None)
        warning.event = 'logger.file_error'
        console.handle(warning)
    _queue_handler = _BoundedQueueHandler(queue.Queue(maxsize=4096))
    _logger.addHandler(_queue_handler)
    _logger.setLevel(getattr(logging, level.upper()))
    _logger.propagate = False
    _listener = QueueListener(_queue_handler.queue, *_handlers, respect_handler_level=True)
    _listener.start()


def close_logging():
    global _listener, _handlers, _queue_handler, _known_secrets, _model_redactor
    if _listener:
        # QueueListener.stop() uses put_nowait for its sentinel. Reserve room
        # when a burst has filled the bounded queue so shutdown still flushes.
        while True:
            try:
                _listener.stop()
                break
            except queue.Full:
                try:
                    _queue_handler.queue.get_nowait()
                except queue.Empty:
                    pass
        _listener = None
    if _queue_handler:
        _logger.removeHandler(_queue_handler)
        _queue_handler = None
    for handler in _handlers:
        handler.close()
    _handlers = []
    _known_secrets = ()
    _model_redactor = None


def event(name, message, *, level='info', error=None, duration_ms=None, **fields):
    extras = {'event': name, 'requestId': _request.get(), 'taskId': _task.get(),
              'runId': _run.get(), 'durationMs': duration_ms,
              'error': safe_error(error) if isinstance(error, BaseException) else None}
    # Keep the schema explicit; arbitrary payload fields cannot enter logs.
    extras.update({key: redact(value) if isinstance(value, str) else value
                   for key, value in fields.items()
                   if key in (_resource_fields | {'method', 'path', 'status', 'model', 'operation', 'nodeId', 'nodeType', 'nodeRunId', 'promptLength', 'size', 'referenceCount', 'providerRequestId', 'providerCode', 'param', 'contextWindowTokens', 'maxInputTokens', 'maxOutputTokens', 'inputTokens', 'outputTokens', 'messageCount'}) and isinstance(value, (str, int))})
    extras.update({key: value for key, value in fields.items()
                   if key in _tool_count_fields and type(value) is int})
    _logger.log(getattr(logging, level.upper()), redact(message), extra=extras)
