import type { Workflow, GraphOperation, InputValue } from "./generated/contracts";
import { inputSelectors } from "./node-model.ts";
/** Prepare one revision-checked batch and explain exactly which surviving fields it clears. */
export function planNodeDeletion(graph: Workflow, requestedIds: string[]) {
  const ids = new Set(requestedIds.filter(id => graph.nodes.some(node => node.id === id)));
  const operations: GraphOperation[] = [];
  const affected: Array<{ id: string; label: string; fields: string[] }> = [];
  const ancestors = (nodeId: string, remaining: boolean) => {
    const found = new Set<string>(), pending = [nodeId];
    while (pending.length) {
      const current = pending.pop();
      for (const edge of graph.edges) {
        if (edge.targetNodeID === current && !found.has(edge.sourceNodeID) && (!remaining || (!ids.has(edge.sourceNodeID) && !ids.has(edge.targetNodeID)))) {
          found.add(edge.sourceNodeID);
          pending.push(edge.sourceNodeID);
        }
      }
    }
    return found;
  };
  const templateSources = (value: unknown) => typeof value === "string"
    ? [...value.matchAll(/\{\{\s*([^{}\s.]+)\./g)].map(match => match[1]) : [];
  for (const node of graph.nodes) {
    if (ids.has(node.id)) continue;
    const before = ancestors(node.id, false), after = ancestors(node.id, true);
    const broken = (source: string) => ids.has(source) || (before.has(source) && !after.has(source));
    const data: Record<string, unknown> = {}, fields: string[] = [];
    for (const group of ["inputsValues", "config"] as const) {
      const values = node.data[group] ?? {}, retained = { ...values };
      for (const [key, value] of Object.entries(values)) {
        const sources = group === "config" ? templateSources(value)
          : inputSelectors(value as InputValue).map(([source]) => source);
        if (sources.some(broken)) {
          delete retained[key];
          fields.push(`${group}.${key}`);
        }
      }
      if (Object.keys(retained).length !== Object.keys(values).length) data[group] = retained;
    }
    if (fields.length) {
      affected.push({ id: node.id, label: node.data.label || node.id, fields });
      operations.push({ type: "update_node", id: node.id, data });
    }
  }
  operations.push(...[...ids].map(id => ({ type: "remove_node" as const, id })));
  return { operations, affected };
}
