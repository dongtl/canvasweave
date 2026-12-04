import {t as tr,getLocale,translateSystemText} from './i18n';
import {useLocale} from './i18n-react';
import { useState } from "react";
import type { AgentWorkspace } from "./agent-collaboration";
import { agentRoleLabel, agentStatusLabel, currentGoalTasks, deliveryPresentation, goalPlanText, goalStatusLabel, latestAcceptanceChanges } from "./agent-collaboration";
import type { ConversationProgress } from "./conversation";
import type { GoalStep } from "./generated/contracts";
import { conversationStatusText, toolLabel } from "./conversation";
export function AgentTeam({ workspace, progress, onStopGoal, onControl, onLocate, onShowRun, onAnswer, statusLabel }: {
    statusLabel?: string;
    workspace: AgentWorkspace;
    progress: ConversationProgress[];
    onStopGoal: () => Promise<void>;
    onControl: (id: string, action: "steer" | "cancel", message?: string) => Promise<void>;
    onLocate?(nodeIds: string[]): void;
    onShowRun?(runId: string): void;
    onAnswer?(text: string, nodeIds: string[], questionId: string): void;
}) {
    useLocale();
    const [pending, setPending] = useState("");
    const [editing, setEditing] = useState<string | null>(null);
    const [instruction, setInstruction] = useState("");
    const [error, setError] = useState("");
    const goal = workspace.goal;
    if (!goal)
        return null;
    const active = !["completed", "stopped"].includes(goal.status);
    const tasks = currentGoalTasks(workspace);
    const plan = goalPlanText(goal.plan);
    const acceptanceChanges = latestAcceptanceChanges(workspace.events, goal.id);
    const hasImageAcceptance = goal.acceptance?.items.some(item => item.mediaType === "image");
    const needsImageAcceptance = workspace.delivery?.goalId === goal.id &&
        workspace.delivery.issues.some(issue => issue.code === "IMAGE_ACCEPTANCE_REQUIRED");
    const imageWork = hasImageAcceptance || needsImageAcceptance ||
        workspace.events.some(event => event.goalId === goal.id && event.type === "goal.image_work_declared");
    const delivery = (imageWork || goal.acceptance) ? deliveryPresentation(workspace.delivery, goal.id) : undefined;
    const staleCompletion = delivery && workspace.delivery?.status !== "ready" && ["completed", "deliverable"].includes(goal.status);
    const steps = goal.plan.filter((step): step is GoalStep => !!step && typeof step === "object" && "id" in step && "title" in step);
    const question = !["stopped", "completed"].includes(goal.status) ? goal.questions?.find(item => item.status === "open") : undefined;
    const current = tasks.find(item => item.status === "running") ?? tasks.find(item => item.status === "queued");
    async function act(key: string, action: () => Promise<void>) {
        setPending(key);
        setError("");
        try {
            await action();
            setEditing(null);
            setInstruction("");
        }
        catch (reason) {
            setError((reason as Error).message);
        }
        finally {
            setPending("");
        }
    }
    return <section className="agent-team" aria-label={tr("\u76EE\u6807\u4E0E\u4E13\u5BB6\u56E2\u961F")}>
    <div className="agent-team-head"><strong>{tr("\u5F53\u524D\u76EE\u6807 \u00B7 ")}{statusLabel ?? (staleCompletion ? tr("\u5F85\u9A8C\u6536") : goalStatusLabel(goal.status))}</strong>{active && <button type="button" disabled={Boolean(pending)} onClick={() => void act("goal", onStopGoal)}>{tr("\u505C\u6B62\u76EE\u6807")}</button>}</div>
    <p>{goal.requirement}</p>
    {acceptanceChanges.length > 0 && <p className="agent-plan"><strong>{tr("\u6700\u8FD1\u7684\u9A8C\u6536\u8981\u6C42\u53D8\u66F4")}</strong> · {acceptanceChanges.join("；")}</p>}
    {delivery && <details className="agent-plan">
      <summary>{hasImageAcceptance && tr("\u5DF2\u751F\u6210 {value0} \u5F20 \u00B7 ", { value0: delivery.generatedImages })}{delivery.reviewLabel}</summary>
      {delivery.issues.length > 0 && <ul aria-label={tr("\u5F85\u6EE1\u8DB3\u7684\u4EA4\u4ED8\u8981\u6C42")}>{delivery.issues.map(issue => <li key={issue}>{translateSystemText(issue)}</li>)}</ul>}
      {delivery.items.length > 0 && <ul aria-label={tr("\u4EA4\u4ED8\u9879\u9A8C\u6536")}>{delivery.items.map(item => <li key={item.id}>
        <strong>{item.description}</strong> · {item.label}
        {item.findings.length > 0 && <ul>{item.findings.map(finding => <li key={finding}>{finding}</li>)}</ul>}
      </li>)}</ul>}
    </details>}
    {steps.length ? <details className="agent-plan"><summary>{tr("\u6267\u884C\u8BA1\u5212 \u00B7 ")}{steps.filter(step => step.status === "succeeded").length}/{steps.length}{tr(" \u9879\u5B8C\u6210")}</summary><ol>{steps.map(step => <li key={step.id}>
      <strong>{step.title}</strong> · {({ planned: tr("\u5F85\u6267\u884C"), running: tr("\u5904\u7406\u4E2D"), succeeded: tr("\u5DF2\u5B8C\u6210"), failed: tr("\u5931\u8D25"), unknown: tr("\u5F85\u6838\u5B9E"), interrupted: tr("\u5DF2\u505C\u6B62"), needs_adjustment: tr("\u9700\u8981\u8C03\u6574") } as Record<string, string>)[step.status] ?? step.status}
      {step.reason && <p>{translateSystemText(step.reason)}</p>}
      {!!step.nodeIds?.length && onLocate && <button type="button" onClick={() => onLocate(step.nodeIds)}>{tr("\u5B9A\u4F4D\u8282\u70B9")}</button>}
      {!!step.runIds?.length && onShowRun && <button type="button" onClick={() => onShowRun(step.runIds.at(-1)!)}>{tr("\u67E5\u770B\u6267\u884C")}</button>}
    </li>)}</ol></details> : plan && <p className="agent-plan"><b>{tr("\u8BA1\u5212")}</b> {plan}</p>}
    {question && <section className="goal-question" aria-label={tr("\u5F85\u56DE\u7B54\u7684\u95EE\u9898")}><strong>{question.text}</strong><p className="subtle">{tr("\u76F4\u63A5\u5728\u4E0B\u65B9\u56DE\u7B54\uFF0C\u52A9\u624B\u4F1A\u7EE7\u7EED\u5F53\u524D\u76EE\u6807\u3002")}</p>
      {question.options.map(option => <button type="button" key={option} onClick={() => onAnswer?.(option, question.nodeIds, question.id)}>{option}</button>)}
    </section>}
    <details><summary>{tr("\u4E13\u5BB6\u56E2\u961F \u00B7 ")}{tasks.length}{tr(" \u9879")}{current ? ` · ${current.title} ${agentStatusLabel(current.status)}` : ""}</summary>
      {tasks.length ? <ul>{tasks.map(item => {
                const activity = progress.filter(value => value.run?.agentTaskId === item.id);
                return <li key={item.id}>
          <div className="agent-member-head"><strong>{agentRoleLabel(item.role)} · {item.title}</strong><span>{agentStatusLabel(item.status)}</span></div>
          {item.summary && <p>{item.summary}</p>}
          {active && <div className="agent-member-actions">
            <button type="button" disabled={Boolean(pending)} onClick={() => { setEditing(item.id); setInstruction(""); }}>{tr("\u8865\u5145\u6307\u4EE4")}</button>
            {item.status === "running" && <button type="button" disabled={Boolean(pending)} onClick={() => void act(item.id, () => onControl(item.id, "cancel"))}>{tr("\u505C\u6B62\u4E13\u5BB6")}</button>}
          </div>}
          {activity.length > 0 && <details className="agent-member-activity"><summary>{tr("\u5904\u7406\u8BB0\u5F55 \u00B7 ")}{activity.length}{tr(" \u6B21")}</summary>{activity.map(value => <div key={value.runId}>
            {(value.statusText || value.run) && <p>{conversationStatusText(value)}</p>}
            {value.text && <pre>{value.text}</pre>}
            {value.tools.map(tool => <p key={tool.id}>{toolLabel(tool.name)} · {tool.status === "failed" ? tr("\u5931\u8D25") : tool.status === "completed" ? tr("\u5B8C\u6210") : tr("\u8FDB\u884C\u4E2D")}{tool.text ? `：${tool.text}` : ""}</p>)}
          </div>)}</details>}
          {editing === item.id && <form onSubmit={event => { event.preventDefault(); if (instruction.trim())
                        void act(item.id, () => onControl(item.id, "steer", instruction.trim())); }}>
            <label>{tr("\u7ED9\u8FD9\u4F4D\u4E13\u5BB6\u8865\u5145\u6307\u4EE4")}<textarea value={instruction} onChange={event => setInstruction(event.target.value)} rows={2}/></label>
            <button type="submit" disabled={!instruction.trim() || Boolean(pending)}>{tr("\u53D1\u9001\u6307\u4EE4")}</button><button type="button" onClick={() => setEditing(null)}>{tr("\u53D6\u6D88")}</button>
          </form>}
        </li>;
            })}</ul> : <p className="subtle">{tr("\u5C1A\u672A\u5B89\u6392\u4E13\u5BB6\u3002")}</p>}
    </details>
    {error && <p className="agent-inline-error" role="alert">{translateSystemText(error)}</p>}
  </section>;
}
