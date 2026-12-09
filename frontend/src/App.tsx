import {t as tr,getLocale,localizeDefinitions,translateSystemText} from './i18n';
import {useLocale,LanguageSwitcher} from './i18n-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Plus, Upload, Library, Download, Workflow as WorkflowIcon, PanelLeftClose, PanelLeftOpen, LoaderCircle, X, Save, AlertCircle, RefreshCw, ArrowLeft, PanelsTopLeft, Settings2, HardDrive, Play, Sparkles, Check, Paperclip, Image as ImageIcon, MoreHorizontal, Images, ListChecks, FolderOpen, ChevronRight, Network, Undo2, } from "lucide-react";
import type { Task, Asset, Workflow, WorkflowNode, ResultRef, GraphOperation, NodeDefinition, ConversationEvent, CanvasChatRef, CanvasImageView, AssetRef, } from "./generated/contracts";
import { api, ApiError, fileUrl, type Snapshot } from "./api";
import {useDownloads} from './useDownloads';
import {downloadResults} from './generated/download-selection';
import { CanvasActions } from "./CanvasActions";
import { captureDownstream, sourceContextError, type DownstreamSource } from "./downstream-binding";
import { contentGraph, restoreContentGraph, selectedImages, chatImageRefs, knownReceipt, unresolvedEdit } from "./canvas-actions";
import type { CanvasSubmit, CanvasIntent } from "./api";
import { FlowCanvas } from "./FlowCanvas";
import {ImageGallery} from './ImageGallery';
import {nodeGalleryImages,galleryImageKey,gallerySelection,emptyGalleryState,GALLERY_CHAT_LIMIT,type GalleryImage,type GalleryState} from './image-gallery';
import { Modal, CreateTask, NodeSettings, ImageViewer, } from "./dialogs";
import { diffGraph, mergeGraph, resolveResult, continueDraft, instantiateWorkflow, mergeNodeEdit, } from "./graph";
import { createCatalogNode, fieldLabels, outputAssetIds } from "./node-model";
import { prepareChatAttempt, type ChatAttempt } from "./chat-request";
import {ChatMessages,type ChatMessagesHandle} from './ChatMessages';
import { TaskList } from "./TaskList";
import { ProjectAssets } from "./ProjectAssets";
import { ProjectRuns } from "./ProjectRuns";
import { conversationProgress, conversationStatusText, conversationTimeline, coordinatorConversation, findTaskSummaryMessage, mergeConversationEvents, newCanvasFocus, taskRecordFacts, toolLabel, type CanvasFocus } from "./conversation";
import { nodeEditOperations, sharedInputOperations } from "./node-bindings";
import { planNodeDeletion } from "./node-delete";
import { taskFromUrl, writeTaskUrl } from "./task-navigation";
import { runNotice } from "./run-notice";
import { nodeExecution } from "./node-execution";
import { nodeValidationErrors } from "./node-validation";
import type { AgentWorkspace } from "./agent-collaboration";
import { AgentTeam } from "./AgentTeam";
import { AgentSettings } from "./AgentSettings";
import { ModelSettings } from "./ModelSettings";
import {StartCreation,type CreationDraft} from './StartCreation';
import {creationAttempt,beginCreation,discardRejectedFile,type CreationAttempt} from './creation-entry';
import { friendlyRunError } from "./run-notice";
import { Resources } from "./Resources";
import { TaskActivities, CurrentActivitySummary, ActivityStatusBadge, activityStatusLabels } from "./TaskActivities";
import { taskOutcomeBadge } from "./recovery-presentation";
import { activityMessageScope, reviewActivityRequest, type ActivityComposeContext } from "./activity-actions";
import { activityUrl } from "./activity-navigation";
import type { ActivityDetail, ActivityOutput } from "./generated/contracts";
import { promptConversationReference, promptNodeOperations } from "./prompt-resources";
import { arrangeCanvas } from "./generated/canvas-layout";
import { documentPlacementSources, layoutChange, matchesLayout, placeNode, reverseLayout, type CanvasGeometry, type LayoutChange } from "./canvas-layout";
type MessageDraft = {
    text: string;
    textOwner?: symbol;
    node: WorkflowNode | null;
    asset: Asset | null;
    picture?: CanvasChatRef;
    activity?: ActivityComposeContext;
    images: CanvasImageView[];
};
type TaskSummaryRequest = {
    projectId: string;
    currentGoalId?: string;
    targetId: string;
    record?: ActivityDetail;
};
const taskRecordId = 'chat-task-record';
const chatMessageId = (id: string) => `chat-message-${id}`;
function emptyMessage(): MessageDraft { return { text: "", node: null, asset: null, images: [] }; }
function clearSubmittedFields(current: MessageDraft, submitted: MessageDraft): MessageDraft {
    if (current === submitted)
        return emptyMessage();
    // Selecting an image, result or node captures the complete picture scope.
    const sameScope = current.images === submitted.images && current.node === submitted.node &&
        current.asset === submitted.asset && current.picture === submitted.picture;
    return { ...current,
        ...(current.textOwner === submitted.textOwner ? { text: "", textOwner: undefined } : {}),
        ...(sameScope ? { images: [], node: null, asset: null, picture: undefined } : {}),
        ...(current.activity === submitted.activity ? { activity: undefined } : {}) };
}
function stalePictureLabels(draft: MessageDraft, snapshot: Snapshot): string[] {
    const slots = new Map(snapshot.canvasImages?.map(image => [image.id, image]));
    const stale = draft.images.filter(old => {
        const now = slots.get(old.id)?.current;
        return !now || now.assetId !== old.current.assetId || now.assetVersion !== old.current.assetVersion || now.version !== old.current.version;
    }).map(positionLabel);
    const pinned = draft.picture;
    if (pinned) {
        const slot = slots.get(pinned.contentId);
        const available = slot?.versions.some(version => version.assetId === pinned.assetId &&
            (pinned.version === undefined || (version.assetVersion ?? draft.asset?.version) === pinned.version));
        if (!available)
            stale.push(draft.asset?.filename ?? positionLabel(slot));
    }
    return stale;
}
type PendingCanvasRequest = {
    taskId: string;
    requestId: string;
    revision: number;
    intent: CanvasIntent;
};
function readCanvasJournal(): Map<string, PendingCanvasRequest> {
    try {
        return new Map(JSON.parse(sessionStorage.getItem("canvas:pending-requests") ?? "[]"));
    }
    catch {
        return new Map();
    }
}
function positionLabel(view: CanvasImageView | undefined) {
    return view ? tr('{label} · {output} 第 {index} 张', {label:view.label,output:fieldLabels[view.output] ?? view.output,index:view.index+1}) : tr("\u5386\u53F2\u753B\u5E03\u4F4D\u7F6E");
}
function messageReferences(files: AssetRef[] = [], positions: CanvasChatRef[] = []): Array<AssetRef | CanvasChatRef> {
    return [...positions, ...files.filter(file => !positions.some(position => position.assetId === file.assetId))];
}
function projectViewFromUrl() {
    const view = new URL(window.location.href).searchParams.get("view");
    return view === "assets" || view === "runs" || view === "activities" ? view : "canvas";
}
function savedRailPreference() {
    try {
        return localStorage.getItem("workbench:rail-collapsed") !== "false";
    }
    catch {
        return true;
    }
}
function canvasIntentKey(intent: CanvasIntent) {
    if (intent.kind !== "operation")
        return JSON.stringify(intent);
    const { position, ...node } = intent.node;
    return JSON.stringify({ ...intent, node });
}
type PendingLayout = {
    taskId: string;
    epoch: number;
    revision: number;
    change: LayoutChange;
    undo: boolean;
    recovering: boolean;
};
const layoutConfirmation = "整理回执暂未确认，正在核对最新的画布位置。";
function matchesLayoutResult(task: Task, pending: PendingLayout) {
    return task?.id === pending.taskId && Number.isSafeInteger(task.revision) && task.revision > pending.revision &&
        Array.isArray(task.graph?.nodes) && matchesLayout(task.graph, reverseLayout(pending.change));
}
export function App() {
    const [modelSettingsOpen,setModelSettingsOpen]=useState(false);
    const [firstDraft,setFirstDraft]=useState<CreationDraft>({message:'',files:[]});
    const [firstBusy,setFirstBusy]=useState(false),[firstError,setFirstError]=useState(''),[firstPhase,setFirstPhase]=useState('');
    const firstAttempt=useRef<CreationAttempt>(),firstFlight=useRef(false),awaitingConnection=useRef(false);
    const [rename,setRename]=useState<{id:string;title:string}|null>(null),[renameError,setRenameError]=useState(''),[renaming,setRenaming]=useState(false);
    const renameFlight=useRef(false);
    const locale=useLocale();
    const [railCollapsed, setRailCollapsed] = useState(savedRailPreference);
    const [layoutUndo, setLayoutUndo] = useState<{
        taskId: string;
        change: LayoutChange;
    }>();
    const [layoutSaving, setLayoutSaving] = useState(false);
    const [fitRevision, setFitRevision] = useState(0);
    const layoutFlight = useRef<symbol>();
    const pendingLayout = useRef<PendingLayout>();
    const readCanvasGeometry = useRef<(() => CanvasGeometry) | null>(null);
    const [rawDefinitions, setDefinitions] = useState<NodeDefinition[]>([]), [catalogError, setCatalogError] = useState(""), [catalogLoading, setCatalogLoading] = useState(true);
    const definitions=useMemo(()=>localizeDefinitions(rawDefinitions,locale),[rawDefinitions,locale]);
    const catalogRequest=useRef(0);
    const loadDefinitions = useCallback(async () => {
        const requestNumber=++catalogRequest.current;
        setCatalogLoading(true);
        setCatalogError("");
        try {
            const result = await api.nodeDefinitions();
            if(requestNumber!==catalogRequest.current)return;
            if (!Array.isArray(result.definitions) || !result.definitions.length)
                throw new Error(tr("\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u7684\u8282\u70B9\u5B9A\u4E49"));
            setDefinitions(result.definitions);
        }
        catch (e) {
            if(requestNumber!==catalogRequest.current)return;
            setDefinitions([]);
            setCatalogError((e as Error).message);
        }
        finally {
            if(requestNumber===catalogRequest.current)setCatalogLoading(false);
        }
    }, []);
    useEffect(() => {
        void loadDefinitions();
    }, [loadDefinitions]);
    const [tasks, setTasks] = useState<Task[]>([]), [tasksLoading, setTasksLoading] = useState(true), [switching, setSwitching] = useState(false), [taskId, setTaskId] = useState<string | null>(() => taskFromUrl(window.location.href)), [snapshot, setSnapshot] = useState<Snapshot | null>(null);
    const downloads=useDownloads(switching?undefined:taskId??undefined);
    const [layout, setLayout] = useState<"chat" | "both" | "canvas">(() => window.innerWidth < 780 ? "chat" : "both"), [createOpen, setCreateOpen] = useState(false), [resourceOpen, setResourceOpen] = useState(false), [agentSettingsOpen, setAgentSettingsOpen] = useState(false), [addOpen, setAddOpen] = useState(false);
    const [guideOpen, setGuideOpen] = useState(false);
    const [multiImage, setMultiImage] = useState(false);
    const [downstream, setDownstream] = useState<DownstreamSource>();
    const [canvasResult, setCanvasResult] = useState<{
        id: string;
        runId: string;
    }>();
    const [canvasAttempts] = useState(readCanvasJournal);
    const canvasInFlight = useRef(new Set<string>());
    const [, refreshAttempts] = useState(0);
    function saveAttempts() {
        try {
            sessionStorage.setItem("canvas:pending-requests", JSON.stringify([...canvasAttempts]));
        }
        catch { /* Session storage may be unavailable. */ }
        refreshAttempts(n => n + 1);
    }
    const [projectView, setProjectView] = useState<"canvas" | "assets" | "runs" | "activities">(projectViewFromUrl);
    const reviews = useRef(new Map<string, {
        project: string;
        activity: string;
        attempt: ChatAttempt;
        pending: boolean;
    }>());
    const [, refreshReviewButtons] = useState(0);
    function reviewPending(project: string, activity: string) {
        return Array.from(reviews.current.values()).some(entry => entry.project === project && entry.activity === activity && entry.pending);
    }
    const [activityResult, setActivityResult] = useState<{ projectId: string; activityId: string; refreshKey: string; value?: ActivityDetail; error?: string }>();
    const [activityEntry, setActivityEntry] = useState(0);
    const [summaryRequest, setSummaryRequest] = useState<TaskSummaryRequest>();
    const focusedSummary = useRef<TaskSummaryRequest>();
    const messagesScroll = useRef<ChatMessagesHandle>(null);
    useEffect(() => {
        const url = new URL(window.location.href);
        if (taskFromUrl(url.href) !== taskId)
            return;
        if (taskId && projectView !== "canvas")
            url.searchParams.set("view", projectView);
        else
            url.searchParams.delete("view");
        if (projectView !== "activities")
            for (const key of ["activity", "tab", "asset", "version"])
                url.searchParams.delete(key);
        if (url.href !== window.location.href)
            window.history.replaceState(window.history.state, "", url);
    }, [taskId, projectView]);
    useEffect(() => {
        const narrow = window.matchMedia("(max-width: 779px)");
        const fitLayout = () => {
            if (narrow.matches)
                setLayout(current => current === "both" ? "chat" : current);
        };
        narrow.addEventListener("change", fitLayout);
        return () => narrow.removeEventListener("change", fitLayout);
    }, []);
    const [message, setMessage] = useState<MessageDraft>(emptyMessage);
    const { text: request, node: context, asset: contextAsset, picture: pinnedPicture, activity: activityContext, images: chosenImages } = message;
    const editMessage = (change: Partial<MessageDraft>) => setMessage(old => ({ ...old, ...change, ...(change.text !== undefined ? { textOwner: Symbol() } : {}) }));
    const setRequest = (value: string | ((previous: string) => string)) => setMessage(old => ({ ...old, textOwner: Symbol(), text: typeof value === "function" ? value(old.text) : value }));
    const clearImageSelection = () => setMessage(old => old.images.length ? { ...old, images: [] } : old);
    const imageIds = chosenImages.map(image => image.id);
    const [selectedRunId, setSelectedRunId] = useState<string | undefined>(), [settings, setSettings] = useState<WorkflowNode | null>(null), [viewer, setViewer] = useState<{
        asset: Asset;
        contentId?: string;
    } | null>(null);
    const viewing = viewer?.asset;
    const gallerySessions=useRef(new Map<string,GalleryState>());
    const [gallery,setGallery]=useState<{taskId:string;nodeId:string;initialAssetId?:string;initial:GalleryState}|null>(null);
    const [operationImages,setOperationImages]=useState<{taskId:string;images:CanvasImageView[]}>();
    function setViewing(asset: Asset | null, contentId?: string) { setViewer(asset ? { asset, contentId } : null); }
    const [focus, setFocus] = useState<CanvasFocus | null>(null), [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false), [workflowSaving, setWorkflowSaving] = useState(false), [draft, setDraft] = useState<Workflow | null>(null), [saving, setSaving] = useState(false);
    const [conversationEvents, setConversationEvents] = useState<ConversationEvent[]>([]), [agentWorkspace, setAgentWorkspace] = useState<AgentWorkspace | null>(null), [eventsError, setEventsError] = useState(""), [cancelling, setCancelling] = useState<string[]>([]), [deletingTasks, setDeletingTasks] = useState<string[]>([]);
    const workspaceRequest = useRef(0), appliedWorkspaceRequest = useRef(0);
    const current = useRef<Snapshot | null>(null), activeTask = useRef<string | null>(taskId), navigationEpoch = useRef(0), workflowSavePending = useRef(false), navigationMessage = useRef(""), pendingNavigation = useRef<{
        id: string | null;
        mode: "push" | "pop";
    } | null>(null), listSequence = useRef(0), deletedTaskIds = useRef(new Set<string>()), deletingTaskIds = useRef(new Set<string>()), base = useRef<Workflow | null>(null), timer = useRef<ReturnType<typeof setTimeout> | null>(null), draftRef = useRef<Workflow | null>(null), serial = useRef(0), refreshSequence = useRef(0), appliedRefresh = useRef(0);
    const fileInput = useRef<HTMLInputElement>(null), requestInput = useRef<HTMLTextAreaElement>(null), saveChain = useRef<Promise<void>>(Promise.resolve()), navigationPending = useRef(false), messageDrafts = useRef(new Map<string, MessageDraft>()), chatAttempts = useRef(new Map<string, ChatAttempt>()), currentMessage = useRef(message);
    current.current = snapshot;
    activeTask.current = taskId;
    draftRef.current = draft;
    currentMessage.current = message;
    const currentGoalId = agentWorkspace?.goal?.taskId === taskId ? agentWorkspace.goal.id : undefined;
    const currentQuestion = currentGoalId && agentWorkspace?.goal?.status === 'waiting_user'
        ? agentWorkspace.goal.questions?.find(question => question.status === 'open') : undefined;
    const currentActivityId = currentGoalId ? `goal:${currentGoalId}` : undefined;
    const scopedActivity = activityResult?.projectId === taskId && activityResult.activityId === currentActivityId ? activityResult : undefined;
    const currentActivity = scopedActivity?.value;
    const activitySummaryError = scopedActivity?.error;
    const activityRefreshKey = `${snapshot?.task.revision ?? 0}:${snapshot?.runs.map(r => r.id + r.status + r.updatedAt).join(",") ?? ""}:${conversationEvents.filter(e => e.type.startsWith("tool.")).at(-1)?.sequence ?? 0}:${agentWorkspace?.events.at(-1)?.sequence ?? 0}`;
    const refreshWorkspace = useCallback(async (projectId: string) => {
        const epoch = navigationEpoch.current;
        const request = ++workspaceRequest.current;
        const value = await api.agentWorkspace(projectId);
        if (activeTask.current === projectId && navigationEpoch.current === epoch && request > appliedWorkspaceRequest.current) {
            appliedWorkspaceRequest.current = request;
            setAgentWorkspace(value);
        }
    }, []);
    useEffect(() => {
        if (!taskId || !currentActivityId)
            return;
        let disposed = false;
        const epoch = navigationEpoch.current;
        const currentRequest = () => !disposed && activeTask.current === taskId && navigationEpoch.current === epoch;
        api.activity(taskId, currentActivityId).then(value => {
            if (!currentRequest())
                return;
            if (value.id !== currentActivityId || value.goalId !== currentGoalId)
                throw new Error('Activity does not match the requested goal');
            setActivityResult({ projectId: taskId, activityId: currentActivityId, refreshKey: activityRefreshKey, value });
        }).catch(() => {
            if (currentRequest())
                setActivityResult({ projectId: taskId, activityId: currentActivityId, refreshKey: activityRefreshKey, error: tr("\u4EFB\u52A1\u6458\u8981\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\uFF0C\u53EF\u8FDB\u5165\u4EFB\u52A1\u8BB0\u5F55\u91CD\u8BD5\u3002") });
        });
        return () => { disposed = true; };
    }, [taskId, currentActivityId, currentGoalId, activityRefreshKey]);
    const settleLayout = useCallback((pending: PendingLayout, applied: boolean) => {
        if (pendingLayout.current !== pending)
            return;
        pendingLayout.current = undefined;
        if (applied) {
            setLayoutUndo(pending.undo ? undefined : { taskId: pending.taskId, change: reverseLayout(pending.change) });
            setFitRevision(value => value + 1);
        }
        setError(value => value === layoutConfirmation ? "" : value);
    }, []);
    const refresh = useCallback(async (id = activeTask.current) => {
        if (!id)
            return;
        const epoch = navigationEpoch.current;
        const sequence = ++refreshSequence.current;
        const next = await api.snapshot(id);
        if (activeTask.current === id &&
            navigationEpoch.current === epoch &&
            sequence >= appliedRefresh.current &&
            (!current.current ||
                current.current.task.id !== id ||
                next.task.revision >= current.current.task.revision)) {
            appliedRefresh.current = sequence;
            current.current = next;
            setSnapshot(next);
            const pending = pendingLayout.current;
            if (pending?.recovering && pending.taskId === id && pending.epoch === epoch) {
                const local = draftRef.current;
                const inverse = reverseLayout(pending.change);
                const localMoved = local && !matchesLayout(local, pending.change) && !matchesLayout(local, inverse);
                const applied = matchesLayoutResult(next.task, pending);
                if (localMoved || (!applied && !matchesLayout(next.task.graph, pending.change)))
                    settleLayout(pending, false);
                else if (applied && (!local || matchesLayout(local, inverse)))
                    settleLayout(pending, true);
            }
        }
    }, [settleLayout]);
    const loadTasks = useCallback(async () => {
        const sequence = ++listSequence.current;
        setTasksLoading(true);
        try {
            const result = await api.tasks();
            if (sequence === listSequence.current)
                setTasks(result.tasks.filter(task => !deletedTaskIds.current.has(task.id)));
            return result.tasks;
        }
        finally {
            if (sequence === listSequence.current)
                setTasksLoading(false);
        }
    }, []);
    useEffect(() => {
        void loadTasks().catch((e) => setError(e.message));
    }, [loadTasks]);
    useEffect(() => {
        pendingLayout.current = undefined;
        layoutFlight.current = undefined;
        setLayoutUndo(undefined);
        setLayoutSaving(false);
        setSnapshot(null);
        current.current = null;
        setDraft(null);
        draftRef.current = null;
        base.current = null;
        const messageDraft = taskId ? messageDrafts.current.get(taskId) : undefined;
        setMessage(messageDraft ?? emptyMessage());
        setMultiImage(false);
        setCanvasResult(undefined);
        setGuideOpen(false);
        setActivityResult(undefined);
        setSummaryRequest(undefined);
        setSelectedRunId(undefined);
        setSettings(null);
        setViewing(null);
        setFocus(null);
        setConversationEvents([]);
        setAgentWorkspace(null);
        setEventsError("");
        setCancelling([]);
        setError(navigationMessage.current);
        navigationMessage.current = "";
        setNotice("");
        setSaving(false);
        setBusy(false);
        if (timer.current)
            clearTimeout(timer.current);
        if (!taskId)
            return;
        const epoch = navigationEpoch.current;
        const reportRefreshError = (e: Error) => {
            if (activeTask.current !== taskId || navigationEpoch.current !== epoch)
                return;
            if (e instanceof ApiError && e.status === 404)
                leaveUnavailableTask(taskId, tr("\u4EFB\u52A1\u4E0D\u5B58\u5728\u6216\u5DF2\u88AB\u5220\u9664\uFF0C\u5DF2\u8FD4\u56DE\u4EFB\u52A1\u5217\u8868\u3002"));
            else
                setError(e.message);
        };
        void refresh(taskId).catch(reportRefreshError);
        let disposed = false;
        let recovered = false;
        let recovery: Promise<void> | undefined;
        let recoveredSequence = 0;
        let received: ConversationEvent[] = [];
        const restoreEvents = () => {
            if (recovery)
                return recovery;
            recovery = (async () => {
                let more = true;
                while (more && !disposed) {
                    const result = await api.conversationEvents(taskId, recoveredSequence);
                    if (disposed || activeTask.current !== taskId)
                        return;
                    received = mergeConversationEvents(taskId, received, result.events);
                    setConversationEvents(received);
                    const nextSequence = Math.max(recoveredSequence, ...result.events.filter(item => item.taskId === taskId).map(item => item.sequence));
                    more = result.events.length === 500 && nextSequence > recoveredSequence;
                    recoveredSequence = nextSequence;
                }
                if (!disposed && activeTask.current === taskId) {
                    recovered = true;
                    setEventsError("");
                }
            })().catch((error: Error) => {
                if (!disposed && activeTask.current === taskId)
                    setEventsError(tr("\u5BF9\u8BDD\u8FC7\u7A0B\u6062\u590D\u5931\u8D25\uFF1A{value0}\u3002\u6B63\u5728\u91CD\u8BD5\u3002", { value0: error.message }));
            }).finally(() => { recovery = undefined; });
            return recovery;
        };
        void restoreEvents();
        const restoreWorkspace = () => { void refreshWorkspace(taskId).catch(() => { }); };
        restoreWorkspace();
        const poll = setInterval(() => {
            void refresh(taskId).catch(reportRefreshError);
            void restoreEvents();
            restoreWorkspace();
        }, 2500);
        const events = new EventSource(`/api/tasks/${taskId}/events`);
        const updated = () => { if (!disposed)
            void refresh(taskId).catch(() => { }); };
        const conversationUpdated = (message: Event) => {
            if (disposed || activeTask.current !== taskId)
                return;
            try {
                const event = JSON.parse((message as MessageEvent).data) as ConversationEvent;
                if (!event || event.taskId !== taskId || typeof event.id !== "string" || !Number.isSafeInteger(event.sequence))
                    return;
                const nodeIds = newCanvasFocus(taskId, received, event, recovered ? "live" : "history");
                received = mergeConversationEvents(taskId, received, [event]);
                setConversationEvents(received);
                if (nodeIds) {
                    focusOnCanvas({ nodeId: nodeIds[0], nodeIds, serial: ++serial.current });
                    setLayout(window.innerWidth < 780 ? "canvas" : "both");
                    updated();
                }
            }
            catch {
                setEventsError(tr("\u6536\u5230\u65E0\u6CD5\u8BFB\u53D6\u7684\u5BF9\u8BDD\u4E8B\u4EF6\uFF0C\u6B63\u5728\u4ECE\u5386\u53F2\u6062\u590D\u3002"));
            }
        };
        events.addEventListener("canvas.updated", updated);
        events.addEventListener("task.updated", updated);
        events.addEventListener("run.updated", updated);
        events.addEventListener("node-run.updated", updated);
        events.addEventListener("conversation.event", conversationUpdated);
        events.addEventListener("workspace.updated", restoreWorkspace);
        events.addEventListener("task.deleted", message => {
            if (disposed || activeTask.current !== taskId)
                return;
            try {
                if (JSON.parse((message as MessageEvent).data).id === taskId)
                    leaveUnavailableTask(taskId, tr("\u6B64\u4EFB\u52A1\u5DF2\u5728\u5176\u4ED6\u7A97\u53E3\u5220\u9664\uFF0C\u5DF2\u8FD4\u56DE\u4EFB\u52A1\u5217\u8868\u3002"));
            }
            catch { /* A following snapshot also detects deletion. */ }
        });
        events.addEventListener("open", restoreEvents);
        return () => {
            disposed = true;
            clearInterval(poll);
            events.close();
            if (timer.current)
                clearTimeout(timer.current);
        };
    }, [taskId, refresh, refreshWorkspace]);
    async function perform(action: () => Promise<unknown>) {
        const initiatedTask = activeTask.current;
        const epoch = navigationEpoch.current;
        const isCurrent = () => activeTask.current === initiatedTask && navigationEpoch.current === epoch;
        setBusy(true);
        setError("");
        setNotice("");
        try {
            await action();
            if (isCurrent())
                await refresh();
        }
        catch (e) {
            if (isCurrent())
                setError((e as Error).message);
        }
        finally {
            if (isCurrent())
                setBusy(false);
        }
    }
    async function saveCandidate(id: string) {
        const epoch = navigationEpoch.current;
        const isCurrent = () => activeTask.current === id && navigationEpoch.current === epoch;
        const candidate = draftRef.current, initial = base.current;
        if (!isCurrent() || !candidate || !initial)
            return;
        setSaving(true);
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                if (!isCurrent())
                    return;
                const latest: Snapshot | null = attempt
                    ? await api.snapshot(id)
                    : current.current;
                if (!isCurrent() || !latest || latest.task.id !== id)
                    return;
                const merged = mergeGraph(initial, candidate, latest.task.graph), operations = diffGraph(latest.task.graph, merged);
                if (!operations.length) {
                    if (draftRef.current === candidate) {
                        draftRef.current = null;
                        setDraft(null);
                        base.current = null;
                    }
                    return;
                }
                try {
                    const sharedOperations = sharedInputOperations(latest.task.graph, operations);
                    for (const operation of operations) {
                        const node = operation.type === "add_node" ? operation.node : operation.type === "update_node" && (operation.data?.config || operation.data?.inputsValues) ? merged.nodes.find(item => item.id === operation.id) : undefined;
                        const definition = node && definitions.find(item => item.type === node.type && item.version === (node.definitionVersion ?? 1));
                        if (node && definition) {
                            const validation = nodeValidationErrors(node, definition, "save");
                            if (validation.length)
                                throw new Error(`${node.data.label}：${validation.map(item => item.message).join("；")}`);
                        }
                    }
                    const saved = await api.graph(id, latest.task.revision, sharedOperations);
                    if (!isCurrent())
                        return;
                    setSnapshot((s) => (s ? { ...s, task: saved } : s));
                    current.current = { ...latest, task: saved };
                    if (draftRef.current === candidate) {
                        draftRef.current = null;
                        setDraft(null);
                        base.current = null;
                    }
                    else if (draftRef.current) {
                        const remaining = continueDraft(candidate, draftRef.current, saved.graph);
                        base.current = saved.graph;
                        draftRef.current = remaining;
                        setDraft(remaining);
                    }
                    setError("");
                    return;
                }
                catch (e) {
                    if (!(e instanceof ApiError) || e.status !== 409 || attempt === 1)
                        throw e;
                }
            }
        }
        catch (e) {
            if (isCurrent())
                setError((e as Error).message);
        }
        finally {
            if (isCurrent())
                setSaving(false);
        }
    }
    function editGraph(graph: Workflow) {
        const snap = current.current;
        if (!snap)
            return;
        if (!base.current)
            base.current = structuredClone(snap.task.graph);
        setDraft(graph);
        draftRef.current = graph;
        if (timer.current)
            clearTimeout(timer.current);
        const id = snap.task.id;
        timer.current = setTimeout(() => {
            saveChain.current = saveChain.current.then(() => saveCandidate(id));
        }, 450);
    }
    async function applyOperations(operations: GraphOperation[]) {
        const snap = current.current;
        const epoch = navigationEpoch.current;
        if (!snap)
            throw new Error(tr("\u4EFB\u52A1\u5C1A\u672A\u52A0\u8F7D"));
        if (draftRef.current)
            throw new Error(tr("\u8BF7\u5148\u4FDD\u5B58\u753B\u5E03\u4FEE\u6539\uFF0C\u518D\u8C03\u6574\u8282\u70B9\u53C2\u6570"));
        const task = await api.graph(snap.task.id, snap.task.revision, operations);
        if (activeTask.current !== snap.task.id || navigationEpoch.current !== epoch)
            throw new Error(tr("\u5DF2\u5207\u6362\u4EFB\u52A1\uFF0C\u5148\u524D\u4FEE\u6539\u5DF2\u4FDD\u5B58\u5230\u539F\u4EFB\u52A1"));
        current.current = { ...snap, task };
        setSnapshot(current.current);
    }
    async function flushGraph(id: string) {
        const epoch = navigationEpoch.current;
        if (timer.current)
            clearTimeout(timer.current);
        saveChain.current = saveChain.current.then(() => saveCandidate(id));
        await saveChain.current;
        if (activeTask.current !== id || navigationEpoch.current !== epoch)
            throw new Error(tr("\u4EFB\u52A1\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u65B0\u64CD\u4F5C"));
        if (draftRef.current)
            throw new Error(tr("\u753B\u5E03\u4FEE\u6539\u5C1A\u672A\u4FDD\u5B58\uFF0C\u8BF7\u5148\u5904\u7406\u51B2\u7A81\u518D\u7EE7\u7EED"));
    }
    async function arrangeWorkspace(undo = false) {
        const id = activeTask.current;
        const epoch = navigationEpoch.current;
        const isCurrent = () => activeTask.current === id && navigationEpoch.current === epoch;
        if (!id || layoutFlight.current)
            return;
        const undoChange = layoutUndo?.taskId === id ? layoutUndo.change : undefined;
        let pending: PendingLayout | undefined;
        let retried = false;
        const flight = Symbol();
        layoutFlight.current = flight;
        setLayoutSaving(true);
        try {
            await flushGraph(id);
            const earlier = pendingLayout.current;
            if (earlier?.recovering && earlier.taskId === id && earlier.epoch === epoch) {
                const checked = await refresh(id).then(() => true, () => false);
                if (!checked || !isCurrent() || pendingLayout.current !== earlier)
                    return;
                // An explicit retry can send the same guarded positions if the
                // latest read still has the original coordinates.
                if (earlier.undo !== undo || !matchesLayout(current.current!.task.graph, earlier.change))
                    return;
                pending = earlier;
                retried = true;
            }
            const snap = current.current!;
            const before = snap.task.graph;
            if (!pending && undo && (!undoChange || !matchesLayout(before, undoChange))) {
                setLayoutUndo(undefined);
                return;
            }
            const geometry = pending || undo ? undefined : readCanvasGeometry.current?.();
            const change = pending?.change ?? (undo && undoChange ? undoChange
                : layoutChange(before, arrangeCanvas(before, geometry?.measurements, geometry?.viewport)));
            if (!change.positions.some(({ expectedPosition, position }) => expectedPosition.x !== position.x || expectedPosition.y !== position.y)) {
                setFitRevision(value => value + 1);
                return;
            }
            pending ??= { taskId: id, epoch, revision: snap.task.revision, change, undo, recovering: false };
            pendingLayout.current = pending;
            const saved = await api.graph(id, pending.revision, [pending.change]);
            if (!isCurrent())
                return;
            if (!matchesLayoutResult(saved, pending))
                throw new Error(layoutConfirmation);
            const latest = current.current!;
            if (saved.revision >= latest.task.revision) {
                current.current = { ...latest, task: saved };
                setSnapshot(current.current);
            }
            settleLayout(pending, matchesLayoutResult(current.current!.task, pending));
        }
        catch (e) {
            if (!isCurrent() || (pending && pendingLayout.current !== pending))
                return;
            const rejected = e instanceof ApiError && e.status >= 400 && e.status < 500;
            if (pending && pendingLayout.current === pending && (!rejected || (retried && e.status === 409))) {
                pending.recovering = true;
                setError(layoutConfirmation);
                await refresh(id).catch(() => { });
                // A retry can conflict after the original PATCH was applied. The read
                // above settles that success first. A rejected old plan must not replay.
                if (rejected && pendingLayout.current === pending) {
                    settleLayout(pending, false);
                    setLayoutUndo(undefined);
                    setError(e.message);
                }
                return;
            }
            if (pending)
                settleLayout(pending, false);
            if (rejected && e.status === 409) {
                setLayoutUndo(undefined);
                await refresh(id).catch(() => { });
            }
            if (isCurrent())
                setError((e as Error).message);
        }
        finally {
            if (layoutFlight.current === flight) {
                layoutFlight.current = undefined;
                setLayoutSaving(false);
            }
        }
    }
    async function changeTask(nextId: string | null, mode: "push" | "pop" = "push") {
        pendingNavigation.current = { id: nextId, mode };
        if (navigationPending.current)
            return;
        navigationPending.current = true;
        setSwitching(true);
        try {
            while (pendingNavigation.current) {
                let target = pendingNavigation.current;
                pendingNavigation.current = null;
                const previousId = activeTask.current;
                if (previousId !== target.id && previousId) {
                    await flushGraph(previousId);
                    messageDrafts.current.set(previousId, currentMessage.current);
                    const saved = current.current?.task;
                    if (saved)
                        setTasks(list => list.map(task => task.id === saved.id ? saved : task));
                }
                // Several back/forward actions during a save resolve to the latest URL.
                if (pendingNavigation.current) {
                    target = pendingNavigation.current;
                    pendingNavigation.current = null;
                }
                if (target.mode === "push")
                    writeTaskUrl(target.id, "push");
                if (activeTask.current === target.id) {
                    if (target.mode === "pop")
                        setProjectView(projectViewFromUrl());
                    continue;
                }
                navigationEpoch.current++;
                activeTask.current = target.id;
                current.current = null;
                setSnapshot(null);
                setTaskId(target.id);
                setProjectView(target.mode === "pop" ? projectViewFromUrl() : "canvas");
                setResourceOpen(false);
                setAddOpen(false);
                setDownstream(undefined);
                setError("");
                if (!target.id)
                    void loadTasks().catch(e => {
                        if (!activeTask.current)
                            setError(e.message);
                    });
            }
        }
        catch (e) {
            pendingNavigation.current = null;
            writeTaskUrl(activeTask.current, "replace");
            setError((e as Error).message);
        }
        finally {
            navigationPending.current = false;
            setSwitching(false);
        }
    }
    const navigate = useRef(changeTask);
    navigate.current = changeTask;
    useEffect(() => {
        const onPopState = () => void navigate.current(taskFromUrl(window.location.href), "pop");
        window.addEventListener("popstate", onPopState);
        return () => window.removeEventListener("popstate", onPopState);
    }, []);
    function leaveUnavailableTask(id: string, message: string) {
        deletedTaskIds.current.add(id);
        setTasks(items => items.filter(task => task.id !== id));
        if (activeTask.current !== id)
            return;
        pendingNavigation.current = null;
        navigationEpoch.current++;
        navigationMessage.current = message;
        activeTask.current = null;
        current.current = null;
        writeTaskUrl(null, "replace");
        setSnapshot(null);
        setTaskId(null);
        setResourceOpen(false);
        setAddOpen(false);
        void loadTasks().catch(() => { });
    }
    async function deleteTask(task: Task) {
        if (deletingTaskIds.current.has(task.id) || !window.confirm(tr("\u5220\u9664\u4EFB\u52A1\u300C{value0}\u300D\uFF1F\u5220\u9664\u540E\u5C06\u65E0\u6CD5\u4ECE\u4EFB\u52A1\u5217\u8868\u6253\u5F00\u3002", { value0: task.title })))
            return;
        deletingTaskIds.current.add(task.id);
        setDeletingTasks([...deletingTaskIds.current]);
        const epoch = navigationEpoch.current;
        try {
            await api.deleteTask(task.id);
            deletedTaskIds.current.add(task.id);
            messageDrafts.current.delete(task.id);
            setTasks(items => items.filter(item => item.id !== task.id));
            if (activeTask.current === task.id)
                leaveUnavailableTask(task.id, tr("\u4EFB\u52A1\u5DF2\u5220\u9664\uFF0C\u5DF2\u8FD4\u56DE\u4EFB\u52A1\u5217\u8868\u3002"));
        }
        catch (e) {
            if (e instanceof ApiError && e.status === 404)
                leaveUnavailableTask(task.id, tr("\u4EFB\u52A1\u5DF2\u4E0D\u5B58\u5728\u3002"));
            else if (navigationEpoch.current === epoch)
                setError(e instanceof ApiError && e.code === "TASK_HAS_ACTIVE_RUNS"
                    ? tr("\u8FD9\u4E2A\u4EFB\u52A1\u4ECD\u6709\u6392\u961F\u6216\u8FD0\u884C\u4E2D\u7684\u64CD\u4F5C\u3002\u8BF7\u5148\u6253\u5F00\u4EFB\u52A1\u505C\u6B62\u8FD0\u884C\uFF0C\u7ED3\u675F\u540E\u518D\u5220\u9664\u3002") : (e as Error).message);
        }
        finally {
            deletingTaskIds.current.delete(task.id);
            setDeletingTasks([...deletingTaskIds.current]);
        }
    }
    async function removeNodes(ids: string[]) {
        const id = activeTask.current;
        if (!id)
            return;
        await flushGraph(id);
        const plan = planNodeDeletion(current.current!.task.graph, ids);
        if (!plan.operations.length)
            return;
        if (plan.affected.length && !window.confirm(tr("\u5220\u9664\u6240\u9009\u8282\u70B9\u5C06\u540C\u65F6\u6E05\u7A7A\u4EE5\u4E0B\u5F15\u7528\u5B57\u6BB5\uFF1A\n{value0}\n\n\u8FD9\u4E9B\u4E0B\u6E38\u8282\u70B9\u548C\u5DF2\u6709\u7ED3\u679C\u4F1A\u4FDD\u7559\u3002\u786E\u8BA4\u5220\u9664\uFF1F", { value0: plan.affected.map(item => `${item.label}：${item.fields.map(path => { const [group, key] = path.split("."); return `${group === "config" ? tr("\u53C2\u6570") : tr("\u8F93\u5165")}「${fieldLabels[key] ?? key}」`; }).join("、")}`).join("\n") })))
            return;
        await applyOperations(plan.operations);
        setMessage(old => old.node && ids.includes(old.node.id) ? { ...old, node: null } : old);
        setSettings(node => node && ids.includes(node.id) ? null : node);
    }
    async function uploadFiles(id: string, files: File[]) {
        const epoch = navigationEpoch.current;
        await flushGraph(id);
        const uploaded = await api.upload(id, files);
        if (activeTask.current !== id || navigationEpoch.current !== epoch)
            return;
        const snap = current.current;
        if (snap && uploaded.task.revision >= snap.task.revision) {
            current.current = { ...snap, task: uploaded.task, assets: [...snap.assets, ...uploaded.assets.filter(asset => !snap.assets.some(old => old.id === asset.id))] };
            setSnapshot(current.current);
        }
        setNotice(tr("\u7D20\u6750\u5DF2\u4E0A\u4F20"));
        return uploaded.assets;
    }
    const submitCanvas: CanvasSubmit = async (intent, revision, validate) => {
        const id = taskId, epoch = navigationEpoch.current;
        const check = () => { if (!id || activeTask.current !== id || navigationEpoch.current !== epoch)
            throw new Error(tr("\u9879\u76EE\u5DF2\u5207\u6362\uFF0C\u8BF7\u5728\u539F\u9879\u76EE\u67E5\u770B\u5904\u7406\u8BB0\u5F55\u3002")); };
        check();
        await flushGraph(id!);
        check();
        const fingerprint = canvasIntentKey(intent);
        const key = JSON.stringify([id, intent.kind, intent.kind === "operation" ? intent.node.type : intent.kind === "retry" ? intent.runId : intent.contentId]);
        if (intent.kind === "operation" && !canvasAttempts.has(key)) {
            await refresh(id!);
            check();
        }
        let attempt = canvasAttempts.get(key);
        if (attempt && canvasIntentKey(attempt.intent) !== fingerprint)
            throw new Error(tr("\u4E0A\u4E00\u6B21\u63D0\u4EA4\u7684\u56DE\u6267\u5F85\u6838\u5B9E\u3002\u8BF7\u5148\u5728\u8FD0\u884C\u8BB0\u5F55\u67E5\u770B\u539F\u8BF7\u6C42\uFF0C\u6216\u7528\u539F\u53C2\u6570\u67E5\u8BE2\u540C\u4E00\u8BF7\u6C42\u3002"));
        if (attempt && canvasInFlight.current.has(attempt.requestId))
            throw new Error(tr("\u540C\u4E00\u8BF7\u6C42\u6B63\u5728\u63D0\u4EA4\uFF0C\u8BF7\u7B49\u5F85\u670D\u52A1\u7AEF\u56DE\u6267\u3002"));
        if (!attempt) {
            if (intent.kind === "operation") {
                const latest = current.current!;
                validate?.(latest);
                const operation = intent;
                const sources = (operation.edges ?? []).filter(edge => edge.targetNodeID === operation.node.id).map(edge => edge.sourceNodeID);
                sources.push(...documentPlacementSources(operation.node, latest.assets));
                intent = { ...operation, node: placeNode(latest.task.graph, operation.node, readCanvasGeometry.current?.(), sources) };
                if (!operation.run && !validate)
                    revision = latest.task.revision;
            }
            attempt = { taskId: id!, requestId: crypto.randomUUID(), revision, intent };
            canvasAttempts.set(key, attempt);
            saveAttempts();
        }
        canvasInFlight.current.add(attempt.requestId);
        const clear = () => { canvasAttempts.delete(key); saveAttempts(); };
        try {
            const receipt = await api.canvasCommand(id!, attempt.intent, attempt.requestId, attempt.revision);
            check();
            await refresh(id!);
            check();
            clear();
            const selection = attempt.intent;
            if (selection.kind === "select") {
                const chosen = current.current?.canvasImages?.find(item => item.id === selection.contentId && item.current.assetId === selection.assetId);
                if (chosen)
                    setMessage(old => old !== message || old.text || !old.images.some(item => item.id === chosen.id && item.current.assetId === selection.expectedCurrentAssetId)
                        ? old : { ...old, images: old.images.map(item => item.id === chosen.id ? chosen : item) });
            }
            return receipt;
        }
        catch (e) {
            if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
                clear();
                await refresh(id!).catch(() => { });
                if (intent.kind === "operation" && intent.run && e.code === "REVISION_CONFLICT")
                    throw new Error(tr("\u5DE5\u4F5C\u6D41\u5185\u5BB9\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4\u8F93\u5165\u540E\u518D\u8FD0\u884C\u3002"));
                throw e;
            }
            check();
            await refresh(id!).catch(() => { });
            const workspace = await api.agentWorkspace(id!).catch(() => undefined);
            check();
            const receipt = knownReceipt({ taskId: id!, requestId: attempt.requestId, kind: intent.kind }, workspace?.events ?? [], current.current?.runs ?? []);
            if (receipt) {
                clear();
                return receipt;
            }
            throw new Error(tr("\u63D0\u4EA4\u56DE\u6267\u5C1A\u672A\u786E\u8BA4\u3002\u8BF7\u67E5\u770B\u539F\u8FD0\u884C\u8BB0\u5F55\uFF0C\u6216\u8FD4\u56DE\u753B\u5E03\u540E\u7528\u539F\u8BF7\u6C42\u7F16\u53F7\u786E\u8BA4\u63D0\u4EA4\u3002"));
        }
        finally {
            canvasInFlight.current.delete(attempt.requestId);
            refreshAttempts(n => n + 1);
        }
    };
    function cite(node: WorkflowNode, target?: {
        assetId: string;
        contentId?: string;
    }) {
        if (target) {
            const asset = current.current?.assets.find(a => a.id === target.assetId);
            if (asset)
                citeAsset(asset, target.contentId);
            return;
        }
        setProjectView("canvas");
        const snap = current.current;
        const pinned = focus?.nodeId === node.id ? snap?.assets.find(asset => asset.id === focus.assetId) : undefined;
        const record = snap ? nodeExecution(node.id, draftRef.current ?? snap.task.graph, snap.nodeRuns ?? [], snap.runs).record : undefined;
        const outputIds = outputAssetIds(record?.outputs);
        const images = snap?.assets.filter(asset => asset.mimeType.startsWith("image/") && (outputIds.includes(asset.id) || (node.type === "input" && asset.nodeId === node.id && asset.kind === "source"))) ?? [];
        const slots = snap?.canvasImages?.filter(i => i.nodeId === node.id) ?? [];
        editMessage({ images: pinned ? [] : slots, node, asset: pinned ?? (!slots.length && images.length === 1 ? images[0] : null), picture: undefined });
        if (layout === "canvas")
            setLayout(window.innerWidth < 780 ? "chat" : "both");
        setTimeout(() => requestInput.current?.focus(), 0);
    }
    function focusOnCanvas(next: CanvasFocus) {
        setFocus(next);
    }
    function locate(ref: ResultRef) {
        if (!snapshot)
            return;
        const result = resolveResult(ref, snapshot.assets, snapshot.task.graph);
        if (!result.asset) {
            setError(tr("\u8FD9\u4E2A\u7ED3\u679C\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6"));
            return;
        }
        if (!result.node) {
            setViewing(result.asset);
            setError(tr("\u539F\u8282\u70B9\u5DF2\u5220\u9664\uFF0C\u5DF2\u6253\u5F00\u4FDD\u7559\u7684\u5386\u53F2\u7ED3\u679C\u3002"));
            return;
        }
        setProjectView("canvas");
        setLayout(window.innerWidth < 780 ? "canvas" : "both");
        focusOnCanvas({ ...ref, serial: ++serial.current });
    }
    function showRun(runId: string) {
        setSelectedRunId(runId);
        setProjectView("runs");
    }
    async function openActivities(id?: string) {
        if (!taskId)
            return;
        const epoch = navigationEpoch.current;
        try {
            await flushGraph(taskId);
            if (activeTask.current !== taskId || navigationEpoch.current !== epoch)
                return;
            window.history.pushState(null, "", activityUrl(window.location.href, { id, tab: "results" }));
            setActivityEntry(n => n + 1);
            setProjectView("activities");
        }
        catch (e) {
            setError((e as Error).message);
        }
    }
    async function stopActivityGoal(goalId = currentActivity?.goalId) {
        if (!taskId)
            return;
        const id = taskId, epoch = navigationEpoch.current;
        await api.stopGoal(id, goalId);
        if (activeTask.current !== id || navigationEpoch.current !== epoch)
            return;
        await refreshWorkspace(id);
        await refresh(id);
    }
    function activityCanvas(nodeId?: string, assetId?: string) {
        const url = new URL(window.location.href);
        for (const key of ["view", "activity", "tab", "asset", "version"])
            url.searchParams.delete(key);
        window.history.pushState(null, "", url.href);
        setProjectView("canvas");
        if (nodeId) {
            const graph = draftRef.current ?? current.current?.task.graph;
            if (!graph?.nodes.some(n => n.id === nodeId)) {
                setError(tr("\u539F\u8282\u70B9\u5DF2\u5220\u9664\uFF0C\u5386\u53F2\u6210\u679C\u4ECD\u53EF\u67E5\u770B\u3002"));
                return;
            }
            setLayout(window.innerWidth < 780 ? "canvas" : "both");
            focusOnCanvas({ nodeId, assetId, serial: ++serial.current });
        }
    }
    function showTaskSummary(activity: ActivityDetail, projectionIsCurrent: boolean) {
        if (!taskId || snapshot?.task.id !== taskId || switching)
            return;
        const reply = findTaskSummaryMessage(taskId, activity, coordinator.messages, conversationEvents, snapshot.runs, projectionIsCurrent);
        setSummaryRequest({
            projectId: taskId,
            currentGoalId: activity.id === currentActivityId ? currentGoalId : undefined,
            targetId: reply ? chatMessageId(reply.id) : taskRecordId,
            record: reply ? undefined : activity,
        });
        if (projectView !== 'canvas')
            activityCanvas();
        setLayout(previous => window.innerWidth < 780 ? 'chat' : previous === 'canvas' ? 'both' : previous);
    }
    function continueActivity(activity: ActivityDetail, output?: ActivityOutput, questionId?: string) {
        if (!activity.goalId || (!activity.canContinue && !activity.canStop)) {
            setError(activity.continueBlockedReason ?? tr("\u8BF7\u5148\u6838\u5BF9\u5F53\u524D\u4EFB\u52A1\u72B6\u6001"));
            return;
        }
        editMessage({ images: [], picture: undefined, activity: { goalId: activity.goalId, continued: activity.canContinue, questionId },
            asset: current.current?.assets.find(a => a.id === output?.assetId) ?? null,
            node: current.current?.task.graph.nodes.find(n => n.id === output?.nodeId) ?? null });
        activityCanvas();
        setLayout(window.innerWidth < 780 ? "chat" : "both");
        setTimeout(() => requestInput.current?.focus(), 0);
    }
    async function reviewActivity(activity: ActivityDetail, mode: import('./generated/contracts').DeliveryReviewMode) {
        if (!taskId)
            throw new Error(tr("\u8BF7\u5148\u6253\u5F00\u9879\u76EE"));
        const id = taskId;
        if (reviewPending(id, activity.id))
            throw new Error(tr("\u6B64\u4EFB\u52A1\u7684\u68C0\u67E5\u6B63\u5728\u63D0\u4EA4\uFF0C\u8BF7\u7B49\u5F85\u56DE\u6267\u3002"));
        const input = reviewActivityRequest(activity, mode);
        const {message: _generatedMessage,...reviewScope}=input;
        const key = JSON.stringify([id, activity.id, reviewScope]);
        const attempt = reviews.current.get(key)?.attempt ?? prepareChatAttempt(undefined, input);
        const entry = { project: id, activity: activity.id, attempt, pending: true };
        reviews.current.set(key, entry);
        refreshReviewButtons(value => value + 1);
        try {
            const { message, nodeIds, ...options } = attempt.request;
            const { run } = await api.chat(id, message, nodeIds ?? [], options);
            reviews.current.delete(key);
            void refresh(id).catch(() => { });
            return "goal:" + run.goalId;
        }
        catch (error) {
            if (error instanceof ApiError && error.status >= 400 && error.status < 500)
                reviews.current.delete(key);
            else
                entry.pending = false;
            throw error;
        }
        finally {
            refreshReviewButtons(value => value + 1);
        }
    }
    function focusNodes(ids: string[]) {
        const available = ids.filter(id => (draftRef.current ?? current.current?.task.graph)?.nodes.some(node => node.id === id));
        if (!available.length) {
            setError(tr("\u5173\u8054\u8282\u70B9\u5DF2\u4E0D\u5B58\u5728\uFF0C\u6267\u884C\u8BB0\u5F55\u548C\u7D20\u6750\u4ECD\u53EF\u67E5\u770B\u3002"));
            return;
        }
        setProjectView("canvas");
        setLayout(window.innerWidth < 780 ? "canvas" : "both");
        focusOnCanvas({ nodeId: available[0], nodeIds: available, serial: ++serial.current });
    }
    function citeAsset(asset: Asset, contentId?: string) {
        const view = current.current?.canvasImages?.find(i => i.id === contentId && i.versions.some(v => v.assetId === asset.id));
        if (contentId && !view) {
            setViewing(null);
            setError(tr("\u8FD9\u4E2A\u753B\u5E03\u4F4D\u7F6E\u5DF2\u65E0\u6CD5\u5F15\u7528\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u56FE\u7247\u3002"));
            return;
        }
        editMessage({ images: [], asset, node: current.current?.task.graph.nodes.find(node => node.id === (view?.nodeId ?? asset.nodeId)) ?? null,
            picture: view ? { contentId: view.id, assetId: asset.id, ...(asset.version !== undefined ? { version: asset.version } : {}) } : undefined });
        setProjectView("canvas");
        setLayout(window.innerWidth < 780 ? "chat" : "both");
        setViewing(null);
        setTimeout(() => requestInput.current?.focus(), 0);
    }
    function browseImages(node:WorkflowNode,initialAssetId?:string) {
        if(!taskId)return;
        const key=JSON.stringify([taskId,node.id]);
        setGallery({taskId,nodeId:node.id,initialAssetId,initial:gallerySessions.current.get(key)??emptyGalleryState()});
    }
    function useGalleryImages(items:GalleryImage[],mode:'chat'|'operation') {
        if(mode==='chat'&&items.length>GALLERY_CHAT_LIMIT)throw new Error(tr('对话最多引用 {limit} 张图片，请减少选择后再引用。',{limit:GALLERY_CHAT_LIMIT}));
        const latest=current.current;
        if(!gallery||!latest||latest.task.id!==gallery.taskId||activeTask.current!==gallery.taskId)
            throw new Error(tr('当前项目已切换，请重新打开图片库。'));
        const record=nodeExecution(gallery.nodeId,latest.task.graph,latest.nodeRuns,latest.runs).record;
        const now=nodeGalleryImages(gallery.nodeId,latest.assets,latest.canvasImages??[],outputAssetIds(record?.outputs,{preserveDuplicates:true}));
        const selected=gallerySelection(now,items.map(galleryImageKey));
        if(selected.staleCount||selected.items.length!==items.length||!latest.task.graph.nodes.some(n=>n.id===gallery.nodeId))
            throw new Error(tr('图片或版本已变化，请在图片库中重新选择。'));
        const views=selected.items.flatMap(item=>item.view?[item.view]:[]);
        if(views.length!==items.length){
            if(mode==='chat'&&items.length===1){setGallery(null);citeAsset(selected.items[0].asset);return;}
            throw new Error(tr('此结果尚未关联画布位置，请逐张引用到对话。'));
        }
        setGallery(null);
        setFocus(null);
        setProjectView('canvas');
        if(mode==='operation'){setOperationImages({taskId:gallery.taskId,images:views.map(i=>({...i,current:{...i.current}}))});setDownstream(undefined);setAddOpen(true);setLayout(old=>window.innerWidth<780?'canvas':old==='chat'?'both':old);}
        else {editMessage({images:views,node:null,asset:null,picture:undefined});setLayout(window.innerWidth<780?'chat':'both');setTimeout(()=>requestInput.current?.focus(),0);}
    }
    async function saveProjectName(){
        if(!rename||renameFlight.current)return;const target=rename;
        renameFlight.current=true;setRenaming(true);setRenameError('');
        try{
            await flushGraph(target.id);const latest=current.current;
            if(latest?.task.id!==target.id)throw new Error(tr('项目已切换，请返回原项目后重试。'));
            await api.rename(target.id,latest.task.revision,target.title.trim());
            await refresh(target.id);await loadTasks();if(activeTask.current===target.id)setRename(null);
        }catch(e){setRenameError((e as Error).message);}finally{renameFlight.current=false;setRenaming(false);}
    }
    function discardFirstRejected(){
        const attempt=firstAttempt.current;if(firstFlight.current||!attempt||!discardRejectedFile(attempt))return;
        setFirstDraft(old=>({...old,files:[...attempt.files]}));setFirstError('');setFirstPhase('已移除未上传的文件，可继续其余内容。');
    }
    async function startFirstCreation(manual=false) {
        if(firstFlight.current)return;
        firstFlight.current=true;setFirstBusy(true);setFirstError('');const entryEpoch=navigationEpoch.current;
        try{
            if(!manual&&firstDraft.message.trim()&&!firstAttempt.current){
                const settings=await api.modelSettings();
                const main=settings.catalog.profiles.find(p=>p.id===settings.bindings.main);
                if(!main?.available||main.capabilities.tools!=='supported'){
                    awaitingConnection.current=true;setModelSettingsOpen(true);setFirstError(tr('先连接对话模型，创作目标和素材会保留。'));return;
                }
            }
            firstAttempt.current??=creationAttempt(crypto.randomUUID(),firstDraft.message,firstDraft.files,getLocale());
            const attempt=firstAttempt.current;
            if(manual)attempt.message='';
            const id=await beginCreation(attempt,{
                create:async body=>{setFirstPhase('正在建立项目…');return api.create(body);},
                upload:async(id,file,requestId)=>{setFirstPhase('正在上传素材…');return (await api.upload(id,[file],requestId)).assets;},
                chat:async(id,text,contextRefs,requestId,locale)=>{setFirstPhase('正在提交创作要求…');return api.chat(id,text,[],{contextRefs,requestId,locale});},
            });
            await loadTasks();
            if(navigationEpoch.current!==entryEpoch)return;
            await changeTask(id);
            firstAttempt.current=undefined;setFirstDraft({message:'',files:[]});setFirstPhase('');
            if(manual){setAddOpen(true);setLayout('canvas');}
        }catch(e){setFirstError((e as Error).message);setFirstPhase('已确认的项目与上传记录会保留，可核对后继续。');}
        finally{firstFlight.current=false;setFirstBusy(false);}
    }
    async function send() {
        if (!taskId || !request.trim() || busy || switching)
            return;
        const text = request;
        const epoch = navigationEpoch.current;
        await perform(async () => {
            await flushGraph(taskId);
            const latest = current.current;
            if (latest?.task.id !== taskId || epoch !== navigationEpoch.current)
                return;
            if (stalePictureLabels(message, latest).length)
                throw new Error(tr("\u56FE\u7247\u4F4D\u7F6E\u6216\u7248\u672C\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8981\u5F15\u7528\u7684\u56FE\u7247\u3002"));
            const pictures = chosenImages;
            const references = pictures.length ? chatImageRefs(pictures) : {
                contextRefs: contextAsset ? [{ assetId: contextAsset.id, ...(contextAsset.version !== undefined ? { version: contextAsset.version } : {}) }] : [],
                ...(pinnedPicture ? { canvasContext: [pinnedPicture] } : {})
            };
            const replyContext = currentQuestion && currentGoalId
                ? { goalId: currentGoalId, continued: false, questionId: currentQuestion.id } : undefined;
            const input = { message: text, nodeIds: pictures.length ? [...new Set(pictures.map(i => i.nodeId))] : context ? [context.id] : [],
                ...references,
                ...activityMessageScope(activityContext ?? replyContext) };
            const attempt = prepareChatAttempt(chatAttempts.current.get(taskId), input);
            chatAttempts.current.set(taskId, attempt);
            const {message:submittedText,nodeIds:submittedNodes,...submittedOptions}=attempt.request;
            await api.chat(taskId, submittedText, submittedNodes ?? [], submittedOptions);
            if (chatAttempts.current.get(taskId) === attempt)
                chatAttempts.current.delete(taskId);
            const parked = messageDrafts.current.get(taskId);
            if (parked)
                messageDrafts.current.set(taskId, clearSubmittedFields(parked, message));
            if (activeTask.current === taskId)
                setMessage(old => clearSubmittedFields(old, message));
        });
    }
    async function saveWorkflow() {
        if (!snapshot || workflowSavePending.current)
            return;
        const { id, title } = snapshot.task;
        const name = window.prompt(tr("\u4E3A\u8FD9\u4E2A\u53EF\u590D\u7528\u5DE5\u4F5C\u6D41\u547D\u540D"), title)?.trim();
        if (!name)
            return;
        const epoch = navigationEpoch.current;
        workflowSavePending.current = true;
        setWorkflowSaving(true);
        try {
            await perform(async () => {
                await flushGraph(id);
                const latest = current.current;
                if (navigationEpoch.current !== epoch || latest?.task.id !== id)
                    return;
                await api.saveWorkflow(name, latest.task.graph);
                if (navigationEpoch.current === epoch)
                    setNotice(tr("\u5DE5\u4F5C\u6D41\u300C{value0}\u300D\u5DF2\u4FDD\u5B58\uFF0C\u53EF\u5728\u8D44\u6E90\u5E93\u4E2D\u52A0\u8F7D\u3002", { value0: name }));
            });
        }
        finally {
            workflowSavePending.current = false;
            setWorkflowSaving(false);
        }
    }
    async function cancelRun(runId: string) {
        const initiatedTask = activeTask.current;
        const epoch = navigationEpoch.current;
        const isCurrent = () => activeTask.current === initiatedTask && navigationEpoch.current === epoch;
        if (cancelling.includes(runId))
            return;
        setCancelling(ids => [...ids, runId]);
        try {
            const { run } = await api.cancelRun(runId);
            if (!isCurrent())
                return;
            setSnapshot(value => value && value.task.id === initiatedTask ? { ...value, runs: value.runs.map(item => item.id === run.id ? run : item) } : value);
            await refresh(initiatedTask);
        }
        catch (error) {
            if (isCurrent())
                setError((error as Error).message);
        }
        finally {
            if (isCurrent())
                setCancelling(ids => ids.filter(id => id !== runId));
        }
    }
    function editFailedNode(nodeId: string) {
        const node = (draftRef.current ?? current.current?.task.graph)?.nodes.find(item => item.id === nodeId);
        if (!node) {
            setError(tr("\u6B64\u8282\u70B9\u5DF2\u4E0D\u5B58\u5728\uFF0C\u5386\u53F2\u7ED3\u679C\u4ECD\u53EF\u67E5\u770B\u3002"));
            return;
        }
        setProjectView("canvas");
        focusOnCanvas({ nodeId, nodeIds: [nodeId], serial: ++serial.current });
        setLayout(window.innerWidth < 780 ? "canvas" : "both");
        setSettings(node);
    }
    function validateNodeForRun(node: WorkflowNode) {
        const definition = definitions.find(item => item.type === node.type && item.version === (node.definitionVersion ?? 1));
        if (!definition)
            throw new Error(tr("\u8282\u70B9\u300C{value0}\u300D\u7684\u5B9A\u4E49\u5C1A\u672A\u52A0\u8F7D\uFF0C\u8BF7\u5148\u5237\u65B0\u76EE\u5F55\u3002", { value0: node.data.label }));
        const validation = nodeValidationErrors(node, definition, "run");
        if (validation.length) {
            editFailedNode(node.id);
            throw new Error(`${node.data.label}：${validation.map(item => item.message).join("；")}`);
        }
    }
    async function runWorkflow() {
        const id = activeTask.current;
        if (!id)
            throw new Error(tr("\u4EFB\u52A1\u5C1A\u672A\u52A0\u8F7D"));
        const candidate = draftRef.current ?? current.current?.task.graph;
        if (candidate?.schemaVersion === 2)
            candidate.nodes.forEach(validateNodeForRun);
        await flushGraph(id);
        const snap = current.current!;
        if (snap.task.graph.schemaVersion !== 2)
            return api.run(id, "generate");
        snap.task.graph.nodes.forEach(validateNodeForRun);
        return api.execute(id, "all");
    }
    async function runNode(nodeId: string, scope: "node" | "downstream" = "node") {
        const id = activeTask.current;
        if (!id)
            throw new Error(tr("\u4EFB\u52A1\u5C1A\u672A\u52A0\u8F7D"));
        const candidate = draftRef.current ?? current.current?.task.graph;
        const candidateNode = candidate?.nodes.find(item => item.id === nodeId);
        if (candidate?.schemaVersion === 2 && candidateNode)
            validateNodeForRun(candidateNode);
        await flushGraph(id);
        const snap = current.current!;
        const node = snap.task.graph.nodes.find(item => item.id === nodeId);
        if (!node)
            throw new Error(tr("\u8282\u70B9\u5DF2\u4E0D\u5B58\u5728"));
        if (snap.task.graph.schemaVersion === 2)
            validateNodeForRun(node);
        const execution = nodeExecution(nodeId, snap.task.graph, snap.nodeRuns, snap.runs);
        if (!execution.canRun)
            throw new Error(execution.pending ? tr("\u8BE5\u8282\u70B9\u5DF2\u6709\u6392\u961F\u6216\u8FD0\u884C\u4E2D\u7684\u4EFB\u52A1\uFF0C\u8BF7\u7B49\u5F85\u5B8C\u6210\u3002") : tr("\u8BE5\u8282\u70B9\u5DF2\u6709\u7ED3\u679C\u5C1A\u672A\u786E\u8BA4\uFF0C\u8BF7\u5148\u6838\u5B9E\u540E\u518D\u91CD\u8DD1\u3002"));
        return snap.task.graph.schemaVersion === 2 ? api.execute(id, scope, nodeId) : api.run(id, "generate", nodeId);
    }
    async function editImage(asset: Asset, feedback: string) {
        const id = activeTask.current;
        if (!id || asset.taskId !== id)
            throw new Error(tr("\u8BF7\u5728\u5F53\u524D\u9879\u76EE\u4E2D\u9009\u62E9\u56FE\u7247"));
        const snap = current.current;
        const slots = snap?.canvasImages?.filter(view => (!viewer?.contentId || view.id === viewer.contentId) && view.versions.some(v => v.assetId === asset.id)) ?? [];
        if (viewer?.contentId && !slots.length)
            throw new Error(tr("\u539F\u753B\u5E03\u4F4D\u7F6E\u6216\u5E95\u56FE\u5DF2\u79FB\u9664\uFF0C\u8BF7\u8FD4\u56DE\u753B\u5E03\u91CD\u65B0\u9009\u62E9\u3002"));
        if (slots.length > 1)
            throw new Error(tr("\u8FD9\u5F20\u7D20\u6750\u7528\u4E8E\u591A\u4E2A\u753B\u5E03\u4F4D\u7F6E\uFF0C\u8BF7\u5148\u5728\u753B\u5E03\u9009\u4E2D\u8981\u4FEE\u6539\u7684\u56FE\u7247\u3002"));
        if (slots.length === 1 && snap) {
            const slot = slots[0], pending = unresolvedEdit(slot.id, snap.runs, snap.nodeRuns);
            const run = pending ?? (await submitCanvas({ kind: "edit", contentId: slot.id, baseAssetId: asset.id, prompt: feedback }, snap.task.revision)).run;
            if (run) {
                setViewing(null);
                editMessage({ images: [slot], node: null, asset: null, picture: undefined });
                setFocus(null);
                setProjectView("canvas");
                setLayout(window.innerWidth < 780 ? "canvas" : "both");
                setCanvasResult({ id: slot.id, runId: run.id });
            }
            return;
        }
        const definition = definitions.find(item => item.type === "image.edit");
        if (!definition)
            throw new Error(tr("\u56FE\u50CF\u7F16\u8F91\u8282\u70B9\u5C1A\u672A\u52A0\u8F7D\uFF0C\u8BF7\u68C0\u67E5 Agent \u8FDE\u63A5"));
        await flushGraph(id);
        const task = current.current?.task;
        if (task?.graph.schemaVersion !== 2)
            throw new Error(tr("\u6B64\u9879\u76EE\u9700\u8981\u4F7F\u7528\u539F\u6709\u7684\u56FE\u7247\u8FD4\u4FEE\u5165\u53E3"));
        const node = createCatalogNode(definition, crypto.randomUUID());
        node.data.inputsValues = {
            image: {
                type: "constant",
                content: { assetId: asset.id, version: asset.version, mimeType: asset.mimeType },
            },
            prompt: { type: "constant", content: feedback },
        };
        await applyOperations([{ type: "add_node", node: placeNode(task.graph, node, readCanvasGeometry.current?.(), asset.nodeId ? [asset.nodeId] : []) }]);
        setViewing(null);
        setProjectView("canvas");
        setLayout(window.innerWidth < 780 ? "canvas" : "both");
        focusOnCanvas({ nodeId: node.id, serial: ++serial.current });
        await perform(() => runNode(node.id));
    }
    const graph = draft ?? snapshot?.task.graph;
    const canUndoLayout = Boolean(graph && layoutUndo && layoutUndo.taskId === taskId && matchesLayout(graph, layoutUndo.change));
    useEffect(() => {
        if (layoutUndo && !canUndoLayout)
            setLayoutUndo(undefined);
    }, [canUndoLayout, layoutUndo]);
    const viewingSlot = snapshot?.canvasImages?.find(view => view.id === viewer?.contentId);
    const staleImages = snapshot ? stalePictureLabels(message, snapshot) : [];
    const selectedPictures = staleImages.length ? [] : selectedImages(snapshot?.canvasImages ?? [], imageIds);
    const displayGraph = graph;
    const galleryNode=gallery?.taskId===taskId?graph?.nodes.find(n=>n.id===gallery.nodeId):undefined;
    const galleryItems=useMemo(()=>{
        if(!galleryNode||!snapshot)return [];
        const record=nodeExecution(galleryNode.id,snapshot.task.graph,snapshot.nodeRuns,snapshot.runs).record;
        return nodeGalleryImages(galleryNode.id,snapshot.assets,snapshot.canvasImages??[],outputAssetIds(record?.outputs,{preserveDuplicates:true}));
    },[galleryNode,snapshot]);
    useEffect(()=>{if(gallery&&!galleryNode)setGallery(null);},[gallery,galleryNode]);
    const activeRuns = snapshot?.runs.filter((r) => r.operation !== "delegate" && (r.status === "queued" || r.status === "running")) ?? [];
    const exports = snapshot?.assets.filter((a) => a.kind === "export" && a.mimeType.includes("zip")) ?? [];
    const resultCount=useMemo(()=>snapshot&&snapshot.task.id===taskId?downloadResults(snapshot).length:0,[snapshot,taskId]);
    const failed = runNotice(snapshot?.runs ?? [], snapshot?.nodeRuns ?? [], graph);
    const progress = snapshot ? conversationProgress(conversationEvents.filter(event => event.taskId === snapshot.task.id), snapshot.task.messages, snapshot.runs) : [];
    const coordinator = snapshot ? coordinatorConversation(snapshot.task.messages, progress, snapshot.runs) : { messages: [], progress: [] };
    const timeline = conversationTimeline(coordinator.messages, coordinator.progress);
    const activeSummary = summaryRequest?.projectId === taskId && (!summaryRequest.currentGoalId || summaryRequest.currentGoalId === currentGoalId) ? summaryRequest : undefined;
    const taskRecord = activeSummary?.record && (currentActivity?.id === activeSummary.record.id ? currentActivity : activeSummary.record);
    useLayoutEffect(() => {
        if (!activeSummary || activeSummary === focusedSummary.current || projectView !== 'canvas' || layout === 'canvas')
            return;
        const target = document.getElementById(activeSummary.targetId);
        if (target) {
            focusedSummary.current = activeSummary;
            messagesScroll.current?.pauseFollowing();
            target.focus({ preventScroll: true });
            target.scrollIntoView({ block: 'start' });
        }
    }, [activeSummary, projectView, layout]);
    const latestResume = snapshot?.runs.filter(run => run.operation === "resume").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const resumeFailure = latestResume?.status === "failed" ? latestResume : undefined;
    const addOperation = () => { setOperationImages(undefined);setDownstream(undefined); if (graph?.schemaVersion === 2)
        setAddOpen(true);
    else
        setError(tr("\u65E7\u7248\u4EFB\u52A1\u4FDD\u6301\u539F\u6D41\u7A0B\u3002\u8BF7\u65B0\u5EFA\u4EFB\u52A1\u540E\u4F7F\u7528\u901A\u7528\u8282\u70B9\u76EE\u5F55\u3002")); };
    const addAfter = (node: WorkflowNode) => {
        if (graph?.schemaVersion !== 2) {
            addOperation();
            return;
        }
        const selected = selectedPictures.filter(image => image.nodeId === node.id);
        const snap = current.current, id = taskId, epoch = navigationEpoch.current;
        if (!snap || !id)
            return;
        void perform(async () => {
            const context = captureDownstream({ ...snap, task: { ...snap.task, graph } }, node.id, selected.length === 1 ? selected[0].id : undefined);
            await flushGraph(id);
            if (activeTask.current !== id || navigationEpoch.current !== epoch)
                return;
            const error = sourceContextError(current.current!, context);
            if (error)
                throw new Error(error);
            setDownstream(context);
            setOperationImages(undefined);
            setAddOpen(true);
        });
    };
    const canvasControls = <div className="canvas-heading-actions">
    {canUndoLayout && <button disabled={layoutSaving || busy || switching} onClick={() => void arrangeWorkspace(true)}><Undo2 size={15}/>{tr("\u64A4\u9500\u6574\u7406")}</button>}
    <button disabled={!graph?.nodes.length || layoutSaving || busy || switching} onClick={() => void arrangeWorkspace()}><Network size={15}/>{tr("\u4E00\u952E\u6574\u7406")}</button>
    {graph?.schemaVersion === 2 && <button disabled={busy || switching} onClick={addOperation}><Plus size={15}/>{tr("\u6DFB\u52A0\u64CD\u4F5C")}</button>}
  </div>;
    return (<div className={`app-shell ${taskId ? "is-project" : "is-home"}`} data-layout={layout} data-rail-collapsed={railCollapsed}>
      <header className="app-header">
        <button type="button" className="rail-toggle icon-button" aria-controls="workbench-rail" aria-expanded={!railCollapsed} aria-label={railCollapsed ? tr("\u5C55\u5F00\u5BFC\u822A") : tr("\u6536\u8D77\u5BFC\u822A")} title={railCollapsed ? tr("\u5C55\u5F00\u5BFC\u822A") : tr("\u6536\u8D77\u5BFC\u822A")} onClick={() => {
            setRailCollapsed(!railCollapsed);
            try {
                localStorage.setItem("workbench:rail-collapsed", String(!railCollapsed));
            }
            catch { /* Storage may be disabled. */ }
        }}>
          {railCollapsed ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}
        </button>
        <div className="brand">
          <span>
            <WorkflowIcon size={21}/>
          </span>
          <strong>CanvasWeave</strong>
        </div>
        {taskId && <div className="task-bar">
        <button className="back-to-tasks icon-button" disabled={busy || switching} onClick={() => void changeTask(null)} aria-label={tr("\u8FD4\u56DE\u9879\u76EE\u5217\u8868")} title={tr("\u4FDD\u5B58\u753B\u5E03\u5E76\u8FD4\u56DE\u9879\u76EE\u5217\u8868")}>
          {switching ? <LoaderCircle size={16} className="spin"/> : <ArrowLeft size={16}/>}
        </button>
        <select aria-label={tr("\u5F53\u524D\u9879\u76EE")} value={taskId ?? ""} disabled={busy || switching} onChange={(e) => void changeTask(e.target.value)}>
          <option value="" disabled>{tr("\u9009\u62E9\u9879\u76EE")}</option>
          {tasks.map((t) => (<option key={t.id} value={t.id}>
              {t.title}
            </option>))}
        </select>
        <span className="save-state" role="status">
          {saving || layoutSaving ? <LoaderCircle size={14} className="spin"/> : draft ? <AlertCircle size={14}/> : <Check size={14}/>}
          {saving || layoutSaving ? tr("\u6B63\u5728\u4FDD\u5B58\u2026") : draft ? tr("\u6709\u672A\u4FDD\u5B58\u4FEE\u6539") : snapshot ? tr("\u5DF2\u4FDD\u5B58\u5230\u672C\u673A") : tr("\u6B63\u5728\u52A0\u8F7D\u2026")}
        </span>
        </div>}
        {!taskId && <div className="home-context"><span>{tr("\u5DE5\u4F5C\u7A7A\u95F4")}</span><ChevronRight size={14}/><strong>{tr("\u9879\u76EE")}</strong></div>}
        {taskId && snapshot && projectView === "canvas" && <div className="layout-tabs" aria-label={tr("\u5DE5\u4F5C\u533A\u5E03\u5C40")}>{(["chat", "both", "canvas"] as const).map((value, index) => <button key={value} aria-pressed={layout === value} onClick={() => setLayout(value)}>{[tr("\u5BF9\u8BDD"), tr("\u53CC\u680F"), tr("\u753B\u5E03")][index]}</button>)}</div>}
        <LanguageSwitcher/>
        {taskId ? <div className="task-actions">
          <button disabled={!snapshot || busy || switching} onClick={() => fileInput.current?.click()} aria-label={tr("\u4E0A\u4F20\u6750\u6599")} title={tr("\u4E0A\u4F20 PPTX\u3001DOCX\u3001PDF \u6216\u56FE\u7247")}>
            <Upload size={15}/>
            <span className="action-label">{tr("\u4E0A\u4F20\u7D20\u6750")}</span>
          </button>
          <button className="primary" aria-label={tr("\u8FD0\u884C\u6D41\u7A0B")} disabled={!snapshot || busy || switching || Boolean(draft)} onClick={() => void perform(runWorkflow)}>
            <Play size={15}/>
            <span className="action-label">{tr("\u8FD0\u884C\u6D41\u7A0B")}</span>
          </button>
          {snapshot?.task.graph.schemaVersion !== 2 && (<button disabled={!taskId || busy || Boolean(draft)} onClick={() => void perform(() => api.run(taskId!, "export"))}>
              <Download size={15}/>{tr("\u6253\u5305\u5BFC\u51FA")}</button>)}
          <button data-download="all" disabled={!snapshot||switching||downloads.busy||!resultCount} aria-label={tr('下载全部成果')} title={resultCount?tr('下载当前选用的成果，不含原始素材、旧版本和未选用候选。'):tr('还没有可下载的成果')} onClick={()=>void downloads.zip({scope:'all'})}><Download size={15}/><span className="action-label">{downloads.busy?tr('正在准备下载…'):tr('下载全部成果 ({count})',{count:resultCount})}</span></button>
          {exports.at(-1) && (<a className="button" href={fileUrl(exports.at(-1)!)} download aria-label={tr('下载已保存的 ZIP')} title={tr('下载已保存的 ZIP')}><Download size={15}/><span className="action-label">{tr('下载已保存的 ZIP')}</span></a>)}
          <details className="project-menu">
            <summary aria-label={tr("\u66F4\u591A\u9879\u76EE\u64CD\u4F5C")}><MoreHorizontal size={18}/></summary>
            <div>
              <button disabled={!snapshot} onClick={()=>{if(snapshot){setRename({id:snapshot.task.id,title:snapshot.task.title});setRenameError('');}}}>{tr('重命名项目')}</button>
              <button onClick={() => setResourceOpen(true)}><Library size={16}/>{tr("\u8D44\u6E90\u5E93")}</button>
              <button onClick={()=>setModelSettingsOpen(true)}><Settings2 size={16}/>{tr('模型设置')}</button><button onClick={() => setAgentSettingsOpen(true)}><Settings2 size={16}/>{tr("Agent \u8BBE\u7F6E")}</button>
              <button disabled={!snapshot || workflowSaving} onClick={() => void saveWorkflow()}><Save size={16}/>{workflowSaving ? tr("正在保存模板…") : tr("保存为模板")}</button>
              <button onClick={() => setCreateOpen(true)}><Plus size={16}/>{tr("\u65B0\u5EFA\u9879\u76EE")}</button>
            </div>
          </details>
        </div> : <div className="home-header-actions"><span className="workspace-label"><HardDrive size={14}/>{tr("\u672C\u5730\u5DE5\u4F5C\u7A7A\u95F4")}</span><details className="project-menu home-menu"><summary aria-label={tr("\u5DE5\u4F5C\u7A7A\u95F4\u64CD\u4F5C")}><MoreHorizontal size={18}/></summary><div><button onClick={() => setResourceOpen(true)}><Library size={16}/>{tr("\u8D44\u6E90\u5E93")}</button><button onClick={()=>setModelSettingsOpen(true)}><Settings2 size={16}/>{tr('模型设置')}</button><button onClick={() => setAgentSettingsOpen(true)}><Settings2 size={16}/>{tr("Agent \u8BBE\u7F6E")}</button></div></details></div>}
      </header>
      <nav id="workbench-rail" className="app-rail" aria-label={tr("\u4E3B\u5BFC\u822A")}>
        <span className="nav-section-label">{tr("\u5DE5\u4F5C\u7A7A\u95F4")}</span>
        <button className={taskId ? "" : "selected"} aria-current={!taskId ? "page" : undefined} aria-label={tr("\u9879\u76EE")} title={tr("\u9879\u76EE")} disabled={switching} onClick={() => void changeTask(null)}>
          <FolderOpen size={18}/><span className="nav-label">{tr("\u9879\u76EE")}</span>
        </button>
        {taskId && <>
          <span className="nav-section-label project-nav-label">{tr("\u5F53\u524D\u9879\u76EE")}</span>
          <button className={projectView === "canvas" ? "selected" : ""} aria-current={projectView === "canvas" ? "page" : undefined} aria-label={tr("\u753B\u5E03\u5DE5\u4F5C\u53F0")} title={tr("\u753B\u5E03\u5DE5\u4F5C\u53F0")} onClick={() => setProjectView("canvas")}><PanelsTopLeft size={18}/><span className="nav-label">{tr("\u753B\u5E03")}</span></button>
          <button className={projectView === "assets" ? "selected" : ""} aria-label={tr("\u9879\u76EE\u7D20\u6750")} title={tr("\u9879\u76EE\u7D20\u6750")} aria-current={projectView === "assets" ? "page" : undefined} onClick={() => setProjectView("assets")}><Images size={18}/><span className="nav-label">{tr("\u9879\u76EE\u7D20\u6750")}</span><span className="nav-count">{snapshot?.assets.length ?? 0}</span></button>
          <button className={projectView === "activities" || projectView === "runs" ? "selected" : ""} aria-label={tr("\u4EFB\u52A1\u8BB0\u5F55")} title={tr("\u4EFB\u52A1\u8BB0\u5F55")} aria-current={projectView === "activities" || projectView === "runs" ? "page" : undefined} onClick={() => void openActivities()}><ListChecks size={18}/><span className="nav-label">{tr("\u4EFB\u52A1\u8BB0\u5F55")}</span>{activeRuns.length > 0 && <span className="nav-count active">{activeRuns.length}</span>}</button>
        </>}
        <button title={tr("\u8D44\u6E90\u5E93")} aria-label={tr("\u8D44\u6E90\u5E93")} onClick={() => setResourceOpen(true)}><Library size={18}/><span className="nav-label">{tr("\u8D44\u6E90\u5E93")}</span></button>
        <div className="rail-bottom">
          <button title={tr('模型设置')} aria-label={tr('模型设置')} onClick={()=>setModelSettingsOpen(true)}><Settings2 size={18}/><span className="nav-label">{tr('模型设置')}</span></button>
          <span className="local-status"><HardDrive size={14}/>{tr("\u6587\u4EF6\u4E0E\u8BB0\u5F55\u4FDD\u5B58\u5728\u672C\u673A")}</span>
          <button title={tr("Agent \u8BBE\u7F6E")} aria-label={tr("Agent \u8BBE\u7F6E")} onClick={() => setAgentSettingsOpen(true)}><Settings2 size={18}/><span className="nav-label">{tr("Agent \u8BBE\u7F6E")}</span></button>
        </div>
      </nav>
      <div className="work-area">
      {downloads.error&&<div className="notice error" role="alert"><AlertCircle size={17}/><span>{translateSystemText(downloads.error)}</span></div>}
      {downloads.busy&&<div className="notice" role="status"><Download size={17}/><span>{tr('正在准备下载…')}</span></div>}
        <input ref={fileInput} hidden type="file" accept=".pptx,.docx,.pdf,.jpg,.jpeg,.png,.webp" multiple onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (taskId && files.length)
                void perform(() => uploadFiles(taskId, files));
            e.target.value = "";
        }}/>
      {error && (<div className="notice error" role="alert">
          <AlertCircle size={17}/>
          <span>{translateSystemText(error)}</span>
          {draft && (<button onClick={() => {
                    setDraft(null);
                    base.current = null;
                    draftRef.current = null;
                    setError("");
                }}>{tr("\u653E\u5F03\u672C\u5730\u8349\u7A3F\u5E76\u8F7D\u5165\u6700\u65B0\u753B\u5E03")}</button>)}
          <button onClick={() => setError("")} aria-label={tr("\u5173\u95ED\u63D0\u793A")}>
            <X size={15}/>
          </button>
        </div>)}
      {notice && <div className="notice" role="status"><Upload size={17}/><span>{translateSystemText(notice)}</span><button onClick={() => setNotice("")} aria-label={tr("\u5173\u95ED\u4E0A\u4F20\u63D0\u793A")}><X size={15}/></button></div>}
      {!taskId ? (<TaskList creation={<StartCreation draft={firstDraft} change={setFirstDraft} start={manual=>void startFirstCreation(manual)} models={()=>setModelSettingsOpen(true)} busy={firstBusy} pending={!!firstAttempt.current} error={firstError} phase={firstPhase} rejectedFile={firstAttempt.current?.failedUpload?.definitive?firstAttempt.current.failedUpload.index:undefined} discardRejected={discardFirstRejected}/>} tasks={tasks} loading={tasksLoading} deletingIds={deletingTasks} onDelete={task => void deleteTask(task)} onOpen={id => void changeTask(id)} onCreate={() => setCreateOpen(true)} onRefresh={() => void loadTasks().catch(e => setError(e.message))}/>) : !snapshot ? (<main className="welcome">
          <LoaderCircle className="spin"/>{tr("\u6B63\u5728\u52A0\u8F7D\u4EFB\u52A1\u2026")}</main>) : (<>
        <nav className="mobile-project-nav" aria-label={tr("\u9879\u76EE\u9875\u9762")}>
          {([["canvas", tr("\u5DE5\u4F5C\u53F0")], ["assets", tr("\u9879\u76EE\u7D20\u6750")], ["activities", tr("\u4EFB\u52A1\u8BB0\u5F55")]] as const).map(([value, label]) => <button key={value} aria-current={projectView === value ? "page" : undefined} onClick={() => value === "activities" ? void openActivities() : setProjectView(value)}>{label}</button>)}
          <span className="mobile-save-state" role="status">{saving || layoutSaving ? tr("\u4FDD\u5B58\u4E2D\u2026") : draft ? tr("\u672A\u4FDD\u5B58") : tr("\u5DF2\u4FDD\u5B58")}</span>
        </nav>
        {projectView === "canvas" && [...canvasAttempts.values()].filter(a => a.taskId === taskId && !canvasInFlight.current.has(a.requestId)).map(a => <div className="activity-notice" key={a.requestId} role="status">{tr("\u6B63\u5728\u6838\u5BF9")}{a.intent.kind === "edit" ? tr("\u56FE\u7247\u4FEE\u6539") : a.intent.kind === "operation" ? a.intent.node.data.label : tr("\u753B\u5E03\u64CD\u4F5C")}{tr("\u56DE\u6267")}<button disabled={busy} onClick={() => void perform(async () => { const result = await submitCanvas(a.intent, a.revision); if (result.run)
                showRun(result.run.id);
            else
                setNotice(tr("\u539F\u64CD\u4F5C\u5DF2\u786E\u8BA4\u3002")); })}>{tr("\u4F7F\u7528\u539F\u8BF7\u6C42\u7F16\u53F7\u786E\u8BA4")}</button>
        </div>)}
        {projectView === "canvas" && currentActivity && <CurrentActivitySummary activity={currentActivity} onSummary={() => showTaskSummary(currentActivity, scopedActivity?.refreshKey === activityRefreshKey)} disabled={switching}/>}
        {projectView === "canvas" && activitySummaryError && <p className="activity-notice" role="status">{translateSystemText(activitySummaryError)}<button type="button" onClick={() => void openActivities()}>{tr("\u67E5\u770B\u4EFB\u52A1\u8BB0\u5F55")}</button></p>}
        {projectView === "activities" && <TaskActivities key={`${taskId}:${activityEntry}`} projectId={taskId} refreshKey={activityRefreshKey} busy={busy || switching} messages={snapshot.task.messages} onRefresh={() => refresh()} onSummary={showTaskSummary} onView={id => { const asset = snapshot.assets.find(a => a.id === id); if (asset)
            setViewing(asset);
        else
            setError(tr("\u8BE5\u7248\u672C\u6587\u4EF6\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u5386\u53F2\u8BB0\u5F55\u4ECD\u7136\u4FDD\u7559\u3002")); }} onLocate={activityCanvas} onContinue={continueActivity} reviewPending={activity => reviewPending(taskId, activity)} onReview={reviewActivity} onStop={stopActivityGoal} onModels={()=>setModelSettingsOpen(true)} onLegacy={() => setProjectView("runs")}/>}
        {projectView === "assets" && <ProjectAssets key={taskId} assets={snapshot.assets} graph={graph ?? snapshot.task.graph} busy={busy} onUpload={() => fileInput.current?.click()} onView={setViewing} onLocate={(nodeId, assetId) => { setProjectView("canvas"); setLayout(window.innerWidth < 780 ? "canvas" : "both"); focusOnCanvas({ nodeId, assetId, serial: ++serial.current }); }}/>}
        {projectView === "runs" && <ProjectRuns key={taskId} initialRunId={selectedRunId} runs={snapshot.runs} nodeRuns={snapshot.nodeRuns ?? []} assets={snapshot.assets} graph={graph ?? snapshot.task.graph} cancelling={cancelling} onCancel={id => void cancelRun(id)} onRefresh={() => refresh()} onInspect={editFailedNode} onView={setViewing} onLocate={nodeId => { setProjectView("canvas"); setLayout(window.innerWidth < 780 ? "canvas" : "both"); focusOnCanvas({ nodeId, serial: ++serial.current }); }}/>}
        <main className="workspace" hidden={projectView !== "canvas"}>
          <section className="conversation" id="project-conversation">
            <header>
              <strong><Sparkles size={16}/>{tr("\u9879\u76EE\u5BF9\u8BDD")}</strong>
              <button className="icon-button" title={tr("\u6536\u8D77\u5BF9\u8BDD")} aria-label={tr("\u6536\u8D77\u5BF9\u8BDD")} onClick={() => setLayout("canvas")}><PanelLeftClose size={15}/></button>
            </header>
            <ChatMessages key={snapshot.task.id} ref={messagesScroll} visible={projectView==='canvas'&&layout!=='canvas'}>
              {agentWorkspace && <details className="collaboration-details"><summary>{tr("\u534F\u4F5C\u4E0E\u4EFB\u52A1\u63A7\u5236")}</summary><AgentTeam workspace={agentWorkspace} statusLabel={currentActivity ? activityStatusLabels[currentActivity.status] : undefined} progress={progress} onLocate={focusNodes} onShowRun={showRun} onStopGoal={() => stopActivityGoal(agentWorkspace.goal?.id)} onControl={async (id, action, message) => { await api.controlAgentTask(taskId, id, action, message); await refreshWorkspace(taskId); }}/></details>}
              {!snapshot.task.messages.length && (<div className="assistant-message">
                  <span className="byline">{tr("\u521B\u4F5C\u52A9\u624B")}</span>
                  <p>
                    {snapshot.task.graph.schemaVersion === 2
                    ? tr("\u544A\u8BC9\u6211\u60F3\u8981\u7684\u753B\u9762\uFF0C\u4E5F\u53EF\u4EE5\u4E0A\u4F20\u8D44\u6599\u4F5C\u4E3A\u53C2\u8003\u3002\u56FE\u7247\u751F\u6210\u540E\uFF0C\u5728\u753B\u5E03\u4E0A\u9009\u4E2D\u5B83\uFF0C\u7EE7\u7EED\u63CF\u8FF0\u60F3\u4FEE\u6539\u7684\u7EC6\u8282\u3002") : tr("\u4E0A\u4F20\u53EA\u4FDD\u5B58\u6750\u6599\u3002\u51C6\u5907\u597D\u6D41\u7A0B\u540E\u70B9\u51FB\u8FD0\u884C\uFF0C\u5F00\u59CB\u89E3\u6790\u548C\u5236\u4F5C\u3002\u6B65\u9AA4\u548C\u7ED3\u679C\u4F1A\u51FA\u73B0\u5728\u753B\u5E03\u4E0A\uFF0C\u8FC7\u7A0B\u4E2D\u53EF\u4EE5\u968F\u65F6\u8C03\u6574\u3002")}
                  </p>
                  <p className="subtle">{tr("\u672C\u6B21\u8981\u6C42\uFF1A")}{snapshot.task.requirement}
                  </p>
                </div>)}
              {timeline.map(entry => {
                if (entry.kind === "progress") {
                    const item = entry.progress;
                    const active = item.run?.status === "queued" || item.run?.status === "running";
                    const stopped = item.run?.status === "interrupted";
                    const statusText = conversationStatusText(item);
                    if (!item.text && !item.tools.length && !statusText && !item.skillReads?.length && !item.preCompletionNote)
                        return null;
                    return <article className="assistant-message conversation-progress" key={entry.key}>
                    {item.text && <>
                      <span className="byline">{tr("\u521B\u4F5C\u52A9\u624B \u00B7 ")}{stopped ? tr("\u5DF2\u505C\u6B62\uFF0C\u4FDD\u7559\u90E8\u5206\u56DE\u590D") : active ? tr("\u6B63\u5728\u56DE\u590D") : tr("\u56DE\u590D\u8BB0\u5F55")}</span>
                      <p>{item.text}</p>
                    </>}
                    {item.tools.length > 0 && <details open={active && !currentActivity}>
                      <summary>{tr("\u5904\u7406\u8FC7\u7A0B \u00B7 ")}{item.tools.length}{tr(" \u6B65")}</summary>
                      <ul className="tool-progress" aria-label={tr("\u5DE5\u5177\u5904\u7406\u8FDB\u5EA6")}>
                        {item.tools.map(tool => <li key={tool.id} className={tool.status}>
                          <strong>{toolLabel(tool.name)}</strong>
                          <span>{tool.status === "started" ? active ? tr("\u8FDB\u884C\u4E2D") : tr("\u5DF2\u7ED3\u675F") : tool.status === "failed" ? tr("\u5F53\u6B21\u672A\u5B8C\u6210") : tool.status === "resolved" ? tr("\u5DF2\u5904\u7406") : tr("\u5B8C\u6210")}</span>
                          {tool.text && <small>{tool.text}</small>}
                          {tool.relatedRunId && <button type="button" onClick={() => showRun(tool.relatedRunId!)}>{tr("\u67E5\u770B\u6267\u884C")}</button>}
                        </li>)}
                      </ul>
                    </details>}
                    {!!item.skillReads?.length && <details open={active}>
                      <summary>{tr("Skill \u8BFB\u53D6\u8BB0\u5F55 \u00B7 ")}{item.skillReads.length}{tr(" \u6B21")}</summary>
                      <ul className="tool-progress" aria-label={tr("Skill \u8BFB\u53D6\u8BB0\u5F55")}>
                        {item.skillReads.map(read => <li key={read.id}><small style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{translateSystemText(read.text)}</small></li>)}
                      </ul>
                    </details>}
                    {item.preCompletionNote && <details>
                      <summary>{item.preCompletionNote.label}</summary>
                      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.preCompletionNote.text}</p>
                    </details>}
                    {statusText && <small className="subtle">{statusText}</small>}
                  </article>;
                }
                const m = entry.message;
                return (<article className={m.role === "user" ? "user-message" : "assistant-message"} key={entry.key} id={chatMessageId(m.id)} tabIndex={m.role === "assistant" ? -1 : undefined}>
                  <span className="byline">
                    {m.role === "user"
                        ? tr("\u4F60") : m.role === "assistant"
                        ? tr("\u521B\u4F5C\u52A9\u624B") : tr("\u4EFB\u52A1\u8BB0\u5F55")}
                  </span>
                  <p>{m.text}</p>
                  {messageReferences(m.contextRefs, m.canvasContext).map(ref => {
                        const contentId = "contentId" in ref ? ref.contentId : undefined;
                        const position = contentId ? positionLabel(snapshot.canvasImages?.find(view => view.id === contentId)) : undefined;
                        const asset = snapshot.assets.find(item => item.id === ref.assetId);
                        return asset ? <button key={contentId ?? asset.id} data-cited-content={contentId} type="button" className="result-ref" onClick={() => asset.mimeType.startsWith("image/") ? setViewing(asset, contentId) : focusNodes(asset.nodeId ? [asset.nodeId] : [])} aria-label={tr("\u67E5\u770B\u5F15\u7528\u7D20\u6750\uFF1A{value0}{value1}", { value0: position ? position + " · " : "", value1: asset.filename })}>
                      {asset.mimeType.startsWith("image/") && <img src={fileUrl(asset)} alt=""/>}
                      <span>{position ? position + " · " : ""}{asset.filename}<small>{ref.version != null ? tr("\u5F15\u7528\u7248\u672C V{value0}", { value0: ref.version }) : tr("\u5F15\u7528\u7684\u539F\u59CB\u7D20\u6750")}</small></span>
                    </button> : null;
                    })}
                  {m.refs?.map((ref) => {
                        const a = snapshot.assets.find((a) => a.id === ref.assetId);
                        return (<button key={ref.assetId} className="result-ref" onClick={() => locate(ref)}>
                        {a?.mimeType.startsWith("image/") && (<img src={fileUrl(a)} alt=""/>)}
                        <span>
                          {a?.filename ?? tr("\u67E5\u770B\u7ED3\u679C")}
                          <small>V{ref.version}{tr(" \u00B7 \u5B9A\u4F4D\u5230\u753B\u5E03")}</small>
                        </span>
                        <span>↗</span>
                      </button>);
                    })}
                </article>);
            })}
              {eventsError && <p className="error" role="status">{translateSystemText(eventsError)}</p>}
              {!currentActivity && resumeFailure && <div className="run-error" role="status"><AlertCircle size={16}/><span>{tr("\u6267\u884C\u7ED3\u679C\u8DDF\u8FDB\u5931\u8D25\uFF1A")}{friendlyRunError(resumeFailure.error, resumeFailure.status) || tr("\u672A\u6536\u5230\u5904\u7406\u7ED3\u679C")}<small>{tr("\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u8865\u5145\u6307\u4EE4\uFF0C\u8BF7\u52A9\u624B\u6839\u636E\u5F53\u524D\u753B\u5E03\u548C\u7ED3\u679C\u7EE7\u7EED\u5904\u7406\u3002")}</small></span></div>}
              {activeRuns.length > 0 && (<div className="active-runs" aria-label={tr("\u6D3B\u52A8\u8FD0\u884C")}>
                  {activeRuns.map(run => <div className="run-status" key={run.id}>
                    <LoaderCircle size={15} className="spin"/>
                    <span>{String(run.operation) === "chat" ? tr("\u52A9\u624B\u5BF9\u8BDD") : String(run.operation) === "resume" ? tr("\u6267\u884C\u7ED3\u679C\u8DDF\u8FDB") : String(run.operation) === "delegate" ? tr("\u4E13\u5BB6\u5904\u7406") : run.operation === "extract" ? tr("\u8D44\u6599\u5904\u7406") : tr("\u8282\u70B9\u6267\u884C")}
                      {run.nodeId && ` · ${graph?.nodes.find(node => node.id === run.nodeId)?.data.label ?? run.nodeId}`}
                      <small>{run.cancelRequestedAt ? tr("\u505C\u6B62\u4E2D\uFF0C\u7B49\u5F85\u5B89\u5168\u505C\u6B62\u70B9") : run.status === "queued" ? tr("\u5DF2\u6392\u961F") : tr("\u8FD0\u884C\u4E2D")}</small>
                    </span>
                    <button type="button" disabled={Boolean(run.cancelRequestedAt) || cancelling.includes(run.id)} onClick={() => void cancelRun(run.id)}>
                      {run.cancelRequestedAt ? tr("\u505C\u6B62\u4E2D") : cancelling.includes(run.id) ? tr("\u6B63\u5728\u8BF7\u6C42\u2026") : run.status === "queued" ? tr("\u53D6\u6D88\u6392\u961F") : tr("\u505C\u6B62")}
                    </button>
                  </div>)}
                </div>)}
              {!currentActivity && failed && !failed.historical && (<div className="run-error">
                  <AlertCircle size={16}/>
                  <span>
                    {failed.title}{failed.detail ? `：${failed.detail}` : ""}
                    {failed.nodeLabel && <strong className="failed-node-label">{tr("\u8282\u70B9\uFF1A")}{failed.nodeLabel}{failed.nodeExists ? "" : tr("\uFF08\u5DF2\u5220\u9664\uFF09")}</strong>}
                    <small>
                      {failed.operation} · {new Date(failed.run.createdAt).toLocaleString(getLocale())}{tr(" \u00B7 \u8FD0\u884C ")}{failed.run.id.slice(0, 8)}{tr("\u3002\u5DF2\u4FDD\u5B58\u5185\u5BB9\u4ECD\u53EF\u67E5\u770B\u3002")}</small>
                    {failed.nodeExists && failed.nodeId && <span className="run-recovery-actions">
                      <button type="button" disabled={busy || switching} onClick={() => editFailedNode(failed.nodeId!)}>{tr("\u5B9A\u4F4D\u5E76\u4FEE\u6539\u8282\u70B9")}</button>
                      {failed.canRetry && <button type="button" disabled={busy || switching} onClick={() => void perform(() => runNode(failed.nodeId!))}>{tr("\u91CD\u65B0\u8FD0\u884C\u6B64\u8282\u70B9")}</button>}
                    </span>}
                  </span>
                </div>)}
              {taskRecord && <aside className="chat-task-record" id={taskRecordId} tabIndex={-1} aria-labelledby="chat-task-record-heading">
                <header><strong id="chat-task-record-heading">{tr("任务记录（只读）")}</strong><ActivityStatusBadge {...taskOutcomeBadge(taskRecord)}/></header>
                <p>{taskRecord.title}</p>
                <p className="subtle">{tr("对话中暂未定位到这次任务的总结。")}</p>
                {taskRecordFacts(taskRecord).map(fact => <p key={fact}>{fact}</p>)}
                <button type="button" onClick={() => void openActivities(taskRecord.id)}>{tr("查看任务详情")}</button>
              </aside>}
            </ChatMessages>
            {currentQuestion && currentGoalId && <section className="chat-question" aria-labelledby="chat-question-heading">
                <strong id="chat-question-heading">{tr("待回答的问题")}</strong>
                <p>{currentQuestion.text}</p>
                <p className="subtle">{tr(currentQuestion.options.length ? "需要你答复才能继续当前任务。可选择下面的选项，或在对话框输入答案。" : "需要你答复才能继续当前任务。请在对话框输入答案。")}</p>
                {currentQuestion.options.length > 0 && <div className="chat-question-options">{currentQuestion.options.map(option => <button type="button" key={option} disabled={busy || switching} onClick={() => {
                    editMessage({ images: [], text: option, activity: { goalId: currentGoalId, continued: false, questionId: currentQuestion.id }, node: snapshot.task.graph.nodes.find(node => node.id === currentQuestion.nodeIds[0]) ?? null, asset: null, picture: undefined });
                    requestInput.current?.focus();
                }}>{option}</button>)}</div>}
            </section>}
            <form className="chat-composer" onSubmit={(e) => {
                e.preventDefault();
                void send();
            }}>
              {activityContext && <div className="context-chip">{activityContext.continued ? tr("\u7EE7\u7EED\u81EA\u5386\u53F2\u4EFB\u52A1") : tr("\u8865\u5145\u5230\u6240\u9009\u4EFB\u52A1")}<button type="button" aria-label={tr("\u79FB\u9664\u4EFB\u52A1\u5F15\u7528")} onClick={() => { editMessage({ activity: undefined, node: null, asset: null, picture: undefined }); }}><X size={13}/></button></div>}
              {staleImages.length > 0 && <p role="alert" className="error">{tr("\u56FE\u7247\u4F4D\u7F6E\u6216\u7248\u672C\u5DF2\u53D8\u5316\uFF1A")}{staleImages.join("、")}{tr("\u3002\u8BF7\u91CD\u65B0\u9009\u62E9\u56FE\u7247\uFF0C\u6216\u79FB\u9664\u56FE\u7247\u5F15\u7528\u3002")}</p>}
              {chosenImages.length > 0 && <div className="context-chip canvas-context"><span>{tr("\u4F5C\u7528\u56FE\u7247\uFF1A")}{chosenImages.map(i => { const a = snapshot.assets.find(a => a.id === i.current.assetId); return positionLabel(i) + " · V" + i.current.version + "（" + (a?.filename ?? i.current.assetId) + (i.current.assetVersion !== undefined ? tr(" \u00B7 \u7D20\u6750 v") + i.current.assetVersion : "") + "）"; }).join("、")}</span><button type="button" aria-label={tr("\u79FB\u9664\u56FE\u7247\u5F15\u7528")} onClick={() => { editMessage({ images: [], node: null }); }}><X size={13}/></button></div>}
              {!chosenImages.length && (context || contextAsset) && (<div className="context-chip">
                  <ImageIcon size={14}/>{tr("\u5F15\u7528\uFF1A")}{pinnedPicture ? positionLabel(snapshot.canvasImages?.find(view => view.id === pinnedPicture.contentId)) + " · " : ""}{contextAsset ? `${contextAsset.filename}${contextAsset.version != null ? ` · V${contextAsset.version}` : ""}` : context ? (graph?.nodes.find(node => node.id === context.id)?.data.label ?? context.data.label) : ""}
                  <button type="button" aria-label={tr("\u79FB\u9664\u5F15\u7528")} onClick={() => { editMessage({ node: null, asset: null, picture: undefined }); }}>
                    <X size={13}/>
                  </button>
                </div>)}
              <textarea ref={requestInput} aria-label={tr("\u5411\u52A9\u624B\u63CF\u8FF0\u8981\u6C42")} value={request} onChange={(e) => setRequest(e.target.value)} onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !busy) {
                    e.preventDefault();
                    void send();
                }
            }} placeholder={tr("\u63CF\u8FF0\u8981\u6C42\uFF0C\u6216\u5F15\u7528\u753B\u5E03\u4E0A\u7684\u8282\u70B9\u7EE7\u7EED\u4FEE\u6539\u2026")} rows={3}/>
              <footer>
                <button type="button" className="composer-attach" title={tr("\u4E0A\u4F20 PPTX\u3001DOCX\u3001PDF \u6216\u56FE\u7247")} onClick={() => fileInput.current?.click()} disabled={busy}>
                  <Paperclip size={16}/>{tr("\u6DFB\u52A0\u7D20\u6750")}</button>
                <span className="subtle">{activeRuns.length ? tr("\u53EF\u7EE7\u7EED\u5BF9\u8BDD") : tr("Enter \u53D1\u9001")}</span>
                <button className="send-button" disabled={busy || !request.trim() || staleImages.length > 0} aria-label={tr("\u53D1\u9001")}>
                  <ArrowUp size={20}/>
                </button>
              </footer>
            </form>
          </section>
          <section className="canvas-panel">
            {graph?.schemaVersion === 2 ? <CanvasActions key={"actions:" + taskId} openResult={canvasResult} snapshot={snapshot} downloads={downloads} resultCount={resultCount} selected={selectedPictures} clear={clearImageSelection} nodeCount={displayGraph?.nodes.length ?? 0} controls={canvasControls} multiple={multiImage} toggleMultiple={() => setMultiImage(v => !v)} definitions={definitions} loading={catalogLoading} catalogError={catalogError} reload={() => void loadDefinitions()} submit={submitCanvas} addOpen={addOpen} operationSelected={operationImages?.taskId===taskId?operationImages.images:undefined} downstream={downstream} addAfter={image=>{const node=graph.nodes.find(n=>n.id===image.nodeId);if(node)addAfter(node);}} closeAdd={() => { setAddOpen(false); setDownstream(undefined); setOperationImages(undefined); }} showRun={showRun} upload={async (file) => { const assets = await uploadFiles(taskId, [file]); await refresh(taskId); return assets?.[0]; }} onAdded={(id, started) => { setProjectView("canvas"); setLayout(old => window.innerWidth < 780 ? "canvas" : old === "chat" ? "both" : old); focusOnCanvas({ nodeId: id, serial: ++serial.current }); setNotice(started ? tr("\u64CD\u4F5C\u5DF2\u63D0\u4EA4\uFF0C\u53EF\u5728\u753B\u5E03\u67E5\u770B\u8FDB\u5EA6\u3002") : tr("\u5DF2\u6DFB\u52A0\u64CD\u4F5C\uFF0C\u5C1A\u672A\u5F00\u59CB\u8FD0\u884C\u3002")); }}/>
                : <div className="canvas-heading"><strong>{tr("\u521B\u4F5C\u753B\u5E03")}</strong>{canvasControls}</div>}
            {graph && displayGraph && (<FlowCanvas key={taskId} taskId={taskId} downloading={downloads.busy||switching} onDownload={asset=>{if(snapshot.task.id===taskId&&!switching)void downloads.single(asset);}} relationships={snapshot.canvasRelationships} onShowRun={showRun} visible={projectView === "canvas" && layout !== "chat"} graph={displayGraph} geometryRef={readCanvasGeometry} fitRevision={fitRevision} arranging={layoutSaving} images={snapshot.canvasImages ?? []} imageIds={imageIds} pickImage={(id, extend) => {
                    const image = snapshot.canvasImages?.find(item => item.id === id);
                    if (!image)
                        return;
                    setFocus(!multiImage&&!extend?{nodeId:image.nodeId,serial:++serial.current}:null);
                    setMessage(old => {
                        const multiple = multiImage || extend, picked = old.images.some(item => item.id === id);
                        const images = !multiple ? [image] : picked ? old.images.filter(item => item.id !== id) : [...old.images, image];
                        return { ...old, images, node: null, asset: null, picture: undefined };
                    });
                }} clearImages={clearImageSelection} assets={snapshot.assets} focus={focus} onChange={editGraph} onEdit={setSettings} onCite={cite} onView={setViewing} onBrowseImages={browseImages} onAdd={addOperation} onAddAfter={addAfter} onUpload={() => fileInput.current?.click()} onDescribe={() => { setLayout(window.innerWidth < 780 ? "chat" : "both"); requestAnimationFrame(() => requestInput.current?.focus()); }} onDelete={ids => void perform(() => removeNodes(ids))} deleting={busy || switching} definitions={definitions} nodeRuns={snapshot.nodeRuns ?? []} runs={snapshot.runs} onRun={node => void perform(() => runNode(node.id))}/>)}
            <footer className="canvas-footer">
              <span>{tr("\u70B9\u9009\u56FE\u7247\u8FDB\u884C\u64CD\u4F5C\uFF0CShift \u53EF\u591A\u9009")}</span>
              <button type="button" onClick={() => setGuideOpen(true)}>{tr("\u753B\u5E03\u64CD\u4F5C\u5165\u95E8")}</button>
              <button onClick={() => void refresh().catch((e) => setError(e.message))} aria-label={tr("\u5237\u65B0\u4EFB\u52A1")}>
                <RefreshCw size={13}/>
              </button>
            </footer>
          </section>
        </main>
      </>)}
      </div>
      {gallery&&galleryNode&&<ImageGallery key={JSON.stringify([gallery.taskId,gallery.nodeId])} taskId={gallery.taskId} active={!switching&&gallery.taskId===taskId} title={galleryNode.data.label} items={galleryItems} initial={gallery.initial} initialAssetId={gallery.initialAssetId} busy={busy||switching} remember={state=>gallerySessions.current.set(JSON.stringify([gallery.taskId,gallery.nodeId]),state)} close={()=>setGallery(null)} use={useGalleryImages}/>}
      {createOpen && (<CreateTask close={() => setCreateOpen(false)} created={(id) => {
                setCreateOpen(false);
                void changeTask(id);
                void loadTasks().catch(e => setError(e.message));
            }}/>)}
      {settings && snapshot && (<NodeSettings key={`${taskId}:${settings.id}`} node={settings} assets={snapshot.assets} graph={graph ?? snapshot.task.graph} definitions={definitions} nodeRuns={snapshot.nodeRuns ?? []} runs={snapshot.runs} onView={setViewing} onEditSource={editFailedNode} close={() => setSettings(null)} save={async (data, sourcePorts) => {
                const latestGraph = current.current?.task.graph;
                const latest = latestGraph?.nodes.find((n) => n.id === settings.id);
                if (!latest)
                    throw new Error(tr("\u8282\u70B9\u5DF2\u4E0D\u5B58\u5728"));
                if (latestGraph?.schemaVersion === 2) {
                    const operations = nodeEditOperations(settings, latest, data, sourcePorts, latestGraph);
                    if (operations.length)
                        await applyOperations(operations);
                }
                else {
                    mergeNodeEdit(settings.data, latest.data, data);
                    if (Object.keys(data).length)
                        await applyOperations([{ type: "update_node", id: settings.id, data }]);
                }
            }} run={(scope = "node") => runNode(settings.id, scope).then(() => refresh())} remove={() => removeNodes([settings.id])}/>)}
      {viewing && (<ImageViewer key={viewing.id} asset={viewing} contentImage={viewingSlot} versions={viewer?.contentId ? snapshot?.assets.filter(asset => asset.id === viewing.id || viewingSlot?.versions.some(v => v.assetId === asset.id)) : snapshot?.assets.filter(asset => asset.id === viewing.id ||
                Boolean(["generated", "layout"].includes(viewing.kind) && viewing.version != null && viewing.nodeId &&
                    asset.nodeId === viewing.nodeId && asset.kind === viewing.kind && asset.version != null && asset.mimeType.startsWith("image/")))} onVersion={asset => setViewing(asset, viewer?.contentId)} canRepair={snapshot?.task.graph.schemaVersion !== 2} edit={snapshot?.task.graph.schemaVersion === 2
                ? (feedback) => editImage(viewing, feedback)
                : undefined} onCite={() => citeAsset(viewing, viewer?.contentId)} close={() => setViewing(null)} repair={async (region, feedback) => {
                if (!viewing.nodeId)
                    throw new Error(tr("\u8BE5\u56FE\u7247\u6CA1\u6709\u5173\u8054\u5904\u7406\u8282\u70B9"));
                await applyOperations([
                    {
                        type: "update_node",
                        id: viewing.nodeId,
                        data: {
                            repairRegion: region,
                            feedback,
                            baseAssetId: viewing.id,
                            strategy: "edit",
                        },
                    },
                ]);
                await api.chat(taskId!, tr("\u6839\u636E\u8FD0\u8425\u610F\u89C1\uFF0C\u4EC5\u4FEE\u6539\u5DF2\u6846\u9009\u533A\u57DF\uFF1A{value0}", { value0: feedback }), [viewing.nodeId]);
                await refresh();
            }}/>)}
      {resourceOpen && (<Resources close={() => setResourceOpen(false)} graph={graph} definitions={definitions} citePrompt={(resource) => {
                setProjectView("canvas");
                setRequest(previous => [previous.trim(), promptConversationReference(resource)].filter(Boolean).join("\n\n"));
                setLayout("both");
                setTimeout(() => requestInput.current?.focus(), 0);
            }} addPrompt={async (resource, content, targetId) => {
                const snap = current.current;
                if (!snap)
                    throw new Error(tr("\u8BF7\u5148\u521B\u5EFA\u4EFB\u52A1"));
                await flushGraph(snap.task.id);
                const latest = current.current;
                if (!latest || latest.task.id !== snap.task.id)
                    throw new Error(tr("\u5DF2\u5207\u6362\u4EFB\u52A1\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u3002"));
                const id = crypto.randomUUID();
                await applyOperations(promptNodeOperations(resource, content, latest.task.graph, definitions, id, targetId, readCanvasGeometry.current?.()));
                setProjectView("canvas");
                setLayout("both");
                focusOnCanvas({ nodeId: id, serial: Date.now() });
                setNotice(targetId ? tr("\u63D0\u793A\u8BCD\u8282\u70B9\u5DF2\u52A0\u5165\uFF0C\u5E76\u8FDE\u63A5\u5230\u6240\u9009\u8282\u70B9\u3002\u53EF\u5728\u8282\u70B9\u8BBE\u7F6E\u4E2D\u7EE7\u7EED\u7F16\u8F91\u3002") : tr("\u63D0\u793A\u8BCD\u8282\u70B9\u5DF2\u52A0\u5165\u753B\u5E03\uFF0C\u53EF\u5728\u8282\u70B9\u8BBE\u7F6E\u4E2D\u7EE7\u7EED\u7F16\u8F91\u6216\u8FDE\u63A5\u4F7F\u7528\u3002"));
            }} skill={(id, name) => {
                setProjectView("canvas");
                const reference = tr("\u4F7F\u7528 Skill\u300C{value0}\u300D\uFF08{value1}\uFF09\uFF0C\u6839\u636E\u5F53\u524D\u76EE\u6807\u534F\u52A9\u8C03\u6574\u5E76\u6267\u884C\u5DE5\u4F5C\u6D41\u3002", { value0: name, value1: id });
                setRequest(previous => [previous, reference].filter(Boolean).join("\n\n"));
                setLayout(window.innerWidth < 780 ? "chat" : "both");
                setTimeout(() => requestInput.current?.focus(), 0);
            }} useWorkflow={async (incoming) => {
                if (!snapshot)
                    throw new Error(tr("\u8BF7\u5148\u521B\u5EFA\u4EFB\u52A1"));
                if (snapshot.task.graph.schemaVersion !== 2)
                    throw new Error(tr("\u65E7\u7248\u4EFB\u52A1\u4FDD\u6301\u539F\u6D41\u7A0B\u3002\u8BF7\u65B0\u5EFA\u4EFB\u52A1\u540E\u52A0\u8F7D\u901A\u7528\u5DE5\u4F5C\u6D41\u3002"));
                if (incoming.schemaVersion !== 2)
                    throw new Error(tr("\u8FD9\u662F\u65E7\u7248\u5DE5\u4F5C\u6D41\uFF0C\u4E0D\u80FD\u6DF7\u5165\u901A\u7528\u8282\u70B9\u753B\u5E03\u3002\u8BF7\u5728\u65E7\u7248\u4EFB\u52A1\u4E2D\u67E5\u770B\u3002"));
                const loaded = instantiateWorkflow(incoming, crypto.randomUUID().slice(0, 8));
                await applyOperations([
                    ...loaded.nodes.map((node) => ({ type: "add_node", node } as GraphOperation)),
                    {
                        type: "set_edges",
                        edges: [...snapshot.task.graph.edges, ...loaded.edges],
                    },
                ]);
                setProjectView("canvas");
                setLayout(window.innerWidth < 780 ? "canvas" : "both");
                setNotice(tr("\u5DE5\u4F5C\u6D41\u5DF2\u52A0\u5165\u753B\u5E03\uFF0C\u8BF7\u68C0\u67E5\u8282\u70B9\u5E76\u7ED1\u5B9A\u5F53\u524D\u9879\u76EE\u7D20\u6750\u3002"));
            }}/>)}
      {guideOpen && <Modal title={tr("\u753B\u5E03\u64CD\u4F5C\u5165\u95E8")} close={() => setGuideOpen(false)}>
        <ol className="canvas-guide">
          <li><strong>{tr("\u4ECE\u7D20\u6750\u6216\u76EE\u6807\u5F00\u59CB\u3002")}</strong>{tr("\u4E0A\u4F20\u6587\u6863\u6216\u56FE\u7247\u4F1A\u4FDD\u5B58\u5230\u9879\u76EE\u3002\u63CF\u8FF0\u76EE\u6807\u540E\u53D1\u9001\u7ED9\u52A9\u624B\uFF0C\u4E5F\u53EF\u4EE5\u5728\u300C\u6DFB\u52A0\u64CD\u4F5C\u300D\u91CC\u9009\u62E9\u4EFB\u52A1\uFF0C\u5148\u6838\u5BF9\u8F93\u5165\u518D\u8FD0\u884C\u3002")}</li>
          <li><strong>{tr("\u6362\u56FE\u6216\u4FEE\u6539\u3002")}</strong>{tr("\u70B9\u9009\u5177\u4F53\u56FE\u7247\u4F4D\u7F6E\u3002\u300C\u66FF\u6362\u56FE\u7247\u300D\u76F4\u63A5\u4F7F\u7528\u6240\u9009\u6587\u4EF6\u3002\u300CAI \u4FEE\u6539\u300D\u8C03\u7528\u6A21\u578B\uFF0C\u4FEE\u6539\u7248\u5148\u4F5C\u4E3A\u5019\u9009\uFF0C\u6BD4\u8F83\u540E\u70B9\u51FB\u300C\u4F7F\u7528\u8FD9\u4E2A\u7248\u672C\u300D\u5207\u6362\u3002\u7528\u300C\u67E5\u770B\u7248\u672C\u300D\u56DE\u770B\u539F\u56FE\u3002")}</li>
          <li><strong>{tr("\u7EC4\u5408\u591A\u5F20\u56FE\u3002")}</strong>{tr("\u70B9\u51FB\u300C\u591A\u9009\u300D\uFF0C\u6309\u5E0C\u671B\u4F7F\u7528\u7684\u987A\u5E8F\u9009\u56FE\u3002\u300C\u62FC\u6210\u4E00\u5F20\u300D\u5728\u672C\u5730\u6392\u5217\u539F\u56FE\uFF0C\u300C\u878D\u5408\u751F\u6210\u300D\u8C03\u7528\u6A21\u578B\u91CD\u65B0\u7ED8\u5236\u3002")}</li>
          <li><strong>{tr("\u66F4\u65B0\u540E\u7EED\u6210\u679C\u3002")}</strong>{tr("\u6362\u56FE\u540E\u70B9\u51FB\u300C\u66F4\u65B0\u540E\u7EED\u7ED3\u679C\u300D\uFF0C\u6838\u5BF9\u4F9D\u8D56\u3001\u8303\u56F4\u548C\u9884\u8BA1\u8C03\u7528\u6B21\u6570\uFF0C\u518D\u786E\u8BA4\u6267\u884C\u3002")}</li>
          <li><strong>{tr("\u6838\u5BF9\u6267\u884C\u8BB0\u5F55\u3002")}</strong>{tr("\u5931\u8D25\u65F6\u67E5\u770B\u539F\u56E0\uFF0C\u6309\u9700\u91CD\u8BD5\u5DF2\u5931\u8D25\u7684\u6B65\u9AA4\u3002\u300C\u5F85\u6838\u5B9E\u300D\u8868\u793A\u539F\u8BF7\u6C42\u7ED3\u679C\u5C1A\u672A\u786E\u5B9A\uFF0C\u8BF7\u5148\u67E5\u770B\u539F\u8FD0\u884C\u8BB0\u5F55\uFF0C\u907F\u514D\u91CD\u590D\u751F\u6210\u3002")}</li>
        </ol>
      </Modal>}
      {agentSettingsOpen && <AgentSettings close={() => setAgentSettingsOpen(false)}/>}
      {rename&&rename.id===taskId&&<Modal title={tr('重命名项目')} close={()=>{if(!renaming)setRename(null);}}><form onSubmit={e=>{e.preventDefault();void saveProjectName();}}><label>{tr('项目名称')}<input autoFocus required maxLength={120} value={rename.title} disabled={renaming} onChange={e=>setRename({...rename,title:e.target.value})}/></label>{renameError&&<p role="alert" className="error">{renameError}</p>}<footer><button type="button" disabled={renaming} onClick={()=>setRename(null)}>{tr('取消')}</button><button className="primary" disabled={renaming||!rename.title.trim()}>{tr('保存')}</button></footer></form></Modal>}
      {modelSettingsOpen && <ModelSettings close={()=>{setModelSettingsOpen(false);awaitingConnection.current=false;}} onSaved={loadDefinitions} onConnected={()=>{if(awaitingConnection.current){awaitingConnection.current=false;setModelSettingsOpen(false);void startFirstCreation();}}}/>}
    </div>);
}
