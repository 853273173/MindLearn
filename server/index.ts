import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { demoChoiceUpgrades, demoQuestions, demoTopics } from './demo.ts';
import {
  challengeDifficulty, coachSchema, choiceQuestionSchema, codexConnection, codexModels, codexSettingsSchema,
  difficultyClassification, findAudienceSources, ModelError, modelEnabled, runModel, splitSchema,
} from './model.ts';
import type { ChallengeDifficulty, CodexSettings, Question } from './model.ts';
import { registerChallenge } from './challenge.ts';

const server = Fastify({ logger: true });
const databasePath = process.env.ATLAS_DB || resolve('data/atlas.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });
const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY, parent TEXT REFERENCES nodes(id), kind TEXT NOT NULL,
    title TEXT NOT NULL, description TEXT NOT NULL, url TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS links (
    source TEXT NOT NULL REFERENCES nodes(id), target TEXT NOT NULL REFERENCES nodes(id),
    PRIMARY KEY (source, target)
  );
  CREATE TABLE IF NOT EXISTS hidden_graph_nodes (
    node_id TEXT PRIMARY KEY REFERENCES nodes(id)
  );
  CREATE TABLE IF NOT EXISTS graph_removals (
    id TEXT PRIMARY KEY, snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id), payload TEXT NOT NULL,
    demo INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL, UNIQUE (node_id, fingerprint)
  );
  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY, question_id TEXT NOT NULL REFERENCES questions(id), answer TEXT NOT NULL,
    score INTEGER NOT NULL, feedback TEXT NOT NULL, submitted INTEGER NOT NULL, due INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS question_candidates (
    question_id TEXT PRIMARY KEY REFERENCES questions(id)
  );
  CREATE TABLE IF NOT EXISTS question_difficulties (
    question_id TEXT PRIMARY KEY REFERENCES questions(id),
    difficulty TEXT NOT NULL CHECK (difficulty IN ('foundation', 'applied', 'advanced'))
  );
  CREATE TABLE IF NOT EXISTS archived_questions (
    question_id TEXT PRIMARY KEY REFERENCES questions(id)
  );
  CREATE TABLE IF NOT EXISTS training_introductions (
    round_id TEXT NOT NULL, question_id TEXT NOT NULL REFERENCES questions(id),
    PRIMARY KEY (round_id, question_id)
  );
  CREATE INDEX IF NOT EXISTS attempts_question ON attempts(question_id, submitted);
  CREATE TABLE IF NOT EXISTS coaching_turns (
    sequence INTEGER PRIMARY KEY, attempt_id TEXT NOT NULL, question_id TEXT NOT NULL REFERENCES questions(id),
    prompt TEXT NOT NULL, response TEXT NOT NULL, assisted INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS coaching_by_attempt ON coaching_turns(attempt_id, question_id, sequence);
  CREATE INDEX IF NOT EXISTS coaching_by_question ON coaching_turns(question_id, sequence);
  CREATE TABLE IF NOT EXISTS attempt_details (
    attempt_id TEXT PRIMARY KEY REFERENCES attempts(id), assisted INTEGER NOT NULL, points TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS codex_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), model TEXT, effort TEXT
  );
  INSERT OR IGNORE INTO codex_settings VALUES (1, NULL, NULL);
`);

const readSettings = database.prepare('SELECT model, effort FROM codex_settings WHERE singleton = 1');
const saveSettings = database.prepare('UPDATE codex_settings SET model = ?, effort = ? WHERE singleton = 1');
function modelSettings() {
  return readSettings.get() as CodexSettings;
}

const id = z.string().min(1).max(80);
const idParams = z.object({ id });
const endpoints = z.object({ source: id, target: id });
const details = z.object({
  title: z.string().trim().min(1).max(70),
  description: z.string().trim().max(3000),
  url: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]),
});
const position = z.object({ x: z.number().finite(), y: z.number().finite() });
const fields = details.extend(position.shape).extend({
  parent: id.nullable(),
  kind: z.enum(['topic', 'note', 'resource']),
});
type NodeRecord = z.infer<typeof fields> & { id: string };
type QuestionRecord = { id: string; node_id: string; payload: string; demo: number };
type Attempt = { question_id: string; score: number; feedback: string; due: number; answer: string };
type Point = { status: 'met' | 'partial' | 'missing'; reason: string; criterion: string };
type CoachingMessage = { id: number; prompt: string; response: string };
type ScoreDetails = { assisted: number; points: string };
type GraphLink = z.infer<typeof endpoints>;
type Removal = { nodeIds: string[]; links: GraphLink[]; parents: { id: string; parent: string }[] };
type LayoutMove = { id: string; x: number; y: number; nextX: number; nextY: number };
type GraphUndo = Removal | { positions: LayoutMove[] };

const insertNode = database.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const insertQuestion = database.prepare('INSERT OR IGNORE INTO questions VALUES (?, ?, ?, ?, ?)');
const selectQuestion = database.prepare('SELECT * FROM questions WHERE id = ?');
const latestAttempt = database.prepare('SELECT * FROM attempts WHERE question_id = ? ORDER BY submitted DESC, rowid DESC LIMIT 1');
const findAttempt = database.prepare('SELECT * FROM attempts WHERE id = ? AND question_id = ?');
const findDetails = database.prepare('SELECT * FROM attempt_details WHERE attempt_id = ?');
const pendingCoaching = new Set<string>();
const listNodes = () => database.prepare(`
  SELECT * FROM nodes WHERE id NOT IN (SELECT node_id FROM hidden_graph_nodes) ORDER BY rowid
`).all() as NodeRecord[];
const listQuestions = (nodeId: string) =>
  database.prepare('SELECT * FROM questions WHERE node_id = ? ORDER BY rowid').all(nodeId) as QuestionRecord[];
const onlyChoices = `json_extract(payload, '$.kind') = 'choice'
  AND id NOT IN (SELECT question_id FROM archived_questions)`;
const activeChoices = `${onlyChoices} AND id NOT IN (SELECT question_id FROM question_candidates)`;
const practiceQuestions = database.prepare(`SELECT * FROM questions WHERE node_id = ? AND ${onlyChoices} ORDER BY rowid`);
const listPracticeQuestions = (nodeId: string) => practiceQuestions.all(nodeId) as QuestionRecord[];
const isCandidate = database.prepare('SELECT 1 FROM question_candidates WHERE question_id = ?');
const archiveQuestion = database.prepare('INSERT OR IGNORE INTO archived_questions VALUES (?)');
const restoreQuestion = database.prepare('DELETE FROM archived_questions WHERE question_id = ?');
const archivedQuestion = database.prepare('SELECT 1 FROM archived_questions WHERE question_id = ?');
const stageQuestion = database.prepare('INSERT INTO question_candidates VALUES (?)');
const activateQuestion = database.prepare('DELETE FROM question_candidates WHERE question_id = ?');
const readDifficulty = database.prepare('SELECT difficulty FROM question_difficulties WHERE question_id = ?');
const saveDifficulty = database.prepare('INSERT OR IGNORE INTO question_difficulties VALUES (?, ?)');
const listIntroductions = database.prepare(`SELECT q.id, q.node_id FROM training_introductions i
  JOIN questions q ON q.id = i.question_id WHERE i.round_id = ?
    AND q.id NOT IN (SELECT question_id FROM archived_questions)`);
const introduceQuestion = database.prepare('INSERT OR IGNORE INTO training_introductions VALUES (?, ?)');
const readQuestion = (record: QuestionRecord) => JSON.parse(record.payload) as Question;
const fingerprint = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/[\s\p{P}]/gu, '');
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/[\s。.!！]+$/u, '');
const day = 86_400_000;
const host = process.env.ATLAS_HOST || '127.0.0.1';
const accessKey = process.env.ATLAS_ACCESS_KEY;
const loopback = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

if (!loopback.has(host) && !accessKey) {
  throw new Error('在局域网监听时必须设置 ATLAS_ACCESS_KEY。');
}

function atomic<T>(operation: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function saveGraphUndo(snapshot: GraphUndo) {
  const undoId = randomUUID();
  database.prepare('INSERT INTO graph_removals VALUES (?, ?)').run(undoId, JSON.stringify(snapshot));
  return { undoId };
}

function wouldCreateCycle(nodes: Map<string, NodeRecord>, source: string, target: string) {
  let ancestor = nodes.get(source);
  while (ancestor) {
    if (ancestor.id === target) return true;
    ancestor = ancestor.parent ? nodes.get(ancestor.parent) : undefined;
  }
  return false;
}

if (!database.prepare('SELECT 1 FROM nodes LIMIT 1').get()) {
  atomic(() => {
    for (const topic of demoTopics) {
      insertNode.run(topic.id, topic.parent, 'topic', topic.title, topic.description, '', topic.x, topic.y);
    }
    for (const [nodeId, questions] of Object.entries(demoQuestions)) {
      for (const question of questions) {
        insertQuestion.run(randomUUID(), nodeId, JSON.stringify(question), 1, fingerprint(question.prompt));
      }
    }
  });
} else {
  const findLegacy = database.prepare(`SELECT id, node_id FROM questions WHERE demo = 1
    AND fingerprint = ? AND NOT (${onlyChoices})`);
  atomic(() => {
    for (const { oldPrompt, question } of demoChoiceUpgrades) {
      const previous = findLegacy.all(fingerprint(oldPrompt)) as Pick<QuestionRecord, 'id' | 'node_id'>[];
      for (const row of previous) {
        insertQuestion.run(`demo-choice-${row.id}`, row.node_id, JSON.stringify(question), 1, fingerprint(question.prompt));
      }
    }
  });
}

server.addHook('onRequest', async (request, reply) => {
  if (!request.routeOptions.url?.startsWith('/api/')) return;
  const origin = request.headers.origin;
  if ((origin && origin !== `${request.protocol}://${request.host}`) || (!accessKey && !loopback.has(request.hostname))) {
    return reply.code(403).send({ message: '请从知学页面或本机插件访问。' });
  }
  if (accessKey && request.headers.authorization !== `Bearer ${accessKey}`) {
    return reply.code(401).send({ message: '请输入电脑端设置的连接口令。' });
  }
});
server.setErrorHandler((error, request, reply) => {
  if (error instanceof z.ZodError) return reply.code(400).send({ message: '输入有误，请检查字段后重试。' });
  if (error instanceof ModelError) {
    return reply.code(502).send({ message: error.message });
  }
  request.log.error(error);
  return reply.code(500).send({ message: '保存失败，请重试。' });
});

server.get('/api/settings/ai', async () => {
  const connection = await codexConnection();
  const models = connection.status === 'ready' ? await codexModels().catch(() => null) : null;
  return {
    channel: modelEnabled ? 'codex' : 'disabled',
    codex: { ...connection, models },
    api: { status: 'unconfigured' },
    settings: modelSettings(),
  };
});

server.patch('/api/settings/ai', async (request, reply) => {
  const settings = codexSettingsSchema.parse(request.body);
  if (settings.model === null && settings.effort !== null) {
    return reply.code(400).send({ message: '请选择 Codex 模型后再指定思考强度。' });
  }
  if (settings.model !== null) {
    if (!modelEnabled) return reply.code(409).send({ message: '电脑端已关闭 Codex。' });
    const models = await codexModels().catch(() => {
      throw new ModelError('无法读取 Codex 模型列表，请刷新状态后重试。');
    });
    const model = models.find(({ id }) => id === settings.model);
    if (!model || (settings.effort !== null && !model.efforts.includes(settings.effort))) {
      return reply.code(400).send({ message: '当前 Codex 不支持所选模型或思考强度，请刷新状态后重新选择。' });
    }
  }
  saveSettings.run(settings.model, settings.effort);
  return settings;
});

function topic(id: string) {
  return listNodes().find((node) => node.id === id && node.kind === 'topic');
}
function pathFor(node: NodeRecord, nodes: NodeRecord[]) {
  const titles = [node.title];
  let parent = nodes.find((entry) => entry.id === node.parent);
  while (parent) {
    titles.unshift(parent.title);
    const parentId = parent.parent;
    parent = nodes.find((entry) => entry.id === parentId);
  }
  return titles.join(' / ');
}
function descendants(node: NodeRecord, nodes: NodeRecord[]): NodeRecord[] {
  return [node, ...nodes.filter((entry) => entry.parent === node.id && entry.kind === 'topic')
    .flatMap((child) => descendants(child, nodes))];
}
function mastery(attempts: Attempt[]) {
  const correct = attempts.filter((attempt) => attempt.score >= 80).length;
  if (correct >= 3 && correct / attempts.length >= .8) return 'strong';
  if (attempts.length >= 2 && correct / attempts.length < .6) return 'weak';
  return 'learning';
}
const pendingGeneration = new Map<string, Promise<number>>();
function generate(node: NodeRecord, challenge?: { difficulty: ChallengeDifficulty; count: number }) {
  const key = `${node.id}:${challenge?.difficulty ?? 'practice'}`;
  const existing = pendingGeneration.get(key);
  if (existing) return existing;
  const job = (async () => {
    const current = listQuestions(node.id).map((record) => readQuestion(record).prompt);
    const scored = listPracticeQuestions(node.id).flatMap((record) => {
      const attempt = latestAttempt.get(record.id) as Attempt | undefined;
      return attempt ? [{ record, attempt }] : [];
    });
    const level = mastery(scored.map(({ attempt }) => attempt));
    const result = await runModel({
      task: challenge ? '挑战补题' : '补题', count: challenge?.count ?? 3, path: pathFor(node, listNodes()), scope: node.description,
      difficulty: challenge?.difficulty ?? (level === 'strong' ? '多步骤应用与面试场景' : '基础概念与基础应用'),
      conceptsToReinforce: scored.filter(({ attempt }) => attempt.score < 80).slice(-6)
        .map(({ record }) => readQuestion(record).prompt),
      childTopics: listNodes().filter((child) => child.parent === node.id && child.kind === 'topic').map((child) => child.title),
      existingPrompts: current.slice(-40),
    }, z.object({ questions: z.array(choiceQuestionSchema).min(1).max(5) }), modelSettings());
    const valid = result.questions.filter((question) =>
      new Set(question.options.map(normalize)).size === 4 && question.options.includes(question.answer));
    return atomic(() => {
      let added = 0;
      for (const question of challenge ? valid.slice(0, challenge.count) : valid) {
        const id = randomUUID();
        const saved = insertQuestion.run(id, node.id, JSON.stringify(question), 0, fingerprint(question.prompt));
        if (!saved.changes) continue;
        if (challenge) saveDifficulty.run(id, challenge.difficulty);
        else stageQuestion.run(id);
        added++;
      }
      return added;
    });
  })().finally(() => pendingGeneration.delete(key));
  pendingGeneration.set(key, job);
  return job;
}

server.get('/api/graph', async () => {
  const nodes = listNodes();
  const ids = new Set(nodes.map((node) => node.id));
  const questionRows = database.prepare(`SELECT * FROM questions WHERE ${activeChoices}`).all() as QuestionRecord[];
  const groups = new Map<string, QuestionRecord[]>();
  for (const record of questionRows) {
    const group = groups.get(record.node_id) ?? [];
    group.push(record);
    groups.set(record.node_id, group);
  }
  return {
    nodes: nodes.map((node) => {
      const questions = descendants(node, nodes).flatMap((item) => groups.get(item.id) ?? []);
      const attempted = questions.map((record) => latestAttempt.get(record.id) as Attempt | undefined)
        .filter((attempt) => attempt !== undefined);
      return {
        ...node,
        parent: node.parent && ids.has(node.parent) ? node.parent : null,
        count: questions.length,
        answered: attempted.length,
        mastery: attempted.length ? Math.round(attempted.reduce((total, attempt) => total + attempt.score, 0) / attempted.length) : null,
        due: attempted.filter((attempt) => attempt.due <= Date.now()).length,
      };
    }),
    links: (database.prepare('SELECT * FROM links').all() as GraphLink[])
      .filter((link) => ids.has(link.source) && ids.has(link.target)),
  };
});
server.post('/api/nodes', async (request, reply) => {
  const body = fields.parse(request.body);
  if (body.parent && !topic(body.parent)) return reply.code(404).send({ message: '找不到上级知识节点。' });
  const nodeId = randomUUID();
  insertNode.run(nodeId, body.parent, body.kind, body.title, body.description, body.url, body.x, body.y);
  return { id: nodeId };
});
server.patch('/api/nodes/:id', async (request, reply) => {
  const { id } = idParams.parse(request.params);
  const patchDetails = details.extend({ parent: idParams.shape.id.nullable().optional() });
  const body = z.union([patchDetails, position]).parse(request.body);
  if ('x' in body) {
    const result = database.prepare('UPDATE nodes SET x = ?, y = ? WHERE id = ?').run(body.x, body.y, id);
    if (!result.changes) return reply.code(404).send({ message: '找不到节点。' });
    return { saved: true };
  }
  if (body.parent !== undefined) {
    if (body.parent === id) return reply.code(400).send({ message: '节点不能将自身设为上级。' });
    if (body.parent && !topic(body.parent)) return reply.code(404).send({ message: '找不到上级知识节点。' });
    const result = database.prepare('UPDATE nodes SET title = ?, description = ?, url = ?, parent = ? WHERE id = ?')
      .run(body.title, body.description, body.url, body.parent, id);
    if (!result.changes) return reply.code(404).send({ message: '找不到节点。' });
    return { saved: true };
  }
  const result = database.prepare('UPDATE nodes SET title = ?, description = ?, url = ? WHERE id = ?')
    .run(body.title, body.description, body.url, id);
  if (!result.changes) return reply.code(404).send({ message: '找不到节点。' });
  return { saved: true };
});
server.patch('/api/nodes/positions', async (request) => {
  const { positions } = z.object({ positions: z.array(position.extend({ id })).min(1) }).parse(request.body);
  const move = database.prepare('UPDATE nodes SET x = ?, y = ? WHERE id = ? AND id NOT IN (SELECT node_id FROM hidden_graph_nodes)');
  return atomic(() => {
    for (const item of positions) move.run(item.x, item.y, item.id);
    return { saved: true };
  });
});
server.post('/api/links', async (request, reply) => {
  const { source, target, kind } = endpoints.extend({ kind: z.enum(['branch', 'link']).optional() }).parse(request.body);
  return atomic(() => {
    const nodes = new Map(listNodes().map((node) => [node.id, node]));
    const parent = nodes.get(source);
    const child = nodes.get(target);
    if (!parent || !child || source === target) return reply.code(400).send({ message: '请选择两个不同的节点。' });
    const activeParent = child.parent && nodes.has(child.parent) ? child.parent : null;
    const previous = !kind && !activeParent && database.prepare(`
      SELECT json_extract(entry.value, '$.parent') AS parent
      FROM graph_removals, json_each(graph_removals.snapshot, '$.parents') AS entry
      WHERE json_extract(entry.value, '$.id') = ?
      ORDER BY graph_removals.rowid DESC LIMIT 1
    `).get(target) as { parent: string } | undefined;
    if (kind === 'branch' || activeParent === source || (previous && previous.parent === source)) {
      if (parent.kind !== 'topic' || (activeParent && activeParent !== source) || wouldCreateCycle(nodes, source, target)) {
        return reply.code(409).send({ message: '无法建立这个上下级关系。请先解除已有上级，并确保不会形成环。' });
      }
      database.prepare('UPDATE nodes SET parent = ? WHERE id = ?').run(source, target);
      database.prepare('DELETE FROM links WHERE source = ? AND target = ?').run(source, target);
      return { saved: true, kind: 'branch' };
    }
    database.prepare('INSERT OR IGNORE INTO links VALUES (?, ?)').run(source, target);
    return { saved: true, kind: 'link' };
  });
});

server.post('/api/graph/layout', async () => atomic(() => {
  const nodes = listNodes().sort((left, right) => left.x - right.x);
  const ids = new Set(nodes.map((node) => node.id));
  const groups = new Map<string | null, NodeRecord[]>();
  for (const node of nodes) {
    const parent = node.parent && ids.has(node.parent) ? node.parent : null;
    const group = groups.get(parent) ?? [];
    group.push(node);
    groups.set(parent, group);
  }
  const positions: LayoutMove[] = [];
  const move = database.prepare('UPDATE nodes SET x = ?, y = ? WHERE id = ?');
  let nextSlot = 0;
  function arrange(node: NodeRecord, depth: number): number {
    const children = groups.get(node.id) ?? [];
    const childSlots = children.map((child) => arrange(child, depth + 1));
    const x = childSlots.length ? (childSlots[0] + childSlots[childSlots.length - 1]) / 2 : nextSlot++ * 244;
    const y = depth * 178;
    if (x !== node.x || y !== node.y) {
      positions.push({ id: node.id, x: node.x, y: node.y, nextX: x, nextY: y });
      move.run(x, y, node.id);
    }
    return x;
  }
  for (const root of groups.get(null) ?? []) {
    arrange(root, 0);
    nextSlot++;
  }
  return positions.length ? saveGraphUndo({ positions }) : { undoId: null };
}));

server.post('/api/graph/remove', async (request) => {
  const input = z.object({
    nodeIds: z.array(id),
    edges: z.array(endpoints.extend({ kind: z.enum(['branch', 'link']) })),
  }).parse(request.body);
  return atomic(() => {
    const nodes = new Map(listNodes().map((node) => [node.id, node]));
    const removed = new Set(input.nodeIds.filter((id) => nodes.has(id)));
    const detach = new Set(input.edges
      .filter((edge) => edge.kind === 'branch' && nodes.get(edge.target)?.parent === edge.source)
      .map((edge) => edge.target));
    const snapshot: Removal = { nodeIds: [...removed], links: [], parents: [] };
    const hide = database.prepare('INSERT INTO hidden_graph_nodes VALUES (?)');
    const detachNode = database.prepare('UPDATE nodes SET parent = NULL WHERE id = ?');
    const removeLink = database.prepare('DELETE FROM links WHERE source = ? AND target = ?');
    for (const nodeId of removed) hide.run(nodeId);
    for (const node of nodes.values()) {
      if (node.parent && !removed.has(node.id) && (removed.has(node.parent) || detach.has(node.id))) {
        detachNode.run(node.id);
        snapshot.parents.push({ id: node.id, parent: node.parent });
      }
    }
    for (const edge of input.edges) {
      if (edge.kind === 'link' && nodes.has(edge.source) && nodes.has(edge.target) && removeLink.run(edge.source, edge.target).changes) {
        snapshot.links.push({ source: edge.source, target: edge.target });
      }
    }
    if (!removed.size && !snapshot.parents.length && !snapshot.links.length) return { undoId: null };
    return saveGraphUndo(snapshot);
  });
});

server.post('/api/graph/undo/:id', async (request) => {
  const { id } = idParams.parse(request.params);
  return atomic(() => {
    const row = database.prepare('SELECT snapshot FROM graph_removals WHERE id = ?').get(id) as { snapshot: string } | undefined;
    if (!row) return { saved: true };
    const snapshot = JSON.parse(row.snapshot) as GraphUndo;
    database.prepare('DELETE FROM graph_removals WHERE id = ?').run(id);
    if ('positions' in snapshot) {
      const move = database.prepare('UPDATE nodes SET x = ?, y = ? WHERE id = ? AND x = ? AND y = ?');
      for (const entry of snapshot.positions) move.run(entry.x, entry.y, entry.id, entry.nextX, entry.nextY);
      return { saved: true, layout: true };
    }
    const unhide = database.prepare('DELETE FROM hidden_graph_nodes WHERE node_id = ?');
    const restoreParent = database.prepare(`
      UPDATE nodes SET parent = ? WHERE id = ? AND parent IS NULL
        AND NOT EXISTS (SELECT 1 FROM hidden_graph_nodes WHERE node_id = ?)
    `);
    const restoreLink = database.prepare('INSERT OR IGNORE INTO links VALUES (?, ?)');
    for (const nodeId of snapshot.nodeIds) unhide.run(nodeId);
    const nodes = new Map(listNodes().map((node) => [node.id, node]));
    for (const entry of snapshot.parents) {
      if (wouldCreateCycle(nodes, entry.parent, entry.id)) continue;
      const result = restoreParent.run(entry.parent, entry.id, entry.parent);
      const child = nodes.get(entry.id);
      if (result.changes && child) child.parent = entry.parent;
    }
    for (const link of snapshot.links) restoreLink.run(link.source, link.target);
    return { saved: true };
  });
});

server.post('/api/topics/:id/suggest', async (request, reply) => {
  const node = topic(idParams.parse(request.params).id);
  if (!node) return reply.code(404).send({ message: '找不到知识节点。' });
  const nodes = listNodes();
  const questions = listQuestions(node.id).slice(0, 20).map((record) => ({
    id: record.id, prompt: readQuestion(record).prompt,
    score: (latestAttempt.get(record.id) as Attempt | undefined)?.score ?? null,
  }));
  return runModel({
    task: '拆分知识节点', path: pathFor(node, nodes), scope: node.description, questions,
    existingChildren: nodes.filter((child) => child.parent === node.id && child.kind === 'topic').map((child) => child.title),
  }, z.object({ branches: z.array(splitSchema).min(1).max(6) }), modelSettings());
});
server.post('/api/topics/:id/branches', async (request, reply) => {
  const node = topic(idParams.parse(request.params).id);
  if (!node) return reply.code(404).send({ message: '找不到知识节点。' });
  const { branches } = z.object({ branches: z.array(splitSchema).min(1).max(6) }).parse(request.body);
  const migrate = database.prepare(`UPDATE OR IGNORE questions SET node_id = ? WHERE id = ? AND node_id = ?`);
  return atomic(() => {
    const nodes = listNodes();
    const titles = new Set(nodes.filter((entry) => entry.parent === node.id).map((child) => fingerprint(child.title)));
    const newBranches = branches.filter((branch) => {
      const title = fingerprint(branch.title);
      if (titles.has(title)) return false;
      titles.add(title);
      return true;
    });
    if (!newBranches.length) return { added: 0 };

    // The canvas cards are 198 × 100 px. Include room for their outlines and handles.
    const columnStep = 226;
    const rowClearance = 130;
    const rowY = node.y + 190;
    const batchSpan = (newBranches.length - 1) * columnStep;
    const preferredX = node.x - batchSpan / 2;
    const row = nodes.filter((entry) => Math.abs(entry.y - rowY) < rowClearance)
      .sort((left, right) => left.x - right.x);
    let gapStart = -Infinity;
    let startX = Math.max(preferredX, row.length ? row[row.length - 1].x + columnStep : preferredX);
    for (const occupied of row) {
      const gapEnd = occupied.x - columnStep - batchSpan;
      if (gapStart <= gapEnd) {
        const nearest = Math.min(Math.max(preferredX, gapStart), gapEnd);
        if (Math.abs(nearest - preferredX) < Math.abs(startX - preferredX)) startX = nearest;
      }
      gapStart = occupied.x + columnStep;
    }
    newBranches.forEach((branch, index) => {
      const branchId = randomUUID();
      insertNode.run(branchId, node.id, 'topic', branch.title, branch.description, '', startX + index * columnStep, rowY);
      for (const id of branch.questionIds) migrate.run(branchId, id, node.id);
    });
    return { added: newBranches.length };
  });
});
server.post('/api/topics/:id/generate', async (request, reply) => {
  const node = topic(idParams.parse(request.params).id);
  if (!node) return reply.code(404).send({ message: '找不到知识节点。' });
  return { added: await generate(node) };
});

server.post('/api/topics/:id/next', async (request, reply) => {
  const node = topic(idParams.parse(request.params).id);
  if (!node) return reply.code(404).send({ message: '找不到知识节点。' });
  const { seen, allowGenerate, roundId } = z.object({
    seen: z.array(id).max(120), allowGenerate: z.boolean(), roundId: z.uuid(),
  }).parse(request.body);
  const nodes = listNodes();
  const seenSet = new Set(seen);
  const served = new Map<string, number>();
  for (const id of seenSet) {
    const question = selectQuestion.get(id) as QuestionRecord | undefined;
    if (question) served.set(question.node_id, (served.get(question.node_id) ?? 0) + 1);
  }
  const servedCount = (start: NodeRecord) =>
    descendants(start, nodes).reduce((total, branch) => total + (served.get(branch.id) ?? 0), 0);
  const scope = descendants(node, nodes);
  const banks = new Map(scope.map((entry) => [entry.id, listPracticeQuestions(entry.id)]));
  const records = [...banks.values()].flat();
  const attempts = new Map(records.map((record) => [record.id, latestAttempt.get(record.id) as Attempt | undefined]));
  const now = Date.now();
  const backlog = records.flatMap((record) => {
    const attempt = attempts.get(record.id);
    return attempt && attempt.due <= now && !seenSet.has(record.id) ? [attempt] : [];
  });
  const introductions = (listIntroductions.all(roundId) as Pick<QuestionRecord, 'id' | 'node_id'>[])
    .filter((entry) => banks.has(entry.node_id));
  const introduced = new Set(introductions.map((entry) => entry.id));
  const canIntroduce = backlog.length < 8 && !backlog.some((attempt) => now - attempt.due >= 3 * day);
  const scopeLevel = mastery(records.flatMap(({ id }) => attempts.get(id) ?? []));
  const budget = scopeLevel === 'strong' ? 5 : 3;
  const available = (record: QuestionRecord) => !seenSet.has(record.id);
  const hasRoom = (nodeId: string) => {
    const local = mastery((banks.get(nodeId) ?? []).flatMap(({ id }) => attempts.get(id) ?? []));
    const limit = local === 'strong' ? 3 : local === 'weak' ? 1 : 2;
    return canIntroduce && introduced.size < budget &&
      introductions.filter((entry) => entry.node_id === nodeId).length < limit;
  };
  function orderedScope(start: NodeRecord): NodeRecord[] {
    const children = nodes.filter((entry) => entry.parent === start.id && entry.kind === 'topic')
      .sort((left, right) => servedCount(left) - servedCount(right));
    return [...children.flatMap(orderedScope), start];
  }
  const ordered = orderedScope(node);
  const dueNow = (item: QuestionRecord) => available(item) && (attempts.get(item.id)?.due ?? Infinity) <= now;
  let record = canIntroduce ? undefined : ordered.flatMap((entry) => banks.get(entry.id) ?? []).find(dueNow);
  for (const start of ordered) {
    if (record) break;
    const local = banks.get(start.id) ?? [];
    const due = local.find(dueNow);
    const fresh = local.find((item) => available(item) && !attempts.get(item.id) &&
      (introduced.has(item.id) || hasRoom(start.id)));
    const review = local.find((item) => available(item) && attempts.get(item.id));
    record = due ?? fresh ?? review;
    if (record) break;
    if (modelEnabled && !local.length && hasRoom(start.id) && !nodes.some((child) => child.parent === start.id && child.kind === 'topic')) {
      await generate(start);
      record = listPracticeQuestions(start.id).find(available);
      if (record) break;
    }
  }
  if (!record && allowGenerate && modelEnabled) {
    const target = ordered.find((entry) => hasRoom(entry.id) && !nodes.some((child) => child.parent === entry.id && child.kind === 'topic'));
    if (target) {
      await generate(target);
      record = listPracticeQuestions(target.id).find(available);
      if (!record) throw new ModelError('此次未生成可用的新题，请重试。');
    }
  }
  if (!record) {
    const generationAvailable = modelEnabled && ordered.some((entry) => hasRoom(entry.id));
    return { question: null, generationAvailable };
  }
  if (!attempts.get(record.id)) introduceQuestion.run(roundId, record.id);
  const { kind, prompt, options } = readQuestion(record);
  const owner = nodes.find((entry) => entry.id === record.node_id);
  return { question: { id: record.id, nodeId: record.node_id, kind, prompt, options,
    path: owner ? pathFor(owner, nodes) : node.title, temporary: Boolean(isCandidate.get(record.id)) },
    history: readChatPage(record.id, Number.MAX_SAFE_INTEGER) };
});

server.post('/api/questions/:id/archive', async (request, reply) => {
  const { id } = idParams.parse(request.params);
  if (!selectQuestion.get(id)) return reply.code(404).send({ message: '找不到题目。' });
  archiveQuestion.run(id);
  return { saved: true };
});

server.post('/api/questions/:id/restore', async (request, reply) => {
  const { id } = idParams.parse(request.params);
  if (!selectQuestion.get(id)) return reply.code(404).send({ message: '找不到题目。' });
  restoreQuestion.run(id);
  return { saved: true };
});

const coachingPage = database.prepare(`
  SELECT sequence AS id, prompt, response FROM coaching_turns
  WHERE question_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT 31
`);
const coachingHistory = database.prepare(`
  SELECT prompt, response FROM coaching_turns
  WHERE attempt_id = ? AND question_id = ? ORDER BY sequence DESC LIMIT 10
`);
const assistanceCount = database.prepare(`
  SELECT COALESCE(SUM(assisted), 0) AS count FROM coaching_turns WHERE attempt_id = ? AND question_id = ?
`);

function readChatPage(questionId: string, before: number) {
  const rows = coachingPage.all(questionId, before) as CoachingMessage[];
  const turns = rows.slice(0, 30).reverse();
  return { turns, before: rows.length > 30 ? turns[0].id : null };
}

server.get('/api/questions/:id/coach', async (request, reply) => {
  const questionId = idParams.parse(request.params).id;
  if (!selectQuestion.get(questionId)) return reply.code(404).send({ message: '找不到题目。' });
  const { before } = z.object({ before: z.coerce.number().int().positive() }).parse(request.query);
  return readChatPage(questionId, before);
});

server.post('/api/questions/:id/coach', async (request, reply) => {
  const questionId = idParams.parse(request.params).id;
  const record = selectQuestion.get(questionId) as QuestionRecord | undefined;
  if (!record) return reply.code(404).send({ message: '找不到题目。' });
  const input = z.discriminatedUnion('mode', [
    z.object({ attemptId: z.uuid(), mode: z.literal('hint') }),
    z.object({ attemptId: z.uuid(), mode: z.literal('ask'), message: z.string().trim().min(1).max(2000) }),
  ]).parse(request.body);
  const key = `${input.attemptId}:${questionId}`;
  if (pendingCoaching.has(key)) return reply.code(409).send({ message: '上一条追问正在处理。' });
  const attempt = findAttempt.get(input.attemptId, questionId) as Attempt | undefined;
  const details = findDetails.get(input.attemptId) as ScoreDetails | undefined;
  const question = readQuestion(record);
  const prompt = input.mode === 'hint' ? '给我一个循序渐进的提示。' : input.message;
  const history = coachingHistory.all(input.attemptId, questionId).reverse();
  const count = assistanceCount.get(input.attemptId, questionId) as { count: number };
  pendingCoaching.add(key);
  try {
    const result = await runModel({
      task: '题内教练',
      phase: attempt ? '已提交' : '答题中',
      question: attempt ? question : { kind: question.kind, prompt: question.prompt },
      attempt: attempt && { answer: attempt.answer, score: attempt.score, feedback: attempt.feedback, points: details && JSON.parse(details.points) },
      history, message: prompt, previousHelpCount: count.count,
    }, coachSchema, modelSettings());
    const assisted = !attempt && result.providedHelp;
    const saved = database.prepare(`
      INSERT INTO coaching_turns (attempt_id, question_id, prompt, response, assisted) VALUES (?, ?, ?, ?, ?)
    `).run(input.attemptId, questionId, prompt, result.response, Number(assisted));
    return { id: Number(saved.lastInsertRowid), prompt, response: result.response };
  } finally {
    pendingCoaching.delete(key);
  }
});

function attemptFeedback(attempt: Pick<Attempt, 'score' | 'feedback'>, attemptId: string, question: Question) {
  const details = findDetails.get(attemptId) as ScoreDetails | undefined;
  return {
    score: attempt.score, feedback: attempt.feedback, answer: question.answer, explanation: question.explanation,
    assisted: !!details?.assisted, points: details ? JSON.parse(details.points) as Point[] : [],
  };
}

function recordChoiceAttempt(questionId: string, attemptId: string, answer: string, correct: boolean, assisted: boolean) {
  const score = correct ? 100 : 0;
  const feedback = correct ? '回答正确。' : '这一题还可以再练习。';
  const prior = latestAttempt.get(questionId) as Attempt | undefined;
  const interval = !correct ? 0 : assisted ? day / 3 : prior && prior.score >= 80 ? 3 * day : day;
  const now = Date.now();
  database.prepare('INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(attemptId, questionId, answer, score, feedback, now, now + interval);
  database.prepare('INSERT INTO attempt_details VALUES (?, ?, ?)')
    .run(attemptId, Number(assisted), '[]');
  activateQuestion.run(questionId);
  return { score, feedback };
}

server.post('/api/questions/:id/attempts', async (request, reply) => {
  const questionId = idParams.parse(request.params).id;
  const record = selectQuestion.get(questionId) as QuestionRecord | undefined;
  if (!record) return reply.code(404).send({ message: '找不到题目。' });
  const input = z.object({ id: z.uuid(), answer: z.string().trim().min(1).max(4000) }).parse(request.body);
  const question = readQuestion(record);
  const previous = findAttempt.get(input.id, questionId) as Attempt | undefined;
  if (previous) return attemptFeedback(previous, input.id, question);
  if (archivedQuestion.get(questionId)) return reply.code(409).send({ message: '这道题已移出题库。' });
  if (question.kind !== 'choice') return reply.code(409).send({ message: '本轮已切换到单选题，请重新开始练习。' });
  if (pendingCoaching.has(`${input.id}:${questionId}`)) {
    return reply.code(409).send({ message: '请在教练回复后提交。' });
  }
  if (!question.options.includes(input.answer)) {
    return reply.code(400).send({ message: '请选择题目提供的选项。' });
  }
  const { count } = assistanceCount.get(input.id, questionId) as { count: number };
  const saved = atomic(() => recordChoiceAttempt(questionId, input.id, input.answer, input.answer === question.answer, count > 0));
  return attemptFeedback(saved, input.id, question);
});

registerChallenge(server, database, {
  transaction: atomic,
  recordAnswer: (id, answer, correct, assisted) => recordChoiceAttempt(id, randomUUID(), answer, correct, assisted),
  async prepare(nodeId) {
    const start = topic(nodeId);
    if (!start) throw new ModelError('找不到挑战所选的知识节点。');
    const nodes = listNodes();
    const direct = nodes.filter((node) => node.parent === start.id && node.kind === 'topic');
    const scopes = [...direct.map((node) => descendants(node, nodes)), [start]];
    const leafNodes = scopes.flat().filter((node) => !nodes.some((child) => child.parent === node.id && child.kind === 'topic'));
    const questionsPerTier = 5;
    const tiers = challengeDifficulty.options;
    function eligibleQuestions() {
      const now = Date.now();
      const groups = scopes.map((group) => group.flatMap((node) => listPracticeQuestions(node.id).map((record) => {
        const question = readQuestion(record);
        const attempt = latestAttempt.get(record.id) as Attempt | undefined;
        const tag = readDifficulty.get(record.id) as { difficulty: ChallengeDifficulty } | undefined;
        return {
          ...question, id: record.id, nodeId: node.id, path: pathFor(node, nodes), key: fingerprint(question.prompt),
          eligible: !attempt || (attempt.due <= now && attempt.score < 80),
          due: attempt?.due ?? Infinity, difficulty: tag?.difficulty,
        };
      })));
      const excluded = new Set(groups.flat().filter((question) => !question.eligible).map((question) => question.key));
      return groups.map((group) => group.filter((question) => !excluded.has(question.key)));
    }
    function selectTiers(groups: ReturnType<typeof eligibleQuestions>) {
      const used = new Set<string>();
      return tiers.map((difficulty) => {
        const queues = groups.map((group) => group.filter((question) => question.difficulty === difficulty)
          .sort((left, right) => left.due - right.due));
        const selected: typeof queues[number] = [];
        while (selected.length < questionsPerTier && queues.some((queue) => queue.length)) {
          for (const queue of queues) {
            if (selected.length === questionsPerTier) break;
            const question = queue.shift();
            if (!question || used.has(question.key)) continue;
            selected.push(question);
            used.add(question.key);
          }
        }
        return { difficulty, selected };
      });
    }
    let pool = eligibleQuestions();
    let selected = selectTiers(pool);
    const uncategorized = pool.flat().filter((question) => !question.difficulty);
    for (let offset = 0; modelEnabled && offset < uncategorized.length &&
      selected.some((tier) => tier.selected.length < questionsPerTier); offset += 24) {
      const items = uncategorized.slice(offset, offset + 24).map(({ id, prompt, options, path }) => ({ id, prompt, options, path }));
      const classified = await runModel({ task: '挑战题难度标注', items }, difficultyClassification, modelSettings());
      const allowed = new Set(items.map(({ id }) => id));
      atomic(() => {
        for (const item of classified.items) {
          if (allowed.has(item.id)) saveDifficulty.run(item.id, item.difficulty);
        }
      });
      pool = eligibleQuestions();
      selected = selectTiers(pool);
    }
    for (const [index, difficulty] of tiers.entries()) {
      const blocked = new Set<string>();
      for (let pass = 0; modelEnabled && pass < questionsPerTier; pass++) {
        const count = questionsPerTier - selected[index].selected.length;
        if (!count) break;
        const usage = new Map<string, number>();
        for (const question of selected.flatMap((tier) => tier.selected)) {
          usage.set(question.nodeId, (usage.get(question.nodeId) ?? 0) + 1);
        }
        const target = leafNodes.filter((node) => !blocked.has(node.id))
          .sort((left, right) => (usage.get(left.id) ?? 0) - (usage.get(right.id) ?? 0))[0];
        if (!target) break;
        await generate(target, { difficulty, count });
        selected = selectTiers(eligibleQuestions());
        if (questionsPerTier - selected[index].selected.length >= count) blocked.add(target.id);
      }
    }
    const [foundation, applied, advanced] = selected.map((tier) => tier.selected.length);
    if (selected.some((tier) => tier.selected.length < questionsPerTier)) {
      throw new ModelError(`挑战每档需要 5 道可用题。当前基础 ${foundation} 道、应用 ${applied} 道、进阶 ${advanced} 道。`);
    }
    return {
      title: start.title,
      questions: selected.flatMap(({ difficulty, selected }) =>
        selected.map(({ id, prompt, options, answer, explanation, path }) => ({ id, prompt, options, answer, explanation, path, difficulty }))),
    };
  },
  async phone(question, message) {
    const result = await runModel({
      task: '题内教练', phase: '有奖挑战，答题中',
      question: { kind: 'choice', prompt: question.prompt, options: question.options, path: question.path },
      message,
    }, coachSchema, modelSettings());
    return result.response;
  },
  audience: (path) => findAudienceSources(path, modelSettings()),
});

const { user_version: schemaVersion } = database.prepare('PRAGMA user_version').get() as { user_version: number };
if (schemaVersion < 1) {
  atomic(() => database.exec(`
    DELETE FROM question_candidates
    WHERE question_id IN (
      SELECT json_extract(roster.value, '$.id')
      FROM challenges, json_each(challenges.state, '$.questions') AS roster
    );
    PRAGMA user_version = 1;
  `));
}

const dist = resolve('dist');
const index = resolve(dist, 'index.html');
if (existsSync(index)) {
  server.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(createReadStream(index)));
  const assets = resolve(dist, 'assets');
  for (const file of readdirSync(assets)) {
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : undefined;
    if (!type) continue;
    server.get(`/assets/${file}`, async (_request, reply) => reply.type(type).send(createReadStream(resolve(assets, file))));
  }
  const challengeDir = resolve(dist, 'challenge');
  if (existsSync(challengeDir)) {
    for (const file of readdirSync(challengeDir)) {
      const type = file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : undefined;
      if (!type) continue;
      server.get(`/challenge/${file}`, async (_request, reply) => reply.type(type).send(createReadStream(resolve(challengeDir, file))));
    }
  }
}
await server.listen({ port: Number(process.env.ATLAS_PORT || 4317), host });
