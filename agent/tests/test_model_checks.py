"""Explicit capability probes are bounded and never run during configuration saves."""
import base64
import json
import unittest
from types import SimpleNamespace

import httpx
from langchain_core.messages import AIMessage, ToolMessage

from agent.model_checks import run_model_check
from agent.models import ModelConfigurationError
from agent.model_images import ProviderImageModel
import test_models
from test_model_images import OUTPUT


class ProbeChat:
    profile = {}
    def __init__(self): self.calls = []
    def bind_tools(self, tools, **kwargs): return self
    def invoke(self, messages, **kwargs):
        self.calls.append(messages)
        if any(isinstance(m, ToolMessage) for m in messages):
            return AIMessage(content='canvasweave-probe')
        return AIMessage(content='', tool_calls=[{'name':'model_check_echo','args':{'value':'canvasweave-probe'},'id':'check-call'}])


class ModelChecksTests(unittest.TestCase):
    def test_tool_probe_releases_forced_choice_after_tool_result(self):
        registry = self.registry()
        class StrictChoice(ProbeChat):
            def bind_tools(self, tools, **kwargs):
                parent = self
                class Bound:
                    def invoke(self, messages, **ignored):
                        if kwargs.get('tool_choice') in ('any', 'required'):
                            parent.calls.append(messages)
                            return AIMessage(content='',tool_calls=[{'name':'model_check_echo','args':{'value':'canvasweave-probe'},'id':'strict'}])
                        return parent.invoke(messages)
                return Bound()
        model = StrictChoice()
        result = run_model_check(registry,self.body(registry,'tools'),client_factory=lambda *a:model)
        self.assertEqual((result['status'],result['calls']),('succeeded',2))

    def test_free_reference_check_validates_two_reference_budget_without_call(self):
        registry=self.registry()
        registry._profiles['image']['capabilities']['maxReferenceImages']=1
        result=run_model_check(registry,self.body(registry,'references',False),client_factory=lambda *a:self.fail('No call'))
        self.assertEqual((result['status'],result['calls']),('failed',0))

    def test_transmitted_vision_probe_timeout_stays_unknown(self):
        registry=self.registry()
        registry._profiles['vision']['capabilities']['maxInputImages']=2
        result=run_model_check(registry,self.body(registry,'vision'),client_factory=lambda *a:SimpleNamespace(invoke=lambda *a,**k:(_ for _ in ()).throw(TimeoutError('synthetic timeout'))))
        self.assertEqual((result['status'],result['calls']),('unknown',1))

    def test_vision_probe_does_not_pass_on_tool_calls_without_an_observation(self):
        registry=self.registry()
        result=run_model_check(registry,self.body(registry,'vision'),client_factory=lambda *a:ProbeChat())
        self.assertEqual((result['status'],result['calls']),('failed',1))

    def test_unknown_image_probe_keeps_request_receipt(self):
        registry=self.registry()
        def factory(profile,key,**kwargs):
            return ProviderImageModel(profile,key,transport=httpx.MockTransport(lambda request:httpx.Response(503,headers={'x-request-id':'known-unknown-request'},json={})),**kwargs)
        result=run_model_check(registry,self.body(registry,'generate'),image_factory=factory)
        self.assertEqual(result['status'],'unknown')
        self.assertEqual(result['receipt']['providerRequestId'],'known-unknown-request')
    def registry(self):
        fixture = test_models.ModelsTests()
        self.addCleanup(fixture.doCleanups)
        return fixture.registry()[0]
    def body(self, registry, capability, live=True):
        return {'snapshot':registry.resolve(required=[]),'capability':capability,'live':live,
                'maxCalls':(2 if capability=='tools' else 1) if live else 0}

    def test_local_configuration_check_does_not_construct_or_invoke_a_provider(self):
        registry=self.registry()
        result=run_model_check(registry,self.body(registry,'tools',False),client_factory=lambda *a:self.fail('No paid probe on local check'))
        self.assertEqual((result['status'],result['calls']),('succeeded',0))

    def test_tool_probe_performs_one_real_tool_round_trip_with_at_most_two_calls(self):
        registry=self.registry();model=ProbeChat()
        result=run_model_check(registry,self.body(registry,'tools'),client_factory=lambda *a:model)
        self.assertEqual((result['status'],result['calls']),('succeeded',2))
        self.assertEqual(len(model.calls),2)
        self.assertTrue(any(isinstance(m,ToolMessage) and m.content=='canvasweave-probe' for m in model.calls[-1]))

    def test_plain_text_reply_does_not_pass_a_tool_calling_probe(self):
        registry=self.registry();calls=[]
        model=SimpleNamespace(profile={},bind_tools=lambda *a,**k:model,
            invoke=lambda messages,**k:calls.append(messages) or AIMessage(content='I support tools'))
        result=run_model_check(registry,self.body(registry,'tools'),client_factory=lambda *a:model)
        self.assertEqual((result['status'],result['calls']),('failed',1))
        self.assertEqual(len(calls),1)

    def test_reference_probe_submits_two_distinct_synthetic_originals_in_one_request(self):
        registry=self.registry();seen=[]
        def factory(profile,key,**kwargs):
            return ProviderImageModel(profile,key,transport=httpx.MockTransport(lambda request:
                seen.append(request) or httpx.Response(200,json={'candidates':[{'content':{'parts':[{
                    'inlineData':{'mimeType':'image/png','data':base64.b64encode(OUTPUT).decode()}}]}}]})),**kwargs)
        result=run_model_check(registry,self.body(registry,'references'),image_factory=factory)
        self.assertEqual((result['status'],result['calls']),('succeeded',1))
        self.assertEqual(len(seen),1)
        parts=json.loads(seen[0].content)['contents'][0]['parts']
        originals=[part['inlineData']['data'] for part in parts if 'inlineData' in part]
        self.assertEqual(len(originals),2);self.assertNotEqual(originals[0],originals[1])

    def test_unknown_image_result_keeps_single_attempt_and_reports_unknown(self):
        registry=self.registry();seen=[]
        def factory(profile,key,**kwargs):
            return ProviderImageModel(profile,key,transport=httpx.MockTransport(lambda request:
                seen.append(request) or httpx.Response(503,json={})),**kwargs)
        result=run_model_check(registry,self.body(registry,'generate'),image_factory=factory)
        self.assertEqual((result['status'],result['calls']),('unknown',1));self.assertEqual(len(seen),1)

    def test_probe_rejects_missing_call_budget_or_arbitrary_payload_before_invocation(self):
        registry=self.registry()
        for update in ({'maxCalls':3},{'prompt':'Do arbitrary work'},{'apiKey':'not-accepted'}):
            with self.subTest(update=update),self.assertRaises(ModelConfigurationError):
                run_model_check(registry,{**self.body(registry,'tools'),**update})


if __name__=='__main__': unittest.main()
