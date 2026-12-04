import type {Asset, GraphOperation, Workflow, WorkflowNode} from "./generated/contracts.ts";
import {canvasNodeSize, findNodePosition, layoutSources} from "./generated/canvas-layout.ts";
import type {CanvasMeasurements, CanvasRect} from "./generated/canvas-layout.ts";

export interface CanvasGeometry {
  measurements: CanvasMeasurements;
  viewport?: CanvasRect;
}

export type LayoutChange = Extract<GraphOperation, {type: "set_positions"}>;

export function layoutChange(before: Workflow, after: Workflow): LayoutChange {
  const target = new Map(after.nodes.map(node => [node.id, node.position]));
  return {
    type: "set_positions",
    positions: before.nodes.map(({id, position}) => ({id, expectedPosition: position, position: target.get(id) ?? position})),
  };
}

export function reverseLayout(change: LayoutChange): LayoutChange {
  return {
    type: "set_positions",
    positions: change.positions.map(({id, expectedPosition, position}) => ({id, expectedPosition: position, position: expectedPosition})),
  };
}

export function matchesLayout(graph: Workflow, change: LayoutChange) {
  if (graph.nodes.length !== change.positions.length) return false;
  const expected = new Map(change.positions.map(({id, expectedPosition}) => [id, expectedPosition]));
  return graph.nodes.every(({id, position}) => expected.get(id)?.x === position.x && expected.get(id)?.y === position.y);
}

export function placeNode(graph: Workflow, node: WorkflowNode, geometry?: CanvasGeometry, sourceIds: string[] = []): WorkflowNode {
  return {
    ...node,
    position: findNodePosition(graph, {
      ...geometry, sourceIds: [...layoutSources(node), ...sourceIds], size: canvasNodeSize(node),
    }),
  };
}

export function documentPlacementSources(node: WorkflowNode, assets: Asset[]): string[] {
  const files = node.data.inputsValues?.files;
  if (node.type !== "document.extract" || files?.type !== "constant" || !Array.isArray(files.content)) return [];
  const selected = new Set(files.content.flatMap(file =>
    file && typeof file === "object" && typeof file.assetId === "string" ? [file.assetId] : []));
  return assets.flatMap(asset => selected.has(asset.id) && asset.nodeId ? [asset.nodeId] : []);
}
