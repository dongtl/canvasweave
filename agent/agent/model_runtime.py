"""Immutable selections and execution-local lazy model clients."""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from copy import deepcopy
import threading

import httpx

from .models import ModelConfigurationError, REQUIRED_CAPABILITY, fingerprint
from .model_context import ModelContext, load_model_context
from .model_images import ProviderImageModel
from .visual_inspection import InspectionChatModel, VisualInspectionService

active_bundle = ContextVar('canvasweave_model_bundle', default=None)


@contextmanager
def activate_bundle(bundle):
    token = active_bundle.set(bundle)
    try:
        yield bundle
    finally:
        active_bundle.reset(token)


def scoped_client(name):
    def get(owner):
        bundle = active_bundle.get()
        return getattr(bundle, name) if bundle is not None and bundle.owner is owner else getattr(owner, '_base_' + name, None)
    def set_value(owner, value):
        setattr(owner, '_base_' + name, value)
    return property(get, set_value)


def create_chat_model(profile, credential, resources):
    caps = profile['capabilities']
    model_profile = {'image_inputs': caps.get('vision') == 'supported', 'tool_calling': caps.get('tools') == 'supported'}
    if profile['apiFlavor'] in {'chat_completions', 'responses'}:
        from langchain_openai import ChatOpenAI
        client = httpx.Client(follow_redirects=False, trust_env=False)
        resources.callback(client.close)
        return ChatOpenAI(model=profile['model'], api_key=credential, base_url=profile['baseUrl'],
                          timeout=180, max_retries=0, http_client=client, profile=model_profile,
                          use_responses_api=profile['apiFlavor'] == 'responses')
    if profile['apiFlavor'] == 'gemini_generate_content':
        from langchain_google_genai import ChatGoogleGenerativeAI
        base, version = profile['baseUrl'].rstrip('/'), 'v1beta'
        if base.rsplit('/', 1)[-1] in {'v1', 'v1beta', 'v1alpha'}:
            base, version = base.rsplit('/', 1)
        model = ChatGoogleGenerativeAI(model=profile['model'], google_api_key=credential,
            base_url=base, api_version=version, timeout=180, max_retries=0, profile=model_profile)
        if callable(getattr(model.client, 'close', None)):
            resources.callback(model.client.close)
        return model
    raise ModelConfigurationError('This chat API form has not been adapted', code='MODEL_CAPABILITY_UNAVAILABLE')


class _LazyChat:
    def __init__(self, bundle, purpose):
        self.bundle, self.purpose = bundle, purpose
    def require(self):
        self.bundle.require(self.purpose)
    def invoke(self, messages, **kwargs):
        return getattr(self.bundle, self.purpose).invoke(messages, **kwargs)


class ImageRouter:
    def __init__(self, bundle):
        self.bundle = bundle
        self._models, self._last = {}, None
    @property
    def model(self):
        return (self.bundle.snapshot['profiles'].get('imageGenerate') or {}).get('model')
    @property
    def last_receipt(self):
        return self._last.last_receipt if self._last else None
    def profile_revision_for(self, kind):
        purpose = 'imageEdit' if kind == 'image.edit' else 'imageGenerate'
        return (self.bundle.snapshot['profiles'].get(purpose) or {}).get('revision')
    def for_operation(self, kind):
        purpose = 'imageEdit' if kind == 'image.edit' else 'imageGenerate'
        profile = self.bundle.require(purpose)
        with self.bundle._lock:
            if purpose not in self._models:
                self._models[purpose] = ProviderImageModel(profile,
                    self.bundle.registry.credential(profile['connectionId'], profile['connectionRevision']),
                    operation='edit' if purpose == 'imageEdit' else 'generate')
            self._last = self._models[purpose]
        return self._last
    def generate(self, *args, **kwargs):
        return self.for_operation('image.generate').generate(*args, **kwargs)


class RunModelBundle:
    def __init__(self, registry, snapshot, *, checkpointer, api, ensure_running, emit,
                 task_id='', run_id='', owner=None, client_factory=None):
        self.registry, self.owner = registry, owner
        self.snapshot = ({'schemaVersion': 1, 'id': 'local', 'localOnly': True, 'profiles': {}, 'bindings': {}}
                         if snapshot.get('localOnly') else registry.validate_snapshot(snapshot))
        self.checkpointer, self.api = checkpointer, api
        self.ensure_running, self.emit = ensure_running, emit
        self.task_id, self.run_id = task_id, run_id
        self._factory, self._clients, self._values = client_factory, {}, {}
        self._resources, self._lock = ExitStack(), threading.RLock()
        main, vision = self.snapshot['profiles'].get('main'), self.snapshot['profiles'].get('vision')
        self._separate_vision = bool(main and (not vision or main['id'] != vision['id'] or
                                    main['capabilities'].get('vision') != 'supported'))
        self.session_key = 'models-' + fingerprint({'main': (main or {}).get('revision'),
            'vision': (vision or {}).get('revision'), 'separateVision': self._separate_vision})[:24]
        self.images = ImageRouter(self)

    def require(self, purpose):
        profile = self.snapshot['profiles'].get(purpose)
        if self.snapshot.get('localOnly') or not profile:
            raise ModelConfigurationError('Configure the required model purpose', code='MODEL_UNAVAILABLE', purpose=purpose)
        if profile['capabilities'].get(REQUIRED_CAPABILITY[purpose]) != 'supported':
            raise ModelConfigurationError('The captured model does not declare the required capability', code='MODEL_CAPABILITY_UNAVAILABLE', purpose=purpose)
        self.registry.credential(profile['connectionId'], profile['connectionRevision'])
        return profile

    def _raw(self, purpose):
        profile = self.require(purpose)
        key = profile['revision']
        with self._lock:
            if key not in self._clients:
                credential = self.registry.credential(profile['connectionId'], profile['connectionRevision'])
                self._clients[key] = (self._factory(profile, credential) if self._factory else
                                      create_chat_model(profile, credential, self._resources))
            return self._clients[key]

    @property
    def inspection(self):
        with self._lock:
            if 'inspection' not in self._values:
                def persist(event):
                    return self.api.conversation_event(self.task_id, self.run_id, event)
                self._values['inspection'] = VisualInspectionService(lambda: self._raw('vision'),
                    self.snapshot['profiles'].get('vision') or {'id': 'unavailable', 'model': '', 'capabilities': {}},
                    self.snapshot['id'], task_id=self.task_id, run_id=self.run_id, persist=persist,
                    ensure_running=self.ensure_running, redact=self.registry.redact)
            return self._values['inspection']

    @property
    def main(self):
        with self._lock:
            if 'main' not in self._values:
                raw = self._raw('main')
                self._values['main'] = InspectionChatModel(raw,self.inspection,mode='bridge' if self._separate_vision else 'audit')
            return self._values['main']

    @property
    def model(self):
        return self.main

    @property
    def vision(self):
        with self._lock:
            if 'vision' not in self._values:
                self._values['vision'] = InspectionChatModel(self._raw('vision'), self.inspection, mode='audit')
            return self._values['vision']

    @property
    def model_context(self):
        profile = self.require('main')
        caps = profile['capabilities']
        if any(key in caps for key in ('contextWindowTokens', 'maxInputTokens', 'maxOutputTokens')):
            return ModelContext(caps.get('contextWindowTokens'), caps.get('maxInputTokens'),
                                caps.get('maxOutputTokens'), 'model_profile')
        return load_model_context(profile['model'], self.registry.context_profiles_path)

    @property
    def conversation(self):
        from .conversation import DeepConversation
        with self._lock:
            if 'conversation' not in self._values:
                self._values['conversation'] = DeepConversation(self.main, self.checkpointer, self.model_context,
                                                                session_namespace=self.session_key)
            return self._values['conversation']

    @property
    def executor(self):
        from .executor import Executor
        with self._lock:
            if 'executor' not in self._values:
                self._values['executor'] = Executor(self.api, self.images, ensure_running=self.ensure_running)
            return self._values['executor']

    @property
    def v2_executor(self):
        from .v2 import V2Executor
        with self._lock:
            if 'v2_executor' not in self._values:
                self._values['v2_executor'] = V2Executor(self.api, _LazyChat(self, 'main'), self.images,
                    ensure_running=self.ensure_running, vision_model=_LazyChat(self, 'vision'))
            return self._values['v2_executor']

    def close(self):
        self._resources.close()
    def __enter__(self):
        return self
    def __exit__(self, *_exc):
        self.close()


def build_model_bundle(registry, snapshot, **kwargs):
    return RunModelBundle(registry, snapshot, **kwargs)
