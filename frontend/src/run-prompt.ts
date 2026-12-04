import type { NodeRun, Workflow, WorkflowNode } from "./generated/contracts";
import { inputSelectors } from "./node-model.ts";

/** Historical text comes only from the resolved input captured by this run. */
export function imageRunPrompt(run: Pick<NodeRun, "nodeType" | "inputs">): string | undefined {
  if (!["image.generate", "image.edit"].includes(run.nodeType)) return;
  return typeof run.inputs?.prompt === "string" ? run.inputs.prompt : undefined;
}

/** These are current bindings, not provenance for any historical execution. */
export function promptSources(node: WorkflowNode, graph: Workflow) {
  const binding = node.data.inputsValues?.prompt;
  const paths = inputSelectors(binding);
  const seen = new Set<string>();
  return paths.filter(path => {
    const key = JSON.stringify(path);
    if (path.length < 2 || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(([nodeId, ...path]) => {
    const source = graph.nodes.find(item => item.id === nodeId);
    return { nodeId, label: source?.data.label ?? nodeId, path: path.join("."), exists: Boolean(source) };
  });
}
