import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { z } from 'zod';

const skill = await readFile(new URL('../plugin/skills/atlas-quiz/SKILL.md', import.meta.url), 'utf8');
const rules = skill.split('## 在 Codex 手动操作')[0];
export const modelEnabled = process.env.ATLAS_AI !== 'off';
export class ModelError extends Error {}
const codex = process.env.ATLAS_CODEX_BIN || 'codex';
const execCodex = promisify(execFile);

export const codexSettingsSchema = z.object({
  model: z.string().min(1).max(128).nullable(),
  effort: z.string().min(1).max(32).nullable(),
});
export type CodexSettings = z.infer<typeof codexSettingsSchema>;

const catalogSchema = z.object({
  models: z.array(z.object({
    slug: z.string(),
    display_name: z.string(),
    visibility: z.string(),
    supported_reasoning_levels: z.array(z.object({ effort: z.string() })),
  })),
});

export async function codexModels() {
  const { stdout } = await execCodex(codex, ['debug', 'models'], { timeout: 12_000, maxBuffer: 16 * 1024 * 1024 });
  return catalogSchema.parse(JSON.parse(stdout)).models
    .filter((model) => model.visibility === 'list')
    .map((model) => ({
      id: model.slug,
      name: model.display_name,
      efforts: model.supported_reasoning_levels.map(({ effort }) => effort),
    }));
}

export async function codexConnection() {
  if (!modelEnabled) return { status: 'disabled' as const, auth: null };
  try {
    const { stdout, stderr } = await execCodex(codex, ['login', 'status'], { timeout: 4_000 });
    const output = stdout + stderr;
    const auth = /Logged in using ChatGPT/i.test(output) ? 'chatgpt' as const
      : /Logged in using (?:an? )?(?:OpenAI )?API key/i.test(output) ? 'api-key' as const : null;
    return { status: 'ready' as const, auth };
  } catch (error) {
    const signedOut = typeof error === 'object' && error !== null && 'stderr' in error &&
      typeof error.stderr === 'string' && /not logged in/i.test(error.stderr);
    return { status: signedOut ? 'signed-out' as const : 'unavailable' as const, auth: null };
  }
}

const questionSchema = z.object({
  kind: z.enum(['choice', 'blank', 'essay']),
  prompt: z.string().trim().min(1).max(800),
  options: z.array(z.string().trim().min(1)).max(4),
  answer: z.string().trim().min(1).max(2500),
  accepted: z.array(z.string().trim().min(1)).max(8),
  rubric: z.array(z.string().trim().min(1)).max(8),
  explanation: z.string().trim().min(1).max(2500),
});
export type Question = z.infer<typeof questionSchema>;
export const choiceQuestionSchema = questionSchema.extend({
  kind: z.literal('choice'),
  options: questionSchema.shape.options.length(4),
});
export const challengeDifficulty = z.enum(['foundation', 'applied', 'advanced']);
export type ChallengeDifficulty = z.infer<typeof challengeDifficulty>;
export const difficultyClassification = z.object({
  items: z.array(z.object({ id: z.string(), difficulty: challengeDifficulty })).max(24),
});

export const splitSchema = z.object({
  title: z.string().trim().min(1).max(70),
  description: z.string().trim().max(400),
  questionIds: z.array(z.string()).max(40),
});
export const coachSchema = z.object({
  response: z.string().trim().min(1).max(1800),
  providedHelp: z.boolean(),
});

const audienceSchema = z.object({
  sources: z.array(z.object({
    title: z.string().trim().min(1).max(160),
    url: z.string().max(2048),
  })).max(5),
});
const evidenceUrl = z.url({ protocol: /^https$/ });
const urlEvidence = z.object({ url: evidenceUrl });
const searchEvent = z.object({
  type: z.literal('item.completed'),
  item: z.object({
    type: z.literal('web_search'),
    action: z.object({ url: z.unknown().optional() }),
    results: z.array(z.unknown()).nullish(),
  }),
});

export async function findAudienceSources(topic: string, settings: CodexSettings) {
  const visited = new Set<string>();
  const result = await runModel({
    task: '观众资料检索', topic,
    instruction: '用实时网页搜索，打开并核实 1 至 5 个讲解该知识点的可信网页。只给页面标题和实际打开的网址。优先官方文档。没有可靠结果时返回空列表。',
  }, audienceSchema, settings, visited);
  const sources = new Map<string, { title: string; url: string }>();
  for (const source of result.sources) {
    const url = evidenceUrl.safeParse(source.url);
    if (!url.success) continue;
    const parsed = new URL(url.data);
    if (parsed.username || parsed.password || !visited.has(parsed.href)) continue;
    sources.set(parsed.href, { title: source.title, url: parsed.href });
  }
  if (!sources.size) throw new ModelError('暂未找到可核实的资料，锦囊仍可使用。');
  return [...sources.values()];
}

export async function runModel<Shape extends z.ZodType>(
  task: unknown, schema: Shape, settings: CodexSettings, visited?: Set<string>,
): Promise<z.output<Shape>> {
  const unavailable = '电脑端 Codex 暂不可用。请在电脑上确认 Codex CLI 已登录后重试。';
  if (!modelEnabled) throw new ModelError('当前服务关闭了 Codex，可以使用内置示例题。');
  const directory = await mkdtemp(join(tmpdir(), 'learning-atlas-'));
  try {
    const schemaPath = join(directory, 'schema.json');
    const answerPath = join(directory, 'result.json');
    await writeFile(schemaPath, JSON.stringify(z.toJSONSchema(schema)));
    await new Promise<void>((resolve, reject) => {
      const child = spawn(codex, [
        '--ask-for-approval', 'never', ...(visited ? ['--search'] : []),
        'exec', '--skip-git-repo-check', '--ephemeral',
        '--ignore-user-config', '--sandbox', 'read-only', '--cd', directory,
        ...(visited ? ['--json', '-c', 'web_search="live"'] : []),
        ...(settings.model ? ['--model', settings.model] : []),
        ...(settings.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(settings.effort)}`] : []),
        '--output-schema', schemaPath, '--output-last-message', answerPath, '-',
      ], { cwd: directory, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(120_000) });
      if (visited) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          if (!line.startsWith('{')) return;
          try {
            const event = searchEvent.safeParse(JSON.parse(line));
            if (!event.success) return;
            const { action, results } = event.data.item;
            for (const value of [action, ...(results ?? [])]) {
              const url = urlEvidence.safeParse(value);
              if (url.success) visited.add(new URL(url.data.url).href);
            }
          } catch {
            // A diagnostic or malformed event is not a verified source.
          }
        });
      } else child.stdout.resume();
      child.stdin.on('error', reject);
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(unavailable)));
      child.stdin.end(`${rules}\n\n只返回输出 schema 所需的数据。\n${JSON.stringify(task)}`);
    });
    const parsed = schema.safeParse(JSON.parse(await readFile(answerPath, 'utf8')));
    if (!parsed.success) throw new ModelError('Codex 返回的内容未通过应用校验，请重试。');
    return parsed.data;
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError(unavailable, { cause: error });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
