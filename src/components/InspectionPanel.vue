<script setup lang="ts">
/**
 * 巡检模板面板【定位：模板投影编辑器】
 *
 * 一键巡检的主入口已让位给 SmartPatrol 主页（巡检包体系：选系统+选套餐+看报告）；
 * 本面板降格为「包的模板投影编辑器」——维护模板投影（检查项+判定）供包引用，
 * 不再作为独立巡检入口。内部逻辑不变（入口收敛标注，见标题下副标题）。
 *
 * 模板 = 名称 + 一组检查项（命令 + 通过判定）。选模板 + 选主机分组，
 * 一键在组内主机上跑全部检查项；跑完把本次与上一轮逐项对比，
 * 默认只展示变化，输出摘要折叠展示（长输出不全文进 DOM）。
 *
 * 执行不走模型：复用终端通道（已有已连接标签页复用 pty，没有就建
 * 后台标签页，跑完关掉），见 stores/inspection。
 */
import { ref, computed, watch, onMounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { X, Play, Plus, Trash2, ChevronDown, Sparkles } from 'lucide-vue-next'
import { v4 as uuidv4 } from 'uuid'
import { useConfigStore } from '../stores/config'
import { useInspectionStore } from '../stores/inspection'
import { inspectionOutputExcerpt, summarizeInspectionRun, buildInspectionReport } from '../utils/inspection'
import { buildInspectionNlMessages, parseInspectionDraft } from '../utils/inspection-nl'
import { INSPECTION_PRESETS } from '../utils/inspection-presets'
import type { InspectionTemplate, InspectionCheck, InspectionHostResult } from '../utils/inspection'

const { t } = useI18n()
const configStore = useConfigStore()
const inspectionStore = useInspectionStore()

const props = defineProps<{
  visible: boolean
  /** 从欢迎页「创建巡检模板」进来：打开即落到新建草稿并聚焦自然语言输入框 */
  startCreate?: boolean
}>()
const emit = defineEmits<{ close: [] }>()

const UNGROUPED = '__ungrouped__'

const selectedTemplateId = ref<string | null>(null)
const draft = ref<InspectionTemplate | null>(null)
const selectedGroupId = ref<string>('')
const showAllResults = ref(false)
const expandedOutputs = ref(new Set<string>())

const nlText = ref('')
const nlGenerating = ref(false)
const nlError = ref('')
const nlNotice = ref('')
const nlInputRef = ref<HTMLTextAreaElement | null>(null)

const presetKey = ref('')
const selectedPreset = computed(() => INSPECTION_PRESETS.find(p => p.key === presetKey.value) || null)

const trialSessionId = ref('')
const trialRunning = ref(false)
const trialResult = ref<InspectionHostResult | null>(null)
const trialExpanded = ref(new Set<string>())

function resetTrial(): void {
  trialResult.value = null
  trialExpanded.value = new Set()
}

async function runTrial(): Promise<void> {
  if (!draft.value || trialRunning.value) return
  const session = configStore.sshSessions.find(s => s.id === trialSessionId.value)
  if (!session) return
  trialRunning.value = true
  resetTrial()
  try {
    trialResult.value = await inspectionStore.trialRun(
      JSON.parse(JSON.stringify(draft.value)) as InspectionTemplate,
      session
    )
  } finally {
    trialRunning.value = false
  }
}

function toggleTrialOutput(key: string): void {
  const next = new Set(trialExpanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  trialExpanded.value = next
}

/** 从预置模板载入一份草稿：与自然语言生成同一口径，不落库、保存才入库 */
function loadPresetDraft(): void {
  const preset = selectedPreset.value
  if (!preset) return
  const now = Date.now()
  draft.value = {
    id: uuidv4(),
    name: t(`inspection.presets.${preset.key}.name`),
    checks: preset.checks.map(c => ({
      id: uuidv4(),
      name: t(`inspection.presets.${preset.key}.checks.${c.key}`),
      command: c.command,
      expectContains: c.expectContains || '',
      expectNotContains: c.expectNotContains || '',
      expectNonEmpty: c.expectNonEmpty || false,
    })),
    createdAt: now,
    updatedAt: now,
  }
  selectedTemplateId.value = null
  selectedGroupId.value = ''
  nlError.value = ''
  nlNotice.value = t('inspection.presetLoaded')
  resetTrial()
}

const selectedTemplate = computed(
  () => inspectionStore.templates.find(t => t.id === selectedTemplateId.value) || null
)

const groups = computed(() => [
  ...configStore.sessionGroups.map(g => ({ id: g.id, name: g.name })),
  { id: UNGROUPED, name: t('inspection.noGroup') },
])

const sessionsInSelectedGroup = computed(() => {
  if (!selectedGroupId.value) return []
  if (selectedGroupId.value === UNGROUPED) {
    return configStore.sshSessions.filter(s => !(s.groupId || s.group))
  }
  return inspectionStore.sessionsOfGroup(selectedGroupId.value)
})

const summary = computed(() =>
  inspectionStore.currentRun ? summarizeInspectionRun(inspectionStore.currentRun, inspectionStore.lastDiff.length) : null
)

function selectTemplate(template: InspectionTemplate): void {
  selectedTemplateId.value = template.id
  draft.value = JSON.parse(JSON.stringify(template))
  selectedGroupId.value = template.hostGroupId || ''
  resetTrial()
}

function newTemplate(): void {
  const template = inspectionStore.createTemplate('')
  selectTemplate(template)
}

function saveDraft(): void {
  if (!draft.value) return
  draft.value.name = draft.value.name.trim() || t('inspection.templateNamePlaceholder')
  draft.value.hostGroupId = selectedGroupId.value || undefined
  // 已落库的模板走更新；还没落库的草稿（如自然语言生成的）点保存才正式入库
  if (inspectionStore.templates.some(t => t.id === draft.value!.id)) {
    inspectionStore.updateTemplate(draft.value)
    selectTemplate(draft.value)
  } else {
    const stored = inspectionStore.addTemplate(JSON.parse(JSON.stringify(draft.value)))
    selectTemplate(stored)
  }
}

/**
 * 自然语言建模板：把用户一句话发给当前模型一次性翻译成模板草稿。
 * 草稿只进编辑区，不落库、不执行任何命令；用户核对后点保存才入库。
 */
async function generateDraftFromNl(): Promise<void> {
  const description = nlText.value.trim()
  if (!description || nlGenerating.value) return
  nlGenerating.value = true
  nlError.value = ''
  nlNotice.value = ''
  try {
    const reply = await window.electronAPI.ai.chat(buildInspectionNlMessages(description))
    const parsed = parseInspectionDraft(reply, () => uuidv4())
    const now = Date.now()
    draft.value = {
      id: uuidv4(),
      name: parsed.name,
      checks: parsed.checks,
      createdAt: now,
      updatedAt: now,
    }
    selectedTemplateId.value = null
    selectedGroupId.value = ''
    resetTrial()
    nlNotice.value = parsed.droppedCount > 0
      ? `${t('inspection.nlGenerated')} ${t('inspection.nlDropped', { count: parsed.droppedCount })}`
      : t('inspection.nlGenerated')
  } catch (err) {
    nlError.value = t('inspection.nlError', {
      msg: err instanceof Error ? err.message : String(err),
    })
  } finally {
    nlGenerating.value = false
  }
}

function deleteTemplate(template: InspectionTemplate): void {
  if (!window.confirm(t('inspection.deleteTemplateConfirm', { name: template.name }))) return
  inspectionStore.deleteTemplate(template.id)
  if (selectedTemplateId.value === template.id) {
    selectedTemplateId.value = null
    draft.value = null
  }
}

function addCheck(): void {
  if (!draft.value) return
  draft.value.checks.push({
    id: uuidv4(),
    name: '',
    command: '',
    expectContains: '',
    expectNotContains: '',
    expectNonEmpty: false,
  })
}

function removeCheck(check: InspectionCheck): void {
  if (!draft.value) return
  draft.value.checks = draft.value.checks.filter(c => c.id !== check.id)
}

async function run(): Promise<void> {
  const template = selectedTemplate.value
  if (!template || !selectedGroupId.value) return
  saveDraft()
  showAllResults.value = false
  expandedOutputs.value = new Set()
  await inspectionStore.runInspection(template, sessionsInSelectedGroup.value)
}

const reportCopied = ref(false)

function currentReportMarkdown(): string | null {
  const runResult = inspectionStore.currentRun
  if (!runResult) return null
  const tpl: InspectionTemplate = selectedTemplate.value || draft.value || {
    id: runResult.templateId,
    name: runResult.templateName,
    checks: [],
    createdAt: 0,
    updatedAt: 0,
  }
  return buildInspectionReport(tpl, runResult, inspectionStore.lastDiff, {
    isBaseline: inspectionStore.lastIsBaseline,
  })
}

async function copyReport(): Promise<void> {
  const md = currentReportMarkdown()
  if (!md) return
  try {
    await navigator.clipboard.writeText(md)
    reportCopied.value = true
    setTimeout(() => { reportCopied.value = false }, 2000)
  } catch {
    // 剪贴板不可用时静默：用户还可以走下载
  }
}

function downloadReport(): void {
  const md = currentReportMarkdown()
  const runResult = inspectionStore.currentRun
  if (!md || !runResult) return
  const stamp = new Date(runResult.finishedAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const datePart = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}`
  const safeName = (runResult.templateName || 'inspection').replace(/[\\/:*?"<>|]/g, '_')
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${safeName}-${datePart}.md`
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function toggleOutput(key: string): void {
  const next = new Set(expandedOutputs.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedOutputs.value = next
}

function close(): void {
  emit('close')
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

/** 落到新建草稿：一份未落库的空模板 + 聚焦自然语言输入框 */
function startCreateDraft(): void {
  const now = Date.now()
  draft.value = { id: uuidv4(), name: '', checks: [], createdAt: now, updatedAt: now }
  selectedTemplateId.value = null
  selectedGroupId.value = ''
  resetTrial()
  void nextTick(() => {
    nlInputRef.value?.focus()
    nlInputRef.value?.scrollIntoView({ block: 'nearest' })
  })
}

watch(() => props.visible, visible => {
  if (visible) {
    void inspectionStore.load().then(() => {
      if (props.startCreate) {
        startCreateDraft()
      } else if (!selectedTemplateId.value && inspectionStore.templates.length > 0) {
        selectTemplate(inspectionStore.templates[0])
      }
    })
  }
})

onMounted(() => {
  void inspectionStore.load().then(() => {
    if (props.visible && props.startCreate) startCreateDraft()
  })
})
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="inspection-overlay" @click.self="close">
      <div class="inspection-dialog">
        <div class="inspection-header">
          <div>
            <div class="inspection-title">{{ t('inspection.title') }}</div>
            <div class="inspection-subtitle">{{ t('inspection.subtitle') }}</div>
          </div>
          <button class="close-btn" @click="close" :title="t('inspection.close')">
            <X :size="16" />
          </button>
        </div>

        <div class="inspection-body">
          <!-- 模板列表 -->
          <div class="template-list">
            <div class="section-label">{{ t('inspection.templates') }}</div>
            <div
              v-for="template in inspectionStore.templates"
              :key="template.id"
              class="template-item"
              :class="{ active: selectedTemplateId === template.id }"
              @click="selectTemplate(template)"
            >
              <span class="template-name">{{ template.name }}</span>
              <span class="template-meta">{{ template.checks.length }} 项 · {{ inspectionStore.runsOfTemplate(template.id).length }} 轮</span>
              <button class="template-del" @click.stop="deleteTemplate(template)" :title="t('inspection.delete')">
                <Trash2 :size="13" />
              </button>
            </div>
            <div v-if="inspectionStore.templates.length === 0" class="empty-hint">
              {{ t('inspection.noTemplates') }}
            </div>
            <button class="add-btn" @click="newTemplate">
              <Plus :size="14" /> {{ t('inspection.newTemplate') }}
            </button>

            <div class="nl-box">
              <div class="section-label">{{ t('inspection.nlTitle') }}</div>
              <textarea
                ref="nlInputRef"
                v-model="nlText"
                class="field-input nl-input"
                rows="4"
                :placeholder="t('inspection.nlPlaceholder')"
              />
              <button
                class="add-btn"
                :disabled="nlGenerating || !nlText.trim()"
                @click="generateDraftFromNl"
              >
                <Sparkles :size="14" />
                {{ nlGenerating ? t('inspection.nlGenerating') : t('inspection.nlGenerate') }}
              </button>
              <div class="nl-hint">{{ t('inspection.nlHint') }}</div>
              <div v-if="nlNotice" class="nl-notice">{{ nlNotice }}</div>
              <div v-if="nlError" class="nl-error">{{ nlError }}</div>
            </div>

            <div class="nl-box">
              <div class="section-label">{{ t('inspection.presetTitle') }}</div>
              <select v-model="presetKey" class="field-input">
                <option value="" disabled>{{ t('inspection.presetSelect') }}</option>
                <option v-for="preset in INSPECTION_PRESETS" :key="preset.key" :value="preset.key">
                  {{ t(`inspection.presets.${preset.key}.name`) }}
                </option>
              </select>
              <div v-if="selectedPreset" class="nl-hint">
                {{ t(`inspection.presets.${selectedPreset.key}.desc`) }}
              </div>
              <button class="add-btn" :disabled="!selectedPreset" @click="loadPresetDraft">
                {{ t('inspection.presetLoad') }}
              </button>
            </div>
          </div>

          <!-- 模板编辑 + 执行 -->
          <div v-if="draft" class="template-editor">
            <div class="field-row">
              <label class="field-label">{{ t('inspection.templateName') }}</label>
              <input v-model="draft.name" class="field-input" :placeholder="t('inspection.templateNamePlaceholder')" />
            </div>
            <div class="field-row">
              <label class="field-label">{{ t('inspection.hostGroup') }}</label>
              <select v-model="selectedGroupId" class="field-input">
                <option value="" disabled>{{ t('inspection.selectGroup') }}</option>
                <option v-for="group in groups" :key="group.id" :value="group.id">
                  {{ group.name }}（{{ group.id === UNGROUPED
                    ? configStore.sshSessions.filter(s => !(s.groupId || s.group)).length
                    : inspectionStore.sessionsOfGroup(group.id).length }}）
                </option>
              </select>
            </div>

            <div class="section-label">{{ t('inspection.checks') }}</div>
            <div v-for="check in draft.checks" :key="check.id" class="check-card">
              <div class="check-head">
                <input v-model="check.name" class="field-input check-name" :placeholder="t('inspection.checkNamePlaceholder')" />
                <button class="icon-btn" @click="removeCheck(check)" :title="t('inspection.delete')">
                  <Trash2 :size="14" />
                </button>
              </div>
              <input v-model="check.command" class="field-input mono" :placeholder="t('inspection.commandPlaceholder')" />
              <div class="check-rules">
                <label class="rule">
                  <span>{{ t('inspection.expectContains') }}</span>
                  <input v-model="check.expectContains" class="field-input" />
                </label>
                <label class="rule">
                  <span>{{ t('inspection.expectNotContains') }}</span>
                  <input v-model="check.expectNotContains" class="field-input" />
                </label>
                <label class="rule-check">
                  <input type="checkbox" v-model="check.expectNonEmpty" />
                  <span>{{ t('inspection.expectNonEmpty') }}</span>
                </label>
              </div>
            </div>
            <div v-if="draft.checks.length === 0" class="empty-hint">{{ t('inspection.noChecks') }}</div>
            <button class="add-btn" @click="addCheck">
              <Plus :size="14" /> {{ t('inspection.addCheck') }}
            </button>

            <div class="run-bar">
              <button class="save-btn" @click="saveDraft">{{ t('inspection.save') }}</button>
              <button
                class="run-btn"
                :disabled="inspectionStore.isRunning || draft.checks.length === 0 || sessionsInSelectedGroup.length === 0"
                @click="run"
              >
                <Play :size="14" />
                {{ inspectionStore.isRunning ? t('inspection.running') : t('inspection.run') }}
              </button>
              <button v-if="inspectionStore.isRunning" class="cancel-btn" @click="inspectionStore.requestCancel()">
                {{ t('inspection.cancel') }}
              </button>
            </div>
            <div v-if="inspectionStore.isRunning" class="progress">
              {{ t('inspection.progress', { done: inspectionStore.progressDone, total: inspectionStore.progressTotal }) }}
            </div>
            <div v-else-if="selectedGroupId && sessionsInSelectedGroup.length === 0" class="empty-hint">
              {{ t('inspection.noSessionsInGroup') }}
            </div>

            <!-- 草稿单机试跑：只活在面板状态里，不落库、不进轮次 -->
            <div class="trial-box">
              <div class="section-label">{{ t('inspection.trialTitle') }}</div>
              <div class="trial-row">
                <select v-model="trialSessionId" class="field-input trial-select">
                  <option value="" disabled>{{ t('inspection.trialSelectHost') }}</option>
                  <option v-for="session in configStore.sshSessions" :key="session.id" :value="session.id">
                    {{ session.name }} · {{ session.host }}
                  </option>
                </select>
                <button
                  class="add-btn"
                  :disabled="trialRunning || inspectionStore.isRunning || draft.checks.length === 0 || !trialSessionId"
                  @click="runTrial"
                >
                  <Play :size="14" />
                  {{ trialRunning ? t('inspection.trialRunning') : t('inspection.trialRun') }}
                </button>
              </div>
              <div class="nl-hint">{{ t('inspection.trialHint') }}</div>
              <div v-if="trialResult" class="trial-results">
                <div class="section-label">{{ t('inspection.trialResultTitle', { name: trialResult.sessionName }) }}</div>
                <div v-for="result in trialResult.results" :key="result.checkId" class="result-row">
                  <span class="status-chip" :class="result.status">{{ t(`inspection.${result.status}`) }}</span>
                  <span class="result-name">{{ result.checkName }}</span>
                  <span class="result-excerpt">{{ inspectionOutputExcerpt(result.output) }}</span>
                  <button class="expand-btn" @click="toggleTrialOutput(result.checkId)">
                    <ChevronDown :size="14" :class="{ open: trialExpanded.has(result.checkId) }" />
                  </button>
                  <div v-if="result.error" class="trial-error">{{ result.error }}</div>
                  <pre v-if="trialExpanded.has(result.checkId)" class="result-output">{{ result.output }}</pre>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="template-editor empty-hint">{{ t('inspection.noTemplates') }}</div>
        </div>

        <!-- 结果 -->
        <div v-if="inspectionStore.currentRun && summary" class="inspection-results">
          <div class="result-summary">
            <span>{{ t('inspection.latestRun') }} · {{ formatTime(inspectionStore.currentRun.finishedAt) }}</span>
            <span>{{ t('inspection.hosts', { count: summary.hostCount }) }} · {{ summary.total }} 项：{{ summary.pass }} {{ t('inspection.pass') }} / {{ summary.fail }} {{ t('inspection.fail') }} / {{ summary.error }} {{ t('inspection.error') }}</span>
            <span v-if="inspectionStore.lastIsBaseline" class="baseline-tag">{{ t('inspection.baseline') }}</span>
            <span v-else-if="inspectionStore.lastDiff.length === 0" class="ok-tag">{{ t('inspection.noChanges') }}</span>
            <span v-else class="changed-tag">{{ t('inspection.changed', { count: inspectionStore.lastDiff.length }) }}</span>
            <button v-if="!inspectionStore.lastIsBaseline && inspectionStore.lastDiff.length > 0" class="toggle-btn" @click="showAllResults = !showAllResults">
              {{ showAllResults ? t('inspection.hideAll') : t('inspection.showAll') }}
            </button>
            <button class="toggle-btn" @click="copyReport">
              {{ reportCopied ? t('inspection.reportCopied') : t('inspection.copyReport') }}
            </button>
            <button class="toggle-btn" @click="downloadReport">
              {{ t('inspection.downloadReport') }}
            </button>
          </div>

          <div v-if="!inspectionStore.lastIsBaseline && inspectionStore.lastDiff.length > 0" class="diff-section">
            <div class="section-label">{{ t('inspection.changedSection') }}</div>
            <div
              v-for="item in inspectionStore.lastDiff"
              :key="`${item.sessionId}:${item.checkId}`"
              class="diff-item"
              :class="item.kind"
            >
              <span class="status-chip" :class="item.nextStatus">{{ item.nextStatus ? t(`inspection.${item.nextStatus}`) : '' }}</span>
              <span class="diff-main">{{ item.sessionName }} · {{ item.checkName }}</span>
              <span class="diff-kind">{{ t(`inspection.${item.kind === 'status-changed' ? 'statusChanged' : item.kind === 'output-changed' ? 'outputChanged' : item.kind}`) }}</span>
              <span v-if="item.prevStatus" class="diff-prev">{{ t('inspection.previous') }}：{{ t(`inspection.${item.prevStatus}`) }} {{ item.prevExcerpt }}</span>
              <span class="diff-next">{{ t('inspection.current') }}：{{ item.nextExcerpt }}</span>
            </div>
          </div>

          <div v-if="showAllResults || inspectionStore.lastIsBaseline || inspectionStore.lastDiff.length === 0" class="all-section">
            <div class="section-label">{{ t('inspection.allResults') }}</div>
            <div v-for="host in inspectionStore.currentRun.hosts" :key="host.sessionId" class="host-block">
              <div class="host-title">{{ host.sessionName }} · {{ host.host }}</div>
              <div
                v-for="result in host.results"
                :key="result.checkId"
                class="result-row"
              >
                <span class="status-chip" :class="result.status">{{ t(`inspection.${result.status}`) }}</span>
                <span class="result-name">{{ result.checkName }}</span>
                <span class="result-excerpt">{{ inspectionOutputExcerpt(result.output) }}</span>
                <button class="expand-btn" @click="toggleOutput(`${host.sessionId}:${result.checkId}`)">
                  <ChevronDown :size="14" :class="{ open: expandedOutputs.has(`${host.sessionId}:${result.checkId}`) }" />
                </button>
                <pre v-if="expandedOutputs.has(`${host.sessionId}:${result.checkId}`)" class="result-output">{{ result.output }}</pre>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.inspection-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.inspection-dialog {
  background: var(--bg-secondary, #2a2a2a);
  color: var(--text-primary, #e0e0e0);
  border: 1px solid var(--border-color, #404040);
  border-radius: 12px;
  width: 860px;
  max-width: 94vw;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
  overflow: hidden;
}

.inspection-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-color, #404040);
}

.inspection-title {
  font-size: 15px;
  font-weight: 600;
}

.inspection-subtitle {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
  margin-top: 4px;
}

.close-btn, .icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  background: transparent;
  border: none;
  border-radius: 6px;
  color: var(--text-muted, #888);
  cursor: pointer;
}

.close-btn:hover, .icon-btn:hover {
  background: var(--bg-hover, #333);
  color: var(--text-primary, #e0e0e0);
}

.inspection-body {
  display: flex;
  gap: 16px;
  padding: 16px 20px;
  overflow-y: auto;
}

.template-list {
  width: 200px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.template-editor {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.section-label {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
  font-weight: 600;
}

.template-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  background: var(--bg-primary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-radius: 8px;
  color: inherit;
  cursor: pointer;
  text-align: left;
}

.template-item.active {
  border-color: var(--accent-primary, #4299e1);
}

.template-name {
  font-size: 13px;
  font-weight: 600;
}

.template-meta {
  font-size: 11px;
  color: var(--text-muted, #888);
}

.template-del {
  position: absolute;
  top: 6px;
  right: 6px;
  display: none;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: var(--text-muted, #888);
  cursor: pointer;
}

.template-item:hover .template-del {
  display: flex;
}

.template-del:hover {
  background: var(--bg-hover, #333);
  color: #f56565;
}

.add-btn, .save-btn, .run-btn, .cancel-btn, .toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 6px;
  border: 1px solid var(--border-color, #404040);
  background: var(--bg-tertiary, #1f1f1f);
  color: inherit;
  cursor: pointer;
  font-size: 13px;
  width: fit-content;
}

.run-btn {
  background: var(--accent-primary, #4299e1);
  border-color: var(--accent-primary, #4299e1);
  color: #fff;
}

.run-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.field-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.field-label {
  width: 64px;
  flex-shrink: 0;
  font-size: 13px;
  color: var(--text-secondary, #a0a0a0);
}

.field-input {
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  background: var(--bg-primary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-radius: 6px;
  color: inherit;
  font-size: 13px;
  outline: none;
}

.field-input:focus {
  border-color: var(--accent-primary, #4299e1);
}

.mono {
  font-family: monospace;
}

.check-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  background: var(--bg-primary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-radius: 8px;
}

.check-head {
  display: flex;
  gap: 8px;
}

.check-name {
  flex: 1;
}

.check-rules {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}

.rule {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
}

.rule .field-input {
  width: 140px;
}

.rule-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
}

.nl-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border-color, #404040);
}

.nl-input {
  resize: vertical;
  font-family: inherit;
  line-height: 1.5;
}

.nl-box .add-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.nl-hint {
  font-size: 11px;
  color: var(--text-muted, #888);
  line-height: 1.5;
}

.nl-notice {
  font-size: 12px;
  color: #48bb78;
  line-height: 1.5;
}

.nl-error {
  font-size: 12px;
  color: #f56565;
  line-height: 1.5;
  word-break: break-all;
}

.trial-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px solid var(--border-color, #404040);
}

.trial-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.trial-select {
  flex: 1;
}

.trial-results {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.trial-error {
  flex-basis: 100%;
  font-size: 12px;
  color: #f56565;
  word-break: break-all;
}

.run-bar {
  display: flex;
  gap: 8px;
  align-items: center;
}

.progress {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
}

.empty-hint {
  font-size: 12px;
  color: var(--text-muted, #888);
  padding: 8px 0;
}

.inspection-results {
  border-top: 1px solid var(--border-color, #404040);
  padding: 12px 20px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.result-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  font-size: 13px;
}

.baseline-tag {
  color: var(--accent-primary, #4299e1);
}

.ok-tag {
  color: #48bb78;
}

.changed-tag {
  color: #f6ad55;
  font-weight: 600;
}

.diff-item {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  padding: 8px 10px;
  background: var(--bg-primary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-left: 3px solid #f6ad55;
  border-radius: 6px;
  margin-top: 6px;
  font-size: 13px;
}

.diff-item.status-changed {
  border-left-color: #f56565;
}

.diff-main {
  font-weight: 600;
}

.diff-kind {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
}

.diff-prev, .diff-next {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
  font-family: monospace;
  word-break: break-all;
}

.status-chip {
  flex-shrink: 0;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 10px;
  background: var(--bg-tertiary, #333);
}

.status-chip.pass {
  background: rgba(72, 187, 120, 0.2);
  color: #48bb78;
}

.status-chip.fail {
  background: rgba(245, 101, 101, 0.2);
  color: #f56565;
}

.status-chip.error {
  background: rgba(245, 101, 101, 0.2);
  color: #f56565;
}

.status-chip.skipped {
  color: var(--text-muted, #888);
}

.host-block {
  margin-top: 10px;
}

.host-title {
  font-size: 13px;
  font-weight: 600;
  padding: 6px 0;
}

.result-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  padding: 6px 10px;
  background: var(--bg-primary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-radius: 6px;
  margin-top: 4px;
  font-size: 13px;
}

.result-name {
  font-weight: 600;
}

.result-excerpt {
  flex: 1;
  min-width: 120px;
  font-family: monospace;
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.expand-btn {
  background: transparent;
  border: none;
  color: var(--text-muted, #888);
  cursor: pointer;
  padding: 2px;
}

.expand-btn svg {
  transition: transform 0.15s ease;
}

.expand-btn svg.open {
  transform: rotate(180deg);
}

.result-output {
  flex-basis: 100%;
  max-height: 240px;
  overflow: auto;
  font-size: 12px;
  background: var(--bg-tertiary, #111);
  border-radius: 6px;
  padding: 10px;
  white-space: pre-wrap;
  word-break: break-all;
  margin: 4px 0 0;
}
</style>
