"""FastAPI entry point for the internal Agent service."""
from contextlib import asynccontextmanager
import asyncio
import json
import os
import httpx
from pathlib import Path
from time import perf_counter

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .config import load_settings
from .runtime import AgentRuntime
from .diagnostics import configure_logging, close_logging, event, request_context, request_id
from .node_definitions import list_definitions
from .agent_resources import ResourceConflict, ResourceDependencyError
from .models import ModelConfigurationError, ModelRegistry
from .model_connections import connection_guidance


class ExecuteRequest(BaseModel):
    run: dict
    task: dict
    assets: list[dict]
    nodeIds: list[str] | None = None
    reuseOutputs: dict[str, dict] | None = None


_runtime = None


def _redact_configured_models(text):
    registry = getattr(_runtime, 'models', None)
    return registry.redact(text) if isinstance(registry, ModelRegistry) else text


@asynccontextmanager
async def lifespan(_app):
    global _runtime
    root = Path(__file__).resolve().parents[1]
    bootstrap_dir = Path(os.getenv('LOG_DIR') or root / 'logs')
    if not bootstrap_dir.is_absolute():
        bootstrap_dir = root / bootstrap_dir
    configure_logging(directory=bootstrap_dir)
    try:
        settings = load_settings()
        configure_logging(settings.log_level, settings.log_dir, settings.log_max_bytes,
                          settings.log_backup_count, secrets=settings.log_secrets, model_redactor=_redact_configured_models)
        event('service.starting', 'Agent startup', operation='sqlite')
        _runtime = AgentRuntime(settings)
        event('service.ready', 'Agent ready')
        yield
    except Exception as exc:
        event('service.start_failed', 'Agent startup failed', level='error', error=exc)
        raise
    finally:
        try:
            if _runtime is not None:
                try:
                    _runtime.close()
                except Exception as exc:
                    event('service.stop_failed', 'Agent shutdown failed', level='error', error=exc)
                    raise
                finally:
                    _runtime = None
        finally:
            event('service.stopped', 'Agent stopped')
            close_logging()


app = FastAPI(title="Media Workflow Agent", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.middleware('http')
async def trace_request(request: Request, call_next):
    rid = request_id(request.headers.get('X-Request-ID'))
    started = perf_counter()
    with request_context(rid):
        try:
            response = await call_next(request)
            response.headers['X-Request-ID'] = rid
            event('http.request', 'HTTP request completed', method=request.method,
                  path=request.url.path, status=response.status_code,
                  duration_ms=round((perf_counter() - started) * 1000))
            return response
        except Exception as exc:
            event('http.request_failed', 'HTTP request failed', level='error', error=exc,
                  method=request.method, path=request.url.path,
                  duration_ms=round((perf_counter() - started) * 1000))
            return JSONResponse(status_code=500, content={'detail': 'Internal Server Error'},
                                headers={'X-Request-ID': rid})


@app.get("/health")
def health():
    if _runtime is None:
        raise HTTPException(status_code=503, detail="Agent runtime is not initialized")
    return {"status":"ok"}


@app.get("/ready")
async def ready():
    runtime = _runtime
    if runtime is None:
        raise HTTPException(status_code=503, detail="Agent is not ready")
    try:
        available = await asyncio.wait_for(asyncio.to_thread(runtime.ready), timeout=3)
    except asyncio.TimeoutError:
        available = False
    if not available:
        raise HTTPException(status_code=503, detail="Agent is not ready")
    return {"status": "ok", "acceptingChat": runtime.accepting_chat(),
            "acceptingExecution": runtime.accepting_execution(),
            "acceptingDelegation": runtime.accepting_delegation()}


def resource_runtime(token):
    if _runtime is None:
        raise HTTPException(status_code=503, detail='Agent 服务尚未就绪')
    if not _runtime.settings.internal_token or token != _runtime.settings.internal_token:
        raise HTTPException(status_code=401, detail='Unauthorized')
    return _runtime


@app.exception_handler(ModelConfigurationError)
async def model_configuration_error(_request, error):
    status = 409 if error.code in {'MODEL_CATALOG_CHANGED', 'MODEL_CONNECTION_CHANGED', 'MODEL_CONNECTION_CONFLICT'} else (
        503 if error.code == 'MODEL_CONNECTION_STORE_UNAVAILABLE' else 400)
    return JSONResponse(status_code=status, content={'code': error.code, 'message': str(error),
                        'purpose': error.purpose, 'submission': error.submission})


@app.get('/v1/models')
def model_catalog(x_internal_token: str | None = Header(default=None)):
    return resource_runtime(x_internal_token).models.catalog()


@app.post('/v1/models/connections')
async def register_model_connection(request: Request, x_internal_token: str | None = Header(default=None)):
    registry = resource_runtime(x_internal_token).models
    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > 64 * 1024:
                raise ValueError('Registration body is oversized')
            body.extend(chunk)
        fields = json.loads(body)
    except (ValueError, RecursionError, UnicodeError):
        raise ModelConfigurationError('Model connection details are invalid', code='MODEL_CONNECTION_INVALID') from None
    return await asyncio.to_thread(registry.register_connection, fields)


@app.post('/v1/models/connections/guidance')
async def model_connection_guidance(request: Request, x_internal_token: str | None = Header(default=None)):
    resource_runtime(x_internal_token)
    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > 16 * 1024:
                raise ValueError('Guidance body is oversized')
            body.extend(chunk)
        return connection_guidance(json.loads(body))
    except (ValueError, RecursionError, UnicodeError, TypeError):
        raise ModelConfigurationError('Model connection details are invalid', code='MODEL_CONNECTION_INVALID') from None


@app.post('/v1/models/resolve')
def resolve_models(body: dict, x_internal_token: str | None = Header(default=None)):
    registry = resource_runtime(x_internal_token).models
    if set(body) - {'bindings', 'required', 'expectedRevision', 'bindingVersion'}:
        raise ModelConfigurationError('Only registered model choices are accepted')
    return registry.resolve(body.get('bindings'), body.get('required'), body.get('expectedRevision'), body.get('bindingVersion', 0))


@app.post('/v1/models/check')
def check_model(body: dict, x_internal_token: str | None = Header(default=None)):
    from .model_checks import run_model_check
    return run_model_check(resource_runtime(x_internal_token).models, body)


@app.get('/v1/agent-resources')
def agent_resources(x_internal_token: str | None = Header(default=None)):
    return resource_runtime(x_internal_token).agent_resources.snapshot()


@app.put('/v1/agent-resources')
def save_agent_resources(body: dict, x_internal_token: str | None = Header(default=None)):
    runtime = resource_runtime(x_internal_token)
    try:
        return runtime.agent_resources.update(body)
    except ResourceConflict:
        raise HTTPException(status_code=409, detail='资源已被修改，请重新加载后再保存；当前草稿仍可保留。') from None
    except ResourceDependencyError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    except (ValueError, TypeError, KeyError):
        raise HTTPException(status_code=400, detail='资源内容或附件路径无效，请检查格式。') from None


@app.post("/v1/execute")
def execute(body: ExecuteRequest, x_internal_token: str | None = Header(default=None)):
    runtime = _runtime
    if runtime is None:
        raise HTTPException(status_code=503, detail="Agent runtime is not initialized")
    settings = runtime.settings
    if not settings.internal_token or x_internal_token != settings.internal_token:
        raise HTTPException(status_code=401, detail="Unauthorized")
    status, result = runtime.try_execute(body.model_dump(exclude_none=True))
    if status != 200:
        raise HTTPException(status_code=status, detail=result["detail"])
    if body.run.get('operation') in {'execute', 'generate', 'extract', 'export'}:
        try:
            runtime.api.complete_execution(body.task['id'], body.run['id'], result)
        except (httpx.HTTPError, RuntimeError) as exc:
            # The original execution response can still settle the run if this write was lost.
            event('run.completion_pending', 'API completion acknowledgement unavailable', level='warning', error=exc)
    return result


@app.post('/v1/runs/{run_id}/cancel')
def cancel_run(run_id: str, x_internal_token: str | None = Header(default=None)):
    runtime = _runtime
    if runtime is None:
        raise HTTPException(status_code=503, detail='Agent runtime is not initialized')
    if not runtime.settings.internal_token or x_internal_token != runtime.settings.internal_token:
        raise HTTPException(status_code=401, detail='Unauthorized')
    return {'accepted': runtime.cancel_run(run_id)}


@app.get('/v1/node-definitions')
def node_definitions(x_internal_token: str | None = Header(default=None)):
    runtime = _runtime
    if runtime is None:
        raise HTTPException(status_code=503, detail='Agent runtime is not initialized')
    if not runtime.settings.internal_token or x_internal_token != runtime.settings.internal_token:
        raise HTTPException(status_code=401, detail='Unauthorized')
    image_model = getattr(getattr(runtime, 'executor', None), 'image_model', None)
    return {'definitions': list_definitions(getattr(image_model, 'model', None))}
