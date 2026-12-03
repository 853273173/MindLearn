<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { Background, Handle, MiniMap, Position, SelectionMode, VueFlow, setupVueFlow } from '@xyflow/vue';
import type { ConnectEndEvent, Connection, Edge, EdgeMouseEvent, Node, NodeDragEvent, NodeMouseEvent, XYPosition } from '@xyflow/vue';
import {
  ArrowDownRight, ArrowLeft, ArrowRight, BookOpen, Check, ChevronDown, ChevronRight, Coins, Copy, Crosshair, FileText,
  GitBranch, Hand, LayoutGrid, Link2, LoaderCircle, Maximize, MessageCircle, Minus, MousePointer2, Network, NotebookPen, PencilLine, Play,
  Plus, Search, Send, Settings, Sparkles, Trash2, Trophy, Undo2, Unlink2, X,
} from 'lucide-vue-next';
import ChallengeView from './ChallengeView.vue';
import SettingsView from './SettingsView.vue';
import type { CoachingPage, CoachingTurn, Draft, Feedback, Graph, Kind, Question, Relation, Topic } from './types';

type TopicNode = Node<Topic>;
type CanvasEdge = Edge<{ kind: Relation['kind'] }> & { data: { kind: Relation['kind'] } };
type Editor = { id?: string; kind: Kind; parent: string | null; title: string; description: string; url: string; position?: XYPosition };
const nodes = shallowRef<TopicNode[]>([]);
const edges = shallowRef<CanvasEdge[]>([]);
const flow = setupVueFlow<TopicNode, CanvasEdge>({ id: 'knowledge-map' });
const selectedNodes = computed(() => nodes.value.filter((node) => node.selected));
const selectedEdges = computed(() => edges.value.filter((edge) => edge.selected));
const selectionCount = computed(() => selectedNodes.value.length + selectedEdges.value.length);
const selected = computed(() => selectionCount.value === 1 ? selectedNodes.value[0]?.data : undefined);
const selectedEdge = computed(() => selectionCount.value === 1 ? selectedEdges.value[0] : undefined);
let pointerSelection: { nodes: Set<string>; edges: Set<string> } | undefined;
const children = computed(() => nodes.value.filter((node) => node.data.parent === selected.value?.id && node.data.kind === 'topic'));
function topicTitle(id: string | null) {
  return id ? nodes.value.find((node) => node.id === id)?.data.title ?? '' : '';
}
function rootTopicOf(nodeId: string | null): Topic | undefined {
  let current = nodeId ? nodes.value.find((node) => node.id === nodeId)?.data : undefined;
  const visited = new Set<string>();
  while (current?.parent && !visited.has(current.id)) {
    visited.add(current.id);
    const parent = nodes.value.find((node) => node.id === current!.parent)?.data;
    if (!parent) break;
    current = parent;
  }
  return current?.kind === 'topic' ? current : undefined;
}
function descendantTopicIds(rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const currentId = queue.shift()!;
    for (const node of nodes.value) {
      if (node.data.kind === 'topic' && node.data.parent === currentId && !ids.has(node.id)) {
        ids.add(node.id);
        queue.push(node.id);
      }
    }
  }
  return ids;
}
function topicOptionsFrom(startNode: Topic | undefined) {
  if (!startNode) return [];
  const options: { id: string; label: string }[] = [];
  const seenIds = new Set<string>();
  const walk = (node: Topic) => {
    if (seenIds.has(node.id)) return;
    seenIds.add(node.id);
    options.push({ id: node.id, label: displayPath(node) });
    for (const child of nodes.value) {
      if (child.data.kind === 'topic' && child.data.parent === node.id) {
        walk(child.data);
      }
    }
  };
  walk(startNode);
  return options;
}
const attachmentTopicOptions = computed(() => {
  if (selected.value?.kind === 'topic') return topicOptionsFrom(selected.value);
  const anchorId = attachmentEditor.value?.parent ?? selected.value?.parent ?? null;
  return topicOptionsFrom(rootTopicOf(anchorId));
});
const attachments = computed(() => {
  if (!selected.value || selected.value.kind !== 'topic') return [];
  const scope = descendantTopicIds(selected.value.id);
  return nodes.value.filter((node) => node.data.kind !== 'topic' && node.data.parent !== null && scope.has(node.data.parent));
});
const relations = computed(() => edges.value.filter((edge) => edge.source === selected.value?.id || edge.target === selected.value?.id));
const undoStack = ref(sessionStorage.getItem('atlas-graph-undo')?.split(',').filter(Boolean) ?? []);
const graphBusy = ref(false);
const search = ref('');
const searchOpen = ref(false);
const results = computed(() => nodes.value.filter(({ data }) =>
  data.title.toLowerCase().includes(search.value.trim().toLowerCase())).slice(0, 8));
const zoom = ref(1);
const editor = ref<Editor>();
const attachmentEditor = computed(() => editor.value?.kind !== 'topic' ? editor.value : undefined);
const drafts = ref<Draft[]>();
const draftParent = ref<Topic>();
const splitting = ref(false);
const saving = ref(false);
const message = ref('');
const promptKey = ref(false);
const keyValue = ref('');
const access = ref(sessionStorage.getItem('atlas-access') || '');
const settingsOpen = ref(false);
const settingsButton = ref<HTMLButtonElement>();
const practice = ref<Topic>();
const challenge = ref<Topic>();
const coins = ref<number>();
const practiceHeading = ref<HTMLHeadingElement>();
const practiceScroll = ref<HTMLDivElement>();
let canvasViewport: ReturnType<typeof flow.getViewport> | undefined;
let canvasFocus: HTMLElement | undefined;
const question = ref<Question>();
const feedback = ref<Feedback>();
const answer = ref('');
const attemptId = ref('');
const roundId = ref('');
const seen = ref<string[]>([]);
const archived = ref(sessionStorage.getItem('atlas-question-undo')?.split(',').filter(Boolean) ?? []);
const waiting = ref(false);
const coaching = ref(false);
const coachDraft = ref('');
const coachError = ref('');
const pendingCoachPrompt = ref('');
const copiedMessage = ref('');
const coachTurns = ref<CoachingTurn[]>([]);
const pastCoach = ref<CoachingPage>();
const showPastCoach = ref(false);
const loadingPastCoach = ref(false);
const displayedTurns = computed(() => showPastCoach.value ? [...(pastCoach.value?.turns ?? []), ...coachTurns.value] : coachTurns.value);
const clipDraft = ref<{ parent: string; title: string; description: string }>();
const clipTopicOptions = computed(() => topicOptionsFrom(practice.value ?? rootTopicOf(question.value?.nodeId ?? null)));
const clipStatus = ref('');
const coachLog = ref<HTMLDivElement>();
const coachInput = ref<HTMLTextAreaElement>();
const coachOpen = ref(false);
const totalCoachCount = computed(() => coachTurns.value.length + (pastCoach.value?.turns.length ?? 0));
function openCoach() {
  if (!coachOpen.value) {
    coachOpen.value = true;
    void scrollToLatestChat();
  }
}
function closeCoach() {
  coachOpen.value = false;
}
function toggleCoach() {
  if (coachOpen.value) closeCoach();
  else openCoach();
}
const practiceBusy = computed(() => waiting.value || coaching.value || saving.value);
const finished = ref(false);
const generationOffered = ref(false);
const practiceError = ref('');
const labels = { topic: '知识节点', note: '笔记', resource: '资料' };

watch(() => selected.value?.id, (id) => {
  const draft = attachmentEditor.value;
  if (draft && (!id || (draft.id !== id && draft.parent !== id))) editor.value = undefined;
});

class RequestError extends Error {}
async function api<Result>(path: string, method = 'GET', body?: unknown): Promise<Result> {
  const headers: HeadersInit = {};
  if (access.value) headers.Authorization = `Bearer ${access.value}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api' + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401) promptKey.value = true;
  const result = await response.json();
  if (!response.ok) throw new RequestError(result.message || '连接电脑端失败。');
  return result as Result;
}
function report(error: unknown) {
  message.value = error instanceof RequestError ? error.message : '无法连接电脑上的知学服务。';
}
function closeSettings() {
  settingsOpen.value = false;
  void nextTick(() => settingsButton.value?.focus());
}
function tone(node: Topic) {
  if (node.kind !== 'topic') return node.kind;
  if (!node.parent) return 'root';
  const siblings = nodes.value.filter(({ data }) => data.parent === node.parent && data.kind === 'topic');
  return ['lavender', 'mint', 'sand'][siblings.findIndex((item) => item.id === node.id) % 3] || 'lavender';
}
function displayPath(node: Topic) {
  const path = [node.title];
  let parentId = node.parent;
  while (parentId) {
    const parent = nodes.value.find((entry) => entry.id === parentId)?.data;
    if (!parent) break;
    path.unshift(parent.title);
    parentId = parent.parent;
  }
  return path.join(' / ');
}
async function load(initial = false) {
  const graph = await api<Graph>('/graph');
  const nodeSelection = new Set(selectedNodes.value.map((node) => node.id));
  const edgeSelection = new Set(selectedEdges.value.map((edge) => edge.id));
  if (initial && graph.nodes.length && !matchMedia('(max-width: 760px)').matches) nodeSelection.add(graph.nodes[0].id);
  nodes.value = graph.nodes.map((node) => ({
    id: node.id, type: 'knowledge', position: { x: node.x, y: node.y }, data: node, selected: nodeSelection.has(node.id),
  }));
  const incoming: CanvasEdge[] = [
    ...graph.nodes.filter((node) => node.parent).map((node) => ({
      id: `branch-${node.id}`, source: node.parent!, target: node.id, type: 'smoothstep',
      data: { kind: 'branch' as const },
      style: { stroke: '#aaa9c3', strokeWidth: 1.5 },
    })),
    ...graph.links.map(({ source, target }) => ({
      id: `link-${source}-${target}`, source, target, type: 'smoothstep',
      data: { kind: 'link' as const },
      style: { stroke: '#8e8caa', strokeWidth: 1.5, strokeDasharray: '5 5' },
    })),
  ];
  edges.value = incoming.map((edge) => ({ ...edge, selected: edgeSelection.has(edge.id) }));
  if (initial) {
    await nextTick();
    await flow.fitView({ padding: 0.22, maxZoom: 1.02 });
  }
}
onMounted(() => {
  void load(true).catch(report);
  void loadWallet();
  window.addEventListener('keydown', canvasShortcut);
});
onUnmounted(() => window.removeEventListener('keydown', canvasShortcut));

async function unlock() {
  access.value = keyValue.value;
  try {
    await load(true);
    sessionStorage.setItem('atlas-access', access.value);
    promptKey.value = false;
    message.value = '';
    void loadWallet();
  } catch (error) {
    report(error);
  }
}
function setSelection(id?: string) {
  nodes.value = nodes.value.map((node) => node.selected === (node.id === id) ? node : { ...node, selected: node.id === id });
  edges.value = edges.value.map((edge) => edge.selected ? { ...edge, selected: false } : edge);
}
function captureSelection(event: PointerEvent) {
  pointerSelection = event.shiftKey || event.metaKey || event.ctrlKey
    ? { nodes: new Set(selectedNodes.value.map((node) => node.id)), edges: new Set(selectedEdges.value.map((edge) => edge.id)) }
    : undefined;
}
function togglePointerSelection(selection: NodeMouseEvent<TopicNode> | EdgeMouseEvent<CanvasEdge>) {
  const previous = pointerSelection;
  pointerSelection = undefined;
  if (!previous) return;
  const { id } = 'node' in selection ? selection.node : selection.edge;
  const group = 'node' in selection ? previous.nodes : previous.edges;
  if (!group.delete(id)) group.add(id);
  nodes.value = nodes.value.map((node) => ({ ...node, selected: previous.nodes.has(node.id) }));
  edges.value = edges.value.map((edge) => ({ ...edge, selected: previous.edges.has(edge.id) }));
}
function focus(node: TopicNode) {
  setSelection(node.id);
  searchOpen.value = false;
  search.value = '';
  void flow.setCenter(node.position.x + 99, node.position.y + 53, { zoom: 1, duration: 280 });
}
async function savePosition({ nodes: moved }: NodeDragEvent<TopicNode>) {
  if (!moved.length) return;
  try {
    await api('/nodes/positions', 'PATCH', { positions: moved.map(({ id, position }) => ({ id, ...position })) });
  } catch (error) {
    report(error);
    await load().catch(report);
  }
}
function relationTitle(edge: CanvasEdge, nodeId?: string) {
  const title = (id: string) => nodes.value.find((node) => node.id === id)?.data.title ?? '';
  if (nodeId) return title(edge.source === nodeId ? edge.target : edge.source);
  return `${title(edge.source)} · ${title(edge.target)}`;
}
function rememberUndo(undoId: string) {
  undoStack.value.push(undoId);
  sessionStorage.setItem('atlas-graph-undo', undoStack.value.join(','));
}
async function removeFromGraph(nodeIds: string[], chosenEdges: CanvasEdge[]) {
  if (graphBusy.value || (!nodeIds.length && !chosenEdges.length)) return;
  graphBusy.value = true;
  try {
    const edges: Relation[] = chosenEdges.map(({ source, target, data }) => ({ source, target, kind: data.kind }));
    const { undoId } = await api<{ undoId: string | null }>('/graph/remove', 'POST', { nodeIds, edges });
    if (undoId) {
      rememberUndo(undoId);
      message.value = nodeIds.length ? `已删除 ${nodeIds.length} 个节点` : '已移除关系';
    }
    await load();
  } catch (error) { report(error); }
  finally { graphBusy.value = false; }
}
function removeSelection() {
  void removeFromGraph(selectedNodes.value.map((node) => node.id), selectedEdges.value);
}
async function undoGraphChange() {
  const recent = undoStack.value.at(-1);
  if (!recent || graphBusy.value) return;
  graphBusy.value = true;
  try {
    const result = await api<{ layout?: boolean }>(`/graph/undo/${recent}`, 'POST');
    undoStack.value.pop();
    sessionStorage.setItem('atlas-graph-undo', undoStack.value.join(','));
    message.value = '已撤销';
    await load();
    if (result.layout) {
      await nextTick();
      await flow.fitView({ padding: .22, maxZoom: 1.1, duration: 260 });
    }
  } catch (error) { report(error); }
  finally { graphBusy.value = false; }
}
async function organizeCanvas() {
  if (graphBusy.value || !nodes.value.length) return;
  graphBusy.value = true;
  try {
    const { undoId } = await api<{ undoId: string | null }>('/graph/layout', 'POST');
    if (undoId) rememberUndo(undoId);
    await load();
    await nextTick();
    await flow.fitView({ padding: .22, maxZoom: 1.1, duration: 260 });
    message.value = undoId ? '已整理画布' : '节点已经对齐';
  } catch (error) { report(error); }
  finally { graphBusy.value = false; }
}
function canvasShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || editor.value || drafts.value || practice.value || challenge.value || settingsOpen.value || promptKey.value ||
      (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) return;
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z' && undoStack.value.length) {
    event.preventDefault();
    void undoGraphChange();
  } else if (!event.metaKey && !event.ctrlKey && !event.altKey) {
    if ((event.key === 'Backspace' || event.key === 'Delete') && selectionCount.value) {
      event.preventDefault();
      removeSelection();
    } else if (event.key === 'Escape') {
      setSelection();
    }
  }
}
async function connect(connection: Connection) {
  try {
    await api('/links', 'POST', { source: connection.source, target: connection.target });
    await load();
  } catch (error) { report(error); }
}
function finishConnection({ event, connectionState }: ConnectEndEvent<TopicNode>) {
  const { fromNode, fromHandle, toHandle, isValid } = connectionState;
  if (isValid || toHandle || fromHandle?.type !== 'source' || fromNode?.data.kind !== 'topic' || editor.value || drafts.value) return;
  const pointer = 'changedTouches' in event ? event.changedTouches[0] : event;
  if (!document.elementFromPoint(pointer.clientX, pointer.clientY)?.matches('.vue-flow__pane')) return;
  const position = flow.screenToFlowPosition({ x: pointer.clientX, y: pointer.clientY });
  newNode('topic', fromNode.id, { x: position.x - 99, y: position.y });
}
async function restoreBranch(edge: CanvasEdge) {
  if (graphBusy.value) return;
  graphBusy.value = true;
  try {
    await api('/links', 'POST', { source: edge.source, target: edge.target, kind: 'branch' });
    await load();
    message.value = '已设为上下级关系';
  } catch (error) { report(error); }
  finally { graphBusy.value = false; }
}
function newNode(kind: Kind, parent: string | null = null, position?: XYPosition) {
  editor.value = { kind, parent, position, title: '', description: '', url: '' };
}
function edit(node: Topic) {
  editor.value = { ...node };
}
function createNode(draft: Editor) {
  const parent = nodes.value.find((node) => node.id === draft.parent);
  const siblings = nodes.value.filter((node) => node.data.parent === draft.parent);
  const x = siblings.length ? Math.max(...siblings.map((node) => node.position.x)) + 226 : parent?.position.x ?? 0;
  return api<{ id: string }>('/nodes', 'POST', {
    kind: draft.kind, parent: draft.parent, title: draft.title.trim(), description: draft.description.trim(), url: draft.url.trim(),
    x: draft.position?.x ?? x, y: draft.position?.y ?? (parent?.position.y ?? -190) + 190,
  });
}
async function saveEditor() {
  const draft = editor.value;
  if (!draft || saving.value) return;
  saving.value = true;
  try {
    const details = {
      title: draft.title.trim(),
      description: draft.description.trim(),
      url: draft.url.trim(),
      ...(draft.kind !== 'topic' ? { parent: draft.parent } : {}),
    };
    if (draft.id) {
      await api(`/nodes/${draft.id}`, 'PATCH', details);
      await load();
      editor.value = undefined;
      return;
    }
    const created = await createNode(draft);
    await load();
    editor.value = undefined;
    const node = nodes.value.find((node) => node.id === created.id);
    if (node && draft.kind === 'topic') {
      if (draft.position) setSelection(node.id);
      else focus(node);
      if (!draft.parent) void suggest(node.data);
    }
  } catch (error) { report(error); }
  finally { saving.value = false; }
}
async function suggest(node: Topic) {
  if (splitting.value) return;
  splitting.value = true;
  draftParent.value = node;
  try {
    const result = await api<{ branches: Draft[] }>(`/topics/${node.id}/suggest`, 'POST');
    drafts.value = result.branches;
  } catch (error) { report(error); }
  finally { splitting.value = false; }
}
function invalidateAssignments(draft: Draft) {
  draft.questionIds = [];
}
async function saveDrafts() {
  if (!draftParent.value || saving.value) return;
  const branches = drafts.value?.filter((branch) => branch.title.trim());
  if (!branches?.length) return;
  saving.value = true;
  try {
    const { added } = await api<{ added: number }>(`/topics/${draftParent.value.id}/branches`, 'POST', { branches });
    drafts.value = undefined;
    await load();
    if (added) await flow.fitView({ padding: 0.22, maxZoom: 1.02, duration: 260 });
    else message.value = '这些分支已经存在。';
  } catch (error) { report(error); }
  finally { saving.value = false; }
}

function begin(node: Topic) {
  canvasViewport = flow.getViewport();
  canvasFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  message.value = '';
  practice.value = node;
  question.value = undefined;
  feedback.value = undefined;
  coachOpen.value = false;
  restart(node.count === 0);
  void nextTick(() => practiceHeading.value?.focus({ preventScroll: true }));
}
function restart(allowGenerate = false) {
  roundId.value = newAttemptId();
  seen.value = [];
  void nextQuestion(allowGenerate);
}
function newAttemptId() {
  const id = globalThis.crypto?.randomUUID?.();
  if (id) return id;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
async function nextQuestion(allowGenerate = false) {
  if (!practice.value || practiceBusy.value) return;
  const active = practice.value;
  waiting.value = true;
  practiceError.value = '';
  finished.value = false;
  generationOffered.value = false;
  try {
    const result = await api<{ question: Question | null; history?: CoachingPage; generationAvailable?: boolean }>(`/topics/${active.id}/next`, 'POST', {
      seen: seen.value, allowGenerate, roundId: roundId.value,
    });
    question.value = result.question ?? undefined;
    answer.value = '';
    feedback.value = undefined;
    coachDraft.value = '';
    coachError.value = '';
    pendingCoachPrompt.value = '';
    copiedMessage.value = '';
    coachTurns.value = [];
    pastCoach.value = result.history;
    showPastCoach.value = false;
    coachOpen.value = false;
    clipDraft.value = undefined;
    clipStatus.value = '';
    attemptId.value = question.value ? newAttemptId() : '';
    finished.value = !question.value;
    generationOffered.value = Boolean(result.generationAvailable);
    if (practiceScroll.value) practiceScroll.value.scrollTop = 0;
  } catch (error) {
    practiceError.value = error instanceof Error ? error.message : '无法取得题目。';
  } finally { waiting.value = false; }
}
async function changeQuestionArchive(action: 'archive' | 'restore') {
  const id = action === 'archive' ? question.value?.id : archived.value.at(-1);
  if (!id || practiceBusy.value) return;
  waiting.value = true;
  practiceError.value = '';
  try {
    await api(`/questions/${id}/${action}`, 'POST');
    if (action === 'archive') {
      archived.value.push(id);
      question.value = undefined;
    } else {
      archived.value.pop();
    }
    sessionStorage.setItem('atlas-question-undo', archived.value.join(','));
  } catch (error) {
    practiceError.value = error instanceof Error ? error.message : '无法更新题库。';
    return;
  } finally { waiting.value = false; }
  void load().catch(report);
  if (!question.value) await nextQuestion();
}
async function submit(chosen?: string) {
  if (chosen !== undefined) answer.value = chosen;
  if (!question.value || !answer.value.trim() || feedback.value || practiceBusy.value) return;
  waiting.value = true;
  practiceError.value = '';
  try {
    feedback.value = await api<Feedback>(`/questions/${question.value.id}/attempts`, 'POST', {
      id: attemptId.value, answer: answer.value,
    });
    seen.value = [...seen.value, question.value.id];
    await load();
  } catch (error) {
    answer.value = '';
    practiceError.value = error instanceof Error ? error.message : '无法提交答案。';
  } finally { waiting.value = false; }
}
async function scrollToLatestChat() {
  await nextTick();
  if (coachLog.value) coachLog.value.scrollTop = coachLog.value.scrollHeight;
}
async function askCoach(retry = false) {
  const active = question.value;
  const draft = retry ? pendingCoachPrompt.value : coachDraft.value.trim();
  if (!active || !draft || practiceBusy.value) return;
  pendingCoachPrompt.value = draft;
  if (!retry) coachDraft.value = '';
  coachError.value = '';
  coaching.value = true;
  coachOpen.value = true;
  await scrollToLatestChat();
  try {
    const turn = await api<CoachingTurn>(`/questions/${active.id}/coach`, 'POST', {
      attemptId: attemptId.value, mode: 'ask', message: draft,
    });
    coachTurns.value.push(turn);
    pendingCoachPrompt.value = '';
  } catch (error) {
    coachError.value = error instanceof RequestError ? error.message : '无法连接电脑上的教练。';
  } finally {
    coaching.value = false;
    await scrollToLatestChat();
  }
}
function sendCoachOnEnter(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  void askCoach();
}
async function loadEarlierChat() {
  const active = question.value;
  const previous = pastCoach.value;
  if (!active || !previous?.before || loadingPastCoach.value) return;
  loadingPastCoach.value = true;
  coachError.value = '';
  try {
    const chunk = await api<CoachingPage>(`/questions/${active.id}/coach?before=${previous.before}`);
    if (pastCoach.value === previous) pastCoach.value = { turns: [...chunk.turns, ...previous.turns], before: chunk.before };
  } catch (error) {
    if (pastCoach.value === previous) coachError.value = error instanceof RequestError ? error.message : '无法加载历史对话。';
  } finally { loadingPastCoach.value = false; }
}
function clipMessage(event: MouseEvent, message: string) {
  if (!question.value) return;
  const block = (event.currentTarget as HTMLButtonElement).closest('.chat-entry');
  const selectedText = window.getSelection();
  const excerpt = selectedText && block?.contains(selectedText.anchorNode) && block.contains(selectedText.focusNode)
    ? selectedText.toString().trim() : '';
  clipDraft.value = { parent: question.value.nodeId, title: question.value.prompt.slice(0, 70), description: excerpt || message };
  clipStatus.value = '';
}
async function copyChatMessage(key: string, text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const previousFocus = document.activeElement;
      const field = document.createElement('textarea');
      field.value = text;
      field.readOnly = true;
      Object.assign(field.style, { position: 'fixed', opacity: '0', pointerEvents: 'none' });
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
      } finally {
        field.remove();
        if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
      }
    }
    copiedMessage.value = key;
  } catch {
    coachError.value = '复制失败，请选中文字后手动复制。';
    await scrollToLatestChat();
  }
}
async function saveClip() {
  if (!question.value || !clipDraft.value || saving.value) return;
  saving.value = true;
  try {
    await createNode({ ...clipDraft.value, kind: 'note', url: '' });
    clipDraft.value = undefined;
    clipStatus.value = '已加入该知识节点的笔记';
    await load();
  } catch (error) { clipStatus.value = error instanceof RequestError ? error.message : '无法保存笔记。'; }
  finally { saving.value = false; }
}
async function addMore() {
  if (!practice.value || waiting.value) return;
  await nextQuestion(true);
}
async function dismissPractice() {
  if (practiceBusy.value) return;
  practice.value = undefined;
  await nextTick();
  if (canvasViewport) await flow.setViewport(canvasViewport);
  canvasFocus?.focus({ preventScroll: true });
}
async function loadWallet() {
  try { coins.value = (await api<{ coins: number }>('/challenge/wallet')).coins; }
  catch { coins.value = undefined; }
}
function openChallenge(node: Topic) {
  canvasViewport = flow.getViewport();
  challenge.value = node;
}
async function closeChallenge() {
  challenge.value = undefined;
  void load().catch(report);
  await nextTick();
  if (canvasViewport) await flow.setViewport(canvasViewport);
}
</script>

<template>
  <div class="app-shell">
    <header v-show="!practice && !challenge && !settingsOpen" class="app-header">
      <div class="brand-mark"><GitBranch :size="21" /></div>
      <div class="brand-name">知学</div>
      <span class="header-divider"></span>
      <span class="workspace-title">知识画布</span>
      <div class="header-actions">
        <span v-if="coins !== undefined" class="coin-balance" aria-label="累计金币"><Coins :size="17" />{{ coins }}</span>
        <div class="search-wrap">
          <button class="search-trigger" aria-label="搜索节点" @click="searchOpen = !searchOpen">
            <Search :size="17" /><span>搜索节点</span>
          </button>
          <div v-if="searchOpen" class="search-popover">
            <input v-model="search" placeholder="搜索知识、笔记与资料" aria-label="搜索节点名称" autofocus @keydown.esc="searchOpen = false" />
            <button v-for="node in results" :key="node.id" @click="focus(node)">
              <span>{{ node.data.title }}</span><ArrowDownRight :size="15" />
            </button>
            <p v-if="!results.length">没有匹配的节点</p>
          </div>
        </div>
        <button class="primary" @click="newNode('topic')"><Plus :size="18" /><span>新建目标</span></button>
        <button ref="settingsButton" class="secondary settings-trigger" aria-label="设置" title="设置" @click="settingsOpen = true">
          <Settings :size="19" />
        </button>
      </div>
    </header>

    <main v-show="!practice && !challenge && !settingsOpen" class="workspace">
      <section class="stage" aria-label="知识图谱画布" @pointerdown.capture="captureSelection">
        <VueFlow id="knowledge-map" v-model:nodes="nodes" v-model:edges="edges" :min-zoom="0.26" :max-zoom="2"
          :delete-key-code="null" :pan-on-drag="[2]" selection-on-drag
          :selection-mode="SelectionMode.Partial" :multi-selection-key-code="['Shift', 'Meta', 'Control']" :connection-radius="24"
          @node-click="togglePointerSelection" @edge-click="togglePointerSelection"
          @node-drag-stop="savePosition" @selection-drag-stop="savePosition" @connect="connect" @connect-end="finishConnection"
          @move="zoom = $event.viewport.zoom">
          <Background :gap="21" :size="1.2" color="#d4d1ce" />
          <template #node-knowledge="{ data, selected }">
            <div class="knowledge-node" :class="[tone(data), { 'is-active': selected }]">
              <Handle type="target" :position="Position.Top" />
              <div class="node-content">
                <div class="node-icon">
                  <BookOpen v-if="data.kind === 'topic' && !data.parent" :size="18" />
                  <Network v-else-if="data.kind === 'topic'" :size="17" />
                  <FileText v-else-if="data.kind === 'note'" :size="17" />
                  <Link2 v-else :size="17" />
                </div>
                <div class="node-text">
                  <strong>{{ data.title }}</strong>
                  <span v-if="zoom >= 0.54 && data.kind === 'topic'">{{ data.count }} 道题<span v-if="data.answered"> · 已练 {{ data.answered }}</span></span>
                  <span v-else-if="zoom >= 0.54">{{ labels[data.kind] }}</span>
                </div>
              </div>
              <Handle type="source" :position="Position.Bottom" />
            </div>
          </template>
          <MiniMap position="bottom-right" :width="142" :height="82" pannable zoomable
            :node-color="() => '#cbc7ec'" mask-color="rgba(242,240,248,.68)" />
        </VueFlow>

        <div class="canvas-toolbar" aria-label="画布工具">
          <div class="canvas-tool-hint" title="选择与框选">
            <MousePointer2 :size="19" /><span class="mouse-tool-label">左键</span><span class="touch-tool-label">单击</span>
          </div>
          <div class="canvas-tool-hint" title="平移画布">
            <Hand :size="19" /><span class="mouse-tool-label">右键</span><span class="touch-tool-label">长按</span>
          </div>
          <span aria-hidden="true"></span>
          <button title="撤销画布操作" aria-label="撤销画布操作" :disabled="!undoStack.length || graphBusy" @click="undoGraphChange">
            <Undo2 :size="19" /><span>撤销</span>
          </button>
          <button title="整理并对齐所有节点" aria-label="整理画布" :disabled="!nodes.length || graphBusy" @click="organizeCanvas">
            <LayoutGrid :size="19" /><span>整理</span>
          </button>
          <button title="适应画布" aria-label="适应画布" @click="flow.fitView({ padding: .22, maxZoom: 1.1, duration: 240 })">
            <Maximize :size="19" /><span>全图</span>
          </button>
          <button v-if="selectionCount" class="delete-tool" title="删除所选" aria-label="删除所选" :disabled="graphBusy" @click="removeSelection">
            <Trash2 :size="19" /><span>删除</span>
          </button>
        </div>
        <div class="canvas-footer">
          <div class="zoom-controls">
            <button aria-label="缩小画布" @click="flow.zoomOut({ duration: 180 })"><Minus :size="17" /></button>
            <span>{{ Math.round(zoom * 100) }}%</span>
            <button aria-label="放大画布" @click="flow.zoomIn({ duration: 180 })"><Plus :size="17" /></button>
            <button aria-label="查看全图" @click="flow.fitView({ padding: .22, maxZoom: 1.1, duration: 220 })"><Crosshair :size="16" /></button>
          </div>
          <span class="canvas-count">{{ nodes.length }} 个节点</span>
        </div>
      </section>

      <aside v-if="selected" class="inspector" aria-label="节点详情">
        <div class="inspector-top">
          <span><span class="status-dot"></span>{{ selected.kind === 'topic' && !selected.parent ? '学习目标' : labels[selected.kind] }}</span>
          <button class="icon-button" aria-label="关闭详情" @click="setSelection()"><X :size="19" /></button>
        </div>
        <div class="inspector-heading">
          <div class="detail-icon" :class="tone(selected)">
            <BookOpen v-if="selected.kind === 'topic'" :size="23" />
            <FileText v-else-if="selected.kind === 'note'" :size="23" />
            <Link2 v-else :size="23" />
          </div>
          <div class="panel-tools">
            <button class="icon-button edit-button" title="编辑节点" aria-label="编辑节点" @click="edit(selected)"><PencilLine :size="17" /></button>
            <button class="icon-button edit-button" title="删除节点" aria-label="删除节点" :disabled="graphBusy" @click="removeSelection"><Trash2 :size="17" /></button>
          </div>
        </div>
        <h1>{{ selected.title }}</h1>
        <p v-if="selected.description" class="description">{{ selected.description }}</p>
        <a v-if="selected.url" :href="selected.url" target="_blank" rel="noopener noreferrer" class="resource-link">打开资料 <ArrowRight :size="16" /></a>

        <section v-if="selected.kind === 'topic' || attachmentEditor" class="inspector-section">
          <div class="section-heading">
            <h2>{{ attachmentEditor ? (attachmentEditor.id ? '编辑' : '新增') + labels[attachmentEditor.kind] : '笔记与资料' }}</h2>
            <div v-if="!attachmentEditor" class="panel-tools">
              <button class="icon-button" title="新建笔记" aria-label="新建笔记" @click="newNode('note', selected.id)"><FileText :size="17" /></button>
              <button class="icon-button" title="添加资料链接" aria-label="添加资料链接" @click="newNode('resource', selected.id)"><Link2 :size="17" /></button>
            </div>
            <button v-else class="icon-button" aria-label="取消编辑笔记或资料" @click="editor = undefined"><X :size="17" /></button>
          </div>
          <form v-if="attachmentEditor" class="inspector-form" @submit.prevent="saveEditor">
            <label v-if="attachmentTopicOptions.length">知识点
              <select v-model="attachmentEditor.parent" required>
                <option v-for="opt in attachmentTopicOptions" :key="opt.id" :value="opt.id">{{ opt.label }}</option>
              </select>
            </label>
            <label>{{ attachmentEditor.kind === 'note' ? '标题' : '名称' }}<input v-model="attachmentEditor.title" required maxlength="70" /></label>
            <label v-if="attachmentEditor.kind === 'resource'">URL<input v-model="attachmentEditor.url" type="url" placeholder="https://" required /></label>
            <label v-else>内容<textarea v-model="attachmentEditor.description" rows="3" maxlength="3000" /></label>
            <button class="primary wide" :disabled="saving">{{ saving ? '保存中' : '保存' }}</button>
          </form>
          <template v-else>
            <div v-for="item in attachments" :key="item.id" class="inspector-item">
              <button class="branch-row" @click="focus(item)">
                <span class="branch-icon" :class="tone(item.data)"><FileText v-if="item.data.kind === 'note'" :size="15" /><Link2 v-else :size="15" /></span>
                <span class="attachment-text">
                  <span class="attachment-title">{{ item.data.title }}</span>
                  <small v-if="item.data.parent && item.data.parent !== selected.id" class="attachment-topic-tag">{{ topicTitle(item.data.parent) }}</small>
                </span>
              </button>
              <button class="icon-button" :aria-label="'编辑' + item.data.title" @click="edit(item.data)"><PencilLine :size="16" /></button>
            </div>
            <p v-if="!attachments.length" class="empty">还没有笔记或资料</p>
          </template>
        </section>

        <template v-if="selected.kind === 'topic'">
          <div class="stats">
            <div><strong>{{ selected.count }}</strong><span>题库</span></div>
            <div><strong>{{ selected.answered }}</strong><span>已练习</span></div>
            <div><strong>{{ selected.due }}</strong><span>待复习</span></div>
          </div>
          <div v-if="selected.mastery !== null" class="mastery">
            <span>已答题平均分</span><strong>{{ selected.mastery }}</strong>
            <progress :value="selected.mastery" max="100" />
          </div>
          <div class="practice-actions">
            <button class="primary wide" @click="begin(selected)"><Play :size="17" />开始训练</button>
            <button class="secondary wide" @click="openChallenge(selected)"><Trophy :size="17" />有奖挑战</button>
            <button class="secondary wide" @click="newNode('topic', selected.id)"><Plus :size="17" />新建分支</button>
            <button class="secondary wide" :disabled="splitting" @click="suggest(selected)">
              <LoaderCircle v-if="splitting" class="spinner" :size="17" /><Sparkles v-else :size="17" />
              {{ splitting ? '正在生成分支' : '拆分知识点' }}
            </button>
          </div>
          <section class="branch-list">
            <div class="section-heading"><h2>知识分支</h2></div>
            <button v-for="node in children" :key="node.id" class="branch-row" @click="focus(node)">
              <span class="branch-icon" :class="tone(node.data)"><GitBranch :size="15" /></span>
              <span>{{ node.data.title }}</span><ChevronRight :size="16" />
            </button>
            <p v-if="!children.length" class="empty">还没有子分支</p>
          </section>
        </template>
        <section v-if="relations.length" class="inspector-section">
          <div class="section-heading"><h2>关系</h2></div>
          <div v-for="edge in relations" :key="edge.id" class="inspector-item">
            <div class="relation-entry">
              <span>{{ relationTitle(edge, selected.id) }}</span>
              <small>{{ edge.data.kind === 'link' ? '关联' : edge.source === selected.id ? '下级节点' : '上级节点' }}</small>
            </div>
            <button class="icon-button" :aria-label="'移除与' + relationTitle(edge, selected.id) + '的关系'" :disabled="graphBusy" @click="removeFromGraph([], [edge])"><Unlink2 :size="16" /></button>
          </div>
        </section>
      </aside>
      <aside v-else-if="selectionCount" class="inspector" aria-label="选区详情">
        <div class="inspector-top">
          <span>{{ selectedEdge ? '关系' : '多选' }}</span>
          <button class="icon-button" aria-label="清除选择" @click="setSelection()"><X :size="19" /></button>
        </div>
        <template v-if="selectedEdge">
          <h1>{{ relationTitle(selectedEdge) }}</h1>
          <p class="description">{{ selectedEdge.data.kind === 'branch' ? '上下级关系' : '关联关系' }}</p>
          <div class="practice-actions">
            <button v-if="selectedEdge.data.kind === 'link'" class="secondary wide" :disabled="graphBusy" @click="restoreBranch(selectedEdge)"><GitBranch :size="17" />设为上下级</button>
            <button class="secondary wide" :disabled="graphBusy" @click="removeSelection"><Unlink2 :size="17" />移除关系</button>
          </div>
        </template>
        <template v-else>
          <h1>已选 {{ selectedNodes.length }} 个节点</h1>
          <p v-if="selectedEdges.length" class="description">同时选中 {{ selectedEdges.length }} 条关系</p>
          <button class="secondary wide" :disabled="graphBusy" @click="removeSelection"><Trash2 :size="17" />删除所选</button>
        </template>
      </aside>
    </main>

    <SettingsView v-if="settingsOpen" :request="api" @close="closeSettings" />
    <ChallengeView v-if="challenge" :node="challenge" :request="api" @close="closeChallenge" @balance="coins = $event" />

    <div v-if="message && !practice && !challenge && !settingsOpen" class="toast" role="status">{{ message }}<button class="icon-button" aria-label="关闭消息" @click="message = ''"><X :size="17" /></button></div>

    <div v-if="editor?.kind === 'topic' && !practice" class="modal-backdrop" @click.self="editor = undefined">
      <form class="dialog" aria-labelledby="node-editor-title" @submit.prevent="saveEditor">
        <div class="dialog-heading"><h2 id="node-editor-title">{{ editor.id ? '编辑' : '新建' }}{{ editor.parent ? '知识分支' : '学习目标' }}</h2><button type="button" class="icon-button" aria-label="关闭" @click="editor = undefined"><X :size="20" /></button></div>
        <label>名称<input v-model="editor.title" required maxlength="70" placeholder="例如 Java 后端面试" /></label>
        <label>学习范围<textarea v-model="editor.description" rows="4" maxlength="3000" placeholder="写下学习的范围" /></label>
        <button class="primary wide" :disabled="saving">{{ saving ? '保存中' : '保存' }}</button>
      </form>
    </div>

    <div v-if="drafts && !practice" class="modal-backdrop" @click.self="drafts = undefined">
      <form class="dialog split-dialog" aria-label="确认知识分支" @submit.prevent="saveDrafts">
        <div class="dialog-heading"><h2>确认知识分支</h2><button type="button" class="icon-button" aria-label="关闭" @click="drafts = undefined"><X :size="20" /></button></div>
        <p class="muted">{{ draftParent?.title }} · 可以调整每个分支的学习范围。</p>
        <div v-for="(draft, index) in drafts" :key="index" class="draft-row">
          <div><input v-model="draft.title" aria-label="分支名称" maxlength="70" @input="invalidateAssignments(draft)" />
            <textarea v-model="draft.description" aria-label="学习范围" maxlength="400" rows="2" @input="invalidateAssignments(draft)" />
            <small v-if="draft.questionIds.length">将归入 {{ draft.questionIds.length }} 道旧题</small>
          </div>
          <button type="button" class="icon-button" aria-label="移除此建议" @click="drafts?.splice(index, 1)"><X :size="17" /></button>
        </div>
        <button class="primary wide" :disabled="saving || !drafts.length">添加分支</button>
      </form>
    </div>

    <main v-if="practice" class="practice-page" aria-label="知识练习" @keydown.esc="coachOpen && !clipDraft && closeCoach()">
      <header class="practice-header">
        <div class="practice-header-inner">
          <button class="secondary practice-back" :disabled="practiceBusy" @click="dismissPractice">
            <ArrowLeft :size="18" />返回画布
          </button>
          <h1 ref="practiceHeading" tabindex="-1">{{ practice.title }}</h1>
          <div class="practice-progress" aria-live="polite">
            <span>已答 <strong>{{ seen.length }}</strong> 题</span>
            <button v-if="archived.length" class="secondary" :disabled="practiceBusy" @click="changeQuestionArchive('restore')">撤销移出</button>
          </div>
        </div>
      </header>
      <div ref="practiceScroll" class="practice-scroll">
        <div class="practice-content" :class="{ 'has-coach-dock': question }">
          <article v-if="question" class="practice-card">
            <div class="question-meta">
              <div class="question-meta-main"><span>{{ question.temporary ? 'AI 临时题' : '单选题' }}</span>{{ question.path }}</div>
              <button type="button" class="icon-button question-archive-btn" aria-label="移出题库" title="移出题库"
                :disabled="practiceBusy" @click="changeQuestionArchive('archive')">
                <Trash2 :size="18" />
              </button>
            </div>
            <h2 class="question-prompt">{{ question.prompt }}</h2>
            <form id="practice-answer" @submit.prevent="submit()">
              <div class="options">
                <label v-for="(option, index) in question.options" :key="option" class="option"
                  :class="{
                    checked: answer === option,
                    correct: feedback?.answer === option,
                    wrong: Boolean(feedback && answer === option && feedback.answer !== option),
                  }">
                  <input v-model="answer" type="radio" :value="option" :disabled="!!feedback || waiting" name="answer" @change="submit(option)" />
                  <span class="option-letter">{{ 'ABCD'[index] }}</span><span class="option-answer">{{ option }}</span>
                  <Check v-if="feedback?.answer === option" class="option-mark" :size="18" />
                  <span v-else-if="feedback && answer === option && feedback.answer !== option" class="option-mark option-mark-wrong" aria-label="回答错误">
                    <X :size="16" :stroke-width="2.8" />
                  </span>
                </label>
              </div>
            </form>
            <div v-if="feedback" class="feedback" :class="{ success: feedback.score >= 80 }" aria-live="polite">
                <div class="result-head"><span>本题得分</span><strong>{{ feedback.score }} 分</strong></div>
                <p>{{ feedback.feedback }}</p>
                <p v-if="feedback.assisted">{{ feedback.score >= 80 ? '本次有提示 · 将提前复习' : '本次有提示' }}</p>
                <h3>参考答案</h3><p>{{ feedback.answer }}</p>
                <h3>解析</h3><p>{{ feedback.explanation }}</p>
            </div>
            <p v-if="practiceError" class="form-error" role="alert">{{ practiceError }}</p>
            <div v-if="feedback" class="question-navigation">
              <button class="primary practice-primary" :disabled="practiceBusy" @click="nextQuestion()">
                <LoaderCircle v-if="waiting" :size="17" class="spinner" />
                {{ waiting ? '正在准备题目' : '下一题' }} <ArrowRight v-if="!waiting" :size="17" />
              </button>
            </div>
          </article>
          <article v-else class="practice-card practice-empty">
            <div v-if="waiting" class="loading" role="status"><LoaderCircle :size="22" class="spinner" />正在准备题目</div>
            <template v-else>
              <p v-if="practiceError" class="form-error" role="alert">{{ practiceError }}</p>
              <h2 v-else-if="finished">{{ seen.length ? '本轮练习结束' : '这个范围暂时没有可练习的题目' }}</h2>
              <div v-if="generationOffered || practiceError || seen.length" class="question-navigation">
                <button v-if="generationOffered || practiceError" class="primary" @click="addMore"><Sparkles :size="17" />用 Codex 补题</button>
                <button v-if="seen.length" class="secondary" @click="restart()">重新练习</button>
              </div>
            </template>
          </article>
        </div>
      </div>

      <div v-if="question && coachOpen" class="coach-backdrop" aria-hidden="true" @click="closeCoach" />
      <section v-if="question" class="coach-dock" :class="{ 'is-open': coachOpen }" aria-label="答题追问">
        <Transition name="coach-sheet">
          <div v-if="coachOpen" class="coach-drawer">
            <div class="coach-drawer-head">
              <span class="coach-handle" aria-hidden="true" />
              <div class="coach-drawer-title">
                <MessageCircle :size="16" />
                <span>追问记录</span>
              </div>
              <div class="coach-drawer-actions">
                <button v-if="pastCoach?.turns.length" class="chat-history" type="button" :aria-expanded="showPastCoach" @click="showPastCoach = !showPastCoach">
                  {{ showPastCoach ? '收起历史对话' : '展开历史对话（可能含答案）' }}
                </button>
                <button type="button" class="icon-button" aria-label="收起追问记录" title="收起追问记录" @click="closeCoach">
                  <ChevronDown :size="18" />
                </button>
              </div>
            </div>
            <div ref="coachLog" class="coach-log" role="log" aria-label="追问记录">
              <button v-if="showPastCoach && pastCoach?.before" class="chat-history" :disabled="loadingPastCoach" @click="loadEarlierChat">
                {{ loadingPastCoach ? '加载中' : '加载更早对话' }}
              </button>
              <div v-if="!displayedTurns.length && !pendingCoachPrompt && !coaching && !coachError" class="coach-empty">
                <p>有疑问可以直接在下方输入框向教练提问。</p>
                <button v-if="pastCoach?.turns.length && !showPastCoach" type="button" class="chat-history" @click="showPastCoach = true">
                  查看本题过往 {{ pastCoach.turns.length }} 条历史对话（可能含答案）
                </button>
              </div>
              <div v-for="turn in displayedTurns" :key="turn.id" class="coach-turn">
                <div class="chat-entry chat-entry-user">
                  <p class="coach-message">{{ turn.prompt }}</p>
                  <div class="chat-message-actions">
                    <button class="chat-icon" :aria-label="copiedMessage === 'prompt-' + turn.id ? '已复制提问' : '复制提问'"
                      :title="copiedMessage === 'prompt-' + turn.id ? '已复制' : '复制提问'" @click="copyChatMessage('prompt-' + turn.id, turn.prompt)">
                      <Check v-if="copiedMessage === 'prompt-' + turn.id" :size="17" /><Copy v-else :size="17" />
                    </button>
                  </div>
                </div>
                <div class="chat-entry">
                  <p class="coach-reply">{{ turn.response }}</p>
                  <div class="chat-message-actions">
                    <button class="chat-icon" :aria-label="copiedMessage === 'reply-' + turn.id ? '已复制回复' : '复制回复'"
                      :title="copiedMessage === 'reply-' + turn.id ? '已复制' : '复制回复'" @click="copyChatMessage('reply-' + turn.id, turn.response)">
                      <Check v-if="copiedMessage === 'reply-' + turn.id" :size="17" /><Copy v-else :size="17" />
                    </button>
                    <button class="chat-icon" aria-label="将回复添加到笔记" title="记为笔记"
                      :disabled="saving" @pointerdown.prevent @click="clipMessage($event, turn.response)"><NotebookPen :size="17" /></button>
                  </div>
                </div>
              </div>
              <div v-if="pendingCoachPrompt" class="coach-turn">
                <div class="chat-entry chat-entry-user"><p class="coach-message">{{ pendingCoachPrompt }}</p></div>
              </div>
              <p v-if="coaching" class="loading coach-status" role="status"><LoaderCircle :size="16" class="spinner" />正在回复</p>
              <p v-if="coachError" class="form-error coach-status" role="alert">{{ coachError }}</p>
              <button v-if="pendingCoachPrompt && !coaching" class="secondary" :disabled="practiceBusy" @click="askCoach(true)">重试</button>
            </div>
            <form v-if="clipDraft" class="inspector-form chat-note-form" aria-label="添加对话笔记" @submit.prevent="saveClip">
              <label v-if="clipTopicOptions.length">知识点
                <select v-model="clipDraft.parent" required>
                  <option v-for="opt in clipTopicOptions" :key="opt.id" :value="opt.id">{{ opt.label }}</option>
                </select>
              </label>
              <label>标题<input v-model="clipDraft.title" required maxlength="70" /></label>
              <label>内容<textarea v-model="clipDraft.description" required rows="3" maxlength="3000" /></label>
              <div class="chat-note-actions">
                <button class="secondary" type="button" :disabled="saving" @click="clipDraft = undefined; clipStatus = ''">取消</button>
                <button class="primary" :disabled="saving">保存笔记</button>
              </div>
            </form>
            <p v-if="clipStatus" class="chat-note-status" role="status">{{ clipStatus }}</p>
          </div>
        </Transition>
        <div class="coach-bar">
          <button type="button" class="coach-toggle" :aria-expanded="coachOpen" :aria-label="coachOpen ? '收起历史聊天记录' : '展开历史聊天记录'"
            :title="coachOpen ? '收起记录' : '查看历史记录'" @click="toggleCoach">
            <ChevronDown v-if="coachOpen" :size="18" />
            <template v-else>
              <MessageCircle :size="18" />
              <span v-if="totalCoachCount" class="coach-badge">{{ totalCoachCount }}</span>
            </template>
          </button>
          <form class="coach-form" @submit.prevent="askCoach()">
            <textarea ref="coachInput" v-model="coachDraft" aria-label="追问内容" rows="1" maxlength="2000"
              :placeholder="feedback ? '追问评分或解析…' : '输入你的问题，发送后展开对话…'"
              @keydown.enter.exact="sendCoachOnEnter" />
            <button class="primary" aria-label="发送追问" title="发送追问" :disabled="!coachDraft.trim() || practiceBusy"><Send :size="17" /></button>
          </form>
        </div>
      </section>
    </main>

    <div v-if="promptKey" class="modal-backdrop">
      <form class="dialog" aria-label="连接电脑" @submit.prevent="unlock">
        <div class="dialog-heading"><h2>连接电脑</h2></div>
        <label>连接口令<input v-model="keyValue" required type="password" autocomplete="current-password" /></label>
        <p v-if="message" class="form-error">{{ message }}</p>
        <button class="primary wide">连接</button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.canvas-toolbar button,.canvas-tool-hint {
  display: grid;
  place-items: center;
  width: 40px;
  height: 46px;
  padding: 4px 0;
  grid-auto-rows: max-content;
  align-content: center;
  gap: 3px;
  font-size: 11px;
  line-height: 1;
}

.canvas-tool-hint {
  flex: none;
  color: var(--muted);
}

.canvas-toolbar button.delete-tool {
  color: #b4232e;
}

.canvas-toolbar button.delete-tool:hover:not(:disabled) {
  background: #fcebed;
}

.touch-tool-label {
  display: none;
}

@media (pointer: coarse) {
  .canvas-toolbar .mouse-tool-label {
    display: none;
  }

  .touch-tool-label {
    display: inline;
  }
}

.chat-message-actions {
  display: flex;
  gap: 3px;
  margin-top: 3px;
}

.chat-entry-user .chat-message-actions {
  justify-content: flex-end;
}

.chat-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  color: var(--muted);
  background: transparent;
}

.chat-icon:hover {
  color: var(--purple-dark);
  background: #f3eefb;
}

</style>
