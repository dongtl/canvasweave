import type { NodeRun, Run, Workflow } from "./generated/contracts";

function includesNode(run: Run, nodeId: string, graph: Workflow): boolean {
  if (run.targetNodeIds) return run.targetNodeIds.includes(nodeId);
  if (run.operation === "chat") return false;
  if (!run.nodeId || run.scope === "all") return true;
  const selected = new Set([run.nodeId]);
  const visit = (forward: boolean) => {
    const pending = [...selected];
    while (pending.length) {
      const id = pending.pop();
      for (const edge of graph.edges) {
        const source = forward ? edge.sourceNodeID : edge.targetNodeID;
        const target = forward ? edge.targetNodeID : edge.sourceNodeID;
        if (source === id && !selected.has(target)) { selected.add(target); pending.push(target); }
      }
    }
  };
  if (run.scope === "downstream") visit(true);
  visit(false);
  return selected.has(nodeId);
}

export function nodeExecution(nodeId: string, graph: Workflow, records: NodeRun[], runs: Run[]) {
  const history = records.filter(record => record.nodeId === nodeId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const record = history[0];
  const pending = runs.filter(run => ["queued", "running"].includes(run.status) && includesNode(run, nodeId, graph))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const newerRun = pending && (!record || pending.id === record.runId || pending.createdAt >= record.startedAt);
  const historical = Boolean(newerRun && record && record.runId !== pending.id);
  const status: NodeRun["status"] | "queued" | "waiting" | undefined = newerRun && (!record || historical)
    ? pending.status === "queued" ? "queued" : "waiting" : record?.status;
  return { record, status, historical, pending,
    canRun: !pending && !history.some(item => item.status === "unknown" || item.status === "running") };
}
