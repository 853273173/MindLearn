export type Kind = 'topic' | 'note' | 'resource';
export type Topic = {
  id: string;
  parent: string | null;
  kind: Kind;
  title: string;
  description: string;
  url: string;
  x: number;
  y: number;
  count: number;
  answered: number;
  mastery: number | null;
  due: number;
};
export type Question = {
  id: string;
  nodeId: string;
  kind: 'choice';
  prompt: string;
  options: string[];
  path: string;
  temporary?: boolean;
};
export type Feedback = {
  score: number;
  feedback: string;
  answer: string;
  explanation: string;
  assisted: boolean;
};
export type CoachingTurn = { id: number; prompt: string; response: string };
export type CoachingPage = { turns: CoachingTurn[]; before: number | null };
export type Draft = { title: string; description: string; questionIds: string[] };
export type Relation = { source: string; target: string; kind: 'branch' | 'link' };
export type Graph = { nodes: Topic[]; links: { source: string; target: string }[] };
export type CodexSettings = { model: string | null; effort: string | null };
export type AiSettings = {
  channel: 'codex' | 'disabled';
  codex: {
    status: 'ready' | 'signed-out' | 'unavailable' | 'disabled';
    auth: 'chatgpt' | 'api-key' | null;
    models: { id: string; name: string; efforts: string[] }[] | null;
  };
  api: { status: 'unconfigured' };
  settings: CodexSettings;
};

export type ChallengeState = {
  id: string;
  title: string;
  step: number;
  status: 'playing' | 'between' | 'won' | 'wrong' | 'timeout' | 'cashout';
  deadline: number | null;
  serverTime: number;
  pending: 'phone' | 'audience' | null;
  pausedRemaining: number | null;
  timerStopped: boolean;
  coins: number;
  earned: number | null;
  correct: number;
  prizes: number[];
  guaranteed: number;
  question: Pick<Question, 'id' | 'prompt' | 'options' | 'path'> & { difficulty?: 'foundation' | 'applied' | 'advanced' };
  feedback: { answer: string; explanation: string; selected: string } | null;
  phoneUsed: boolean;
  audienceUsed: boolean;
  fiftyFiftyUsed: boolean;
  eliminated: number[];
  phone: { prompt: string; response: string } | null;
  audience: { title: string; url: string }[];
};
