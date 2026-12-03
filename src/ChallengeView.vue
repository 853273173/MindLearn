<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ArrowLeft, Check, Coins, LoaderCircle, Phone,
  Send, Shield, Sparkles, Timer, UserRound, Users, Volume2, VolumeX, X,
} from 'lucide-vue-next';
import type { ChallengeState, Topic } from './types';

const props = defineProps<{
  node: Topic;
  request: <Result>(path: string, method?: string, body?: unknown) => Promise<Result>;
}>();
const emit = defineEmits<{ close: []; balance: [coins: number] }>();

const TOTAL_TIME_MS = 90_000;
const TIMER_RADIUS = 34;
const TIMER_CIRCUMFERENCE = 2 * Math.PI * TIMER_RADIUS;
const stageLoadingMessages = [
  '正在抽取 15 道阶梯题目…',
  '正在校准难度梯度与保底奖池…',
  '演播室灯光就绪，准备期间不计时…',
  '即将开启百万挑战赛场…',
];
const lifelineMeta = {
  fiftyFifty: {
    title: '使用「50:50 删去两错」？',
    desc: '系统将随机排除两个错误选项。确定使用后本局不可再次使用该锦囊，计时将恢复。',
  },
  phone: {
    title: '使用「致电外援」？',
    desc: '可向 AI 场外智囊提问一次。使用后本题计时将永久停止，直至下一题重新计时。',
  },
  audience: {
    title: '使用「问现场观众」？',
    desc: '将为你检索相关参考资料。使用后本题计时将永久停止，直至下一题重新计时。',
  },
} as const;

const state = ref<ChallengeState>();
const busy = ref(false);
const error = ref('');
const selected = ref('');
const phoneOpen = ref(false);
const phoneDraft = ref('');
const asked = ref('');
const searchingAudience = ref(false);
const phoneInput = ref<HTMLTextAreaElement>();
const now = ref(Date.now());
const soundOn = ref(true);
const revealEffect = ref<'correct' | 'wrong' | 'timeout' | 'won' | null>(null);
const delayResult = ref(false);
const loadingStageIndex = ref(0);
const confirmLifeline = ref<'fiftyFifty' | 'phone' | 'audience' | null>(null);
const displayedPool = ref(0);
const poolDelta = ref(0);
const poolBumping = ref(false);

let clockOffset = 0;
let nextSync = 0;
let revealTimer: number | undefined;
let delayTimer: number | undefined;
let autoNextTimer: number | undefined;
let poolAnimFrame: number | undefined;
let poolBumpTimer: number | undefined;
let audioCtx: AudioContext | undefined;

const key = 'atlas-challenge-' + props.node.id;

const timerStopped = computed(() => Boolean(state.value?.timerStopped));
const timerPaused = computed(() => state.value?.pausedRemaining != null);
const remainingMs = computed(() => {
  if (!state.value) return 0;
  if (state.value.pausedRemaining != null) return state.value.pausedRemaining;
  if (state.value.deadline == null) return 0;
  return Math.max(0, state.value.deadline - now.value - clockOffset);
});
const seconds = computed(() => Math.ceil(remainingMs.value / 1000));
const timerProgress = computed(() => timerStopped.value ? 1 : Math.min(1, Math.max(0, remainingMs.value / TOTAL_TIME_MS)));
const timerDashOffset = computed(() => TIMER_CIRCUMFERENCE * (1 - timerProgress.value));

const isPaused = computed(() => Boolean(
  state.value?.pending || asked.value || searchingAudience.value ||
  timerPaused.value || confirmLifeline.value,
));
const isUrgent = computed(() => state.value?.status === 'playing' && !timerStopped.value && !isPaused.value && seconds.value <= 10 && seconds.value > 0);
const canAct = computed(() => state.value?.status === 'playing' && !state.value.pending && !busy.value && !confirmLifeline.value && (timerStopped.value || seconds.value > 0));

const currentPool = computed(() => {
  if (!state.value || state.value.correct <= 0) return 0;
  return state.value.prizes[state.value.correct - 1] ?? 0;
});
const currentQuestionPrize = computed(() => state.value ? (state.value.prizes[state.value.step] ?? 0) : 0);
const showResults = computed(() => Boolean(state.value && (state.value.status === 'cashout' || (state.value.status === 'won' && !delayResult.value))));

const resultTitle = { won: '百万通关荣耀！', wrong: '回答错误', timeout: '时间到', cashout: '已放弃本局挑战' };
const difficultyLabel = { foundation: '基础', applied: '应用', advanced: '进阶' };

watch(currentPool, (next, prev = 0) => {
  if (poolAnimFrame) { cancelAnimationFrame(poolAnimFrame); poolAnimFrame = undefined; }
  if (poolBumpTimer) { clearTimeout(poolBumpTimer); poolBumpTimer = undefined; }
  if (next <= 0) {
    displayedPool.value = 0;
    poolDelta.value = 0;
    poolBumping.value = false;
    return;
  }
  if (next > prev) {
    const startVal = displayedPool.value;
    const delta = next - startVal;
    const duration = 750;
    const started = performance.now();
    poolDelta.value = next - prev;
    poolBumping.value = true;
    const stepAnim = (ts: number) => {
      const progress = Math.min(1, (ts - started) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      displayedPool.value = Math.round(startVal + delta * eased);
      if (progress < 1) {
        poolAnimFrame = requestAnimationFrame(stepAnim);
      } else {
        displayedPool.value = next;
        poolAnimFrame = undefined;
      }
    };
    poolAnimFrame = requestAnimationFrame(stepAnim);
    poolBumpTimer = window.setTimeout(() => {
      poolBumping.value = false;
      poolDelta.value = 0;
    }, 1600);
  } else {
    displayedPool.value = next;
  }
}, { immediate: true });

function clearRevealTimers() {
  if (revealTimer) { clearTimeout(revealTimer); revealTimer = undefined; }
  if (delayTimer) { clearTimeout(delayTimer); delayTimer = undefined; }
  if (autoNextTimer) { clearTimeout(autoNextTimer); autoNextTimer = undefined; }
}

function triggerReveal(kind: 'correct' | 'wrong' | 'timeout' | 'won', holdResult: boolean) {
  clearRevealTimers();
  revealEffect.value = kind;
  if (holdResult) {
    delayResult.value = true;
    delayTimer = window.setTimeout(() => {
      delayResult.value = false;
    }, 1450);
  }
  revealTimer = window.setTimeout(() => {
    revealEffect.value = null;
  }, 2400);
}

function playTone(kind: 'lock' | 'correct' | 'wrong' | 'win' | 'tick') {
  if (!soundOn.value || typeof window === 'undefined') return;
  try {
    const AudioConstructor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioConstructor) return;
    if (!audioCtx) audioCtx = new AudioConstructor();
    if (audioCtx.state === 'suspended') void audioCtx.resume();

    const base = audioCtx.currentTime;
    const note = (freq: number, start: number, duration: number, type: OscillatorType = 'triangle', gainPeak = 0.08) => {
      if (!audioCtx) return;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, base + start);
      gain.gain.setValueAtTime(0.0001, base + start);
      gain.gain.exponentialRampToValueAtTime(gainPeak, base + start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, base + start + duration);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(base + start);
      osc.stop(base + start + duration + 0.02);
    };

    if (kind === 'lock') {
      note(440, 0, 0.14, 'sine', 0.07);
      note(660, 0.06, 0.18, 'triangle', 0.06);
    } else if (kind === 'correct') {
      note(523.25, 0, 0.22, 'triangle', 0.09);
      note(659.25, 0.09, 0.24, 'triangle', 0.09);
      note(783.99, 0.18, 0.36, 'triangle', 0.1);
    } else if (kind === 'win') {
      note(523.25, 0, 0.2, 'triangle', 0.09);
      note(659.25, 0.1, 0.2, 'triangle', 0.09);
      note(783.99, 0.2, 0.22, 'triangle', 0.1);
      note(1046.5, 0.32, 0.55, 'triangle', 0.11);
    } else if (kind === 'wrong') {
      note(246.94, 0, 0.28, 'sawtooth', 0.06);
      note(185.0, 0.18, 0.45, 'sawtooth', 0.06);
    } else if (kind === 'tick') {
      note(880, 0, 0.06, 'sine', 0.035);
    }
  } catch {
    // Ignore Web Audio errors when blocked by browser autoplay policies
  }
}

watch(seconds, (next, prev) => {
  if (state.value?.status === 'playing' && !timerStopped.value && !isPaused.value && next > 0 && next <= 5 && next !== prev) {
    playTone('tick');
  }
});

async function send(path: string, body?: unknown) {
  if (busy.value) return;
  const prevId = state.value?.id;
  const prevStep = state.value?.step;
  const prevStatus = state.value?.status;
  busy.value = true;
  error.value = '';
  try {
    const data = await props.request<ChallengeState>(path, body === undefined ? 'GET' : 'POST', body);
    if (prevId !== data.id || prevStep !== data.step) {
      selected.value = '';
      phoneOpen.value = false;
      phoneDraft.value = '';
      confirmLifeline.value = null;
      clearRevealTimers();
      revealEffect.value = null;
      delayResult.value = false;
    } else if (data.eliminated.some((index) => data.question.options[index] === selected.value)) {
      selected.value = '';
    }

    if (prevId === data.id && prevStep === data.step && prevStatus === 'playing') {
      if (data.status === 'between') {
        triggerReveal('correct', false);
        playTone('correct');
        autoNextTimer = window.setTimeout(() => {
          if (state.value?.id === data.id && state.value.step === data.step && state.value.status === 'between' && !busy.value) {
            action('next');
          }
        }, 1500);
      } else if (data.status === 'won') {
        triggerReveal('won', true);
        playTone('win');
      } else if (data.status === 'wrong' || data.status === 'timeout') {
        triggerReveal(data.status, false);
        playTone('wrong');
      }
    }

    clockOffset = data.serverTime - Date.now();
    now.value = Date.now();
    nextSync = now.value + 2000;
    state.value = data;
    sessionStorage.setItem(key, data.id);
    emit('balance', data.coins);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法连接挑战服务。';
    nextSync = Date.now() + 3000;
  } finally { busy.value = false; }
}

async function start(resume = true) {
  clearRevealTimers();
  revealEffect.value = null;
  delayResult.value = false;
  confirmLifeline.value = null;
  if (!resume) {
    sessionStorage.removeItem(key);
    state.value = undefined;
  }
  const last = resume ? sessionStorage.getItem(key) : null;
  if (last) {
    await send('/challenge/' + last);
    if (state.value) {
      if (state.value.earned === null) return;
      sessionStorage.removeItem(key);
      state.value = undefined;
    } else {
      sessionStorage.removeItem(key);
    }
  }
  await send('/challenge', { nodeId: props.node.id });
}

function action(action: 'answer' | 'next' | 'cashout' | 'pause' | 'resume') {
  const current = state.value;
  if (!current) return;
  if (action === 'next' || action === 'cashout') {
    if (autoNextTimer) { clearTimeout(autoNextTimer); autoNextTimer = undefined; }
  }
  if (action === 'answer') playTone('lock');
  void send(`/challenge/${current.id}/action`, {
    step: current.step, action, ...(action === 'answer' ? { answer: selected.value } : {}),
  });
}

async function help(kind: 'phone' | 'audience' | 'fiftyFifty') {
  const current = state.value;
  if (!current || !canAct.value) return;
  const message = phoneDraft.value.trim();
  if (kind === 'phone') asked.value = message;
  else if (kind === 'audience') searchingAudience.value = true;
  await send(`/challenge/${current.id}/help`, { step: current.step, kind, ...(kind === 'phone' ? { message } : {}) });
  if (kind === 'phone') {
    if (state.value?.phone) phoneDraft.value = '';
    asked.value = '';
  } else if (kind === 'audience') searchingAudience.value = false;
}

function requestLifeline(kind: 'fiftyFifty' | 'phone' | 'audience') {
  const current = state.value;
  if (!current) return;
  if (kind === 'phone' && (current.phone || phoneOpen.value)) {
    phoneOpen.value = !phoneOpen.value;
    if (phoneOpen.value) void nextTick(() => phoneInput.value?.focus());
    return;
  }
  if (!canAct.value) return;
  confirmLifeline.value = kind;
  if (!current.timerStopped && current.deadline != null) {
    action('pause');
  }
}

function cancelLifeline() {
  const current = state.value;
  confirmLifeline.value = null;
  if (current && current.status === 'playing' && !current.timerStopped && current.pausedRemaining != null) {
    action('resume');
  }
}

function confirmUseLifeline() {
  const kind = confirmLifeline.value;
  if (!kind || busy.value) return;
  confirmLifeline.value = null;
  if (kind === 'fiftyFifty') {
    void help('fiftyFifty');
  } else if (kind === 'audience') {
    void help('audience');
  } else {
    phoneOpen.value = true;
    void nextTick(() => phoneInput.value?.focus());
  }
}

const ticker = window.setInterval(() => {
  now.value = Date.now();
  const current = state.value;
  if (current?.status === 'playing' && now.value >= nextSync && (current.pending || (current.deadline !== null && seconds.value === 0))) {
    void send('/challenge/' + current.id);
  }
}, 100);

const loadingTimer = window.setInterval(() => {
  if (!state.value && busy.value) {
    loadingStageIndex.value = (loadingStageIndex.value + 1) % stageLoadingMessages.length;
  }
}, 2500);

onUnmounted(() => {
  clearInterval(ticker);
  clearInterval(loadingTimer);
  clearRevealTimers();
  if (poolAnimFrame) cancelAnimationFrame(poolAnimFrame);
  if (poolBumpTimer) clearTimeout(poolBumpTimer);
  if (audioCtx) {
    void audioCtx.close().catch(() => {});
    audioCtx = undefined;
  }
});
onMounted(() => void start());
</script>

<template>
  <main class="challenge-page" :class="[revealEffect && 'fx-' + revealEffect, { 'is-urgent': isUrgent }]" aria-label="有奖挑战">
    <div class="challenge-stage-bg" aria-hidden="true">
      <img src="/challenge/studio-bg.svg" alt="" class="stage-bg-img" />
      <div class="stage-beam stage-beam-left" />
      <div class="stage-beam stage-beam-right" />
      <div class="stage-vignette" />
      <div v-if="revealEffect === 'correct' || revealEffect === 'won'" class="stage-sparkles">
        <span v-for="n in 14" :key="n" class="sparkle-dot" :style="{ '--i': n, '--y': ((n * 23) % 62) }" />
      </div>
    </div>

    <header class="challenge-header">
      <div class="challenge-header-left">
        <button class="challenge-button ghost" :disabled="busy" @click="$emit('close')">
          <ArrowLeft :size="17" /><span>返回画布</span>
        </button>
      </div>
      <div class="challenge-brand">
        <img src="/challenge/emblem.svg" alt="" class="challenge-emblem" />
        <div class="challenge-brand-text">
          <h1>有奖挑战</h1>
          <span>{{ node.title }}</span>
        </div>
      </div>
      <div class="challenge-header-right">
        <button type="button" class="challenge-icon-btn" :aria-label="soundOn ? '关闭音效' : '开启音效'"
          :title="soundOn ? '关闭音效' : '开启音效'" @click="soundOn = !soundOn">
          <Volume2 v-if="soundOn" :size="18" /><VolumeX v-else :size="18" />
        </button>
        <div v-if="state" class="challenge-coins" aria-label="累计金币">
          <Coins :size="18" /><strong>{{ state.coins.toLocaleString() }}</strong><span>枚</span>
        </div>
      </div>
    </header>

    <div v-if="!state" class="challenge-loading-stage">
      <div class="loading-medallion-wrap">
        <span class="loading-ring ring-outer" aria-hidden="true" />
        <span class="loading-ring ring-inner" aria-hidden="true" />
        <img src="/challenge/emblem.svg" alt="" class="loading-emblem" />
      </div>
      <div class="loading-equalizer" aria-hidden="true">
        <span v-for="bar in 15" :key="bar" :style="{ '--b': bar }" />
      </div>
      <h2>{{ node.title }}</h2>
      <p v-if="busy" class="loading-status" role="status">
        <LoaderCircle class="spinner" :size="19" />
        <span>{{ stageLoadingMessages[loadingStageIndex] }}</span>
      </p>
      <p v-else-if="error" class="challenge-error" role="alert">{{ error }}</p>
      <span v-if="busy" class="loading-badge"><Sparkles :size="14" />准备期间不计时 · 共 15 道阶梯题</span>
      <button v-if="!busy" class="challenge-button gold" @click="start(false)">重新进入赛场</button>
    </div>

    <div v-else class="challenge-layout">
      <div class="challenge-main">
        <section class="challenge-hud" aria-label="当前赛况">
          <div class="hud-stat">
            <span class="hud-label">当前奖池</span>
            <strong class="hud-value" :class="{ 'is-bumping': poolBumping }">
              <Coins :size="16" />{{ displayedPool.toLocaleString() }}
              <span v-if="poolDelta > 0" class="hud-delta">+{{ poolDelta.toLocaleString() }}</span>
            </strong>
            <span class="hud-sub"><Shield :size="13" />保底 {{ state.guaranteed.toLocaleString() }}</span>
          </div>

          <div class="challenge-clock" :class="{ urgent: isUrgent, paused: isPaused || timerStopped || state.status !== 'playing' }" aria-live="polite">
            <svg viewBox="0 0 84 84" class="clock-svg" aria-hidden="true">
              <circle cx="42" cy="42" :r="TIMER_RADIUS" class="clock-track" />
              <circle cx="42" cy="42" :r="TIMER_RADIUS" class="clock-progress"
                :stroke-dasharray="TIMER_CIRCUMFERENCE" :stroke-dashoffset="timerDashOffset" />
            </svg>
            <div class="clock-core">
              <template v-if="state.status === 'playing'">
                <span v-if="timerStopped" class="clock-paused">不限时</span>
                <template v-else-if="isPaused">
                  <strong>{{ seconds }}</strong>
                  <small class="clock-paused">已暂停</small>
                </template>
                <template v-else>
                  <strong>{{ seconds }}</strong>
                  <small>秒</small>
                </template>
              </template>
              <template v-else>
                <Timer :size="20" />
              </template>
            </div>
          </div>

          <div class="hud-stat hud-stat-right">
            <span class="hud-label">本题奖金</span>
            <strong class="hud-value hud-gold">{{ currentQuestionPrize.toLocaleString() }}</strong>
            <span class="hud-sub">第 {{ state.step + 1 }} / 15 题<template v-if="state.question.difficulty"> · {{ difficultyLabel[state.question.difficulty] }}</template></span>
          </div>
        </section>

        <section v-if="showResults" class="challenge-card challenge-results" :class="'status-' + state.status" aria-live="polite">
          <img :src="(state.earned ?? 0) > 0 || state.status === 'won' ? '/challenge/trophy-coins.svg' : '/challenge/emblem.svg'"
            alt="" class="result-artwork" />
          <h2>{{ resultTitle[state.status as keyof typeof resultTitle] }}</h2>
          <p class="result-score">共答对 <strong>{{ state.correct }}</strong> / 15 题</p>
          <p class="challenge-reward"><Coins :size="24" />本局获得 {{ (state.earned ?? 0).toLocaleString() }} 枚金币</p>
          <button class="challenge-button gold result-replay" :disabled="busy" @click="start(false)">再玩一局</button>
        </section>

        <section v-else class="challenge-stage-card">
          <div v-if="revealEffect" class="reveal-banner" :class="'banner-' + revealEffect" role="status">
            <template v-if="revealEffect === 'correct'">回答正确！奖池已升至 {{ currentPool.toLocaleString() }} 枚金币，即将进入下一题…</template>
            <template v-else-if="revealEffect === 'won'">终极通关！赢得 {{ currentPool.toLocaleString() }} 枚金币！</template>
            <template v-else-if="revealEffect === 'timeout'">时间到！本局按保底奖池结算</template>
            <template v-else>回答错误！正确答案已为你标出</template>
          </div>

          <div class="millionaire-question">
            <p class="challenge-path">{{ state.question.path }}</p>
            <h2>{{ state.question.prompt }}</h2>
          </div>

          <form class="challenge-options-form" @submit.prevent="action('answer')">
            <div class="millionaire-options">
              <label v-for="(option, index) in state.question.options" :key="option"
                class="millionaire-option"
                :class="{
                  'is-selected': selected === option || state.feedback?.selected === option,
                  'is-correct': state.feedback?.answer === option,
                  'is-wrong': state.feedback?.selected === option && state.feedback.answer !== option,
                  'is-eliminated': state.eliminated.includes(index),
                }">
                <input v-model="selected" type="radio" name="challenge-answer" :value="option"
                  :disabled="!canAct || state.eliminated.includes(index)" />
                <span class="opt-diamond" aria-hidden="true">◆</span>
                <span class="opt-letter">{{ 'ABCD'[index] }}:</span>
                <span class="opt-text">{{ state.eliminated.includes(index) ? '已排除' : option }}</span>
                <Check v-if="state.feedback?.answer === option" class="opt-result-icon" :size="18" />
                <X v-else-if="state.feedback?.selected === option && state.feedback.answer !== option" class="opt-result-icon" :size="18" />
              </label>
            </div>

            <div v-if="state.status === 'wrong' || state.status === 'timeout'" class="challenge-inline-settlement" aria-live="polite">
              <div class="settlement-summary">
                <strong>{{ resultTitle[state.status] }}</strong>
                <span>答对 {{ state.correct }} / 15 题 · 本局获得 {{ (state.earned ?? 0).toLocaleString() }} 枚金币</span>
              </div>
              <button type="button" class="challenge-button gold cta-glow" :disabled="busy" @click="start(false)">再玩一局</button>
            </div>
            <div v-else class="challenge-action-bar">
              <button type="button" class="challenge-button" :disabled="busy || !!state.pending" @click="action('cashout')">放弃</button>
              <button v-if="state.status === 'between'" type="button" class="challenge-button gold cta-glow" :disabled="busy" @click="action('next')">
                下一题
              </button>
              <button v-else class="challenge-button gold cta-glow" :disabled="!canAct || !selected">
                锁定最终答案
              </button>
            </div>
          </form>
        </section>

        <p v-if="error" class="challenge-error" role="alert">{{ error }}</p>

        <section v-if="state.feedback" class="challenge-card challenge-feedback">
          <h3>参考答案与解析</h3>
          <p class="feedback-answer-line">正确答案：<strong>{{ state.feedback.answer }}</strong></p>
          <p>{{ state.feedback.explanation }}</p>
        </section>

        <section v-if="state.earned === null" class="challenge-card challenge-help" aria-label="求助锦囊">
          <div class="lifelines-head">
            <h3>锦囊妙计</h3>
            <span>每局每项限用 1 次 · 致电或问观众后本题停止计时</span>
          </div>
          <div class="challenge-lifelines">
            <button type="button" class="lifeline-pill" :class="{ 'is-used': state.fiftyFiftyUsed }"
              :disabled="!canAct || state.fiftyFiftyUsed" @click="requestLifeline('fiftyFifty')">
              <span class="lifeline-5050">50:50</span>
              <small>删去两错</small>
            </button>
            <button type="button" class="lifeline-pill" :class="{ 'is-used': state.phoneUsed && !state.phone }"
              :disabled="!state.phone && !phoneOpen && (!canAct || state.phoneUsed)" @click="requestLifeline('phone')">
              <Phone :size="18" />
              <small>致电外援</small>
            </button>
            <button type="button" class="lifeline-pill" :class="{ 'is-used': state.audienceUsed }"
              :disabled="!canAct || state.audienceUsed" @click="requestLifeline('audience')">
              <Users :size="18" />
              <small>问现场观众</small>
            </button>
          </div>

          <div v-if="phoneOpen || state.pending === 'phone'" class="challenge-chat" aria-label="AI 通话">
            <div v-if="state.phone || asked" class="challenge-chat-question">{{ state.phone?.prompt ?? asked }}</div>
            <p v-if="state.phone">{{ state.phone.response }}</p>
            <p v-else-if="asked || state.pending === 'phone'" role="status">正在连线外援中…</p>
            <form v-else @submit.prevent="help('phone')">
              <textarea ref="phoneInput" v-model="phoneDraft" rows="2" maxlength="2000" aria-label="向 AI 提问" placeholder="向场外智囊提问（发送后本题不再计时）…" />
              <button class="challenge-button gold" aria-label="发送问题" :disabled="!canAct || !phoneDraft.trim()"><Send :size="17" /></button>
            </form>
          </div>
          <p v-if="state.pending === 'audience' || searchingAudience" class="audience-status" role="status">
            <LoaderCircle :size="16" class="spinner" />现场观众正在投票与查阅资料…
          </p>
          <div v-if="state.audience.length" class="challenge-audience">
            <a v-for="source in state.audience" :key="source.url" :href="source.url" :title="source.title" target="_blank" rel="noopener noreferrer">
              <span class="challenge-avatar"><UserRound :size="20" /></span><span>{{ source.title }}</span>
            </a>
          </div>
        </section>
      </div>
    </div>

    <div v-if="confirmLifeline" class="challenge-confirm-backdrop" role="dialog" aria-modal="true" :aria-label="lifelineMeta[confirmLifeline].title" @click.self="cancelLifeline">
      <div class="challenge-confirm-dialog">
        <h3>{{ lifelineMeta[confirmLifeline].title }}</h3>
        <p>{{ lifelineMeta[confirmLifeline].desc }}</p>
        <div class="challenge-confirm-actions">
          <button type="button" class="challenge-button" :disabled="busy" @click="cancelLifeline">取消</button>
          <button type="button" class="challenge-button gold" :disabled="busy" @click="confirmUseLifeline">确定使用</button>
        </div>
      </div>
    </div>
  </main>
</template>
