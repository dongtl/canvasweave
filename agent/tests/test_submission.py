import copy
import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor

import httpx

from agent.business import BusinessAPI
from agent.executor import Executor


class RevisionServer:
    """Local HTTP boundary implementing the business API's task revision CAS."""
    def __init__(self, synchronize=False, conflict_change=None, conflict_phase="submitted"):
        self.task = {"id":"task", "revision":1, "graph":{"nodes":[{
            "id":"image", "type":"image", "data":{"title":"Title", "caption":"Caption",
                "prompt":"photo", "strategy":"generate", "sourceIds":[]}}], "edges":[]}}
        self.assets = []
        self.lock = threading.Lock()
        self.barrier = threading.Barrier(2) if synchronize else None
        self.submissions = 0
        self.conflicts = 0
        self.conflict_change = conflict_change
        self.conflict_phase = conflict_phase

    def client(self):
        return BusinessAPI("http://local-test", "test-token", httpx.MockTransport(self.handle))

    def handle(self, request):
        if request.method == "GET" and request.url.path == "/internal/tasks/task":
            with self.lock:
                return httpx.Response(200, json={"task":copy.deepcopy(self.task), "assets":copy.deepcopy(self.assets), "runs":[]})
        if request.method != "POST" or request.url.path != "/internal/tasks/task/actions":
            raise AssertionError(f"Unexpected external operation: {request.method} {request.url.path}")
        body = json.loads(request.content)
        claiming = any(op.get("data", {}).get("phase") == "submitted" for op in body["operations"])
        with self.lock:
            if claiming:
                self.submissions += 1
            wait = claiming and self.barrier and self.submissions <= 2
        if wait:
            self.barrier.wait(timeout=5)
        with self.lock:
            if self.conflict_change and any(op.get("data", {}).get("phase") == self.conflict_phase for op in body["operations"]):
                self.conflict_change(self)
                self.conflict_change = None
                self.task["revision"] += 1
            if body["expectedRevision"] != self.task["revision"]:
                self.conflicts += 1
                return httpx.Response(409, json={"error":{"code":"REVISION_CONFLICT"}})
            for op in body["operations"]:
                if op["type"] != "update_node":
                    raise AssertionError("Only node updates are expected")
                node = next(n for n in self.task["graph"]["nodes"] if n["id"] == op["id"])
                node["data"].update(op["data"])
            self.task["revision"] += 1
            return httpx.Response(200, json=copy.deepcopy(self.task))


class UncertainImageModel:
    def __init__(self):
        self.calls = 0
        self.lock = threading.Lock()

    def generate(self, prompt, references):
        with self.lock:
            self.calls += 1
        raise TimeoutError("Simulated unknown paid submission outcome")


class SubmissionTests(unittest.TestCase):
    def test_phase_write_rechecks_operation_owner_after_revision_conflict(self):
        def newer_operation(server):
            server.task["graph"]["nodes"][0]["data"].update({"phase":"submitted", "operationId":"B"})
        server = RevisionServer(conflict_change=newer_operation, conflict_phase="completed")
        server.task["graph"]["nodes"][0]["data"].update({"phase":"background_saved", "operationId":"A"})
        api = server.client()
        try:
            with self.assertRaisesRegex(ValueError, "parameters changed"):
                api.update_node("task", "image", {"phase":"completed"}, {"prompt":"photo", "operationId":"A"})
        finally:
            api.client.close()
        self.assertEqual(server.conflicts, 1)
        self.assertEqual(server.task["graph"]["nodes"][0]["data"]["phase"], "submitted")
        self.assertEqual(server.task["graph"]["nodes"][0]["data"]["operationId"], "B")

    def test_two_clients_claim_same_node_only_one_calls_paid_model(self):
        server = RevisionServer(synchronize=True)
        model = UncertainImageModel()
        def run():
            api = server.client()
            try:
                Executor(api, model).execute_graph("task")
            except (ValueError, TimeoutError) as error:
                return error
            finally:
                api.client.close()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: run(), range(2)))
        self.assertEqual(model.calls, 1)
        self.assertEqual(server.conflicts, 1)
        self.assertEqual(sum(isinstance(error, TimeoutError) for error in results), 1)
        self.assertTrue(any(isinstance(error, ValueError) and "outcome check" in str(error) for error in results))
        self.assertEqual(server.task["graph"]["nodes"][0]["data"]["phase"], "submitted")

    def test_changed_prompt_does_not_bypass_unresolved_prior_submission(self):
        server = RevisionServer()
        server.task["graph"]["nodes"][0]["data"].update({
            "phase":"submitted", "operationId":"earlier", "submissionHash":"different-old-prompt"})
        model = UncertainImageModel()
        api = server.client()
        try:
            with self.assertRaisesRegex(ValueError, "outcome check"):
                Executor(api, model).execute_graph("task")
        finally:
            api.client.close()
        self.assertEqual(model.calls, 0)
        self.assertEqual(server.submissions, 0)

    def test_claim_retry_rechecks_changed_inputs_after_revision_conflict(self):
        def change(server):
            server.task["graph"]["nodes"][0]["data"]["prompt"] = "Human changed prompt"
        server = RevisionServer(conflict_change=change)
        model = UncertainImageModel()
        api = server.client()
        try:
            with self.assertRaisesRegex(ValueError, "parameters changed"):
                Executor(api, model).execute_graph("task")
        finally:
            api.client.close()
        self.assertEqual(model.calls, 0)
        self.assertEqual(server.task["graph"]["nodes"][0]["data"]["prompt"], "Human changed prompt")

    def test_claim_conflict_reuses_background_saved_by_other_operation(self):
        def finish_other_operation(server):
            server.task["graph"]["nodes"][0]["data"].update({
                "phase":"submitted", "operationId":"winner", "submissionHash":"wanted-background"})
            server.assets.append({"id":"saved", "kind":"generated", "nodeId":"image", "version":1,
                "metadata":{"operationId":"winner", "backgroundHash":"wanted-background"}})
        server = RevisionServer(conflict_change=finish_other_operation)
        api = server.client()
        expected_input = copy.deepcopy(server.task["graph"]["nodes"][0]["data"])
        try:
            claimed = api.claim_image_submission("task", "image", "loser", "wanted-background", expected_input)
        finally:
            api.client.close()
        self.assertFalse(claimed)
        self.assertEqual(server.conflicts, 1)
        self.assertEqual(server.submissions, 1)
        self.assertEqual(server.task["graph"]["nodes"][0]["data"]["operationId"], "winner")

    def test_older_background_does_not_resolve_newer_unknown_operation(self):
        server = RevisionServer()
        server.task["graph"]["nodes"][0]["data"].update({
            "phase":"submitted", "operationId":"unknown", "submissionHash":"same-background"})
        server.assets.append({"id":"old", "kind":"generated", "nodeId":"image", "version":1,
            "metadata":{"operationId":"older", "backgroundHash":"same-background"}})
        api = server.client()
        model = UncertainImageModel()
        try:
            with self.assertRaisesRegex(ValueError, "outcome check"):
                Executor(api, model).execute_graph("task")
        finally:
            api.client.close()
        self.assertEqual(model.calls, 0)


if __name__ == "__main__":
    unittest.main()
