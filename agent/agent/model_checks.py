"""Explicit, bounded capability probes using synthetic inputs only."""
from __future__ import annotations

import base64
from hashlib import sha256
import io
from types import SimpleNamespace

from PIL import Image
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver

from .models import ModelConfigurationError
from .model_runtime import build_model_bundle
from .model_images import ProviderImageModel
from .image_model import UnknownSubmission
from .visual_inspection import text_content

PURPOSE = {'tools': 'main', 'vision': 'vision', 'generate': 'imageGenerate',
           'references': 'imageGenerate', 'edit': 'imageEdit'}


def _sample(color):
    out = io.BytesIO()
    Image.new('RGB', (64, 64), color).save(out, 'PNG')
    return out.getvalue()


def run_model_check(registry, body, *, client_factory=None, image_factory=ProviderImageModel):
    if (not isinstance(body, dict) or set(body) - {'snapshot', 'capability', 'live', 'maxCalls'}
            or not isinstance(body.get('snapshot'), dict) or not isinstance(body.get('capability'), str) or body['capability'] not in PURPOSE
            or type(body.get('live')) is not bool or type(body.get('maxCalls')) is not int
            or body['maxCalls'] != ((2 if body['capability'] == 'tools' else 1) if body['live'] else 0)):
        raise ModelConfigurationError('Confirm the capability and exact maximum call count', code='MODEL_CHECK_INVALID')
    capability, calls, receipt, model = body['capability'], 0, None, None
    try:
        with build_model_bundle(registry, body['snapshot'], checkpointer=MemorySaver(),
                api=SimpleNamespace(conversation_event=lambda *args: None), ensure_running=lambda: None,
                emit=lambda event: None, task_id='model-check', run_id='model-check', client_factory=client_factory) as bundle:
            profile = bundle.require(PURPOSE[capability])
            references = [_sample('red'), _sample('blue')] if capability == 'references' else [_sample('red')] if capability == 'edit' else []
            prompt = ('Combine the two supplied test cards in one image.' if capability == 'references' else
                      'Change the test card color to blue.' if capability == 'edit' else 'Generate one simple test card with a circle.')
            if capability in {'generate','references','edit'}:
                model = image_factory(profile, registry.credential(profile['connectionId'], profile['connectionRevision']),
                                      operation='edit' if capability == 'edit' else 'generate')
                model.validate(prompt, references, None)
            if not body['live']:
                if capability=='vision':
                    bundle.inspection.validate_inputs([{'type':'image_url','image_url':{'url':'data:image/png;base64,'+base64.b64encode(_sample('red')).decode()}}])
                return {'status': 'succeeded', 'calls': 0, 'evidence': 'local_configuration'}
            if capability == 'tools':
                @tool
                def model_check_echo(value: str) -> str:
                    """Echo a fixed connection-check value without external side effects."""
                    return value
                model = bundle.main.bind_tools([model_check_echo], tool_choice='any')
                message = HumanMessage(content="Connection check: call model_check_echo exactly once with value='canvasweave-probe'.")
                calls += 1
                first = model.invoke([message])
                tool_calls = getattr(first, 'tool_calls', None) or []
                if len(tool_calls) != 1 or tool_calls[0].get('name') != 'model_check_echo' or tool_calls[0].get('args') != {'value': 'canvasweave-probe'}:
                    return {'status': 'failed', 'calls': calls, 'code': 'MODEL_TOOL_CALL_UNVERIFIED'}
                calls += 1
                final = bundle.main.bind_tools([model_check_echo], tool_choice='auto').invoke([
                    message, first, ToolMessage(content='canvasweave-probe', tool_call_id=tool_calls[0]['id'])])
                return {'status': 'succeeded' if final.content and not getattr(final, 'tool_calls', None) else 'failed',
                        'calls': calls, 'evidence': 'tool_round_trip'}
            if capability == 'vision':
                image = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,' + base64.b64encode(_sample('red')).decode()}}
                calls += 1
                reply=bundle.vision.invoke([HumanMessage(content=[{'type': 'text', 'text': 'Describe the visible shape and color.'}, image])])
                if not text_content(reply.content).strip() or getattr(reply,'tool_calls',None):
                    return {'status':'failed','calls':calls,'code':'MODEL_VISION_UNCHECKED'}
                return {'status': 'succeeded', 'calls': calls, 'evidence': 'image_input_and_text_response'}
            calls += 1
            raw = model.generate(prompt, references, preserve_reference=bool(references), background_only=False)
            receipt = model.last_receipt
            with Image.open(io.BytesIO(raw)) as image:
                stats = {'sha256': sha256(raw).hexdigest(), 'width': image.width, 'height': image.height}
            return {'status': 'succeeded', 'calls': calls, 'image': stats, 'receipt': receipt,
                    'evidence': 'valid_raster_response'}
    except ModelConfigurationError as error:
        return {'status': 'unknown' if calls and error.submission in {'sent','unknown'} else 'failed',
                'calls': calls, 'code': error.code,
                **({'receipt':model.last_receipt} if getattr(model,'last_receipt',None) else {})}
    except Exception as error:
        status_code = getattr(error, 'status_code', None)
        status = 'failed' if not calls or isinstance(status_code, int) and 400 <= status_code < 500 else 'unknown'
        return {'status': status, 'calls': calls, 'code': 'MODEL_ACCESS_REJECTED' if status == 'failed' else 'MODEL_CHECK_UNCONFIRMED',
                **({'receipt':model.last_receipt} if getattr(model,'last_receipt',None) else {})}
