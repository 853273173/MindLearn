<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ArrowLeft, RefreshCw } from 'lucide-vue-next';
import type { AiSettings, CodexSettings } from './types';

const props = defineProps<{ request: <Result>(path: string, method?: string, body?: unknown) => Promise<Result> }>();
defineEmits<{ close: [] }>();

const data = ref<AiSettings>();
const model = ref('');
const effort = ref('');
const heading = ref<HTMLHeadingElement>();
const loading = ref(true);
const saving = ref(false);
const error = ref('');
const saved = ref(false);
const selectedModel = computed(() => data.value?.codex.models?.find(({ id }) => id === model.value));
const changed = computed(() => data.value &&
  (model.value !== (data.value.settings.model ?? '') || effort.value !== (data.value.settings.effort ?? '')));
const statuses = { ready: '已登录', 'signed-out': '未登录', unavailable: '无法连接 CLI', disabled: '已停用' };
const authLabels = { chatgpt: 'ChatGPT 账号', 'api-key': 'API 密钥' };
const effortLabels: Record<string, string> = {
  none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最大', ultra: '超高',
};

async function refresh() {
  loading.value = true;
  error.value = '';
  saved.value = false;
  try {
    data.value = await props.request<AiSettings>('/settings/ai');
    model.value = data.value.settings.model ?? '';
    effort.value = data.value.settings.effort ?? '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取 AI 设置。';
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!data.value || !changed.value || saving.value) return;
  saving.value = true;
  error.value = '';
  saved.value = false;
  try {
    data.value.settings = await props.request<CodexSettings>('/settings/ai', 'PATCH', {
      model: model.value || null, effort: effort.value || null,
    });
    saved.value = true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法保存 AI 设置。';
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  heading.value?.focus();
  void refresh();
});
</script>

<template>
  <main class="settings-page">
    <header class="app-header settings-header">
      <button class="secondary" @click="$emit('close')"><ArrowLeft :size="17" />返回画布</button>
      <h1 ref="heading" tabindex="-1">设置</h1>
    </header>

    <div class="settings-content">
      <section class="settings-card" aria-labelledby="ai-connection">
        <div class="settings-card-heading">
          <h2 id="ai-connection">AI 连接</h2>
          <button class="secondary" :disabled="loading || saving" @click="refresh">
            <RefreshCw :size="15" />刷新状态
          </button>
        </div>
        <p v-if="loading" role="status">正在读取电脑端的 AI 状态…</p>
        <dl v-if="data" class="settings-status">
          <div><dt>当前接入</dt><dd>{{ data.channel === 'codex' ? 'Codex CLI' : '已停用' }}</dd></div>
          <div>
            <dt>Codex</dt>
            <dd>{{ statuses[data.codex.status] }}<span v-if="data.codex.auth"> · {{ authLabels[data.codex.auth] }}</span></dd>
          </div>
          <div><dt>直接 API</dt><dd>{{ data.api.status === 'unconfigured' ? '未配置' : '' }}</dd></div>
        </dl>
      </section>

      <form v-if="data" class="settings-card" @submit.prevent="save">
        <h2>Codex 模型</h2>
        <label for="codex-model">模型</label>
        <select id="codex-model" v-model="model" :disabled="loading || saving" @change="effort = ''; saved = false">
          <option value="">自动（由 Codex 选择）</option>
          <option v-if="model && !selectedModel" :value="model" disabled>{{ model }}（当前列表中不可用）</option>
          <option v-for="item in data.codex.models" :key="item.id" :value="item.id">{{ item.name }} · {{ item.id }}</option>
        </select>
        <label for="codex-effort">思考强度</label>
        <select id="codex-effort" v-model="effort" :disabled="!selectedModel || loading || saving" @change="saved = false">
          <option value="">自动（由 Codex 决定）</option>
          <option v-if="effort && !selectedModel?.efforts.includes(effort)" :value="effort" disabled>{{ effort }}（当前列表中不可用）</option>
          <option v-for="value in selectedModel?.efforts" :key="value" :value="value">{{ effortLabels[value] ?? value }}</option>
        </select>
        <p v-if="data.codex.status === 'ready' && !data.codex.models?.length">暂时无法读取模型列表，可刷新状态后重试。</p>
        <p v-else-if="!model && data.codex.models?.length">指定模型后可单独调整思考强度。</p>
        <div class="settings-card-heading">
          <button class="primary" :disabled="loading || saving || !changed">{{ saving ? '保存中…' : '保存设置' }}</button>
          <span v-if="saved" role="status">已保存</span>
        </div>
      </form>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    </div>
  </main>
</template>
