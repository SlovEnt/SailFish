<script setup lang="ts">
/**
 * 当前这场对话的会话栏：看 / 改 / 解除钉死事实，以及一键原地接力。
 * 两条都走已经有的后端入口，不另做一套压缩或钉死。
 */
import { computed, ref, watch } from 'vue'
import { Pin, RefreshCw, X } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import type { PinnedFact, TerminalType } from '@shared/types'
import { showSessionContextBar } from '@shared/types'
import { toast } from '../composables/useToast'

const props = defineProps<{
  embedded?: boolean
  overlay?: boolean
  agentKey: string
  sessionId?: string
  sessionStartTime?: number
  terminalType?: TerminalType
  sshHost?: string
  isAgentRunning?: boolean
  canRelay: boolean
  relayContext?: (hint?: string) => Promise<
    | { ok: true; freedTokens: number }
    | { ok: false; reason: string }
  >
}>()

const { t } = useI18n()

const visible = computed(() => showSessionContextBar({
  embedded: props.embedded,
  overlay: props.overlay,
  canRelay: props.canRelay,
}))

const open = ref(false)
const facts = ref<PinnedFact[]>([])
const draft = ref('')
const edits = ref<Record<string, string>>({})
const busy = ref(false)
const relaying = ref(false)
const notice = ref('')

const sessionArgs = () => ({
  agentKey: props.agentKey,
  sessionId: props.sessionId,
  sessionStartTime: props.sessionStartTime,
  terminalType: props.terminalType || 'assistant',
  sshHost: props.sshHost,
})

function explain(reason?: string): string {
  if (reason === 'too_large') return t('ai.sessionPinsTooLong')
  if (reason === 'duplicate') return t('ai.sessionPinsDuplicate')
  if (reason === 'empty') return t('ai.sessionPinsEmptyText')
  if (reason === 'no_session') return t('ai.sessionPinsNoSession')
  if (reason === 'not_found') return t('ai.sessionPinsMissing')
  return ''
}

async function refresh(): Promise<void> {
  if (!visible.value || !props.agentKey) {
    facts.value = []
    return
  }
  try {
    facts.value = await window.electronAPI.agent.listPinnedFacts(sessionArgs())
    const next: Record<string, string> = {}
    for (const fact of facts.value) next[fact.id] = edits.value[fact.id] ?? fact.text
    edits.value = next
  } catch {
    facts.value = []
  }
}

watch(
  () => [props.agentKey, props.sessionId, visible.value] as const,
  () => { void refresh() },
  { immediate: true }
)

function toggleOpen(): void {
  open.value = !open.value
  notice.value = ''
  if (open.value) void refresh()
}

async function pinDraft(): Promise<void> {
  const text = draft.value.trim()
  if (!text || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const result = await window.electronAPI.agent.pinFact({ ...sessionArgs(), text })
    facts.value = result.facts
    if (!result.ok) {
      notice.value = explain(result.reason)
      return
    }
    draft.value = ''
    if (result.evicted?.length) {
      notice.value = t('ai.sessionPinsEvicted', { text: result.evicted[0] })
    }
    await refresh()
  } catch {
    notice.value = t('ai.sessionPinsNoSession')
  } finally {
    busy.value = false
  }
}

async function saveFact(fact: PinnedFact): Promise<void> {
  const text = (edits.value[fact.id] ?? '').trim()
  if (busy.value || text === fact.text) return
  busy.value = true
  notice.value = ''
  try {
    const result = await window.electronAPI.agent.revisePinnedFact({ ...sessionArgs(), id: fact.id, text })
    facts.value = result.facts
    if (!result.ok) notice.value = explain(result.reason)
    await refresh()
  } catch {
    notice.value = t('ai.sessionPinsMissing')
  } finally {
    busy.value = false
  }
}

async function unpin(fact: PinnedFact): Promise<void> {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const result = await window.electronAPI.agent.unpinFact({ ...sessionArgs(), id: fact.id })
    facts.value = result.facts
    if (!result.ok) notice.value = explain(result.reason)
  } catch {
    notice.value = t('ai.sessionPinsMissing')
  } finally {
    busy.value = false
  }
}

async function relay(): Promise<void> {
  if (!props.relayContext || relaying.value) return
  if (props.isAgentRunning) {
    toast.warning(t('ai.sessionRelayRunning'))
    return
  }
  relaying.value = true
  try {
    const result = await props.relayContext()
    if (result.ok) return
    if (result.reason === 'running') toast.warning(t('ai.sessionRelayRunning'))
    else if (result.reason === 'failed') toast.error(t('ai.slashRelayFailed'))
    else toast.info(t('ai.slashRelayEmpty'))
  } catch {
    toast.error(t('ai.slashRelayFailed'))
  } finally {
    relaying.value = false
  }
}
</script>

<template>
  <div v-if="visible" class="session-context-bar">
    <div class="session-context-actions">
      <button
        type="button"
        class="session-context-btn"
        :class="{ 'is-open': open }"
        :aria-expanded="open"
        @click="toggleOpen"
      >
        <Pin :size="12" :stroke-width="1.75" />
        <span>{{ t('ai.sessionPins') }}</span>
        <span v-if="facts.length" class="session-context-count">{{ facts.length }}</span>
      </button>
      <button
        type="button"
        class="session-context-btn"
        :disabled="relaying"
        :title="t('ai.sessionRelayHint')"
        @click="relay"
      >
        <RefreshCw :size="12" :stroke-width="1.75" :class="{ spin: relaying }" />
        <span>{{ t('ai.sessionRelay') }}</span>
      </button>
    </div>

    <div v-if="open" class="session-pin-panel">
      <p v-if="facts.length === 0" class="session-pin-empty">{{ t('ai.sessionPinsEmpty') }}</p>
      <div v-for="fact in facts" :key="fact.id" class="session-pin-row">
        <input
          v-model="edits[fact.id]"
          class="session-pin-input"
          type="text"
          :aria-label="t('ai.sessionPinsEdit')"
          @keydown.enter.prevent="saveFact(fact)"
          @blur="saveFact(fact)"
        />
        <button
          type="button"
          class="session-pin-icon"
          :title="t('ai.sessionPinsUnpin')"
          :aria-label="t('ai.sessionPinsUnpin')"
          @click="unpin(fact)"
        >
          <X :size="12" />
        </button>
      </div>
      <form class="session-pin-add" @submit.prevent="pinDraft">
        <input
          v-model="draft"
          class="session-pin-input"
          type="text"
          :placeholder="t('ai.sessionPinsPlaceholder')"
          :aria-label="t('ai.sessionPinsPlaceholder')"
        />
        <button type="submit" class="session-context-btn" :disabled="busy || !draft.trim()">
          {{ t('ai.sessionPinsAdd') }}
        </button>
      </form>
      <p v-if="notice" class="session-pin-notice">{{ notice }}</p>
    </div>
  </div>
</template>

<style scoped>
.session-context-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 1px 2px 7px;
}

.session-context-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.session-context-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  font-family: inherit;
  font-size: var(--fs-meta);
  line-height: 1.4;
  color: var(--text-secondary);
  background: transparent;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.session-context-btn:hover:not(:disabled),
.session-context-btn.is-open {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.session-context-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.session-context-count {
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
}

.session-pin-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
}

.session-pin-empty,
.session-pin-notice {
  margin: 0;
  font-size: var(--fs-desc);
  color: var(--text-secondary);
}

.session-pin-row,
.session-pin-add {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.session-pin-input {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  font-family: inherit;
  font-size: var(--fs-desc);
  color: var(--text-primary);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
}

.session-pin-input:focus {
  outline: 1px solid var(--accent-primary);
  outline-offset: 0;
}

.session-pin-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.session-pin-icon:hover {
  color: var(--color-error);
  background: var(--bg-hover);
}

.spin {
  animation: session-context-spin 0.8s linear infinite;
}

@keyframes session-context-spin {
  to { transform: rotate(360deg); }
}
</style>
