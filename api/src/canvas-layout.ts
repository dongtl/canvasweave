import type {InputValue, Workflow, WorkflowNode} from './contracts.js';

export type CanvasPoint = WorkflowNode['position'];
export type CanvasSize = {width: number; height: number};
export type CanvasRect = CanvasPoint & CanvasSize;
export type CanvasMeasurements = ReadonlyMap<string, CanvasSize>;

const origin = {x: 80, y: 80};
const inset = {x: 64, y: 48};
const width = 320;
const height = 360;
const defaultSize = {width, height};
export const CANVAS_IMAGE_PREVIEW_COUNT=4;

function inputImageCount(node: WorkflowNode): number {
  const inputs = node.data.inputsValues ?? {};
  const legacyIds = node.data.config?.assetIds;
  let count = !inputs.files && Array.isArray(legacyIds) ? legacyIds.filter(id => typeof id === 'string').length : 0;
  for (const binding of Object.values(inputs)) {
    if (binding?.type !== 'constant') continue;
    const values = Array.isArray(binding.content) ? binding.content : [binding.content];
    count += values.filter(value => {
      if (!value || typeof value !== 'object' || !('assetId' in value) || typeof value.assetId !== 'string') return false;
      return !('mimeType' in value) || typeof value.mimeType !== 'string' || value.mimeType.startsWith('image/');
    }).length;
  }
  return count;
}

export function canvasNodeSize(node: WorkflowNode): CanvasSize {
  if (node.type === 'input' || node.type === 'source') {
    const count = inputImageCount(node);
    // Two image tiles share each row. Reserve room for the thumbnail,
    // version label, gaps and the surrounding card controls.
    if (count) return {width, height: Math.max(440, 272 + Math.ceil(Math.min(count, CANVAS_IMAGE_PREVIEW_COUNT) / 2) * 144)};
  }
  if(node.type==='document.extract')return {width,height:560};
  const value = node.data.config?.count;
  const count = typeof value === 'number' || typeof value === 'string' ? Number(value) : 1;
  const imageRows = Math.ceil((Number.isFinite(count) ? Math.min(Math.max(count, 1), CANVAS_IMAGE_PREVIEW_COUNT) : 1) / 2);
  return {
    width,
    height: node.type.startsWith('image.') || node.type === 'source' ? 440 + 134 * (imageRows - 1) : height,
  };
}

export function inputSelectors(binding?: InputValue): string[][] {
  if (binding?.type === 'ref' && Array.isArray(binding.content)) return [binding.content];
  if (binding?.type === 'collection' && Array.isArray(binding.content))
    return binding.content.flatMap(member => member?.type === 'ref' && Array.isArray(member.content) ? [member.content] : []);
  if (binding?.type === 'template' && typeof binding.content === 'string')
    return Array.from(binding.content.matchAll(/\{\{\s*([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}\}/g), match => [match[1], ...match[2].split('.')]);
  return [];
}

export function layoutSources(node: WorkflowNode): string[] {
  const sources = new Set<string>();
  for (const value of Object.values(node.data.inputsValues ?? {}))
    for (const [id] of inputSelectors(value)) sources.add(id);
  for (const value of Object.values(node.data.config ?? {}))
    if (typeof value === 'string')
      for (const [id] of inputSelectors({type: 'template', content: value})) sources.add(id);
  // Candidate nodes pin an image slot rather than using a live input binding.
  if (typeof node.data.canvasTarget === 'string') {
    try {
      const slot: unknown = JSON.parse(node.data.canvasTarget);
      if (Array.isArray(slot) && typeof slot[0] === 'string') sources.add(slot[0]);
    } catch { /* A malformed target supplies no layout relationship. */ }
  }
  sources.delete(node.id);
  return [...sources];
}

function sizeOf(node: WorkflowNode, measurements?: CanvasMeasurements): CanvasSize {
  const measured = measurements?.get(node.id);
  return measured && Number.isFinite(measured.width) && measured.width > 0 &&
    Number.isFinite(measured.height) && measured.height > 0 ? measured : canvasNodeSize(node);
}

function packComponents(boxes: CanvasSize[], viewport?: CanvasSize): CanvasPoint[] {
  if (boxes.length < 2) return boxes.map(() => origin);
  const ratio = viewport && viewport.width / viewport.height;
  const aspect = ratio && Number.isFinite(ratio) && ratio > 0 ? ratio : 4 / 3;
  const gap = 96;
  const minWidth = Math.max(...boxes.map(box => box.width));
  const fullWidth = boxes.reduce((sum, box) => sum + box.width + gap, -gap);
  const area = boxes.reduce((sum, box) => sum + (box.width + gap) * (box.height + gap), 0);
  const aim = Math.sqrt(area * aspect);
  const widths = new Set([minWidth, fullWidth, ...[0.75, 0.9, 1, 1.15, 1.35, 1.6, 2].map(factor =>
    Math.min(fullWidth, Math.max(minWidth, aim * factor)))]);

  let best: CanvasPoint[] = [];
  let bestExtent = Infinity;
  for (const width of widths) {
    let x = 0, y = 0, shelfHeight = 0, packedWidth = 0;
    const anchors = boxes.map(box => {
      if (x > 0 && x + box.width > width) {
        x = 0;
        y += shelfHeight + gap;
        shelfHeight = 0;
      }
      const anchor = {x: origin.x + x, y: origin.y + y};
      packedWidth = Math.max(packedWidth, x + box.width);
      shelfHeight = Math.max(shelfHeight, box.height);
      x += box.width + gap;
      return anchor;
    });
    // The larger extent limits the zoom when this whole layout is fitted.
    const extent = Math.max(packedWidth / aspect, y + shelfHeight);
    if (extent < bestExtent) {
      bestExtent = extent;
      best = anchors;
    }
  }
  return best;
}

export function arrangeCanvas(graph: Workflow, measurements?: CanvasMeasurements, viewport?: CanvasSize): Workflow {
  const ordered = [...graph.nodes].sort((a, b) => a.position.y - b.position.y);
  const groups = new Map(ordered.map((node, order) => [node.id, {
    order, size: sizeOf(node, measurements), parents: new Set<string>(), children: new Set<string>(),
  }]));
  const connect = (source: string, target: string) => {
    const from = groups.get(source), to = groups.get(target);
    if (!from || !to || from === to) return;
    from.children.add(target);
    to.parents.add(source);
  };
  for (const edge of graph.edges) connect(edge.sourceNodeID, edge.targetNodeID);
  for (const node of ordered) for (const source of layoutSources(node)) connect(source, node.id);

  const unknown = new Set(groups.keys());
  const components: Array<CanvasSize & {original: CanvasPoint; positions: Map<string, CanvasPoint>}> = [];
  for (const {id, position} of ordered) {
    if (!unknown.delete(id)) continue;
    const component = [id];
    for (const member of component) {
      const {parents, children} = groups.get(member)!;
      for (const relative of [...parents, ...children])
        if (unknown.delete(relative)) component.push(relative);
    }
    const pending = new Set(component);
    const level = new Map<string, number>();
    const columns: string[][] = [];
    while (pending.size) {
      let next = [...pending].find(member => [...groups.get(member)!.parents].every(parent => !pending.has(parent)));
      if (next === undefined) {
        // Follow unresolved parents until a cycle repeats. Breaking that cycle
        // here keeps its acyclic outgoing dependencies in their own columns.
        const seen = new Set<string>();
        next = pending.values().next().value!;
        while (!seen.has(next)) {
          seen.add(next);
          next = [...groups.get(next)!.parents].find(parent => pending.has(parent))!;
        }
      }
      const column = Math.max(0, ...[...groups.get(next)!.parents].map(parent => (level.get(parent) ?? -1) + 1));
      pending.delete(next);
      level.set(next, column);
      (columns[column] ??= []).push(next);
    }
    const positions = new Map<string, CanvasPoint>();
    let x = 0, height = 0;
    for (const column of columns) {
      column.sort((a, b) => groups.get(a)!.order - groups.get(b)!.order);
      let y = 0;
      let columnWidth = 0;
      for (const member of column) {
        const size = groups.get(member)!.size;
        positions.set(member, {x, y});
        y += size.height + inset.y;
        columnWidth = Math.max(columnWidth, size.width);
      }
      x += columnWidth + inset.x;
      height = Math.max(height, y - inset.y);
    }
    components.push({width: x - inset.x, height, original: position, positions});
  }
  // Read existing rows left to right so a second arrangement keeps the same order.
  components.sort((a, b) => a.original.y - b.original.y || a.original.x - b.original.x);
  const anchors = packComponents(components, viewport);
  const positions = new Map<string, CanvasPoint>();
  for (const [index, component] of components.entries()) {
    const anchor = anchors[index];
    for (const [id, {x, y}] of component.positions)
      positions.set(id, {x: anchor.x + x, y: anchor.y + y});
  }
  return {...graph, nodes: graph.nodes.map(node => ({...node, position: positions.get(node.id) ?? node.position}))};
}

interface Placement {
  position?: CanvasPoint;
  sourceIds?: readonly string[];
  viewport?: CanvasRect;
  measurements?: CanvasMeasurements;
  size?: CanvasSize;
}

export function findNodePosition(
  graph: Pick<Workflow, 'nodes'>,
  {position, sourceIds, viewport, measurements, size = defaultSize}: Placement = {},
): CanvasPoint {
  const boxes = graph.nodes.map(node => {
    const fallback = canvasNodeSize(node);
    const measured = sizeOf(node, measurements);
    return {
      id: node.id, ...node.position,
      width: Math.max(fallback.width, measured.width),
      height: Math.max(fallback.height, measured.height),
    };
  });
  const intersects = (point: CanvasPoint, box: CanvasRect) => point.x < box.x + box.width &&
    point.x + size.width > box.x && point.y < box.y + box.height && point.y + size.height > box.y;
  if (position && Number.isFinite(position.x) && Number.isFinite(position.y) && !boxes.some(box => intersects(position, box)))
    return position;

  const sources = new Set(sourceIds);
  const parents = boxes.filter(box => sources.has(box.id));
  const preferred = viewport && viewport.width > 0 && viewport.height > 0 ? {
    x: viewport.x + Math.max(0, (viewport.width - size.width) / 2),
    y: viewport.y + Math.max(0, (viewport.height - size.height) / 2),
  } : position ?? origin;
  const withinCanvas = (coordinate: number, fallback: number) =>
    Number.isFinite(coordinate) && Math.abs(coordinate) < 1e9 ? coordinate : fallback;
  const anchor = parents.length ? {
    x: withinCanvas(Math.max(...parents.map(parent => parent.x + parent.width + inset.x)), origin.x),
    y: withinCanvas(Math.min(...parents.map(parent => parent.y)), origin.y),
  } : {x: withinCanvas(preferred.x, origin.x), y: withinCanvas(preferred.y, origin.y)};

  const xCandidates = new Set([anchor.x]);
  for (const box of boxes) {
    xCandidates.add(box.x + box.width + inset.x);
    xCandidates.add(box.x - size.width - inset.x);
  }

  let best = anchor;
  let nearest = Infinity;
  for (const x of xCandidates) {
    if (parents.length && x < anchor.x) continue;
    const dx = Math.abs(x - anchor.x);
    if (!Number.isFinite(x) || dx >= nearest) continue;
    const blocked = boxes
      .filter(box => x > box.x - size.width - inset.x && x < box.x + box.width + inset.x)
      .map(box => ({start: box.y - size.height - inset.y, end: box.y + box.height + inset.y}))
      .sort((a, b) => a.start - b.start);
    // The only choices at this x are the anchor or either end of the
    // interval that contains it. Merge intersecting intervals as we go.
    let start = -Infinity, end = -Infinity;
    for (const interval of blocked) {
      if (interval.start >= end) {
        if (start < anchor.y && anchor.y < end) break;
        start = interval.start;
      }
      end = Math.max(end, interval.end);
    }
    const y = start < anchor.y && anchor.y < end
      ? (anchor.y - start < end - anchor.y ? start : end)
      : anchor.y;
    const distance = dx + Math.abs(y - anchor.y);
    if (distance < nearest) {
      best = {x, y};
      nearest = distance;
    }
  }
  return best;
}
