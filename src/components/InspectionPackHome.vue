<script setup lang="ts">
/**
 * 一键巡检主页区块（SmartPatrol 页头之下）：已注册系统列表、导入巡检包入口、
 * 每系统套餐选择（默认时点推荐并明示）与一键巡检（先过版本门）、
 * 执行中/执行后的流程式进度视图。数据与执行全部经 inspectionPack IPC。
 */
import { onMounted } from 'vue'
import { useInspectionPack } from '../composables/useInspectionPack'
import InspectionRunFlow from './InspectionRunFlow.vue'
import type { InspectionPlanId } from '../../electron/services/inspection-pack/inspection-items'

const pack = useInspectionPack()
const {
  systems,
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
  reportError
} = pack

const SOURCE_LABELS: Record<string, string> = {
  drift: '漂移',
  'false-alarm': '误报',
  solidify: '固化',
  manual: '手动'
}

function proposalTargetText(p: import('../../electron/services/inspection-pack/inspection-pack').PackageChangeProposal): string {
  const t = p.target
  if (!t) return '—'
  if (t.kind === 'item-rule') return `条目规则 ${t.itemId}`
  if (t.kind === 'item') return t.itemId ? `巡检项 ${t.itemId}` : '巡检项'
  if (t.kind === 'baseline') return `基线/档案 ${t.subject}`
  return `脚本 ${t.scriptName}`
}

onMounted(async () => {
  pack.subscribeRunEvents()
  await pack.loadSystems()
  for (const reg of systems.value) {
    void pack.loadPlans(reg.name)
    void pack.loadProposals(reg.name)
  }
})

async function onImport(): Promise<void> {
  await pack.importFromDirectoryPicker()
  for (const reg of systems.value) {
    void pack.loadPlans(reg.name)
    void pack.loadProposals(reg.name)
  }
}
</script>

<template>
  <section class="pack-home">
    <div class="pack-home-head">
      <h2 class="pack-home-title">一键巡检</h2>
      <button class="btn-import" :disabled="importing" @click="onImport">
        {{ importing ? '导入中…' : '导入巡检包' }}
      </button>
    </div>

    <div v-if="importError" class="pack-banner pack-banner-error">
      <div>导入失败：{{ importError }}</div>
      <ul v-if="importIssues.length" class="issue-list">
        <li v-for="(issue, i) in importIssues" :key="i">{{ issue.path }}：{{ issue.message }}</li>
      </ul>
    </div>
    <div v-if="listError" class="pack-banner pack-banner-error">{{ listError }}</div>

    <div v-if="systems.length === 0" class="pack-empty">
      尚未导入任何巡检包。点右上角「导入巡检包」选择包目录（如金证做市商系统巡检包）即可开始。
    </div>

    <div v-for="reg in systems" :key="reg.name" class="pack-system">
      <div class="pack-system-main">
        <div class="pack-system-info">
          <span class="pack-system-name">{{ reg.name }}</span>
          <span class="pack-system-meta">
            版本 {{ reg.registeredVersion }} ·
            {{ reg.source.kind === 'svn' ? 'SVN' : '文件夹' }}导入
          </span>
        </div>
        <div class="pack-system-actions">
          <label class="plan-select">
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
            class="btn-start-pack"
            :disabled="startingBySystem[reg.name] || currentRun?.status === 'running'"
            @click="pack.startInspection(reg.name)"
          >
            一键巡检
          </button>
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

      <div class="pack-proposals">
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

      <div v-if="currentRun && currentRun.packageName === reg.name && currentRun.status === 'finished'" class="pack-report-bar">
        <button class="btn-report" @click="pack.openReport(currentRun.id)">查看本轮报告</button>
        <span v-if="reportError" class="pack-report-error">报告打开失败：{{ reportError }}</span>
      </div>
      <div v-if="reportMarkdown && currentRun && currentRun.packageName === reg.name" class="pack-report">
        <div class="pack-report-head">
          <span>巡检报告（Markdown 原文）</span>
          <button class="btn-report-close" @click="pack.closeReport()">收起</button>
        </div>
        <pre class="pack-report-body">{{ reportMarkdown }}</pre>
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
.pack-system-meta {
  font-size: 12px;
  opacity: 0.7;
}
.pack-system-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.plan-select {
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.gate-actions {
  margin-top: 8px;
  display: flex;
  gap: 8px;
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
.pack-report-body {
  margin: 8px 0 0;
  max-height: 480px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.6;
}
</style>
