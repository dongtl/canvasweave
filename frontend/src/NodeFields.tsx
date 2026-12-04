import { t as tr, getLocale } from './i18n';
import { useLocale } from './i18n-react';
import { useEffect, useState } from "react";
import type {
  Asset,
  CollectionValue,
  InputValue,
  NodeDefinition,
  Workflow,
  WorkflowNode,
} from "./generated/contracts";
import {
  fieldLabels,
  inputSelectors,
  normalizeSchema,
  upstreamOutputs,
  type Schema,
  type VariableOption,
} from "./node-model";
import { beginCollection, bindingBranch, bindingOutputs, editCollectionMember, type SourcePortSelection, type SourcePorts } from "./node-bindings";
import { imageConstraints, nodeValidationErrors, promptAdvice } from "./node-validation";

function JsonInput({
  value,
  onChange,
  placeholder,
}: {
  value: unknown;
  onChange(value: unknown): void;
  placeholder?: string;
}) {
  useLocale();
  const serialized = value === undefined && placeholder ? "" : JSON.stringify(value ?? null, null, 2);
  const [text, setText] = useState(serialized);
  const [error, setError] = useState("");
  useEffect(() => {
    if (error || text === serialized) return;
    try {
      if (JSON.stringify(JSON.parse(text)) === JSON.stringify(value ?? null))
        return;
    } catch { /* A newly added member may still be empty. */ }
    setText(serialized);
  }, [serialized]);
  return (
    <>
      <textarea
        aria-label={tr("JSON 值")}
        aria-invalid={Boolean(error)}
        placeholder={placeholder}
        value={text}
        rows={3}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          try {
            onChange(JSON.parse(next));
            setError("");
            event.target.setCustomValidity("");
          } catch {
            setError(tr("请输入有效的 JSON；修正前不会保存。"));
            event.target.setCustomValidity(tr("请输入有效的 JSON"));
          }
        }}
      />
      {error && (
        <span role="alert" className="error">
          {tr(error)}
        </span>
      )}
    </>
  );
}
export function LiteralInput({
  schema,
  value,
  onChange,
  assets = [],
}: {
  schema: Schema;
  value: unknown;
  onChange(value: unknown): void;
  assets?: Asset[];
}) {
  useLocale();
  const assetObject =
    schema.type === "object" && Boolean(schema.properties?.assetId);
  const assetArray =
    schema.type === "array" && Boolean(schema.items?.properties?.assetId);
  if (assetObject || assetArray) {
    const selected =
      assetArray
        ? Array.isArray(value) ? value.map((item) => String(item?.assetId ?? "")) : []
        : value && typeof value === "object" && "assetId" in value
        ? String(value.assetId)
        : "";
    return (
      <>
        <select
          multiple={assetArray}
          aria-label={assetArray ? tr("选择素材列表") : tr("选择素材")}
          value={selected}
          onChange={(event) => {
            const refs = Array.from(event.target.selectedOptions, (option) => ({
              assetId: option.value,
              ...(assets.find((a) => a.id === option.value)?.version
                ? {
                    version: assets.find((a) => a.id === option.value)!.version,
                  }
                : {}),
            }));
            onChange(assetArray ? refs : refs[0]);
          }}
        >
          {!assetArray && (
            <option value="" disabled>
               {tr("选择当前任务素材")} </option>
          )}
          {assets.map((asset) => (
            <option key={asset.id} value={asset.id}>
              {asset.filename}
              {asset.version ? ` · V${asset.version}` : ""}
            </option>
          ))}
        </select>
        {!assets.length && <small>{tr("先上传素材，或使用上游变量。")}</small>}
        {assetArray && typeof schema.maxItems === "number" && <small>{tr("最多选择 {count} 项素材。",{count:schema.maxItems})}</small>}
      </>
    );
  }
  if (schema.enum)
    return (
      <select
        value={JSON.stringify(value)}
        onChange={(e) =>
          onChange(e.target.value ? JSON.parse(e.target.value) : undefined)
        }
      >
        <option value="">{tr("请选择")}</option>
        {schema.enum.map((item) => (
          <option key={JSON.stringify(item)} value={JSON.stringify(item)}>
            {String(item)}
          </option>
        ))}
      </select>
    );
  if (schema.type === "boolean")
    return (
      <select
        value={value === undefined ? "" : String(value)}
        onChange={(e) => onChange(e.target.value === "true")}
      >
        <option value="" disabled>
           {tr("请选择")} </option>
        <option value="true">{tr("是")}</option>
        <option value="false">{tr("否")}</option>
      </select>
    );
  if (schema.type === "number" || schema.type === "integer")
    return (
      <input
        type="number"
        value={typeof value === "number" ? value : ""}
        min={schema.minimum}
        max={schema.maximum}
        step={schema.type === "integer" ? 1 : "any"}
        onChange={(e) =>
          onChange(e.target.value === "" ? undefined : Number(e.target.value))
        }
      />
    );
  if (schema.type === "array" || schema.type === "object")
    return <JsonInput value={value} onChange={onChange} />;
  return (
    <textarea
      rows={schema.extra?.formComponent === "prompt-editor" ? 4 : 2}
      value={typeof value === "string" ? value : ""}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
/** Configuration controls shared by inline cards and the node settings dialog. */
export function ModelProfileNote({definition}:{definition:NodeDefinition}){
  useLocale();
  const value=definition.capabilities?.selectedModel;
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const model=value as Record<string,unknown>;
  return <small className="model-profile-note">{tr('本次使用模型')}：{typeof model.label==='string'?model.label:''} {typeof model.model==='string'?model.model:''}{model.available===false?' · '+tr('此用途未配置可用模型，请先检查模型设置。'):''}</small>;
}
export function ConfigInput({ name, definition, schema, value, onChange, assets = [] }: {
  name: string;
  definition: NodeDefinition;
  schema: Schema;
  value: unknown;
  onChange(value: unknown): void;
  assets?: Asset[];
}) {
  useLocale();
  const constraints = imageConstraints(definition);
  if (name === "size" && ["image.generate", "image.edit"].includes(definition.type)) {
    const selected = typeof value === "string" ? value : "";
    const preset = constraints?.supportedSizes.includes(selected);
    return <>
      <ModelProfileNote definition={definition}/>
      {constraints?.verified===false&&<small>{tr('这些预设由管理员声明，实际支持情况请测试确认。')}</small>}
      {constraints && <select aria-label={tr("图像尺寸预设")} value={preset ? selected : "__custom"} onChange={event => onChange(event.target.value === "__custom" ? "" : event.target.value)}>
        {constraints.supportedSizes.map(size => <option key={size} value={size}>{size}</option>)}
        {constraints.allowCustomSize ? <option value="__custom">{tr("自定义宽高")}</option> : !preset && <option value="__custom" disabled>{tr("请选择支持的尺寸")}</option>}
      </select>}
      {(!constraints || (!preset && constraints.allowCustomSize)) && <input
        aria-label={constraints ? tr("自定义图像尺寸") : tr("图像尺寸")}
        value={selected}
        placeholder={constraints ? tr("宽x高（像素）") : tr("输入当前模型支持的尺寸")}
        onChange={event => onChange(event.target.value.replace(/[×X]/g, "x"))}
      />}
      <small>{constraints
        ? constraints.allowCustomSize ? tr("支持自定义宽高，像素总数 {min}–{max}，宽高比 {ratioMin}–{ratioMax}。",{min:constraints.minPixels.toLocaleString(getLocale()),max:constraints.maxPixels.toLocaleString(getLocale()),ratioMin:constraints.minAspectRatio,ratioMax:constraints.maxAspectRatio}) : tr("请选择当前模型发布的尺寸预设。")
        : tr("当前模型未提供已验证的尺寸范围，提交前请核对模型说明。")}</small>
    </>;
  }
  const field = name === "count" && constraints ? { ...schema, minimum: constraints.minCount, maximum: constraints.maxCount } : schema;
  return <LiteralInput schema={field} value={value} onChange={onChange} assets={assets} />;
}

function CollectionInput({ schema, value, onChange, variables, assets, branchFor, branches, onBranchChange }: {
  schema: Schema;
  value: CollectionValue;
  onChange(value: CollectionValue): void;
  variables: VariableOption[];
  assets: Asset[];
  branchFor?(sourceId: string): ReturnType<typeof bindingBranch>;
  branches: Record<string, string>;
  onBranchChange?(sourceId: string, port: string): void;
}) {
  useLocale();
  const [rows, setRows] = useState(() => ({
    keys: value.content.map((_, index) => index),
    nextKey: value.content.length,
  }));
  const resizeRows = ({ keys, nextKey }: typeof rows, length: number) => {
    const added = Math.max(0, length - keys.length);
    return {
      keys: [...keys.slice(0, length), ...Array.from({ length: added }, (_, index) => nextKey + index)],
      nextKey: nextKey + added,
    };
  };
  // The inline canvas can also replace the collection through its controlled value.
  const visibleRows = rows.keys.length === value.content.length ? rows : resizeRows(rows, value.content.length);
  if (visibleRows !== rows) setRows(visibleRows);
  const itemType = schema.items?.type;
  const candidates = variables.filter(option => !itemType || [itemType, "array", "unknown"].includes(option.type));
  const update = (index: number, item?: CollectionValue["content"][number]) => {
    const next = editCollectionMember(value, index, item);
    if (!item) setRows(current => ({ ...current, keys: current.keys.filter((_, row) => row !== index) }));
    else if (next.content.length > value.content.length) setRows(current => resizeRows(current, next.content.length));
    onChange(next);
  };
  return <>
    {value.content.map((member, index) => {
      const position = index + 1;
      const selected = member.type === "ref" && member.content.length ? JSON.stringify(member.content) : "";
      const source = member.type === "ref" ? member.content[0] : undefined;
      const branch = source ? branchFor?.(source) : undefined;
      const arrayIndex = member.type === "ref" && member.content.length > 2 && /^\d*$/.test(member.content.at(-1) ?? " ") ? member.content.at(-1) : undefined;
      const constantSchema = schema.items && member.type === "constant" && Array.isArray(member.content) ? schema : schema.items;
      const changeConstant = (content: unknown) => update(index, { type: "constant", content });
      return <div className="collection-member" key={visibleRows.keys[index]}>
        <div className="binding-row">
          <span>{position}. {member.type === "ref" ? tr("节点输出") : tr("固定值")}</span>
          <button type="button" aria-label={tr("移除第 {index} 个来源",{index:position})} onClick={() => update(index)}>{tr("移除")}</button>
        </div>
        {member.type === "ref" ? <>
          <select aria-label={tr("第 {index} 个来源的节点输出",{index:position})} value={selected} required onChange={event =>
            update(index, { type: "ref", content: event.target.value ? JSON.parse(event.target.value) : [] })}>
            <option value="">{tr("选择节点输出")}</option>
            {selected && !candidates.some(option => JSON.stringify(option.path) === selected) &&
              <option value={selected}>{member.content.join(" · ")}</option>}
            {candidates.map(option => <option key={JSON.stringify(option.path)} value={JSON.stringify(option.path)}>
              {option.label} · {option.type}
            </option>)}
          </select>
          {arrayIndex !== undefined && <input
            type="number" min="0" step="1" required aria-label={tr("第 {index} 个来源的数组下标",{index:position})}
            value={arrayIndex} onChange={event => update(index, { type: "ref", content: [...member.content.slice(0, -1), event.target.value] })}
          />}
          {branch?.required && source && <select aria-label={tr("第 {index} 个来源的条件分支",{index:position})} value={Object.hasOwn(branches, source) ? branches[source] : ""} required
            onChange={event => onBranchChange?.(source, event.target.value)}>
            <option value="">{tr("请选择条件分支")}</option>
            {branch.ports.map(port => <option key={port.id} value={port.id}>{port.id === "true" ? tr("是") : port.id === "false" ? tr("否") : port.label}</option>)}
          </select>}
        </> : constantSchema && (constantSchema.type || constantSchema.enum) ? (
          <LiteralInput schema={constantSchema} value={member.content} assets={assets} onChange={changeConstant} />
        ) : (
          <JsonInput value={member.content} onChange={changeConstant} placeholder={tr("例如 42、true、\"文字\" 或 {\"名称\":\"值\"}")} />
        )}
      </div>;
    })}
    <div className="binding-row">
      <button type="button" disabled={!candidates.length} onClick={() => update(value.content.length, { type: "ref", content: [] })}>{tr("添加节点输出")}</button>
      <button type="button" onClick={() => update(value.content.length, { type: "constant", content: undefined })}>{tr("添加固定值")}</button>
    </div>
  </>;
}

export function BoundInput({
  schema,
  value,
  onChange,
  variables,
  templateVariables = variables,
  ports = [],
  sourcePort = "",
  needsPort = false,
  onSourcePortChange,
  collectionBranches = {},
  collectionBranchFor,
  onCollectionBranchChange,
  assets = [],
}: {
  schema: Schema;
  value: InputValue | undefined;
  onChange(value: InputValue | undefined): void;
  variables: VariableOption[];
  templateVariables?: VariableOption[];
  ports?: Array<{ id: string; label: string }>;
  sourcePort?: string;
  needsPort?: boolean;
  onSourcePortChange?(port: string): void;
  collectionBranches?: Record<string, string>;
  collectionBranchFor?(sourceId: string): ReturnType<typeof bindingBranch>;
  onCollectionBranchChange?(sourceId: string, port: string): void;
  assets?: Asset[];
}) {
  useLocale();
  const mode = value?.type ?? "constant";
  const selected = value?.type === "ref" ? JSON.stringify(value.content) : "";
  return (
    <div className="bound-input">
      <div className="binding-row">
        <select
          aria-label={tr("输入方式")}
          value={mode}
          onChange={(e) =>
            onChange(
              e.target.value === "ref"
                ? { type: "ref", content: [] }
                : e.target.value === "template"
                ? { type: "template", content: "" }
                : e.target.value === "collection"
                ? beginCollection(value)
                : { type: "constant", content: schema.type === "array" ? [] : "" }
            )
          }
        >
          <option value="constant">{tr("固定值")}</option>
          <option value="ref">{tr("节点输出")}</option>
          {schema.type === "array" && <option value="collection">{tr("组合来源")}</option>}
          {(schema.type === "string" || !schema.type) && (
            <option value="template">{tr("引用模板")}</option>
          )}
        </select>
        <button type="button" onClick={() => onChange(undefined)}>
           {tr("清除")} </button>
      </div>
      {mode === "ref" ? (
        <>
          <select
            aria-label={tr("选择节点输出")}
            value={selected}
            onChange={(e) =>
              onChange(
                e.target.value
                  ? { type: "ref", content: JSON.parse(e.target.value) }
                  : undefined
              )
            }
          >
            <option value="">{tr("选择输出字段，保存时自动建立依赖")}</option>
            {selected &&
              !variables.some((v) => JSON.stringify(v.path) === selected) && (
                <option value={selected}>
                   {tr("当前引用：")} {value?.type === "ref" ? value.content.join(".") : ""}
                </option>
              )}
            {variables.map((v) => (
              <option
                key={JSON.stringify(v.path)}
                value={JSON.stringify(v.path)}
              >
                {v.label} · {v.type}
              </option>
            ))}
          </select>
          {!variables.length && <small>{tr("暂无可引用的输出；自身和下游节点不能作为输入。")}</small>}
          {ports.length > 0 && (
            <select aria-label={tr("条件依赖分支")} value={sourcePort} required={needsPort} onChange={(e) => onSourcePortChange?.(e.target.value)}>
              <option value="">{needsPort ? tr("请选择条件分支") : tr("使用已有依赖")}</option>
              {ports.map(port => <option key={port.id} value={port.id}>{port.label === "true" ? tr("是") : port.label === "false" ? tr("否") : port.label}</option>)}
            </select>
          )}
          {value?.type === "ref" && value.content.length > 1 && (
            <input
              aria-label={tr("引用字段路径")}
              value={value.content.slice(1).join(".")}
              onChange={(e) =>
                onChange({
                  type: "ref",
                  content: [value.content[0], ...e.target.value.split(".")],
                })
              }
            />
          )}
        </>
      ) : value?.type === "collection" ? (
        <CollectionInput schema={schema} value={value} onChange={onChange} variables={variables} assets={assets}
          branchFor={collectionBranchFor} branches={collectionBranches} onBranchChange={onCollectionBranchChange} />
      ) : mode === "template" ? (
        <>
          <textarea
            rows={3}
            value={value?.type === "template" ? value.content : ""}
            onChange={(e) =>
              onChange({ type: "template", content: e.target.value })
            }
          />
          <select
            aria-label={tr("插入上游引用")}
            value=""
            onChange={(e) =>
              onChange({
                type: "template",
                content: `${value?.type === "template" ? value.content : ""}{{${
                  e.target.value
                }}}`,
              })
            }
          >
            <option value="">{tr("插入上游变量")}</option>
            {templateVariables.map((v) => (
              <option key={v.path.join(".")} value={v.path.join(".")}>
                {v.label}
              </option>
            ))}
          </select>
          <small>{tr("模板仅引用已连接的上游节点；新增依赖请先在画布连线。")}</small>
        </>
      ) : (
        <LiteralInput
          schema={schema}
          value={value?.type === "constant" ? value.content : undefined}
          assets={assets}
          onChange={(content) =>
            onChange(
              content === undefined ? undefined : { type: "constant", content }
            )
          }
        />
      )}
    </div>
  );
}
export function GenericFields({
  definition,
  node,
  graph,
  definitions,
  assets,
  change,
  sourcePorts = {},
  changeSourcePort,
}: {
  definition: NodeDefinition;
  node: WorkflowNode;
  graph: Workflow;
  definitions: NodeDefinition[];
  assets: Asset[];
  change(data: WorkflowNode["data"]): void;
  sourcePorts?: SourcePorts;
  changeSourcePort?(inputName: string, port: SourcePortSelection): void;
}) {
  useLocale();
  const variables = upstreamOutputs(graph, node.id, definitions);
  const candidates = bindingOutputs(graph, node.id, definitions);
  const schema = normalizeSchema(definition.inputSchema);
  const validation = nodeValidationErrors(node, definition, "save");
  const advice = promptAdvice(node, graph, definition);
  return (
    <>
      {advice && <p className="node-warning">{advice}</p>}
      {Object.entries(schema.properties ?? {}).map(([key, field]) => {
        const binding =
          field.extra?.binding ??
          (key in (definition.defaults.config ?? {})
            ? "config"
            : "inputsValues");
        const value = node.data[binding]?.[key] ?? definition.defaults[binding]?.[key];
        const ref = binding === "inputsValues" && (value as InputValue | undefined)?.type === "ref" ? value as Extract<InputValue, { type: "ref" }> : undefined;
        const { ports, required: needsPort } = bindingBranch(graph, node.id, ref?.content[0], definitions);
        const selection = sourcePorts[key];
        const branches = typeof selection === "object" ? selection : {};
        const update = (next: unknown) => {
          const group: Record<string, unknown> = { ...node.data[binding] };
          if (next === undefined) delete group[key];
          else group[key] = next;
          if (binding === "inputsValues") {
            const input = next as InputValue | undefined;
            const selectedBranches = input?.type === "collection" ? Object.fromEntries(
              inputSelectors(input).flatMap(([source]) => Object.hasOwn(branches, source) && branches[source] ? [[source, branches[source]]] : [])) : "";
            changeSourcePort?.(key, selectedBranches);
          }
          change({ ...node.data, [binding]: group });
        };
        return (
          <label key={key} className="schema-field">
            <span>
              {field.title ?? fieldLabels[key] ?? key}
              {schema.required?.includes(key) ? " *" : ""}
            </span>
            {binding === "inputsValues" ? (
              <BoundInput
                schema={field}
                value={value as InputValue | undefined}
                onChange={update}
                variables={candidates}
                templateVariables={variables}
                ports={ports}
                sourcePort={typeof selection === "string" ? selection : ""}
                needsPort={needsPort}
                onSourcePortChange={port => changeSourcePort?.(key, port)}
                collectionBranches={branches}
                collectionBranchFor={source => bindingBranch(graph, node.id, source, definitions)}
                onCollectionBranchChange={(source, port) => changeSourcePort?.(key, { ...branches, [source]: port })}
                assets={assets}
              />
            ) : key === "assetIds" ? (
              <select
                multiple
                aria-label={tr("选择任务素材")}
                value={Array.isArray(value) ? (value as string[]) : []}
                onChange={(e) =>
                  update(
                    Array.from(
                      e.target.selectedOptions,
                      (option) => option.value
                    )
                  )
                }
              >
                {assets
                  .filter((asset) =>
                    ["source", "extracted"].includes(asset.kind)
                  )
                  .map((asset) => (
                    <option key={asset.id} value={asset.id}>
                      {asset.filename}
                    </option>
                  ))}
              </select>
            ) : (
              <>
                <ConfigInput name={key} definition={definition} schema={field} value={value} onChange={update} assets={assets} />
                {field.extra?.formComponent === "prompt-editor" && (
                  <select
                    aria-label={tr("插入模板变量")}
                    value=""
                    onChange={(e) =>
                      update(
                        `${typeof value === "string" ? value : ""}{{${
                          e.target.value
                        }}}`
                      )
                    }
                  >
                    <option value="">{tr("插入上游变量")}</option>
                    {variables.map((v) => (
                      <option key={v.path.join(".")} value={v.path.join(".")}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                )}
              </>
            )}
            {field.description && <small>{field.description}</small>}
            {validation.filter(error => error.field === key && error.group === binding).map(error => <span className="error" role="alert" key={error.field}>{error.message}</span>)}
          </label>
        );
      })}
    </>
  );
}
