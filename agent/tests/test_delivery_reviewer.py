import base64
import copy
import hashlib
import io
import json
import unittest

import httpx
from langchain_core.messages import AIMessage
from openai import BadRequestError
from PIL import Image

from agent.business import BusinessAPI


class ReviewService:
    """In-memory transport for the Agent's real business client."""

    def __init__(self):
        self.colors = [(180, 30 + 25 * n, 20) for n in range(6)]
        self.files = {}
        self.assets = []
        self.identities = []
        for n, color in enumerate(self.colors):
            asset_id = f'asset-{n}'
            stream = io.BytesIO()
            Image.new('RGB', (22 + n, 16), color).save(stream, 'PNG')
            raw = stream.getvalue()
            self.files[asset_id] = raw
            self.assets.append({'id': asset_id, 'taskId': 'task', 'filename': 'same.png', 'mimeType': 'image/png', 'version': 1})
            self.identities.append({'assetId': asset_id, 'version': 1, 'sourceHash': hashlib.sha256(raw).hexdigest()})
        self.session = {'id': 'session', 'goalId': 'goal', 'scopeHash': 'scope', 'requirementsHash': 'epoch',
                        'ownerRunId': 'run', 'attempt': 1, 'status': 'reviewing', 'observations': [], 'reviews': []}
        self.batches = []
        for i, indexes in enumerate(([0, 1, 2, 3], [0, 4, 5])):
            assignments = [{'itemId': 'bouquet', 'checkId': 'sources', 'description': 'Each assigned source appears',
                            'outputAssetIds': ['asset-0'], 'sourceAssetIds': [f'asset-{n}' for n in indexes[1:]]}]
            if i == 0:
                assignments.append({'itemId': '__goal__', 'checkId': 'requirement_coverage', 'description': 'Read all user requirements'})
            self.batches.append({'id': f'batch-{i}', 'images': [self.identities[n] for n in indexes], 'assignments': assignments})
        self.session['batches'] = self.batches
        self.report = {'goalId': 'goal', 'scopeHash': 'scope', 'requirementsHash': 'epoch', 'acceptanceRevision': 1,
                       'status': 'reviewing', 'issues': [], 'batches': self.batches,
                       'requirements': [{'messageId': 'm1', 'text': 'Use all five flowers without any lettering.',
                                         'contextRefs': [{'assetId': 'asset-5', 'version': 1}]}],
                       'items': [{'id': 'bouquet', 'description': 'Five flowers', 'outputs': self.identities[:1], 'checks': [],
                                  'findings': ['old model claimed passed'], 'status': 'reviewing'}]}
        self.acceptance = {'schemaVersion': 1, 'revision': 1, 'sourceMessageIds': ['m1'], 'bindings': [],
                           'items': [{'id': 'bouquet', 'description': 'Five flowers', 'role': 'final', 'expectedCount': 1,
                                      'mediaType': 'image', 'production': 'independent', 'checks': []}]}
        self.stale = False
        self.pending_execution = None
        self.asset_failure = None
        self.review_request = {'parentRunId': 'run', 'requestKind': 'automatic'}
        self.posted = []
        self.api = BusinessAPI('http://api.test', 'test', httpx.MockTransport(self.request))

    def current_report(self):
        if self.stale:
            return {**self.report, 'requirementsHash': 'new-epoch', 'status': 'not_checked',
                    'issues': [{'code': 'DELIVERY_REQUIREMENTS_CHANGED', 'message': 'New user message'}]}
        if self.pending_execution:
            status, code = self.pending_execution
            return {**self.report, 'session': self.session, 'status': status, 'issues': [{'code': code}]}
        return {**self.report, 'session': self.session, 'status': self.session['status']}

    def request(self, request):
        path = request.url.path
        if path == '/internal/tasks/task':
            return httpx.Response(200, json={'task': {'id': 'task'}, 'assets': self.assets})
        if path.startswith('/api/assets/'):
            if self.asset_failure:
                status, code = self.asset_failure
                return httpx.Response(status, json={'error': {'code': code}})
            return httpx.Response(200, content=self.files[path.split('/')[3]])
        if path == '/internal/tasks/task/delivery':
            report = self.current_report()
            if request.url.params.get('goalId') == 'goal':
                report = {**report, 'acceptance': self.acceptance, 'history': [{'summary': 'previous passed claim'}]}
            return httpx.Response(200, json=report)
        payload = json.loads(request.content)
        self.posted.append((path.rsplit('/', 1)[-1], copy.deepcopy(payload)))
        if path == '/internal/tasks/task/delivery/sessions':
            assert payload == self.review_request
        elif path.endswith('/session/observations'):
            assigned = next(b for b in self.batches if b['id'] == payload['batchId'])
            assert payload['images'] == assigned['images']
            self.session['observations'].append({'batchId': payload['batchId'], 'images': payload['images']})
        elif path.endswith('/session/reviews'):
            reused = next((entry['results'] for entry in self.session.get('reusedResults', [])
                           if entry['batchId'] == payload['batchId']), [])
            self.session['reviews'].append({**payload, 'results': reused + payload['results']})
            del self.session['reviews'][-1]['parentRunId']
            if len(self.session['reviews']) == len(self.batches):
                outcomes = {r['verdict'] for review in self.session['reviews'] for r in review['results']}
                unchecked = 'not_checked' in outcomes or any(r.get('notCheckedReason') for r in self.session['reviews'])
                self.session['status'] = 'needs_adjustment' if 'failed' in outcomes else 'not_checked' if unchecked else 'ready'
        else:
            raise AssertionError(path)
        return httpx.Response(200, json={'session': self.session, 'report': self.current_report()})


class ReviewerTests(unittest.TestCase):
    def test_requirement_review_receives_actual_execution_evidence(self):
        service=ReviewService()
        evidence={'originalScopeCaptured':True,'originalGraph':{'nodes':[{'id':'required','type':'tool.json.parse'}]},
                  'currentGraph':{'nodes':[]},'nodeRuns':[]}
        service.report['executionEvidence']=evidence
        def invoke(messages,**kwargs):
            context=json.loads(messages[-1].content[0]['text'])
            self.assertEqual(context['executionEvidence'],evidence)
            self.assertIn('过程',messages[0].content)
            return self.response(context['assignments'])
        self.check(service,invoke)

    def check(self, service, invoke, ensure_running=lambda: None, profile=None, review_mode=None):
        from agent.delivery_reviewer import DeliveryReviewer
        model = None if invoke is None else type('Model', (), {'invoke': staticmethod(invoke), 'profile': profile})()
        reviewer = DeliveryReviewer(service.api, model, ensure_running, lambda _: None)
        if review_mode:
            return reviewer.review('task', 'run', 'user_review', review_mode=review_mode)
        return reviewer.review('task', 'run')

    @staticmethod
    def response(assignments, verdict='passed'):
        return AIMessage(content=json.dumps({'results': [
            {'itemId': a['itemId'], 'checkId': a['checkId'], 'verdict': verdict, 'findings': ['Visible arrangement.']}
            for a in assignments
        ]}))

    @staticmethod
    def provider_bad_request(code):
        body = {'error': {'code': code, 'message': 'Request rejected'}}
        response = httpx.Response(400, json=body, request=httpx.Request('POST', 'https://provider.test'))
        return BadRequestError('Request rejected', response=response, body=body)

    def test_content_refusal_is_unchecked_without_retry_and_next_batch_is_reviewed(self):
        for code in ('content_policy_violation', 'content_filter'):
            with self.subTest(code=code):
                service = ReviewService()
                calls = []

                def invoke(messages, **kwargs):
                    assignments = json.loads(messages[-1].content[0]['text'])['assignments']
                    calls.append(assignments)
                    if assignments == service.batches[0]['assignments']:
                        raise self.provider_bad_request(code)
                    return self.response(assignments)

                report = self.check(service, invoke)
                self.assertEqual(calls, [batch['assignments'] for batch in service.batches])
                self.assertEqual(report['status'], 'not_checked')
                first, second = report['session']['reviews']
                self.assertTrue(all(result['verdict'] == 'not_checked' and '内容' in result['findings'][0]
                                    for result in first['results']))
                self.assertEqual([result['verdict'] for result in second['results']], ['passed'])

    def test_non_content_provider_bad_request_remains_an_error(self):
        service = ReviewService()

        def invoke(*args, **kwargs):
            raise self.provider_bad_request('invalid_schema')

        with self.assertRaises(BadRequestError):
            self.check(service, invoke)
        self.assertEqual(service.session['reviews'], [])

    def test_zero_assignment_batches_record_observation_or_concrete_missing_pixels(self):
        for problem in (None, 'missing', 'decode'):
            with self.subTest(problem=problem):
                service = ReviewService()
                empty = {'id': 'pure-observation', 'images': [service.identities[1]], 'assignments': []}
                service.batches[:] = [empty]
                if problem == 'missing':
                    service.asset_failure = (404, 'ASSET_NOT_FOUND')
                if problem == 'decode':
                    service.files['asset-1'] = b'invalid image bytes'
                    empty['images'][0]['sourceHash'] = hashlib.sha256(service.files['asset-1']).hexdigest()

                def no_model(*args, **kwargs):
                    self.fail('An observation without conditions needs no model call')

                report = self.check(service, no_model, profile={'image_inputs': False})
                [review] = report['session']['reviews']
                self.assertEqual(review['results'], [])
                if problem:
                    self.assertIn('asset-1', review['notCheckedReason'])
                    self.assertEqual(report['session']['observations'], [])
                    self.assertEqual(report['status'], 'not_checked')
                else:
                    self.assertNotIn('notCheckedReason', review)
                    self.assertEqual(report['session']['observations'][0]['images'], empty['images'])
                    self.assertEqual(report['status'], 'ready')

    def test_missing_only_judges_fresh_coverage_and_missing_batches_with_assigned_pixels(self):
        service = ReviewService()
        first, complete = service.batches
        missing = {'id': 'batch-2', 'images': [service.identities[5]], 'assignments': [
            {'itemId': 'leaf', 'checkId': 'colour', 'description': 'Check red', 'outputAssetIds': ['asset-5']}]}
        service.batches.append(missing)
        service.review_request = {'parentRunId': 'run', 'requestKind': 'user_review', 'reviewMode': 'missing_only'}
        source = {'sessionId': 'past-attempt', 'batchId': first['id']}
        visual = {'itemId': 'bouquet', 'checkId': 'sources', 'verdict': 'passed',
                  'findings': ['Retained judgment'], 'reusedFrom': source}
        complete_source = {**source, 'batchId': complete['id']}
        service.session.update({
            'attempt': 2, 'reviewMode': 'missing_only',
            'observations': [{'batchId': complete['id'], 'images': complete['images'], 'reusedFrom': complete_source}],
            'reviews': [{'batchId': complete['id'], 'results': [{**visual, 'reusedFrom': complete_source}]}],
            'reusedResults': [{'batchId': first['id'], 'results': [visual]}],
        })
        service.report['requirements'].append({'messageId': 'm2', 'text': 'Only check what is still missing.'})
        calls = []

        def invoke(messages, **kwargs):
            content = messages[-1].content
            context = json.loads(content[0]['text'])
            calls.append(([row['itemId'] for row in context['assignments']],
                          sum(part['type'] == 'image_url' for part in content)))
            self.assertEqual(context['requirements'], service.report['requirements'])
            self.assertEqual(context['acceptance'], service.acceptance)
            if any(row['itemId'] == '__goal__' for row in context['assignments']):
                self.assertRegex(messages[0].content, r'按消息顺序[^。]*较晚的明确更正')
                self.assertRegex(messages[0].content, r'只补查未检查项[^。]*不属于交付条件')
            return self.response(context['assignments'])

        report = self.check(service, invoke, review_mode='missing_only')
        self.assertEqual(calls, [(['__goal__'], 4), (['leaf'], 1)])
        new_observations = [data['batchId'] for action, data in service.posted if action == 'observations']
        self.assertEqual(new_observations, ['batch-0', 'batch-2'])
        self.assertEqual(report['session']['reviews'][1]['results'][0], visual)
        self.assertEqual(report['status'], 'ready')

    def test_five_sources_keep_exact_output_pixels_in_each_independent_batch(self):
        service = ReviewService()
        observed = []

        def invoke(messages, **kwargs):
            n = len(observed)
            self.assertIs(kwargs.get('stream'), False)
            self.assertEqual(kwargs.get('config'), {'callbacks': []})
            self.assertEqual([message.type for message in messages], ['system', 'human'])
            content = messages[-1].content
            context = json.loads(content[0]['text'])
            self.assertEqual(context['requirements'], service.report['requirements'])
            self.assertEqual(context['acceptance'], service.acceptance)
            self.assertEqual(context['assignments'], service.batches[n]['assignments'])
            self.assertEqual(context['items'][0]['outputs'], service.identities[:1])
            self.assertNotIn('previous passed claim', str(messages))
            self.assertNotIn('old model claimed passed', str(messages))
            self.assertEqual(service.posted[-1][0], 'observations')
            sizes = []
            for part in content:
                if part['type'] == 'image_url':
                    encoded = part['image_url']['url'].split(',', 1)[1]
                    with Image.open(io.BytesIO(base64.b64decode(encoded))) as picture:
                        sizes.append(picture.width)
                        red, _, blue = picture.getpixel((2, 2))
                        self.assertGreater(red - blue, 145)
            observed.append(sizes)
            return self.response(context['assignments'], 'failed' if n == 1 else 'passed')

        self.assertEqual(self.check(service, invoke)['status'], 'needs_adjustment')
        self.assertEqual(observed, [[22, 23, 24, 25], [22, 26, 27]])

    def test_requirement_coverage_uses_the_full_contract_when_a_pinned_image_is_in_the_next_batch(self):
        service = ReviewService()
        lily = service.identities[5]
        service.report['requirements'][0]['text'] += ' Include a separate lily image from the quoted version.'
        service.acceptance['items'].append({**service.acceptance['items'][0], 'id': 'lily', 'description': 'Separate lily',
                                            'role': 'intermediate'})
        service.acceptance['bindings'].append({'itemId': 'lily', 'nodeId': 'lily', 'output': 'images'})
        service.report['items'].append({'id': 'lily', 'description': 'Separate lily', 'outputs': [lily]})
        service.batches[1]['assignments'].append({'itemId': 'lily', 'checkId': 'species',
                                                 'description': 'Only lilies appear', 'outputAssetIds': [lily['assetId']]})
        coverage_calls = []

        def invoke(messages, **kwargs):
            content = messages[-1].content
            context = json.loads(content[0]['text'])
            if any(row['checkId'] == 'requirement_coverage' for row in context['assignments']):
                coverage_calls.append(context)
                self.assertEqual(context['requirements'], service.report['requirements'])
                self.assertEqual(context['requirements'][0]['contextRefs'], [{'assetId': lily['assetId'], 'version': 1}])
                self.assertEqual(context['acceptance'], service.acceptance)
                self.assertNotIn('lily', [row['id'] for row in context['items']])
                self.assertNotIn(lily, [json.loads(part['text']) for part in content[1::2]])
                instructions = messages[0].content
                self.assertRegex(instructions, r'__goal__/requirement_coverage，?仅[^。]*用户原文[^。]*固定版本素材引用[^。]*完整验收清单')
                self.assertRegex(instructions, r'对本批图像条件[^。]*实际可见像素')
                self.assertRegex(instructions, r'图片在本批中的可见性及实际内容、质量只由所分配的图像条件判断')
            return self.response(context['assignments'])

        self.assertEqual(self.check(service, invoke)['status'], 'ready')
        self.assertEqual(len(coverage_calls), 1)

    def test_missing_unknown_or_duplicate_results_get_at_most_one_repair(self):
        for defect in ('empty', 'unknown', 'duplicate'):
            with self.subTest(defect=defect):
                service = ReviewService()
                service.batches.pop()
                called = []

                def invoke(messages, **kwargs):
                    self.assertEqual(sum(part['type'] == 'image_url' for part in messages[-1].content), 4)
                    called.append(messages)
                    assignments = service.batches[0]['assignments']
                    return self.response({'empty': [], 'unknown': [{**assignments[0], 'checkId': 'wrong'}, assignments[1]],
                                          'duplicate': [assignments[0], assignments[0]]}[defect])

                self.assertEqual(self.check(service, invoke)['status'], 'not_checked')
                self.assertEqual(len(called), 2)
                self.assertEqual([row[0] for row in service.posted], ['sessions', 'observations', 'reviews'])

    def test_unavailable_pinned_image_or_vision_records_no_observation(self):
        for unavailable in ('file', 'model_profile'):
            with self.subTest(unavailable=unavailable):
                service = ReviewService()
                service.batches.pop()
                if unavailable == 'file':
                    service.asset_failure = (404, 'ASSET_NOT_FOUND')
                profile = {'image_inputs': False} if unavailable == 'model_profile' else None
                report = self.check(service, lambda _: self.fail('unavailable pixels must not be sent'), profile=profile)
                self.assertEqual(report['status'], 'not_checked')
                self.assertEqual([row[0] for row in service.posted], ['sessions', 'reviews'])
                self.assertTrue(all(result['findings'] for result in service.session['reviews'][0]['results']))

    def test_storage_failure_is_not_an_unchecked_model_judgment(self):
        service = ReviewService()
        service.asset_failure = (500, 'INTERNAL_ERROR')
        with self.assertRaises(httpx.HTTPStatusError):
            self.check(service, lambda _: self.fail('failed downloads must not reach model'))
        self.assertEqual([row[0] for row in service.posted], ['sessions'])

    def test_changed_user_context_stops_the_old_session(self):
        service = ReviewService()

        def invoke(messages, **kwargs):
            service.stale = True
            return self.response(service.batches[0]['assignments'])

        report = self.check(service, invoke)
        self.assertEqual(report['issues'][0]['code'], 'DELIVERY_REQUIREMENTS_CHANGED')
        self.assertEqual([row[0] for row in service.posted], ['sessions', 'observations'])

    def test_pending_or_unknown_execution_stops_a_same_scope_format_repair(self):
        for status, code in [('waiting_run', 'EXECUTION_PENDING'), ('needs_adjustment', 'EXECUTION_UNKNOWN')]:
            with self.subTest(status=status):
                service = ReviewService()
                calls = []

                def invoke(messages, **kwargs):
                    calls.append(messages)
                    service.pending_execution = (status, code)
                    return AIMessage(content='invalid response')

                report = self.check(service, invoke)
                self.assertEqual(report['session']['id'], service.session['id'])
                self.assertEqual(report['requirementsHash'], service.session['requirementsHash'])
                self.assertEqual(report['scopeHash'], service.session['scopeHash'])
                self.assertEqual(report['status'], status)
                self.assertEqual(len(calls), 1)
                self.assertEqual([row[0] for row in service.posted], ['sessions', 'observations'])

    def test_existing_intent_is_never_resubmitted_after_interruption(self):
        service = ReviewService()
        service.batches.pop()
        service.session['observations'].append({'batchId': 'batch-0', 'images': service.batches[0]['images']})
        report = self.check(service, lambda _: self.fail('observed submission must not be replayed'))
        self.assertEqual(report['status'], 'not_checked')
        self.assertEqual([row[0] for row in service.posted], ['sessions', 'reviews'])

    def test_cancellation_after_submission_prevents_result_write(self):
        service = ReviewService()
        cancelled = False

        def ensure_running():
            if cancelled:
                raise InterruptedError()

        def invoke(messages, **kwargs):
            nonlocal cancelled
            cancelled = True
            return self.response(service.batches[0]['assignments'])

        with self.assertRaises(InterruptedError):
            self.check(service, invoke, ensure_running)
        self.assertEqual([row[0] for row in service.posted], ['sessions', 'observations'])
