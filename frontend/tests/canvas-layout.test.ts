import test from "node:test";
import assert from "node:assert/strict";
import {layoutChange, reverseLayout, matchesLayout} from "../src/canvas-layout.ts";
import type {Workflow} from "../src/generated/contracts.ts";

const graph: Workflow = {
  schemaVersion: 2,
  nodes: [
    {id: "visible", type: "image.generate", position: {x: 1, y: 2}, data: {label: "图片"}},
    {id: "hidden", type: "image.edit", position: {x: 1, y: 2}, data: {label: "候选", canvasRole: "candidate"}},
  ],
  edges: [{sourceNodeID: "visible", targetNodeID: "hidden"}],
};

test("layout update and undo include hidden positions and leave semantic edits alone", () => {
  const arranged = structuredClone(graph);
  arranged.nodes[0].position = {x: 80, y: 80};
  arranged.nodes[1].position = {x: 480, y: 80};
  const change = layoutChange(graph, arranged);
  assert.equal(change.positions.length, 2);
  assert.deepEqual(change.positions[1], {id: "hidden", expectedPosition: {x: 1, y: 2}, position: {x: 480, y: 80}});
  const undo = reverseLayout(change);
  arranged.nodes[0].data.label = "改名保留";
  arranged.nodes.reverse();
  assert.equal(matchesLayout(arranged, undo), true);
  assert.deepEqual(reverseLayout(undo), change);
});

test("undo becomes stale if a node moved, disappeared or was added", () => {
  const arranged = structuredClone(graph);
  arranged.nodes[1].position = {x: 480, y: 80};
  const undo = reverseLayout(layoutChange(graph, arranged));
  assert.equal(matchesLayout(arranged, undo), true);
  const moved = structuredClone(arranged);
  moved.nodes[1].position.x += 1;
  assert.equal(matchesLayout(moved, undo), false);
  assert.equal(matchesLayout({...arranged, nodes: arranged.nodes.slice(1)}, undo), false);
  assert.equal(matchesLayout({...arranged, nodes: [...arranged.nodes, {...arranged.nodes[0], id: "new"}]}, undo), false);
});
