import json
import unittest
from types import SimpleNamespace

import httpx

from agent.execution_failure import execution_failure
from agent.image_model import UnknownSubmission, ImageRequestRejected
from agent.models import ModelConfigurationError
from agent.runtime_control import RunInterrupted
from agent.v2 import V2Executor
from test_v2 import Business, node


class ExecutionFailureTests(unittest.TestCase):
    def test_definite_text_provider_rejection_keeps_diagnostic_metadata_instead_of_unknown(self):
        business=Business()
        class Model:
            def invoke(self,_):
                request=httpx.Request('POST','https://synthetic.example/chat')
                response=httpx.Response(400,request=request)
                raise httpx.HTTPStatusError('Rejected',request=request,response=response)
        graph={'schemaVersion':2,'nodes':[node('text','llm',{'prompt':{'type':'constant','content':'Test'}})],'edges':[]}
        result=V2Executor(business,model=Model()).run({'run':{'id':'run','taskId':'task','operation':'execute'},'task':{'id':'task','graph':graph},'assets':[]})
        self.assertEqual(result['status'],'failed')
        self.assertEqual(result['failure']['category'],'provider')
        self.assertEqual(result['failure']['recovery'],'diagnose')
        self.assertEqual(result['failure']['submission'],'sent')

    def test_definite_provider_rejection_is_diagnosable_but_not_an_unknown_submission(self):
        result=execution_failure(ImageRequestRejected(400,'InvalidParameter','size'),phase='execution',paid=True,record={'modelReceipt':{'submission':'sent'}})
        self.assertEqual(result['category'],'provider')
        self.assertEqual(result['recovery'],'diagnose')
        self.assertEqual(result['submission'],'sent')
        result=execution_failure(ImageRequestRejected(403),phase='execution',paid=True,record={'modelReceipt':{'submission':'sent'}})
        self.assertEqual(result['recovery'],'human')

    def test_typed_missing_model_configuration_requires_user_configuration_without_submission(self):
        result=execution_failure(ModelConfigurationError('Missing profile',code='MODEL_PROFILE_UNAVAILABLE'),phase='execution',paid=True)
        self.assertEqual(result['category'],'configuration')
        self.assertEqual(result['recovery'],'human')
        self.assertEqual(result['submission'],'not_sent')
        self.assertEqual(result['code'],'MODEL_PROFILE_UNAVAILABLE')

    def test_validation_and_local_input_errors_are_correctable_without_paid_submission(self):
        for phase,paid in [('validation',True),('execution',False)]:
            with self.subTest(phase=phase):
                failure=execution_failure(ValueError('Invalid input'),phase=phase,node={'id':'node','type':'image.generate' if paid else 'tool.json.parse'},paid=paid)
                self.assertEqual(failure['schemaVersion'],1)
                self.assertEqual(failure['category'],'input')
                self.assertEqual(failure['submission'],'not_sent' if paid else 'local')
                self.assertEqual(failure['recovery'],'repair')
                self.assertEqual(failure['nodeId'],'node')

    def test_uncertain_paid_calls_and_saved_partial_outputs_require_verification(self):
        for exc,record in [(UnknownSubmission('No receipt'),None),(ValueError('failed save'),{'outputs':{'images':[{'assetId':'saved'}]}}),(ValueError('bad'),{'modelReceipt':{'submission':'sent'}})]:
            with self.subTest(exc=type(exc).__name__,record=record):
                result=execution_failure(exc,phase='execution',paid=True,record=record)
                self.assertEqual(result['recovery'],'verify')
                self.assertIn(result['submission'],('sent','unknown'))

    def test_a_receipt_overrides_an_optimistic_validation_phase(self):
        result=execution_failure(ValueError('late input check'),phase='validation',paid=True,record={'modelReceipt':{'submission':'unknown'}})
        self.assertEqual(result['submission'],'unknown')
        self.assertEqual(result['recovery'],'verify')

    def test_permissions_and_unexpected_bugs_are_not_labelled_as_replayable_input(self):
        self.assertEqual(execution_failure(PermissionError('denied'),phase='execution')['recovery'],'human')
        self.assertEqual(execution_failure(RuntimeError('bug'),phase='execution')['recovery'],'diagnose')
        with self.assertRaises(RunInterrupted):execution_failure(RunInterrupted('stop'),phase='execution')

    def test_http_failure_does_not_echo_credentials_urls_or_response_bodies(self):
        request=httpx.Request('POST','https://service.example/v1?key=super-secret',headers={'authorization':'Bearer super-secret'})
        response=httpx.Response(401,request=request,text='super-secret')
        result=execution_failure(httpx.HTTPStatusError('super-secret',request=request,response=response),phase='execution',paid=True)
        self.assertNotIn('super-secret',json.dumps(result))

    def test_executor_attaches_the_same_structured_failure_to_response_and_record(self):
        business=Business()
        provider=SimpleNamespace(model='doubao-seedream-4-0-250828',generate=lambda *a,**kw:self.fail('invalid size reached provider'))
        graph={'schemaVersion':2,'nodes':[node('image','image.generate',{'prompt':{'type':'constant','content':'Test'}},{'size':'broken'})],'edges':[]}
        result=V2Executor(business,image_model=provider).run({'run':{'id':'run','taskId':'task','operation':'execute'},'task':{'id':'task','graph':graph},'assets':[]})
        self.assertEqual(result['status'],'failed')
        self.assertEqual(result['failure']['recovery'],'repair')
        self.assertEqual(result['failure']['submission'],'not_sent')
        self.assertEqual(business.node_runs[-1]['failure'],result['failure'])


if __name__=='__main__':unittest.main()
