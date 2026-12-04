import { t as tr, localizedRecord, formatDate } from './i18n';
import { useLocale } from './i18n-react';
import { useState } from "react";
import type { Asset, NodeRun } from "./generated/contracts";
import { fileUrl } from "./api";
import { outputAssetIds } from "./node-model";
import { friendlyRunError } from "./run-notice";
import { imageRunPrompt } from "./run-prompt";

function ImageRunPrompt({ run }: { run: NodeRun }) {
  useLocale();
  const prompt = imageRunPrompt(run);
  const [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  if (!["image.generate", "image.edit"].includes(run.nodeType)) return null;
  if (prompt === undefined) return <p className="subtle">{tr("这条执行记录未保存已解析提示词，无法还原本次输入。")}</p>;
  const characters = Array.from(prompt);
  const long = characters.length > 500;
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt!);
      setCopyStatus(tr("已复制完整提示词"));
    } catch {
      setExpanded(true);
      setCopyStatus(tr("自动复制不可用，请展开后选中提示词手动复制。"));
    }
  }
  return <section className="run-prompt" aria-label={tr("本次生图提示词")}>
    <strong>{tr("本次生图提示词")}</strong>
    <p className="subtle">{tr("本次执行的输入 · {count} 字符",{count:characters.length})}</p>
    <pre aria-label={tr("本次已解析提示词")}>{expanded || !long ? prompt : `${characters.slice(0, 500).join("")}…`}</pre>
    <div className="run-prompt-actions">
      {long && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? tr("收起提示词") : tr("展开完整提示词")}</button>}
      <button type="button" onClick={() => void copy()}>{tr("复制提示词")}</button>
    </div>
    {copyStatus && <small role="status">{tr(copyStatus)}</small>}
  </section>;
}

function ImageRunSources({ run, assets, onView }: {run: NodeRun; assets: Asset[]; onView?(asset: Asset): void}) {
  useLocale();
  if (!["image.generate", "image.edit", "image.layout"].includes(run.nodeType)) return null;
  const refs = [run.inputs?.image, ...(Array.isArray(run.inputs?.references) ? run.inputs.references : [])]
    .filter((ref): ref is {assetId: string} => !!ref && typeof ref === "object" && typeof (ref as {assetId?: unknown}).assetId === "string");
  const sources = refs.map(ref => ({id: ref.assetId, asset: assets.find(asset => asset.id === ref.assetId)}));
  return <section className="run-prompt" aria-label={tr("本次图片来源")}>
    <strong>{tr("参考图片 · {count} 张",{count:sources.length})}</strong>
    {!sources.length && <p className="subtle">{run.nodeType === "image.generate"
      ? tr("本次为文生图，无参考图片。")
      : tr("本次记录未保存有效的图片来源。")}</p>}
    {sources.map(({id, asset}, index) => asset ? <button type="button" className="run-preview" key={`${id}-${index}`} onClick={() => onView?.(asset)} title={tr("参考 {index}：{name}",{index:index + 1,name:asset.filename})}>
      <img src={fileUrl(asset)} alt={tr("参考 {index}：{name}",{index:index + 1,name:asset.filename})} />
    </button> : <small key={`${id}-${index}`}>{tr("参考 {index}：{name}（素材当前不可查看）",{index:index+1,name:id})}</small>)}
  </section>;
}

export const runLabels: Record<NodeRun["status"], string> = localizedRecord({
  running: "运行中",
  succeeded: "已完成",
  failed: "失败",
  skipped: "已跳过",
  unknown: "状态未知",
});
export function NodeRuns({
  runs,
  assets,
  onView,
  nodeLabels,
}: {
  runs: NodeRun[];
  assets: Asset[];
  onView?(asset: Asset): void;
  nodeLabels?: Record<string, string>;
}) {
  useLocale();
  if (!runs.length) return <p className="subtle">{tr("尚无执行记录。")}</p>;
  return (
    <div className="node-runs">
      {runs
        .slice()
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .map((run, index) => (
          <details key={run.id} open={index === 0}>
            <summary>
              <span className={`run-state ${run.status}`}>
                {nodeLabels ? `${nodeLabels[run.nodeId] ?? run.nodeType} · ` : index ? tr("历史执行 · ") : tr("最近一次 · ")}{runLabels[run.status]}
              </span>{" "}
              {run.stale && <span className="stale-result">{tr("旧结果 · 输入已变更")}</span>}{" "}
              · {formatDate(run.startedAt)}
            </summary>
            {run.stale && <p className="node-warning">{tr("该记录使用的是先前的节点或上游输入，修改后的流程尚需重新运行；已生成内容仍可查看。")}</p>}
            {run.error && (
              <p className="error" role="alert">
                {friendlyRunError(run.error, run.status)}
              </p>
            )}
            <ImageRunPrompt run={run} />
            <ImageRunSources run={run} assets={assets} onView={onView} />
            {assets
              .filter(
                (asset) =>
                  asset.mimeType.startsWith("image/") &&
                  outputAssetIds(run.outputs).includes(asset.id)
              )
              .map((asset) => (
                <button
                  key={asset.id}
                  className="run-preview"
                  onClick={() => onView?.(asset)}
                >
                  <img src={fileUrl(asset)} alt={asset.filename} />
                </button>
              ))}
            {assets
              .filter(
                (asset) =>
                  !asset.mimeType.startsWith("image/") &&
                  outputAssetIds(run.outputs).includes(asset.id)
              )
              .map((asset) => (
                <a
                  key={asset.id}
                  className="button"
                  href={fileUrl(asset)}
                  download={asset.filename}
                >
                   {tr("下载 {name}",{name:asset.filename})}
                </a>
              ))}
            <details>
              <summary>{tr("查看执行数据")}</summary>
              <strong>{tr("输入")}</strong>
              <pre>{JSON.stringify(run.inputs, null, 2)}</pre>
              {run.config && (
                <>
                  <strong>{tr("执行配置")}</strong>
                  <pre>{JSON.stringify(run.config, null, 2)}</pre>
                </>
              )}
              <strong>{tr("输出")}</strong>
              <pre>{JSON.stringify(run.outputs ?? {}, null, 2)}</pre>
            </details>
          </details>
        ))}
    </div>
  );
}
