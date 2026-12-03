<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { ArrowLeft, Coins, LoaderCircle, Phone, Scissors, Send, Timer, Trophy, UserRound, Users } from 'lucide-vue-next';
import type { ChallengeState, Topic } from './types';

const props = defineProps<{
  node: Topic;
  request: <Result>(path: string, method?: string, body?: unknown) => Promise<Result>;
}>();
const emit = defineEmits<{ close: []; balance: [coins: number] }>();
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
let clockOffset = 0;
let nextSync = 0;
const key = 'atlas-challenge-' + props.node.id;
const seconds = computed(() => state.value?.deadline == null ? 0
  : Math.max(0, Math.ceil((state.value.deadline - now.value - clockOffset) / 1000)));
const canAct = computed(() => state.value?.status === 'playing' && !state.value.pending && !busy.value && seconds.value > 0);
const resultTitle = { won: '挑战通关', wrong: '回答错误', timeout: '时间到', cashout: '挑战已结算' };
const difficultyLabel = { foundation: '基础', applied: '应用', advanced: '进阶' };

async function send(path: string, body?: unknown) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const data = await props.request<ChallengeState>(path, body === undefined ? 'GET' : 'POST', body);
    if (state.value?.id !== data.id || state.value.step !== data.step) {
      selected.value = '';
      phoneOpen.value = false;
      phoneDraft.value = '';
    } else if (data.eliminated.some((index) => data.question.options[index] === selected.value)) {
      selected.value = '';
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
  const last = resume ? sessionStorage.getItem(key) : null;
  if (last) {
    await send('/challenge/' + last);
    if (state.value) return;
    sessionStorage.removeItem(key);
  }
  await send('/challenge', { nodeId: props.node.id });
}

function action(action: 'answer' | 'next' | 'cashout') {
  const current = state.value;
  if (!current) return;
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

function openPhone() {
  phoneOpen.value = !phoneOpen.value;
  if (phoneOpen.value) void nextTick(() => phoneInput.value?.focus());
}

const ticker = window.setInterval(() => {
  now.value = Date.now();
  const current = state.value;
  if (current?.status === 'playing' && now.value >= nextSync && (current.pending || seconds.value === 0)) {
    void send('/challenge/' + current.id);
  }
}, 200);
onUnmounted(() => clearInterval(ticker));
onMounted(() => void start());
</script>

<template>
  <main class="challenge-page" aria-label="有奖挑战">
    <header class="challenge-header">
      <button class="challenge-button" :disabled="busy" @click="$emit('close')"><ArrowLeft :size="17" />返回画布</button>
      <h1><Trophy :size="22" />有奖挑战</h1>
      <div v-if="state" class="challenge-coins" aria-label="累计金币"><Coins :size="19" />{{ state.coins.toLocaleString() }} 枚</div>
    </header>

    <div v-if="!state" class="challenge-loading">
      <h2>{{ node.title }}</h2>
      <p v-if="busy" role="status"><LoaderCircle class="spinner" :size="20" />正在准备 15 道题，准备期间不计时</p>
      <p v-else-if="error" role="alert">{{ error }}</p>
      <button v-if="!busy" class="challenge-button" @click="start(false)">重试</button>
    </div>

    <div v-else class="challenge-layout">
      <div class="challenge-main">
        <section v-if="state.earned !== null" class="challenge-card challenge-results" aria-live="polite">
          <Trophy :size="40" />
          <h2>{{ resultTitle[state.status as keyof typeof resultTitle] }}</h2>
          <p>答对 {{ state.correct }} / 15 题</p>
          <p class="challenge-reward"><Coins :size="24" />本局获得 {{ state.earned.toLocaleString() }} 枚金币</p>
          <button class="challenge-button gold" :disabled="busy" @click="start(false)">再玩一局</button>
        </section>

        <section v-else class="challenge-card">
          <div class="challenge-meta">
            <span>第 {{ state.step + 1 }} / 15 题<span v-if="state.question.difficulty"> · {{ difficultyLabel[state.question.difficulty] }}</span></span>
            <span v-if="state.status === 'playing'" class="challenge-timer" :class="{ urgent: seconds <= 10 && !state.pending && !asked }">
              <Timer :size="18" />{{ state.pending || asked || searchingAudience ? '求助中' : seconds + ' 秒' }}
            </span>
          </div>
          <p class="challenge-path">{{ state.question.path }}</p>
          <h2>{{ state.question.prompt }}</h2>
          <form class="challenge-options" @submit.prevent="action('answer')">
            <label v-for="(option, index) in state.question.options" :key="option"
              :class="{ 'is-selected': selected === option || state.feedback?.selected === option,
                'is-correct': state.feedback?.answer === option, 'is-eliminated': state.eliminated.includes(index) }">
              <input v-model="selected" type="radio" name="challenge-answer" :value="option"
                :disabled="!canAct || state.eliminated.includes(index)" />
              <span>{{ 'ABCD'[index] }}</span>{{ state.eliminated.includes(index) ? '已排除' : option }}
            </label>
            <div class="challenge-buttons">
              <button type="button" class="challenge-button" :disabled="busy || !!state.pending" @click="action('cashout')">收下金币</button>
              <button v-if="state.status === 'between'" type="button" class="challenge-button gold" :disabled="busy" @click="action('next')">下一题</button>
              <button v-else class="challenge-button gold" :disabled="!canAct || !selected">确定答案</button>
            </div>
          </form>
        </section>

        <p v-if="error" class="challenge-error" role="alert">{{ error }}</p>
        <section v-if="state.feedback" class="challenge-card challenge-feedback">
          <h3>参考答案</h3><p>{{ state.feedback.answer }}</p><p>{{ state.feedback.explanation }}</p>
        </section>

        <section v-if="state.earned === null" class="challenge-card challenge-help" aria-label="求助锦囊">
          <h3>求助锦囊</h3>
          <div class="challenge-buttons">
            <button class="challenge-button" :disabled="!canAct || state.fiftyFiftyUsed" @click="help('fiftyFifty')">
              <Scissors :size="17" />{{ state.fiftyFiftyUsed ? '50:50 已使用' : '50:50' }}
            </button>
            <button class="challenge-button" :disabled="!state.phone && (!canAct || state.phoneUsed)" @click="openPhone">
              <Phone :size="17" />{{ state.phoneUsed && !state.phone ? '电话已使用' : '打电话问人' }}
            </button>
            <button class="challenge-button" :disabled="!canAct || state.audienceUsed" @click="help('audience')">
              <Users :size="17" />{{ state.audienceUsed ? '观众已问询' : '问现场观众' }}
            </button>
          </div>
          <div v-if="phoneOpen || state.pending === 'phone'" class="challenge-chat" aria-label="AI 通话">
            <div v-if="state.phone || asked" class="challenge-chat-question">{{ state.phone?.prompt ?? asked }}</div>
            <p v-if="state.phone">{{ state.phone.response }}</p>
            <p v-else-if="asked || state.pending === 'phone'" role="status">正在等待回复…</p>
            <form v-else @submit.prevent="help('phone')">
              <textarea ref="phoneInput" v-model="phoneDraft" rows="2" maxlength="2000" aria-label="向 AI 提问" placeholder="向 AI 提问…" />
              <button class="challenge-button gold" aria-label="发送问题" :disabled="!canAct || !phoneDraft.trim()"><Send :size="17" /></button>
            </form>
          </div>
          <p v-if="state.pending === 'audience' || searchingAudience" role="status">观众正在查找资料…</p>
          <div v-if="state.audience.length" class="challenge-audience">
            <a v-for="source in state.audience" :key="source.url" :href="source.url" :title="source.title" target="_blank" rel="noopener noreferrer">
              <span class="challenge-avatar"><UserRound :size="22" /></span><span>{{ source.title }}</span>
            </a>
          </div>
        </section>
      </div>

      <aside class="challenge-card challenge-ladder" aria-label="金币阶梯">
        <h3>金币阶梯</h3>
        <ol reversed>
          <li v-for="(prize, index) in [...state.prizes].reverse()" :key="prize"
            :class="{ current: state.step === 14 - index, checkpoint: index === 10 || index === 5 }">
            <span>{{ 15 - index }}</span>
            <span v-if="index === 10 || index === 5">保底</span>
            <strong>{{ prize.toLocaleString() }}</strong>
          </li>
        </ol>
      </aside>
    </div>
  </main>
</template>
