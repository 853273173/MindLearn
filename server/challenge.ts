import { randomInt, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ChallengeDifficulty } from './model.ts';

const prizes = [10, 20, 35, 55, 80, 115, 160, 220, 300, 400, 530, 700, 900, 1150, 1500];
const questionTime = 90_000;
const helpTime = 125_000;
const params = z.object({ id: z.uuid() });
const stepInput = z.object({ step: z.number().int().min(0).max(14) });
type Status = 'playing' | 'between' | 'won' | 'wrong' | 'timeout' | 'cashout';
type Source = { title: string; url: string };
type Help = 'phone' | 'audience';
type Question = {
  id: string; prompt: string; options: string[]; answer: string; explanation: string;
  path: string; difficulty?: ChallengeDifficulty;
};
type Phone = { step: number; prompt: string; response: string };
type Audience = { step: number; sources: Source[] };
type State = {
  id: string; nodeId: string; title: string; questions: Question[]; step: number; status: Status;
  deadline: number | null; earned: number | null; phone: Phone | null; audience: Audience | null;
  fiftyFifty?: { step: number; eliminated: number[] };
  pending: { kind: Help; remaining: number; until: number } | null; submittedAnswer: string | null;
  pausedRemaining?: number | null;
  timerStoppedStep?: number | null;
};
type Dependencies = {
  prepare: (nodeId: string) => Promise<{ title: string; questions: Question[] }>;
  phone: (question: Question, prompt: string) => Promise<string>;
  audience: (path: string) => Promise<Source[]>;
  recordAnswer: (questionId: string, answer: string, correct: boolean, assisted: boolean) => void;
  transaction: <Result>(operation: () => Result) => Result;
};

export function registerChallenge(server: FastifyInstance, database: DatabaseSync, deps: Dependencies) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS challenges (
      id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id), state TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_challenge ON challenges(node_id)
      WHERE json_extract(state, '$.earned') IS NULL;
  `);
  const byId = database.prepare('SELECT state FROM challenges WHERE id = ?');
  const byNode = database.prepare("SELECT state FROM challenges WHERE node_id = ? AND json_extract(state, '$.earned') IS NULL");
  const expired = database.prepare("SELECT state FROM challenges WHERE json_extract(state, '$.earned') IS NULL AND json_extract(state, '$.deadline') <= ?");
  const insert = database.prepare('INSERT INTO challenges VALUES (?, ?, ?)');
  const update = database.prepare('UPDATE challenges SET state = ? WHERE id = ?');
  const wallet = database.prepare("SELECT COALESCE(SUM(json_extract(state, '$.earned')), 0) AS coins FROM challenges");
  const balance = () => (wallet.get() as { coins: number }).coins;
  const starts = new Map<string, Promise<{ title: string; questions: Question[] }>>();

  function save(state: State) {
    update.run(JSON.stringify(state), state.id);
  }

  function settle(state: State, status: Extract<Status, 'won' | 'wrong' | 'timeout' | 'cashout'>, earned: number) {
    state.status = status;
    state.deadline = null;
    state.pausedRemaining = null;
    state.earned = earned;
    state.pending = null;
  }

  function guarantee(correct: number) {
    if (correct >= 10) return prizes[9];
    if (correct >= 5) return prizes[4];
    return 0;
  }

  function current(row: ReturnType<typeof byId.get>) {
    if (!row) return;
    const state = JSON.parse(row.state as string) as State;
    const now = Date.now();
    if (state.pending && now >= state.pending.until) {
      state.pending = null;
      save(state);
    }
    if (state.status === 'playing' && state.deadline !== null && now >= state.deadline) {
      settle(state, 'timeout', guarantee(state.step));
      save(state);
    }
    return state;
  }

  function view(state: State) {
    const question = state.questions[state.step];
    const correct = state.step + Number(state.status === 'between' || state.status === 'won' ||
      (state.status === 'cashout' && state.submittedAnswer !== null));
    return {
      id: state.id, title: state.title, step: state.step, status: state.status,
      deadline: state.deadline, serverTime: Date.now(), pending: state.pending?.kind ?? null,
      pausedRemaining: state.pausedRemaining ?? null,
      timerStopped: state.timerStoppedStep === state.step,
      coins: balance(), earned: state.earned, correct, prizes, guaranteed: guarantee(correct),
      question: { id: question.id, prompt: question.prompt, options: question.options, path: question.path, difficulty: question.difficulty },
      feedback: state.submittedAnswer === null ? null
        : { answer: question.answer, explanation: question.explanation, selected: state.submittedAnswer },
      phoneUsed: state.phone !== null, phone: state.phone?.step === state.step ? state.phone : null,
      audienceUsed: state.audience !== null, audience: state.audience?.step === state.step ? state.audience.sources : [],
      fiftyFiftyUsed: Boolean(state.fiftyFifty),
      eliminated: state.fiftyFifty?.step === state.step ? state.fiftyFifty.eliminated : [],
    };
  }

  server.get('/api/challenge/wallet', async () => deps.transaction(() => {
    for (const row of expired.all(Date.now())) current(row);
    return { coins: balance() };
  }));
  server.post('/api/challenge', async (request) => {
    const { nodeId } = z.object({ nodeId: z.string().min(1).max(80) }).parse(request.body);
    const open = current(byNode.get(nodeId));
    if (open) return view(open);
    let preparing = starts.get(nodeId);
    if (!preparing) {
      preparing = deps.prepare(nodeId).finally(() => starts.delete(nodeId));
      starts.set(nodeId, preparing);
    }
    const bank = await preparing;
    return deps.transaction(() => {
      const existing = current(byNode.get(nodeId));
      if (existing) return view(existing);
      const state: State = {
        id: randomUUID(), nodeId, title: bank.title, questions: bank.questions.slice(0, prizes.length),
        step: 0, status: 'playing', deadline: Date.now() + questionTime, earned: null,
        phone: null, audience: null, pending: null, submittedAnswer: null,
      };
      insert.run(state.id, nodeId, JSON.stringify(state));
      return view(state);
    });
  });

  server.get('/api/challenge/:id', async (request, reply) => {
    const state = current(byId.get(params.parse(request.params).id));
    if (!state) return reply.code(404).send({ message: '找不到这局挑战。' });
    return view(state);
  });

  server.post('/api/challenge/:id/action', async (request, reply) => {
    const { id } = params.parse(request.params);
    const input = z.discriminatedUnion('action', [
      stepInput.extend({ action: z.literal('answer'), answer: z.string().min(1).max(4000) }),
      stepInput.extend({ action: z.literal('next') }),
      stepInput.extend({ action: z.literal('cashout') }),
      stepInput.extend({ action: z.literal('pause') }),
      stepInput.extend({ action: z.literal('resume') }),
    ]).parse(request.body);
    return deps.transaction(() => {
      const state = current(byId.get(id));
      if (!state) return reply.code(404).send({ message: '找不到这局挑战。' });
      if (state.earned !== null || state.step !== input.step || state.pending) return view(state);
      const question = state.questions[state.step];
      if (input.action === 'pause') {
        if (state.status === 'playing' && state.deadline !== null && state.timerStoppedStep !== state.step) {
          state.pausedRemaining = Math.max(1000, state.deadline - Date.now());
          state.deadline = null;
        }
      } else if (input.action === 'resume') {
        if (state.status === 'playing' && state.deadline === null && state.pausedRemaining != null && state.timerStoppedStep !== state.step) {
          state.deadline = Date.now() + state.pausedRemaining;
          state.pausedRemaining = null;
        }
      } else if (input.action === 'cashout') {
        const index = state.status === 'between' ? state.step : state.step - 1;
        settle(state, 'cashout', prizes[index] ?? 0);
      } else if (input.action === 'next' && state.status === 'between') {
        state.step++;
        state.status = 'playing';
        state.deadline = Date.now() + questionTime;
        state.pausedRemaining = null;
        state.timerStoppedStep = null;
        state.submittedAnswer = null;
      } else if (input.action === 'answer' && state.status === 'playing') {
        const index = question.options.indexOf(input.answer);
        if (index < 0) {
          return reply.code(400).send({ message: '请选择题目给出的选项。' });
        }
        const usedFiftyFifty = state.fiftyFifty?.step === state.step;
        if (usedFiftyFifty && state.fiftyFifty?.eliminated.includes(index)) {
          return reply.code(400).send({ message: '该选项已被 50:50 排除，请重新选择。' });
        }
        const correct = input.answer === question.answer;
        const assisted = usedFiftyFifty || state.phone?.step === state.step || state.audience?.step === state.step;
        deps.recordAnswer(question.id, input.answer, correct, assisted);
        state.pausedRemaining = null;
        state.submittedAnswer = input.answer;
        if (!correct) settle(state, 'wrong', guarantee(state.step));
        else if (state.step === prizes.length - 1) settle(state, 'won', prizes[state.step]);
        else {
          state.status = 'between';
          state.deadline = null;
        }
      }
      save(state);
      return view(state);
    });
  });

  server.post('/api/challenge/:id/help', async (request, reply) => {
    const { id } = params.parse(request.params);
    const input = z.discriminatedUnion('kind', [
      stepInput.extend({ kind: z.literal('phone'), message: z.string().trim().min(1).max(2000) }),
      stepInput.extend({ kind: z.literal('audience') }),
      stepInput.extend({ kind: z.literal('fiftyFifty') }),
    ]).parse(request.body);
    const state = current(byId.get(id));
    if (!state) return reply.code(404).send({ message: '找不到这局挑战。' });
    if (state.step !== input.step || state.status !== 'playing' || state.pending || state[input.kind]) return view(state);
    const started = Date.now();
    const timerStopped = state.timerStoppedStep === state.step;
    const remaining = timerStopped ? questionTime : (state.pausedRemaining ?? (state.deadline !== null ? state.deadline - started : 0));
    if (!timerStopped && remaining <= 0) return view(current(byId.get(id)) ?? state);
    const question = state.questions[state.step];
    if (input.kind === 'fiftyFifty') {
      const wrong = question.options.flatMap((option, index) => option === question.answer ? [] : [index]);
      const kept = randomInt(wrong.length);
      state.fiftyFifty = { step: input.step, eliminated: wrong.filter((_, index) => index !== kept) };
      if (!timerStopped && state.pausedRemaining != null) {
        state.deadline = Date.now() + state.pausedRemaining;
        state.pausedRemaining = null;
      }
      save(state);
      return view(state);
    }
    const until = started + helpTime;
    state.timerStoppedStep = input.step;
    state.pausedRemaining = null;
    state.pending = { kind: input.kind, remaining: 0, until };
    state.deadline = null;
    save(state);
    function resume() {
      const fresh = current(byId.get(id));
      if (!fresh || fresh.pending?.until !== until) return;
      fresh.pending = null;
      fresh.deadline = null;
      fresh.pausedRemaining = null;
      return fresh;
    }
    try {
      if (input.kind === 'phone') {
        const response = await deps.phone(question, input.message);
        const fresh = resume();
        if (!fresh) return view(current(byId.get(id)) ?? state);
        fresh.phone = { step: input.step, prompt: input.message, response };
        save(fresh);
        return view(fresh);
      }
      const sources = await deps.audience(question.path);
      const fresh = resume();
      if (!fresh) return view(current(byId.get(id)) ?? state);
      fresh.audience = { step: input.step, sources };
      save(fresh);
      return view(fresh);
    } catch (error) {
      const fresh = resume();
      if (fresh) save(fresh);
      throw error;
    }
  });
}
