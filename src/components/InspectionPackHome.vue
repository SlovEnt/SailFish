<script setup lang="ts">
/**
 * 一键巡检主页区块（SmartPatrol 页头之下）：已注册系统列表（启停、导出、注销）、
 * 套餐与一键巡检、历史轮次对比、报告 Markdown、待授权定点补巡、异常项标误报、
 * 告警通道与待发重试。数据与执行全部经 inspectionPack IPC。
 */
import { onMounted, ref } from 'vue'
import { useInspectionPack, abnormalItems, pendingAuthorizationItems } from '../composables/useInspectionPack'
import { useMarkdown } from '../composables/useMarkdown'
import InspectionRunFlow from './InspectionRunFlow.vue'
import type { InspectionPlanId } from '../../electron/services/inspection-pack/inspection-items'
import type { AlertChannelMode, AlertImPlatform, WebhookFormat } from '../../electron/services/inspection-pack/inspection-alert-transport'

const pack = useInspectionPack()
const { renderMarkdown } = useMarkdown()
const {
  registrations,
  listError,
  importing,
  importError,
  importIssues,
  plansBySystem,
  planBySystem,
  recommendedBySystem,
  gateBySystem,
  startingBySystem,
  currentRun,
  proposalsBySystem,
  proposalError,
  decidingProposalId,
  reportMarkdown,
  reportRunId,
  reportError,
  historyBySystem,
  historyError,
  compareLeft,
  compareRight,
  comparisonBySystem,
  actionError,
  pendingAlerts,
  alertChannel,
  alertChannelMessage
} = pack

const falseAlarmReason = ref<Record<string, string>>({})
const channelOpen = ref(false)

const SOURCE_LABELS: Record<string, string> = {
  drift: '漂移',
  'false-alarm': '误报',
  solidify: '固化',
  manual: '手动'
}

const CHANNEL_MODES: Array<{ id: AlertChannelMode; label: string }> = [
  { id: 'local', label: '只留本地' },
  { id: 'im', label: '旗鱼 IM' },
  { id: 'webhook', label: 'Webhook' },
  { id: 'im+webhook', label: 'IM + Webhook' }
]

const IM_PLATFORMS: Array<{ id: '' | AlertImPlatform; label: string }> = [
  { id: '', label: '最近联系人' },
  { id: 'wecom', label: '企微' },
  { id: 'dingtalk', label: '钉钉' },
  { id: 'feishu', label: '飞书' },
  { id: 'slack', label: 'Slack' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'wechat', label: '微信' }
]

const WEBHOOK_FORMATS: Array<{ id: WebhookFormat; label: string }> = [
  { id: 'generic', label: '通用 JSON' },
  { id: 'wecom', label: '企微机器人' },
  { id: 'dingtalk', label: '钉钉机器人' },
  { id: 'feishu', label: '飞书机器人' }
]

function proposalTargetText(p: import('../../electron/services/inspection-pack/inspection-pack').PackageChangeProposal): string {
  const t = p.target
  if (!t) return '—'
  if (t.kind === 'item-rule') return `条目规则 ${t.itemId}`
  if (t.kind === 'item') return t.itemId ? `巡检项 ${t.itemId}` : '巡检项'
  if (t.kind === 'baseline') return `基线/档案 ${t.subject}`
  return `脚本 ${t.scriptName}`
}

function historyLabel(run: { runId: string; planLabel: string; finishedAt: number }): string {
  const at = new Date(run.finishedAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
  return `${stamp} · ${run.planLabel} · ${run.runId.slice(0, 8)}`
}

onMounted(async () => {
  pack.subscribeRunEvents()
  await pack.loadSystems()
  await pack.loadAlertChannel()
  await pack.loadPendingAlerts()
  for (const reg of registrations.value) {
    if (!reg.enabled) continue
    void pack.loadPlans(reg.name)
    void pack.loadProposals(reg.name)
    void pack.loadHistory(reg.name)
  }
})

async function onImport(): Promise<void> {
  await pack.importFromDirectoryPicker()
  for (const reg of registrations.value) {
    if (!reg.enabled) continue
    void pack.loadPlans(reg.name)
    void pack.loadProposals(reg.name)
    void pack.loadHistory(reg.name)
  }
}

function onUnregister(name: string): void {
  if (!window.confirm(`注销巡检包「${name}」？注册副本会从本机删掉。`)) return
  void pack.unregisterPackage(name)
}

function onFalseAlarm(name: string, runId: string, itemId: string): void {
  const reason = (falseAlarmReason.value[itemId] ?? '').trim()
  if (!reason) return
  void pack.markItemFalseAlarm(name, runId, itemId, reason)
}
</script>

<template>
  <section class="pack-home">
    <div class="pack-home-head">
      <h2 class="pack-home-title">一键巡检</h2>
      <div class="pack-head-actions">
        <button class="btn-import" @click="channelOpen = !channelOpen">
          {{ channelOpen ? '收起告警设置' : '告警通道' }}
        </button>
        <button class="btn-import" :disabled="importing" @click="onImport">
          {{ importing ? '导入中…' : '导入巡检包' }}
        </button>
      </div>
    </div>

    <div v-if="channelOpen" class="pack-channel">
      <div class="pack-proposals-title">告警怎么送出去</div>
      <p class="pack-channel-hint">
        红项即时推送（企微 Webhook 与 PushPlus 双通道），黄项先攒着走 PushPlus，日报和「重发」时再一起发。本地 outbox 始终留一份，通道失败会进待发队列。外发正文会先把口令、令牌类内容打码并截断，本地报告保持完整。
      </p>
      <label class="plan-select">
        通道
        <select
          :value="alertChannel.mode"
          @change="pack.updateAlertChannel({ mode: ($event.target as HTMLSelectElement).value as AlertChannelMode })"
        >
          <option v-for="mode in CHANNEL_MODES" :key="mode.id" :value="mode.id">{{ mode.label }}</option>
        </select>
      </label>
      <label v-if="alertChannel.mode === 'im' || alertChannel.mode === 'im+webhook'" class="plan-select">
        IM
        <select
          :value="alertChannel.imPlatform"
          @change="pack.updateAlertChannel({ imPlatform: ($event.target as HTMLSelectElement).value as '' | AlertImPlatform })"
        >
          <option v-for="platform in IM_PLATFORMS" :key="platform.id" :value="platform.id">{{ platform.label }}</option>
        </select>
      </label>
      <template v-if="alertChannel.mode === 'webhook' || alertChannel.mode === 'im+webhook'">
        <label class="plan-select pack-channel-url">
          Webhook
          <input
            :value="alertChannel.webhookUrl"
            placeholder="https://..."
            @input="pack.updateAlertChannel({ webhookUrl: ($event.target as HTMLInputElement).value })"
          />
        </label>
        <label class="plan-select">
          格式
          <select
            :value="alertChannel.webhookFormat"
            @change="pack.updateAlertChannel({ webhookFormat: ($event.target as HTMLSelectElement).value as WebhookFormat })"
          >
            <option v-for="format in WEBHOOK_FORMATS" :key="format.id" :value="format.id">{{ format.label }}</option>
          </select>
        </label>
      </template>
      <label class="plan-select pack-channel-url">
        PushPlus token
        <input
          :value="alertChannel.pushplusToken ?? ''"
          placeholder="不填 = 不走 PushPlus"
          @input="pack.updateAlertChannel({ pushplusToken: ($event.target as HTMLInputElement).value })"
        />
      </label>
      <div class="gate-actions">
        <button @click="pack.saveAlertChannel()">保存</button>
        <button @click="pack.testAlertChannel()">发送测试</button>
      </div>
      <div v-if="alertChannelMessage" class="pack-channel-msg">{{ alertChannelMessage }}</div>
    </div>

    <div class="pack-alerts">
      <div class="pack-proposals-head">
        <span class="pack-proposals-title">
          待发告警 {{ pendingAlerts.count }} 条
          <span v-if="pendingAlerts.yellowCount"> · 黄项攒批 {{ pendingAlerts.yellowCount }} 条</span>
        </span>
        <button @click="pack.retryAlerts()">重发待发 / 发出攒批</button>
      </div>
      <div v-if="pendingAlerts.lines.length === 0" class="pack-proposals-empty">没有待发，也没有攒着的黄项。</div>
      <ul v-else class="issue-list">
        <li v-for="(line, i) in pendingAlerts.lines" :key="i">{{ line }}</li>
      </ul>
    </div>

    <div v-if="importError" class="pack-banner pack-banner-error">
      <div>导入失败：{{ importError }}</div>
      <ul v-if="importIssues.length" class="issue-list">
        <li v-for="(issue, i) in importIssues" :key="i">{{ issue.path }}：{{ issue.message }}</li>
      </ul>
    </div>
    <div v-if="listError" class="pack-banner pack-banner-error">{{ listError }}</div>
    <div v-if="actionError" class="pack-banner pack-banner-error">{{ actionError }}</div>

    <div v-if="registrations.length === 0" class="pack-empty">
      尚未导入任何巡检包。点右上角「导入巡检包」选择包目录（如金证做市商系统巡检包）即可开始。
    </div>

    <div v-for="reg in registrations" :key="reg.name" class="pack-system">
      <div class="pack-system-main">
        <div class="pack-system-info">
          <span class="pack-system-name">{{ reg.name }}</span>
          <span v-if="!reg.enabled" class="pack-disabled-tag">已停用</span>
          <span class="pack-system-meta">
            版本 {{ reg.registeredVersion }} ·
            {{ reg.source.kind === 'svn' ? 'SVN' : '文件夹' }}导入
          </span>
        </div>
        <div class="pack-system-actions">
          <label v-if="reg.enabled" class="plan-select">
            套餐
            <select
              :value="planBySystem[reg.name]"
              @change="
                pack.selectPlan(
                  reg.name,
                  ($event.target as HTMLSelectElement).value as InspectionPlanId
                )
              "
            >
              <option v-for="plan in plansBySystem[reg.name] ?? []" :key="plan.id" :value="plan.id">
                {{ plan.label }}（{{ plan.itemCount }} 项）{{
                  recommendedBySystem[reg.name] === plan.id ? ' · 时点推荐' : ''
                }}
              </option>
            </select>
          </label>
          <button
            v-if="reg.enabled"
            class="btn-start-pack"
            :disabled="startingBySystem[reg.name] || currentRun?.status === 'running'"
            @click="pack.startInspection(reg.name)"
          >
            一键巡检
          </button>
          <button @click="pack.setPackageEnabled(reg.name, !reg.enabled)">
            {{ reg.enabled ? '停用' : '启用' }}
          </button>
          <button @click="pack.exportPackageDir(reg.name)">导出</button>
          <button @click="onUnregister(reg.name)">注销</button>
        </div>
      </div>

      <div v-if="gateBySystem[reg.name]" class="pack-banner pack-banner-gate">
        <div>{{ gateBySystem[reg.name].decision.message }}</div>
        <div class="gate-actions">
          <button class="btn-gate-cancel" @click="pack.cancelGate(reg.name)">先不巡检</button>
          <button class="btn-gate-go" @click="pack.startInspection(reg.name, true)">
            仍要继续
          </button>
        </div>
      </div>

      <div v-if="reg.enabled" class="pack-history">
        <div class="pack-proposals-head">
          <span class="pack-proposals-title">历史轮次</span>
          <button @click="pack.loadHistory(reg.name)">刷新</button>
        </div>
        <div v-if="(historyBySystem[reg.name] ?? []).length === 0" class="pack-proposals-empty">
          还没有落盘的轮次。
        </div>
        <div v-else class="pack-history-row">
          <select
            :value="compareLeft[reg.name]"
            @change="compareLeft[reg.name] = ($event.target as HTMLSelectElement).value"
          >
            <option v-for="run in historyBySystem[reg.name]" :key="run.runId" :value="run.runId">
              {{ historyLabel(run) }}
            </option>
          </select>
          <span>对比</span>
          <select
            :value="compareRight[reg.name]"
            @change="compareRight[reg.name] = ($event.target as HTMLSelectElement).value"
          >
            <option value="">选另一轮</option>
            <option v-for="run in historyBySystem[reg.name]" :key="`r-${run.runId}`" :value="run.runId">
              {{ historyLabel(run) }}
            </option>
          </select>
          <button @click="pack.compareHistory(reg.name)">看差异</button>
          <button
            v-if="compareLeft[reg.name]"
            @click="pack.openReport(compareLeft[reg.name])"
          >
            打开左侧报告
          </button>
        </div>
        <div v-if="historyError" class="pack-proposals-error">{{ historyError }}</div>
        <ul v-if="(comparisonBySystem[reg.name] ?? []).length" class="issue-list">
          <li v-for="(line, i) in comparisonBySystem[reg.name]" :key="i">{{ line }}</li>
        </ul>
      </div>

      <div v-if="reg.enabled" class="pack-proposals">
        <div class="pack-proposals-head">
          <span class="pack-proposals-title">
            待确认变更建议（{{ (proposalsBySystem[reg.name] ?? []).length }}）
          </span>
          <button class="btn-proposals-refresh" @click="pack.loadProposals(reg.name)">刷新</button>
        </div>
        <div v-if="proposalError" class="pack-proposals-error">{{ proposalError }}</div>
        <div
          v-if="(proposalsBySystem[reg.name] ?? []).length === 0"
          class="pack-proposals-empty"
        >
          暂无待确认建议。建议只出建议、确认后才改包：误报标记、漂移检测、二次固化与手动创建都先落到这里。
        </div>
        <div
          v-for="p in proposalsBySystem[reg.name] ?? []"
          :key="p.id"
          class="pack-proposal"
        >
          <div class="pack-proposal-main">
            <span class="pack-proposal-source">{{ SOURCE_LABELS[p.source] ?? p.source }}</span>
            <span class="pack-proposal-target">{{ proposalTargetText(p) }}</span>
            <span class="pack-proposal-base">基于版本 {{ p.baseVersion }}</span>
          </div>
          <div class="pack-proposal-summary">{{ p.summary }}</div>
          <div class="pack-proposal-actions">
            <button
              class="btn-proposal-apply"
              :disabled="decidingProposalId === p.id"
              @click="pack.applyProposal(reg.name, p.id)"
            >
              批准并改包
            </button>
            <button
              class="btn-proposal-reject"
              :disabled="decidingProposalId === p.id"
              @click="pack.rejectProposal(reg.name, p.id)"
            >
              驳回
            </button>
          </div>
        </div>
      </div>

      <InspectionRunFlow
        v-if="currentRun && currentRun.packageName === reg.name"
        :run="currentRun"
      />

      <div
        v-if="currentRun && currentRun.packageName === reg.name && currentRun.status !== 'running'"
        class="pack-followup"
      >
        <div
          v-for="item in pendingAuthorizationItems(currentRun)"
          :key="`auth-${item.itemId}`"
          class="pack-followup-row"
        >
          <span>{{ item.itemId }} {{ item.name }} · 待授权</span>
          <button @click="pack.resumePending(currentRun.id, [item.itemId])">定点补巡</button>
        </div>
        <div
          v-for="item in abnormalItems(currentRun)"
          :key="`bad-${item.itemId}`"
          class="pack-followup-row"
        >
          <span>{{ item.itemId }} {{ item.name }} · 异常</span>
          <input
            v-model="falseAlarmReason[item.itemId]"
            placeholder="误报原因"
          />
          <button @click="onFalseAlarm(reg.name, currentRun.id, item.itemId)">标为误报</button>
        </div>
      </div>

      <div v-if="currentRun && currentRun.packageName === reg.name && currentRun.status === 'finished'" class="pack-report-bar">
        <button class="btn-report" @click="pack.openReport(currentRun.id)">查看本轮报告</button>
        <button class="btn-report" @click="pack.exportReport(currentRun.id)">导出报告</button>
        <span v-if="reportError" class="pack-report-error">{{ reportError }}</span>
      </div>
      <div v-if="reportMarkdown && reportRunId && (currentRun?.packageName === reg.name || compareLeft[reg.name] === reportRunId)" class="pack-report">
        <div class="pack-report-head">
          <span>巡检报告</span>
          <button class="btn-report-close" @click="pack.closeReport()">收起</button>
        </div>
        <div class="pack-report-md" v-html="renderMarkdown(reportMarkdown)"></div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.pack-home {
  border: 1px solid var(--border-color, #d9d9d9);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 16px;
}
.pack-home-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}
.pack-head-actions {
  display: flex;
  gap: 8px;
}
.pack-home-title {
  font-size: 16px;
  margin: 0;
}
.pack-banner {
  border-radius: 6px;
  padding: 8px 10px;
  margin-top: 10px;
  font-size: 13px;
}
.pack-banner-error {
  background: rgba(255, 77, 79, 0.08);
  border: 1px solid rgba(255, 77, 79, 0.4);
}
.pack-banner-gate {
  background: rgba(250, 173, 20, 0.1);
  border: 1px solid rgba(250, 173, 20, 0.5);
}
.issue-list {
  margin: 6px 0 0;
  padding-left: 18px;
}
.pack-empty {
  margin-top: 10px;
  opacity: 0.75;
  font-size: 13px;
}
.pack-system {
  margin-top: 12px;
  border-top: 1px dashed var(--border-color, #d9d9d9);
  padding-top: 12px;
}
.pack-system-main {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.pack-system-name {
  font-weight: 600;
  margin-right: 8px;
}
.pack-disabled-tag {
  font-size: 12px;
  margin-right: 8px;
  color: #8c8c8c;
}
.pack-system-meta {
  font-size: 12px;
  opacity: 0.7;
}
.pack-system-actions,
.pack-history-row,
.pack-followup-row,
.gate-actions,
.pack-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.plan-select {
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.pack-channel,
.pack-alerts,
.pack-history {
  margin-top: 12px;
  border: 1px dashed var(--border-color, #d9d9d9);
  border-radius: 8px;
  padding: 10px 12px;
}
.pack-channel {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.pack-channel-hint,
.pack-channel-msg {
  flex-basis: 100%;
  margin: 0;
  font-size: 12px;
  opacity: 0.8;
}
.pack-channel-url input {
  min-width: 240px;
}
.gate-actions {
  margin-top: 8px;
}
button {
  cursor: pointer;
}
.pack-proposals {
  margin-top: 12px;
  border: 1px dashed var(--border-color, #d9d9d9);
  border-radius: 8px;
  padding: 10px 12px;
}
.pack-proposals-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.pack-proposals-title {
  font-size: 13px;
  font-weight: 600;
}
.pack-proposals-error {
  margin-top: 8px;
  font-size: 12px;
  color: #cf1322;
}
.pack-proposals-empty {
  margin-top: 8px;
  font-size: 12px;
  opacity: 0.7;
}
.pack-proposal {
  margin-top: 10px;
  border-top: 1px dashed var(--border-color, #d9d9d9);
  padding-top: 8px;
}
.pack-proposal-main {
  display: flex;
  gap: 8px;
  font-size: 12px;
}
.pack-proposal-source {
  font-weight: 600;
}
.pack-proposal-target,
.pack-proposal-base {
  opacity: 0.75;
}
.pack-proposal-summary {
  margin-top: 4px;
  font-size: 13px;
}
.pack-proposal-actions {
  margin-top: 6px;
  display: flex;
  gap: 8px;
}
.pack-followup {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pack-followup-row {
  font-size: 13px;
}
.pack-report-bar {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 10px;
}
.pack-report-error {
  font-size: 12px;
  color: #cf1322;
}
.pack-report {
  margin-top: 10px;
  border: 1px solid var(--border-color, #d9d9d9);
  border-radius: 8px;
  padding: 10px 12px;
}
.pack-report-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
  font-weight: 600;
}
.pack-report-md {
  margin-top: 8px;
  max-height: 480px;
  overflow: auto;
  font-size: 13px;
  line-height: 1.6;
}
.pack-report-md :deep(h1),
.pack-report-md :deep(h2),
.pack-report-md :deep(h3) {
  font-size: 15px;
  margin: 12px 0 6px;
}
.pack-report-md :deep(table) {
  border-collapse: collapse;
  width: 100%;
  font-size: 12px;
}
.pack-report-md :deep(th),
.pack-report-md :deep(td) {
  border: 1px solid var(--border-color, #d9d9d9);
  padding: 4px 6px;
  text-align: left;
}
.pack-report-md :deep(code) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}
.pack-report-md :deep(pre) {
  overflow: auto;
  padding: 8px;
  background: rgba(0, 0, 0, 0.04);
  border-radius: 6px;
}
</style>
