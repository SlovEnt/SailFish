<script setup lang="ts">
/**
 * 系统部署摸排：勾选已配置主机，只读采集，查看台账、拓扑和评估报告。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useMarkdown } from '../composables/useMarkdown'
import type {
  AssessmentKind,
  DiscoveryProgress,
  DiscoveryRun,
  DiscoveryRunSummary,
  HostFacts
} from '../../electron/services/discovery-pack/discovery-types'

const { renderMarkdown, renderMermaidBlocks } = useMarkdown()

const sessions = ref<Array<{ id: string; name: string; host: string }>>([])
const selectedIds = ref<string[]>([])
const running = ref(false)
const progress = ref<DiscoveryProgress | null>(null)
const errorText = ref('')
const runs = ref<DiscoveryRunSummary[]>([])
const current = ref<DiscoveryRun | null>(null)
const tab = ref<'ledger' | 'topology' | 'report'>('ledger')
const reportKind = ref<AssessmentKind>('upgrade')
const reportMarkdown = ref('')
const reportError = ref('')
const rootEl = ref<HTMLElement | null>(null)
let stopProgress: (() => void) | undefined

const KIND_OPTIONS: Array<{ id: AssessmentKind; label: string }> = [
  { id: 'upgrade', label: '升级' },
  { id: 'scale', label: '扩容' },
  { id: 'migrate', label: '迁移' }
]

const ledger = computed(() => current.value?.ledger)
const reportHtml = computed(() => (reportMarkdown.value ? renderMarkdown(reportMarkdown.value) : ''))
const topologyHtml = computed(() => {
  const src = ledger.value?.topologyMermaid
  if (!src) return ''
  return renderMarkdown(`\`\`\`mermaid\n${src}\n\`\`\``)
})

function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '未采到'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = n
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const digits = index === 0 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[index]}`
}

function memoryText(host: HostFacts): string {
  if (host.memoryTotalBytes === undefined) return '未采到'
  const used = host.memoryUsedPercent === undefined ? '' : `，已用 ${host.memoryUsedPercent}%`
  return `${formatBytes(host.memoryTotalBytes)}${used}`
}

function diskText(host: HostFacts): string {
  if (host.disks.length === 0) return '未采到'
  const top = [...host.disks].sort((a, b) => b.usePercent - a.usePercent)[0]
  return `${top.mount} ${top.usePercent}%`
}

function statusText(status: string): string {
  if (status === 'ok') return '已采到'
  if (status === 'degraded') return '降级'
  if (status === 'blocked') return '守卫拦截'
  if (status === 'skipped') return '未下发'
  if (status === 'running') return '进行中'
  if (status === 'done') return '完成'
  if (status === 'failed') return '失败'
  return status
}

async function paintCharts(): Promise<void> {
  await nextTick()
  await renderMermaidBlocks(rootEl.value)
}

watch([tab, reportHtml, topologyHtml], () => {
  void paintCharts()
})

async function refreshRuns(): Promise<void> {
  const listed = await window.electronAPI.discoveryPack.list()
  if (listed.success) runs.value = listed.data
}

onMounted(async () => {
  stopProgress = window.electronAPI.discoveryPack.onProgress(event => {
    progress.value = event
  })
  const loaded = await window.electronAPI.config.getSshSessions()
  sessions.value = loaded.map(item => ({ id: item.id, name: item.name, host: item.host }))
  selectedIds.value = sessions.value.map(item => item.id)
  await refreshRuns()
})

onUnmounted(() => {
  stopProgress?.()
})

async function start(): Promise<void> {
  errorText.value = ''
  reportMarkdown.value = ''
  const hosts = sessions.value
    .filter(item => selectedIds.value.includes(item.id))
    .map(item => ({ host: item.host, label: item.name }))
  if (hosts.length === 0) {
    errorText.value = '先勾选要摸排的主机。'
    return
  }
  running.value = true
  progress.value = null
  try {
    const result = await window.electronAPI.discoveryPack.start({ hosts })
    if (!result.success) {
      errorText.value = result.error
      return
    }
    current.value = result.data
    tab.value = 'ledger'
    await refreshRuns()
    await paintCharts()
  } finally {
    running.value = false
  }
}

async function openRun(id: string): Promise<void> {
  errorText.value = ''
  reportMarkdown.value = ''
  const result = await window.electronAPI.discoveryPack.get(id)
  if (!result.success) {
    errorText.value = result.error
    return
  }
  current.value = result.data
  await paintCharts()
}

async function loadReport(): Promise<void> {
  if (!current.value) return
  reportError.value = ''
  const result = await window.electronAPI.discoveryPack.report(current.value.id, reportKind.value)
  if (!result.success) {
    reportError.value = result.error
    reportMarkdown.value = ''
    return
  }
  reportMarkdown.value = result.data.markdown
  tab.value = 'report'
  await paintCharts()
}

async function exportReport(format: 'md' | 'docx'): Promise<void> {
  if (!current.value) return
  reportError.value = ''
  const result = await window.electronAPI.discoveryPack.exportReport({
    runId: current.value.id,
    kind: reportKind.value,
    format
  })
  if (!result.success) {
    reportError.value = result.error
    return
  }
  if (!result.data.canceled && result.data.filePath) {
    reportError.value = ''
  }
}
</script>

<template>
  <section ref="rootEl" class="discovery-home">
    <div class="discovery-head">
      <h2 class="discovery-title">系统部署摸排</h2>
      <button class="btn-primary" :disabled="running || sessions.length === 0" @click="start">
        {{ running ? '摸排中…' : '开始摸排' }}
      </button>
    </div>
    <p class="discovery-hint">
      只在已经连上的 SSH 会话上执行只读命令。写操作会被守卫拦住。交互或权限不足的条目记为缺采，不中断整轮。
    </p>

    <div v-if="sessions.length === 0" class="discovery-empty">还没有 SSH 主机。先添加主机并连上，再回来摸排。</div>
    <div v-else class="discovery-hosts">
      <label v-for="session in sessions" :key="session.id" class="discovery-host">
        <input v-model="selectedIds" type="checkbox" :value="session.id" :disabled="running" />
        <span>{{ session.name }}</span>
        <span class="discovery-host-addr">{{ session.host }}</span>
      </label>
    </div>

    <p v-if="progress" class="discovery-progress">
      {{ progress.message }}（{{ progress.completed }}/{{ progress.total }}）
    </p>
    <p v-if="errorText" class="discovery-error">{{ errorText }}</p>

    <div v-if="runs.length > 0" class="discovery-history">
      <span class="discovery-label">历史轮次</span>
      <button
        v-for="run in runs.slice(0, 8)"
        :key="run.id"
        class="btn-ghost"
        :class="{ active: current?.id === run.id }"
        @click="openRun(run.id)"
      >
        {{ new Date(run.startedAt).toLocaleString() }} · {{ run.hosts.join('、') || '无主机' }} · {{ statusText(run.status) }}
      </button>
    </div>

    <div v-if="current?.ledger" class="discovery-result">
      <div class="discovery-tabs">
        <button class="btn-ghost" :class="{ active: tab === 'ledger' }" @click="tab = 'ledger'">资产台账</button>
        <button class="btn-ghost" :class="{ active: tab === 'topology' }" @click="tab = 'topology'">拓扑图</button>
        <button class="btn-ghost" :class="{ active: tab === 'report' }" @click="tab = 'report'">评估报告</button>
      </div>

      <div v-if="tab === 'ledger'" class="discovery-panel">
        <h3>主机</h3>
        <table>
          <thead>
            <tr>
              <th>主机</th>
              <th>操作系统</th>
              <th>CPU</th>
              <th>内存</th>
              <th>磁盘峰值</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="host in ledger?.hosts ?? []" :key="host.host">
              <td>{{ host.label ? `${host.label}（${host.host}）` : host.host }}</td>
              <td>{{ host.osPretty || host.osName || '未采到' }}</td>
              <td>{{ host.cpuCores !== undefined ? `${host.cpuCores} 核` : '未采到' }} {{ host.cpuModel || '' }}</td>
              <td>{{ memoryText(host) }}</td>
              <td>{{ diskText(host) }}</td>
            </tr>
          </tbody>
        </table>

        <h3>服务与端口</h3>
        <table>
          <thead>
            <tr>
              <th>主机</th>
              <th>名称</th>
              <th>端口</th>
              <th>版本</th>
              <th>证据</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(service, index) in (ledger?.services ?? []).filter(item => item.kind !== 'systemd').slice(0, 80)" :key="`${service.host}-${service.name}-${index}`">
              <td>{{ service.host }}</td>
              <td>{{ service.name }}</td>
              <td>{{ service.port ?? '—' }}</td>
              <td>{{ service.version || '未采到' }}</td>
              <td>{{ service.evidence }}</td>
            </tr>
          </tbody>
        </table>

        <h3>调用关系</h3>
        <p v-if="(ledger?.relations.length ?? 0) === 0" class="discovery-empty">这次没有看到已建立连接或配置上游。</p>
        <table v-else>
          <thead>
            <tr>
              <th>来源</th>
              <th>去向</th>
              <th>端口</th>
              <th>依据</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(relation, index) in ledger?.relations ?? []" :key="`${relation.fromHost}-${relation.toLabel}-${index}`">
              <td>{{ relation.fromHost }}</td>
              <td>{{ relation.toHost ? relation.toLabel : `${relation.toLabel}（外部）` }}</td>
              <td>{{ relation.port }}</td>
              <td>{{ relation.evidence === 'config' ? '配置' : '已建立连接' }}</td>
            </tr>
          </tbody>
        </table>

        <h3>风险点</h3>
        <ul v-if="(ledger?.risks.length ?? 0) > 0">
          <li v-for="(risk, index) in ledger?.risks ?? []" :key="`${risk.host}-${risk.code}-${index}`">{{ risk.host }}：{{ risk.text }}</li>
        </ul>
        <p v-else class="discovery-empty">这次采到的数据没有触发已约定的阈值。</p>

        <h3>缺采项</h3>
        <table v-if="(ledger?.gaps.length ?? 0) > 0">
          <thead>
            <tr>
              <th>主机</th>
              <th>项目</th>
              <th>原因</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(gap, index) in ledger?.gaps ?? []" :key="`${gap.host}-${gap.probeId}-${index}`">
              <td>{{ gap.host }}</td>
              <td>{{ gap.required ? gap.title : `${gap.title}（可选）` }}</td>
              <td>{{ gap.reason }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="discovery-empty">没有缺采项。</p>
      </div>

      <div v-else-if="tab === 'topology'" class="discovery-panel">
        <p v-if="ledger?.topologyNote">{{ ledger.topologyNote }}</p>
        <div class="discovery-mermaid" v-html="topologyHtml"></div>
        <pre class="discovery-source">{{ ledger?.topologyMermaid }}</pre>
      </div>

      <div v-else class="discovery-panel">
        <div class="discovery-report-bar">
          <label v-for="option in KIND_OPTIONS" :key="option.id" class="discovery-host">
            <input v-model="reportKind" type="radio" name="discovery-kind" :value="option.id" />
            {{ option.label }}
          </label>
          <button class="btn-primary" @click="loadReport">生成报告</button>
          <button class="btn-ghost" @click="exportReport('md')">导出 Markdown</button>
          <button class="btn-ghost" @click="exportReport('docx')">导出 Word</button>
        </div>
        <p class="discovery-hint">Word 导出使用 OfficeCLI。本机没有该程序时会提示，Markdown 仍可导出。报告只写这次采到的数字。</p>
        <p v-if="reportError" class="discovery-error">{{ reportError }}</p>
        <div v-if="reportMarkdown" class="discovery-report" v-html="reportHtml"></div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.discovery-home {
  border: 1px solid var(--border-color);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 16px;
  color: var(--text-primary);
}
.discovery-head,
.discovery-tabs,
.discovery-report-bar,
.discovery-history {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.discovery-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.discovery-hint,
.discovery-empty,
.discovery-progress {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--text-secondary);
}
.discovery-error {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--color-error);
}
.discovery-hosts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-top: 10px;
}
.discovery-host {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.discovery-host-addr,
.discovery-label {
  color: var(--text-secondary);
  font-size: 12px;
}
.discovery-history,
.discovery-tabs,
.discovery-result {
  margin-top: 12px;
}
.discovery-panel h3 {
  margin: 14px 0 8px;
  font-size: 13px;
  font-weight: 600;
}
.btn-primary,
.btn-ghost {
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 13px;
  cursor: pointer;
}
.btn-primary {
  background: var(--accent-primary);
  color: var(--accent-contrast);
  border: 1px solid transparent;
}
.btn-ghost {
  background: var(--bg-surface);
  color: var(--text-primary);
  border: 1px solid var(--border-color);
}
.btn-ghost.active {
  border-color: var(--accent-primary);
  font-weight: 600;
}
button:disabled {
  opacity: 0.6;
  cursor: default;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
th,
td {
  border: 1px solid var(--border-color);
  padding: 4px 6px;
  text-align: left;
  vertical-align: top;
}
th {
  background: var(--bg-surface);
  font-weight: 600;
}
.discovery-mermaid,
.discovery-report {
  margin-top: 10px;
  overflow: auto;
}
.discovery-source {
  margin-top: 10px;
  max-height: 220px;
  overflow: auto;
  padding: 8px;
  border-radius: 6px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 12px;
}
ul {
  margin: 0;
  padding-left: 18px;
  font-size: 13px;
}
</style>
