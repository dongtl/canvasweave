import { t as tr, getLocale, localizedRecord } from './i18n';
import { useLocale } from './i18n-react';
import {nodeGalleryImages, GALLERY_PREVIEW_COUNT} from './image-gallery';
import {ImageThumbnail} from './ImageThumbnail';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import {
  EditorRenderer,
  FreeLayoutEditorProvider,
  WorkflowNodeRenderer,
  Field,
  useNodeRender,
  ValidateTrigger,
  ShortcutsRegistry,
  WorkflowCommands,
  type FormMeta,
  usePlaygroundTools,
  type FreeLayoutPluginContext,
  type FreeLayoutProps,
  type WorkflowNodeEntity,
} from "@flowgram.ai/free-layout-editor";
import { createFreeLinesPlugin } from "@flowgram.ai/free-lines-plugin";
import type {
  Workflow,
  CanvasImageView,
  Asset,
  WorkflowNode,
  NodeDefinition,
  NodeRun,
  InputValue,
  Run,
} from "./generated/contracts";
import {
  ZoomIn,
  ZoomOut,
  Scan,
  Plus,
  Image as ImageIcon,
  FileText,
  Settings2,
  GitBranch,
  Brain,
  LogOut,
  Play,
  Trash2,
  Maximize2,
  Download,
} from "lucide-react";
import "@flowgram.ai/free-layout-editor/index.css";
import { toFlow, fromFlow, isSourceLine, type CanvasRelationship } from "./graph";
import { displayedImageTarget,originLabels } from "./canvas-actions";
import { fileUrl } from "./api";
import { outputEffects, syncVariableLabel } from "./vendor/flowgram-effects";
import { BoundInput, ConfigInput } from "./NodeFields";
import {
  normalizeSchema,
  upstreamOutputs,
  fieldLabels,
  outputAssetIds,
  outputSummary,
} from "./node-model";
import { runLabels } from "./NodeRuns";
import type { CanvasFocus } from "./conversation";
import { nodeExecution } from "./node-execution";
import { friendlyRunError } from "./run-notice";
import { nodeValidationErrors, promptAdvice } from "./node-validation";
import { createEditorOwner } from "./editor-owner";
import type { CanvasGeometry } from "./canvas-layout";

export const nodeLabels: Record<string, string> = localizedRecord({
  source: "原始资料",
  plan: "内容策划",
  image: "图片生成",
  compose: "排版与合图",
  review: "检查与返修",
  export: "导出",
});
interface Props {
  taskId: string;
  visible: boolean;
  graph: Workflow;
  relationships?: CanvasRelationship[];
  onShowRun?(id:string):void;
  geometryRef: MutableRefObject<(() => CanvasGeometry) | null>;
  fitRevision: number;
  arranging: boolean;
  assets: Asset[];
  definitions: NodeDefinition[];
  nodeRuns: NodeRun[];
  runs: Run[];
  onRun(node: WorkflowNode): void;
  focus: CanvasFocus | null;
  onChange(graph: Workflow): void;
  onEdit(node: WorkflowNode): void;
  onCite(node: WorkflowNode, target?:{assetId:string;contentId?:string}): void;
  onView(asset: Asset, contentId?:string): void;
  onDownload(asset:Asset):void;
  downloading:boolean;
  onBrowseImages?(node:WorkflowNode, initialAssetId?:string):void;
  images: CanvasImageView[];
  imageIds: string[];
  pickImage(id:string,multiple:boolean):void;
  clearImages():void;
  onAdd(): void;
  onAddAfter(node:WorkflowNode): void;
  onUpload(): void;
  onDescribe(): void;
  onDelete(nodeIds: string[]): void;
  deleting: boolean;
}
const Business = createContext<Props | null>(null);

function NodeForm() {
  useLocale();
  const [expanded,setExpanded]=useState(false);
  const business = useContext(Business)!;
  const { node } = useNodeRender();
  const value = business.graph.nodes.find((item) => item.id === node.id);
  const definition = business.definitions.find(
    (item) =>
      item.type === node.flowNodeType &&
      item.version === (value?.definitionVersion ?? 1)
  );
  if (!value) return null;
  const variables = upstreamOutputs(
    business.graph,
    node.id,
    business.definitions
  );
  const validation = definition ? nodeValidationErrors(value, definition, "save") : [];
  const advice = promptAdvice(value, business.graph, definition);
  return (
    <div
      className="canvas-node-form"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <details onToggle={event=>setExpanded(event.currentTarget.open)}>
      <summary>{tr("快速编辑")}</summary>
      {expanded&&<>
      <Field<string> name="label">
        {({ field }) => (
          <input
            aria-label={tr("节点名称")}
            value={field.value ?? ""}
            onChange={(event) => field.onChange(event.target.value)}
          />
        )}
      </Field>
      {definition && (
        <div>
          {advice && <p className="node-warning">{advice}</p>}
          {Object.entries(
            normalizeSchema(definition.inputSchema).properties ?? {}
          ).map(([key, schema]) => {
            const binding =
              schema.extra?.binding ??
              (key in (definition.defaults.config ?? {})
                ? "config"
                : "inputsValues");
            return (
              <Field<unknown> key={key} name={`${binding}.${key}`}>
                {({ field, fieldState }) => (
                  <label className="schema-field">
                    <span>{schema.title ?? fieldLabels[key] ?? key}</span>
                    {binding === "inputsValues" ? (
                      <BoundInput
                        schema={schema}
                        value={field.value as InputValue | undefined}
                        onChange={field.onChange}
                        variables={variables}
                        assets={business.assets}
                      />
                    ) : (
                      <ConfigInput
                        name={key}
                        definition={definition}
                        schema={schema}
                        value={field.value ?? definition.defaults.config?.[key]}
                        onChange={field.onChange}
                        assets={business.assets}
                      />
                    )}
                    <span className="error">
                      {fieldState.errors
                        ?.map((error) => typeof error.message === "string" ? tr(error.message) : error.message)
                        .join("；")}
                    </span>
                    {validation.filter(error => error.field === key && error.group === binding).map(error => <span className="error" role="alert" key={error.field}>{error.message}</span>)}
                  </label>
                )}
              </Field>
            );
          })}
          <small>
             {tr("输出：")} {Object.keys(
              normalizeSchema(definition.outputSchema).properties ?? {}
            )
              .map((key) => fieldLabels[key] ?? key)
              .join(getLocale()==="en"?", ":"、") || tr("无")}
          </small>
          <button type="button" onClick={() => business.onEdit(value)}>{tr("选择其他节点输出与分支")}</button>
        </div>
      )}
      </>}
      </details>
    </div>
  );
}

function CanvasTools({ onDelete, selectedCount, deleting }: { onDelete(): void; selectedCount: number; deleting: boolean }) {
  useLocale();
  const tools = usePlaygroundTools();
  return (
    <div className="canvas-tools">
      <button onClick={() => tools.zoomout()} aria-label={tr("缩小")}>
        <ZoomOut size={16} />
      </button>
      <button onClick={() => tools.zoomin()} aria-label={tr("放大")}>
        <ZoomIn size={16} />
      </button>
      <button onClick={() => tools.fitView()}>
        <Scan size={15} />
         {tr("查看全图")} </button>
      <button disabled={!selectedCount || deleting} onMouseDown={event => event.preventDefault()} onClick={onDelete} aria-label={tr("删除所选节点")} title={tr("删除所选节点（Delete / Backspace）")}>
        <Trash2 size={15} />{tr("删除所选")}{selectedCount ? ` (${selectedCount})` : ""}
      </button>
    </div>
  );
}

function NodeCard({ node }: { node: WorkflowNodeEntity }) {
  useLocale();
  const business = useContext(Business)!;
  const render = useNodeRender();
  const value = business.graph.nodes.find((n) => n.id === node.id);
  if (!value)
    return (
      <WorkflowNodeRenderer node={node}>
        <div className="flow-node">{tr("正在同步节点…")}</div>
      </WorkflowNodeRenderer>
    );
  const focusedAsset =
    business.focus?.nodeId === node.id
      ? business.assets.find((a) => a.id === business.focus?.assetId)
      : undefined;
  const asset =
    focusedAsset ?? business.assets.find((a) => a.id === value.data.assetId);
  const isImage = asset?.mimeType.startsWith("image/");
  const definition = business.definitions.find(
    (d) => d.type === value.type && d.version === (value.definitionVersion ?? 1)
  );
  const execution = nodeExecution(node.id, business.graph, business.nodeRuns, business.runs);
  const lastRun = execution.record;
  const outputIds = outputAssetIds(lastRun?.outputs,{preserveDuplicates:true});
  const gallery = nodeGalleryImages(node.id,business.assets,business.images,outputIds);
  const outputImages = gallery.map(item=>item.asset);
  const slots = gallery.flatMap(item=>item.view?[item.view]:[]);
  const target=displayedImageTarget(focusedAsset && value.data.canvasTarget
    ? business.images.filter(image=>image.id===value.data.canvasTarget)
    : slots,focusedAsset?.id);
  const displayed=target && business.assets.find(a=>a.id===target.assetId && a.mimeType.startsWith("image/"));
  const summary = outputSummary(lastRun?.outputs);
  const Icon =
    value.type === "condition"
      ? GitBranch
      : value.type === "llm"
      ? Brain
      : value.type === "output"
      ? LogOut
      : value.type.startsWith("image")
      ? ImageIcon
      : FileText;
  const stop = (action: () => void) => (event: React.MouseEvent) => {
    event.stopPropagation();
    action();
  };
  return (
    <WorkflowNodeRenderer
      node={node}
      className="business-node"
      style={{ width: 316 }}
    >
      <article
        className={`flow-node ${
          business.focus?.nodeId === node.id || business.focus?.nodeIds?.includes(node.id) ? "referenced" : ""
        }`}
        data-node-id={node.id}
      >
        <header>
          <span className="node-icon">
            <Icon size={15} />
          </span>
          <strong>{value.data.label}</strong>
          <span className="subtle">
            {asset?.version
              ? `V${asset.version}`
              : definition?.label ?? nodeLabels[value.type] ?? value.type}
          </span>
        </header>
        {slots.length && !focusedAsset ? (
          <div className="node-content-images">
            {slots.slice(0,GALLERY_PREVIEW_COUNT).map(slot => {
              const current = business.assets.find(a=>a.id===slot.current.assetId);
              return <div className="image-tile" key={slot.id}><button className="image-slot" data-content-id={slot.id} aria-pressed={business.imageIds.includes(slot.id)}
                aria-label={tr("选择图片：{name} · 第 {index} 张 · V{version}",{name:slot.label,index:slot.index+1,version:slot.current.version})}
                onMouseDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();business.pickImage(slot.id,e.shiftKey||e.metaKey||e.ctrlKey);}}>
                <ImageThumbnail key={slot.current.id} asset={current??gallery.find(i=>i.view?.id===slot.id)!.asset} alt={current?.filename??slot.label} unavailable={!current}/>
                <span><strong>V{slot.current.version}</strong>  {tr("当前使用 ·")} {tr(originLabels[slot.current.origin])}{slot.candidateCount>0?tr(" · {count} 个候选",{count:slot.candidateCount}):""}</span>
              </button>{current&&<button className="enlarge-slot" aria-label={tr("放大查看{name}",{name:current.filename})} title={tr("放大查看当前文件")}
                onMouseDown={e=>e.stopPropagation()} onClick={stop(()=>business.onView(current,slot.id))}><Maximize2 size={13}/></button>}{current&&<button className="download-slot" data-download="canvas-image" disabled={business.downloading} aria-label={tr('下载图片：{name}',{name:current.filename})} title={tr('下载当前图片')} onMouseDown={e=>e.stopPropagation()} onClick={stop(()=>business.onDownload(current))}><Download size={13}/></button>}</div>;
            })}
          </div>
        ) : outputImages.length && !focusedAsset ? (
          <div className="node-output-images">
            {outputImages.slice(0,GALLERY_PREVIEW_COUNT).map((image,index) => (
              <button
                key={`${image.id}:${index}`}
                onClick={stop(() => business.onView(image))}
                aria-label={tr("放大查看{name}",{name:image.filename})}
              >
                <ImageThumbnail asset={image}/>
              </button>
            ))}
          </div>
        ) : isImage && asset ? (
          <button
            className="node-image"
            onClick={stop(() => business.onView(asset,target?.contentId))}
            aria-label={tr("放大查看{name}",{name:value.data.label})}
          >
            <img src={fileUrl(asset)} alt={value.data.label} loading="lazy" />
          </button>
        ) : (
          <div className="node-summary">
            <p>
              {String(
                summary ||
                  value.data.title ||
                  value.data.filename ||
                  value.data.label
              )}
            </p>
            <span>
              {String(
                value.data.extractionStatus ??
                  value.data.caption ??
                  value.data.prompt ??
                  definition?.description ??
                  tr("选择节点可调整参数")
              )}
            </span>
          </div>
        )}
        {gallery.length>1&&business.onBrowseImages&&<div className="node-gallery-summary">
          <span>{tr("共 {count} 张图片",{count:gallery.length})}{gallery.length>GALLERY_PREVIEW_COUNT?tr(" · 预览前 {count} 张",{count:GALLERY_PREVIEW_COUNT}):""}</span>
          <button onMouseDown={e=>e.stopPropagation()} onClick={stop(()=>business.onBrowseImages?.(value,focusedAsset?.id))}>{tr("查看全部图片")}</button>
        </div>}
        {displayed&&<button className="node-edit-image" onClick={stop(()=>business.onView(displayed,target?.contentId))}><Settings2 size={14}/>{tr("修改图片")}</button>}
        {!displayed && !slots.length && outputImages.length === 1 && <button className="node-edit-image" onClick={stop(() => business.onView(outputImages[0]))}>
          <Settings2 size={14} />{tr("修改图片")} </button>}
        {business.images.some(image=>image.pendingNodeIds.includes(node.id))&&<p className="node-warning">{tr("待更新 · 已保存的结果仍可查看")}</p>}
        {!execution.status && definition && !slots.length && <p className="node-unstarted">{tr("尚未开始")}</p>}
        {render.form?.render()}
        {value.data.needsRebind === true && (
          <p className="node-warning">{tr("请检查输入并重新绑定当前任务素材")}</p>
        )}
        {execution.status && (
          <button
            className={`node-run-summary ${execution.status}`}
            onClick={stop(() => business.onEdit(value))}
            aria-label={tr("查看节点运行：{name}",{name:value.data.label})}
          >
            {execution.status === "queued" ? tr("已排队") : execution.status === "waiting" ? tr("等待执行") : runLabels[execution.status]}
            {lastRun?.stale ? tr(" · 旧结果（输入已变更）") : ""}
            {execution.historical ? lastRun?.status === "failed" ? tr(" · 上次失败可查看") : tr(" · 上次执行记录可查看") : lastRun?.error ? ` · ${friendlyRunError(lastRun.error, lastRun.status)}` : tr(" · 查看输入 / 输出")}
          </button>
        )}
        {definition?.ports?.length ? (
          <div className="branch-ports">
            {definition.ports.map((port) => (
              <div key={port.id}>
                {port.label === "true"
                  ? tr("是")
                  : port.label === "false"
                  ? tr("否")
                  : port.label}
                <span
                  className="branch-port"
                  data-port-id={port.id}
                  data-port-type="output"
                />
              </div>
            ))}
          </div>
        ) : null}
        <footer>
          {business.graph.schemaVersion===2&&<button className="node-add-after" disabled={business.deleting} onClick={stop(()=>business.onAddAfter(value))} aria-label={tr("在{name}后添加一步",{name:value.data.label})}><Plus size={13}/>{tr("在后面添加一步")}</button>}
          <button onClick={stop(() => business.onCite(value,focusedAsset && isImage ? target : undefined))}>
             {tr("引用到对话")} </button>
          <button onClick={stop(() => business.onEdit(value))}>
            <Settings2 size={13} />
             {tr("设置")} </button>
          <button disabled={business.deleting || !execution.canRun} onClick={stop(() => business.onRun(value))} aria-label={lastRun?.status === "failed" ? tr("重新运行节点：{name}",{name:value.data.label}) : tr("运行节点：{name}",{name:value.data.label})} title={!execution.canRun ? execution.pending ? tr("该节点已有排队或运行中的任务") : tr("已有结果尚未确认，请先核实") : tr("仅运行此节点，复用有效上游结果")}>
            <Play size={12} />
            {lastRun?.status === "failed" ? tr("重跑此节点") : tr("运行")}
          </button>
          <button disabled={business.deleting} onClick={stop(() => business.onDelete([value.id]))} aria-label={tr("删除节点：{name}",{name:value.data.label})} title={tr("删除节点")}>
            <Trash2 size={13} />{tr("删除")} </button>
        </footer>
      </article>
    </WorkflowNodeRenderer>
  );
}

export function FlowCanvas(props: Props) {
  useLocale();
  const context = useRef(createEditorOwner<FreeLayoutPluginContext>()).current;
  const editor = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const loading = useRef(false);
  const initiallyFit = useRef(false);
  const lastGraph = useRef(JSON.stringify(props.graph));
  const lastRelationships = useRef(JSON.stringify(props.relationships ?? []));
  const lastFocus = useRef<number | null>(null);
  const fittedRevision = useRef(props.fitRevision);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  function reveal(ctx: FreeLayoutPluginContext) {
    if (context.current !== ctx || ctx.document.disposed || !latest.current.visible) return;
    const { width, height } = ctx.playground.node.getBoundingClientRect();
    if (!width || !height) return;
    // A hidden project section has no viewport. Refresh its measurements before
    // consuming a focus request, rather than centering against the old size.
    ctx.playground.resize(undefined, false);
    if (latest.current.graph.nodes.length && (!initiallyFit.current || fittedRevision.current !== latest.current.fitRevision)) {
      ctx.tools.fitView(false);
      initiallyFit.current = true;
      fittedRevision.current = latest.current.fitRevision;
    }
    const focus = latest.current.focus;
    if (!focus || focus.serial === lastFocus.current) return;
    const node = ctx.document.getNode(focus.nodeId);
    if (!node) return;
    lastFocus.current = focus.serial;
    void ctx.playground.scrollToView({
      entities: [node], zoom: 1, scrollToCenter: true, easing: true,
    });
  }
  const selectedNodeIds = (ctx: FreeLayoutPluginContext) => ctx.selection.selection
    .filter(entity => latest.current.graph.nodes.some(node => node.id === entity.id)).map(entity => entity.id);
  function syncSourceLines(ctx: FreeLayoutPluginContext) {
    const lines = toFlow(latest.current.graph, latest.current.relationships).edges.filter(isSourceLine);
    const ids = new Set(lines.map(line => line.id));
    for (const line of ctx.document.linesManager.getAllLines()) if (isSourceLine(line) && !ids.has(line.id)) line.dispose();
    for (const line of lines) {
      if (!ctx.document.getNode(line.sourceNodeID) || !ctx.document.getNode(line.targetNodeID)) continue;
      // FlowGram ignores edge JSON ids. Explicit keys keep source and execution
      // lines distinct even when they connect the same two default ports.
      ctx.document.linesManager.createLine({key:line.id, from:line.sourceNodeID, to:line.targetNodeID, data:line.data});
    }
  }
  const registryKey = JSON.stringify([
    ...new Set([
      ...props.definitions.map((d) => d.type),
      ...props.graph.nodes.map((n) => n.type),
    ]),
  ]);
  // A locale change replaces presentation metadata without replacing the editor.
  // Keep defaults and all functional schema/port changes in the registry identity.
  const schemaBehavior=(schema:Record<string,unknown>)=>JSON.stringify(schema,(key,value)=>["title","description"].includes(key)&&typeof value==="string"?undefined:value);
  const definitionBehavior = JSON.stringify(props.definitions.map(({label:_,description:__,inputSchema,outputSchema,ports,...definition})=>({
    ...definition,inputSchema:schemaBehavior(inputSchema),outputSchema:schemaBehavior(outputSchema),ports:ports?.map(port=>port.id),
  })));
  const options = useMemo<FreeLayoutProps>(
    () => ({
      background: true,
      initialData: toFlow(props.graph),
      readonly: false,
      nodeRegistries: [
        ...new Set([
          ...props.definitions.map((d) => d.type),
          ...props.graph.nodes.map((n) => n.type),
        ]),
      ].map((type) => {
        const definition = props.definitions.find((d) => d.type === type);
        const formMeta: FormMeta = {
          render: () => <NodeForm />,
          validateTrigger: ValidateTrigger.onChange,
          validate: {
            label: ({ value }) =>
              String(value ?? "").trim() ? undefined : tr("节点名称不能为空"),
          },
          effect: {
            label: [
              ...(definition ? outputEffects(definition.outputSchema) : []),
              ...syncVariableLabel,
            ],
          },
        };
        return {
          type,
          meta: {
            size: { width: 290, height: 250 },
            defaultExpanded: true,
            ...(definition?.ports?.length
              ? {
                  useDynamicPort: true,
                  defaultPorts: [{ type: "input" as const }],
                }
              : {}),
          },
          formMeta,
        };
      }),
      nodeEngine: { enable: true },
      variableEngine: { enable: true },
      history: { enable: true },
      scroll: { enableScrollLimit: false },
      materials: { renderDefaultNode: NodeCard },
      plugins: () => [createFreeLinesPlugin({
        customLineProps: (line, props) => ({ ...props, color: isSourceLine(line) ? '#7c8b9f' : '#365cf5' }),
      })],
      setLineClassName: (_ctx, line) => isSourceLine(line) ? 'canvas-source-line' : undefined,
      canDeleteLine: (_ctx, line) => !isSourceLine(line),
      canResetLine: (_ctx, line) => !isSourceLine(line),
      canAddLine: (_ctx, from, to) => {
        // Material sources do not participate in scheduling/cycle checks.
        const pending = [to.node.id], visited = new Set<string>();
        while (pending.length) {
          const id = pending.pop()!;
          if (id === from.node.id) return false;
          if (visited.has(id)) continue;
          visited.add(id);
          for (const edge of latest.current.graph.edges) if (edge.sourceNodeID === id) pending.push(edge.targetNodeID);
        }
        return true;
      },
      onInit: (ctx) => {
        initiallyFit.current = false;
        lastFocus.current = null;
        context.activate(ctx, ctx.selection.onSelectionChanged(() => {
          if (context.current === ctx) setSelectedIds(selectedNodeIds(ctx));
        }));
        const registry = ctx.get(ShortcutsRegistry);
        const defaultDelete = registry.shortcutsHandlers.find(handler => handler.commandId === WorkflowCommands.DELETE_NODES);
        registry.removeHandler(WorkflowCommands.DELETE_NODES);
        registry.addHandlers({
          commandId: WorkflowCommands.DELETE_NODES,
          shortcuts: ["backspace", "delete"],
          // FlowGram dispatches only when its playground owns focus; text inputs
          // and contenteditable elements keep their normal editing shortcuts.
          isEnabled: (event: KeyboardEvent) => !event.isComposing && !event.repeat && !latest.current.deleting && ctx.selection.selection.length > 0,
          execute: (event: KeyboardEvent) => {
            const ids = selectedNodeIds(ctx);
            if (ids.length) latest.current.onDelete(ids);
            else defaultDelete?.execute(event);
          },
        });
      },
      // All node deletion goes through API revision checks and dependency cleanup.
      canDeleteNode: () => false,
      onAllLayersRendered: (ctx) => {
        syncSourceLines(ctx);
        reveal(ctx);
      },
      onContentChange: (ctx) => {
        if (context.current !== ctx || loading.current || ctx.document.disposed || lastGraph.current !== JSON.stringify(latest.current.graph)) return;
        const next = fromFlow(ctx.document.toJSON(), latest.current.graph);
        if (JSON.stringify(next) !== lastGraph.current) {
          lastGraph.current = JSON.stringify(next);
          latest.current.onChange(next);
        }
      },
      onDispose: (ctx) => {
        // A catalogue change mounts the next provider before the old provider
        // finishes disposal. Its callbacks must not clear the new editor.
        context.dispose(ctx);
      },
    }),
    [props.taskId, registryKey, definitionBehavior]
  );

  useEffect(() => {
    const ctx = context.current;
    const json = JSON.stringify(props.graph);
    const relationships = JSON.stringify(props.relationships ?? []);
    if (!ctx || ctx.document.disposed || json === lastGraph.current && relationships === lastRelationships.current) return;
    loading.current = true;
    try {
      // document.fromJSON only merges; operation.fromJSON also removes nodes
      // and edges absent from the latest API graph.
      ctx.operation.fromJSON(toFlow(props.graph));
      syncSourceLines(ctx);
      lastGraph.current = json;
      lastRelationships.current = relationships;
      setSelectedIds(selectedNodeIds(ctx));
    } finally {
      queueMicrotask(() => {
        loading.current = false;
      });
    }
  }, [props.graph, props.relationships]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (context.current) reveal(context.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [props.focus, props.graph, props.visible, props.fitRevision]);

  useEffect(() => {
    const element = editor.current;
    if (!element) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { if (context.current) reveal(context.current); });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [context]);

  useEffect(() => {
    const geometry = () => {
      const measurements = new Map<string, {width: number; height: number}>();
      const ctx = context.current;
      const element = editor.current;
      if (!ctx || ctx.document.disposed || !element?.offsetWidth || !element.offsetHeight) return {measurements};
      for (const card of element.querySelectorAll<HTMLElement>(".flow-node[data-node-id]")) {
        if (card.dataset.nodeId && card.offsetWidth && card.offsetHeight)
          measurements.set(card.dataset.nodeId, {width: card.offsetWidth, height: card.offsetHeight});
      }
      return {measurements, viewport: ctx.playground.config.getViewport()};
    };
    props.geometryRef.current = geometry;
    return () => { if (props.geometryRef.current === geometry) props.geometryRef.current = null; };
  }, [context, props.geometryRef]);

  return (
    <Business.Provider value={props}>
      <div ref={editor} className="canvas-editor" data-testid="flowgram-canvas" data-arranging={props.arranging} onClick={e=>{const target=e.target as Element;if(!target.closest(".business-node,.flow-node,button,input,textarea,select,[data-node-id]"))props.clearImages();}}>
        <FreeLayoutEditorProvider key={registryKey} {...options}>
          <EditorRenderer className="flowgram-renderer" />
          <CanvasTools onDelete={() => props.onDelete(selectedIds)} selectedCount={selectedIds.length} deleting={props.deleting || props.arranging} />
        </FreeLayoutEditorProvider>
        {!props.graph.nodes.length && (
          <div className="canvas-empty">
            <FileText size={28} />
            <strong>{tr("想用什么素材，做出什么作品？")}</strong>
            <span>{tr("可以先上传图片或文档，也可以直接告诉助手你的目标。")}</span>
            <div className="canvas-start-actions">
              <button type="button" disabled={props.deleting} onClick={props.onUpload}>{tr("上传素材")}</button>
              <button type="button" onClick={props.onDescribe}>{tr("描述目标")}</button>
              <button type="button" disabled={props.deleting} onClick={props.onAdd}><Plus size={15}/>{tr("添加操作")}</button>
            </div>
          </div>
        )}
      </div>
    </Business.Provider>
  );
}
