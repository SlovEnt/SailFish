/**
 * 一键巡检（巡检包）主页状态：系统列表（注册表）、导入、版本门、套餐与发起、
 * 执行事件流订阅。数据全部经 window.electronAPI.inspectionPack（主进程服务层），
 * 本 composable 只做界面状态与门控决策，不复制包/引擎逻辑。
 */
import { computed, getCurrentInstance, onUnmounted, ref } from 'vue'
import type {
  PackageChangeProposal,
  PackageRegistration,
  ValidationIssue
} from '../../electron/services/inspection-pack/inspection-pack'
import type { VersionSyncResult } from '../../electron/services/inspection-pack/inspection-pack.service'
import type { InspectionPlanId } from '../../electron/services/inspection-pack/inspection-items'
import type {
  InspectionItemRun,
  InspectionRun,
  InspectionRunEvent
} from '../../electron/services/inspection-pack/inspection-engine'
import type { InspectionAlertChannelConfig } from '../../electron/services/inspection-pack/inspection-alert-transport'
import {
  compareRunResults,
  type RunComparison,
  type StoredRunResult
} from '../../electron/services/inspection-pack/inspection-report'

type PackApi = Window['electronAPI']['inspectionPack']
const api = (): PackApi => window.electronAPI.inspectionPack

/** 版本门决策（纯函数，单测覆盖）：发起前先过 checkVersionSync。 */
export type VersionGateDecision =
  | { action: 'start' }
  | { action: 'confirm'; kind: 'behind' | 'unconfirmed' | 'ahead'; message: string }

export function decideVersionGate(sync: VersionSyncResult): VersionGateDecision {
  if (sync.status === 'up-to-date') return { action: 'start' }
  if (sync.status === 'behind')
    return {
      action: 'confirm',
      kind: 'behind',
      message: `运行副本版本落后（本地 ${sync.localVersion ?? '—'}，源 ${sync.sourceVersion ?? '—'}），建议先同步后再巡检。仍要继续也可以，但本轮用的是旧版口径。`
    }
  if (sync.status === 'ahead')
    return {
      action: 'confirm',
      kind: 'ahead',
      message: `运行副本比源还新（本地 ${sync.localVersion ?? '—'}，源 ${sync.sourceVersion ?? '—'}），副本可能被改过或源未入库，请核对后再继续。`
    }
  if (sync.status === 'source-unreachable')
    return {
      action: 'confirm',
      kind: 'unconfirmed',
      message: `未能确认最新：${sync.detail}。可以继续巡检，本轮报告将标注「未能确认最新」。`
    }
  return {
    action: 'confirm',
    kind: 'unconfirmed',
    message: `本地副本缺失或不可用：${sync.detail}。`
  }
}

export function pendingAuthorizationItems(run: { items: InspectionItemRun[] }): InspectionItemRun[] {
  return run.items.filter(item => item.status === 'not-inspected' && item.reason === 'pending-authorization')
}

export function abnormalItems(run: { items: InspectionItemRun[] }): InspectionItemRun[] {
  return run.items.filter(item => item.status === 'abnormal')
}

/** 两轮差异的给人看的短句。没有可比上一轮时说清楚。 */
export function comparisonSummary(comparison: RunComparison): string[] {
  if (!comparison.hasPrevious) return ['没有上一轮可比，本轮异常都按新发记。']
  const lines: string[] = []
  const push = (label: string, items: { itemId: string; name: string }[]) => {
    if (items.length === 0) return
    lines.push(`${label}：${items.map(item => `${item.itemId} ${item.name}`).join('、')}`)
  }
  push('新发异常', comparison.newAbnormal)
  push('持续异常', comparison.persistent)
  push('加重（黄→红）', comparison.aggravated)
  push('减轻（红→黄）', comparison.relieved)
  push('已恢复', comparison.recovered)
  if (lines.length === 0) lines.push('两轮相比没有异常变化。')
  return lines
}

export interface PlanOption {
  id: InspectionPlanId
  label: string
  itemCount: number
}

export function useInspectionPack() {
  const registrations = ref<PackageRegistration[]>([])
  const listError = ref<string | null>(null)
  const importing = ref(false)
  const importIssues = ref<ValidationIssue[]>([])
  const importError = ref<string | null>(null)

  const systems = computed(() => registrations.value.filter(r => r.enabled))

  // 每系统界面状态：套餐选项、当前套餐、版本门待确认、正在发起的轮次。
  const plansBySystem = ref<Record<string, PlanOption[]>>({})
  const planBySystem = ref<Record<string, InspectionPlanId>>({})
  const recommendedBySystem = ref<Record<string, InspectionPlanId>>({})
  const gateBySystem = ref<
    Record<
      string,
      { sync: VersionSyncResult; decision: VersionGateDecision & { action: 'confirm' } }
    >
  >({})
  const startingBySystem = ref<Record<string, boolean>>({})

  const currentRun = ref<InspectionRun | null>(null)

  // 变更建议（最小闭环确认流）：按包列 pending 建议，批准/驳回后刷新列表
  // 与注册版本。口径：只出建议、确认后才改包（服务层落地），界面只呈现与决定。
  const proposalsBySystem = ref<Record<string, PackageChangeProposal[]>>({})
  const proposalError = ref<string | null>(null)
  const decidingProposalId = ref<string | null>(null)

  async function loadProposals(name: string): Promise<void> {
    const res = await api().listProposals(name, 'pending')
    if (res.success)
      proposalsBySystem.value = { ...proposalsBySystem.value, [name]: res.data }
    else proposalError.value = res.error
  }

  async function applyProposal(name: string, proposalId: string): Promise<void> {
    proposalError.value = null
    decidingProposalId.value = proposalId
    try {
      const res = await api().applyProposal({
        packageName: name,
        proposalId,
        confirmedBy: '桌面端确认'
      })
      if (res.success) {
        await loadProposals(name)
        await loadSystems()
      } else proposalError.value = res.error
    } finally {
      decidingProposalId.value = null
    }
  }

  async function rejectProposal(name: string, proposalId: string): Promise<void> {
    proposalError.value = null
    decidingProposalId.value = proposalId
    try {
      const res = await api().rejectProposal({
        packageName: name,
        proposalId,
        decidedBy: '桌面端确认'
      })
      if (res.success) await loadProposals(name)
      else proposalError.value = res.error
    } finally {
      decidingProposalId.value = null
    }
  }

  // 报告查看（最小挂点）：从一轮记录打开落盘的 Markdown 报告全文。
  const reportMarkdown = ref<string | null>(null)
  const reportError = ref<string | null>(null)
  const reportRunId = ref<string | null>(null)
  const historyBySystem = ref<Record<string, StoredRunResult[]>>({})
  const historyError = ref<string | null>(null)
  const compareLeft = ref<Record<string, string>>({})
  const compareRight = ref<Record<string, string>>({})
  const comparisonBySystem = ref<Record<string, string[]>>({})
  const actionError = ref<string | null>(null)
  const pendingAlerts = ref<{
    count: number
    yellowCount: number
    lines: string[]
  }>({ count: 0, yellowCount: 0, lines: [] })
  const alertChannel = ref<InspectionAlertChannelConfig>({
    mode: 'local',
    imPlatform: '',
    webhookUrl: '',
    webhookFormat: 'generic',
    pushplusToken: ''
  })
  const alertChannelMessage = ref<string | null>(null)

  async function openReport(runId: string): Promise<void> {
    reportError.value = null
    const res = await api().getRunReport(runId)
    if (res.success) {
      reportMarkdown.value = res.data.markdown
      reportRunId.value = runId
    } else reportError.value = res.error
  }

  async function exportReport(runId: string): Promise<void> {
    reportError.value = null
    const res = await api().exportReportFile(runId)
    if (!res.success) reportError.value = res.error
    else if (!res.data.canceled) actionError.value = null
  }

  async function loadHistory(name: string): Promise<void> {
    historyError.value = null
    const res = await api().listRunResults(name)
    if (!res.success) {
      historyError.value = res.error
      return
    }
    historyBySystem.value = { ...historyBySystem.value, [name]: res.data }
    const ids = res.data.map(item => item.runId)
    if (!compareLeft.value[name] && ids[0]) compareLeft.value = { ...compareLeft.value, [name]: ids[0] }
    if (!compareRight.value[name] && ids[1]) compareRight.value = { ...compareRight.value, [name]: ids[1] }
  }

  async function compareHistory(name: string): Promise<void> {
    historyError.value = null
    const leftId = compareLeft.value[name]
    const rightId = compareRight.value[name]
    if (!leftId || !rightId) {
      historyError.value = '先各选一轮再对比。'
      return
    }
    if (leftId === rightId) {
      historyError.value = '请选两轮不同的结果。'
      return
    }
    const [leftRes, rightRes] = await Promise.all([
      api().getRunResult(name, leftId),
      api().getRunResult(name, rightId)
    ])
    if (!leftRes.success || !rightRes.success || !leftRes.data || !rightRes.data) {
      historyError.value = '有一轮结果读不出来，刷新历史后再对比。'
      return
    }
    const newer = leftRes.data.finishedAt >= rightRes.data.finishedAt ? leftRes.data : rightRes.data
    const older = newer === leftRes.data ? rightRes.data : leftRes.data
    comparisonBySystem.value = {
      ...comparisonBySystem.value,
      [name]: comparisonSummary(compareRunResults(newer, older))
    }
  }

  async function resumePending(runId: string, itemIds: string[]): Promise<void> {
    actionError.value = null
    if (itemIds.length === 0) return
    const res = await api().resumeRun(runId, itemIds)
    if (!res.success) actionError.value = res.error
    else currentRun.value = res.data.run
  }

  async function markItemFalseAlarm(
    name: string,
    runId: string,
    itemId: string,
    reason: string
  ): Promise<void> {
    actionError.value = null
    const res = await api().markFalseAlarm({
      packageName: name,
      runId,
      itemId,
      markedBy: '桌面端确认',
      reason
    })
    if (!res.success) actionError.value = res.error
    else await loadProposals(name)
  }

  async function setPackageEnabled(name: string, enabled: boolean): Promise<void> {
    actionError.value = null
    const res = await api().setRegistrationEnabled(name, enabled)
    if (!res.success) actionError.value = res.error
    else await loadSystems()
  }

  async function unregisterPackage(name: string): Promise<void> {
    actionError.value = null
    const res = await api().unregister(name)
    if (!res.success) actionError.value = res.error
    else await loadSystems()
  }

  async function exportPackageDir(name: string): Promise<void> {
    actionError.value = null
    const picked = await window.electronAPI.xshell.selectDirectory()
    if (picked.canceled || !picked.dirPath) return
    const res = await api().exportPackage(name, picked.dirPath, { format: 'directory' })
    if (!res.success) actionError.value = res.error
  }

  async function loadPendingAlerts(): Promise<void> {
    const res = await api().listPendingAlerts()
    if (!res.success) {
      actionError.value = res.error
      return
    }
    const lines = [
      ...res.data.queue.map(item => `${item.alert.title}（${item.lastError || '待发'}）`),
      ...res.data.yellowBatch.alerts.map(item => `${item.title}（黄项攒批）`)
    ]
    pendingAlerts.value = {
      count: res.data.count,
      yellowCount: res.data.yellowBatch.count,
      lines
    }
  }

  async function retryAlerts(): Promise<void> {
    actionError.value = null
    const res = await api().retryPendingAlerts()
    if (!res.success) actionError.value = res.error
    await loadPendingAlerts()
  }

  async function loadAlertChannel(): Promise<void> {
    const res = await api().getAlertChannel()
    if (res.success) alertChannel.value = { ...res.data }
    else alertChannelMessage.value = res.error
  }

  function updateAlertChannel(patch: Partial<InspectionAlertChannelConfig>): void {
    alertChannel.value = { ...alertChannel.value, ...patch }
  }

  async function saveAlertChannel(): Promise<void> {
    alertChannelMessage.value = null
    const res = await api().setAlertChannel(alertChannel.value)
    if (res.success) {
      alertChannel.value = { ...res.data }
      alertChannelMessage.value = '告警通道已保存'
    } else alertChannelMessage.value = res.error
  }

  async function testAlertChannel(): Promise<void> {
    alertChannelMessage.value = null
    const saved = await api().setAlertChannel(alertChannel.value)
    if (!saved.success) {
      alertChannelMessage.value = saved.error
      return
    }
    alertChannel.value = { ...saved.data }
    const res = await api().testAlertChannel()
    if (!res.success) alertChannelMessage.value = res.error
    else alertChannelMessage.value = res.data.detail
    await loadPendingAlerts()
  }

  function closeReport(): void {
    reportMarkdown.value = null
    reportRunId.value = null
    reportError.value = null
  }

  let offRunEvent: (() => void) | null = null

  async function loadSystems(): Promise<void> {
    listError.value = null
    const res = await api().listRegistrations()
    if (res.success) registrations.value = res.data
    else listError.value = res.error
  }

  /** 页头「导入巡检包」：选目录 → importPackage → 成功后列表即时刷新。 */
  async function importFromDirectoryPicker(): Promise<void> {
    importIssues.value = []
    importError.value = null
    const picked = await window.electronAPI.xshell.selectDirectory()
    if (picked.canceled || !picked.dirPath) return
    importing.value = true
    try {
      const res = await api().importPackage(picked.dirPath)
      if (res.success) {
        await loadSystems()
      } else {
        importError.value = res.error
        importIssues.value = res.issues ?? []
      }
    } finally {
      importing.value = false
    }
  }

  /** 选中系统时拉套餐与条数（默认套餐 = 时点推荐，明示）。 */
  async function loadPlans(name: string): Promise<void> {
    const res = await api().listItems(name)
    if (!res.success) return
    plansBySystem.value = { ...plansBySystem.value, [name]: res.data.plans }
    recommendedBySystem.value = { ...recommendedBySystem.value, [name]: res.data.recommendedPlanId }
    if (!planBySystem.value[name])
      planBySystem.value = { ...planBySystem.value, [name]: res.data.recommendedPlanId }
  }

  function selectPlan(name: string, planId: InspectionPlanId): void {
    planBySystem.value = { ...planBySystem.value, [name]: planId }
  }

  /**
   * 一键巡检：先过版本门——up-to-date 直接发起；落后/未能确认最新/比源新
   * 先把门态挂出来让用户明示继续（force=true 为确认后的第二次调用）。
   */
  async function startInspection(name: string, force = false): Promise<void> {
    if (!force) {
      const syncRes = await api().checkVersionSync(name)
      if (syncRes.success) {
        const decision = decideVersionGate(syncRes.data)
        if (decision.action === 'confirm') {
          gateBySystem.value = {
            ...gateBySystem.value,
            [name]: { sync: syncRes.data, decision }
          }
          return
        }
      }
    }
    delete gateBySystem.value[name]
    gateBySystem.value = { ...gateBySystem.value }
    startingBySystem.value = { ...startingBySystem.value, [name]: true }
    try {
      const res = await api().startRun({ name, planId: planBySystem.value[name] })
      if (res.success) currentRun.value = res.data
      else listError.value = res.error
    } finally {
      startingBySystem.value = { ...startingBySystem.value, [name]: false }
    }
  }

  function cancelGate(name: string): void {
    delete gateBySystem.value[name]
    gateBySystem.value = { ...gateBySystem.value }
  }

  function subscribeRunEvents(): void {
    if (offRunEvent) return
    offRunEvent = api().onRunEvent((event: InspectionRunEvent) => {
      if (event.type === 'run-started') {
        currentRun.value = event.run
      } else if (event.type === 'item-updated') {
        const run = currentRun.value
        if (!run || run.id !== event.runId) return
        const idx = run.items.findIndex(i => i.itemId === event.item.itemId)
        if (idx >= 0) run.items.splice(idx, 1, event.item)
        currentRun.value = { ...run, items: [...run.items] }
      } else if (event.type === 'run-finished') {
        if (currentRun.value?.id === event.run.id) currentRun.value = event.run
        void loadHistory(event.run.packageName)
        void loadPendingAlerts()
      }
    })
  }

  if (getCurrentInstance()) {
    onUnmounted(() => {
      offRunEvent?.()
      offRunEvent = null
    })
  }

  return {
    registrations,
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
    loadProposals,
    applyProposal,
    rejectProposal,
    reportMarkdown,
    reportRunId,
    reportError,
    openReport,
    exportReport,
    closeReport,
    historyBySystem,
    historyError,
    compareLeft,
    compareRight,
    comparisonBySystem,
    loadHistory,
    compareHistory,
    resumePending,
    markItemFalseAlarm,
    actionError,
    setPackageEnabled,
    unregisterPackage,
    exportPackageDir,
    pendingAlerts,
    loadPendingAlerts,
    retryAlerts,
    alertChannel,
    alertChannelMessage,
    loadAlertChannel,
    updateAlertChannel,
    saveAlertChannel,
    testAlertChannel,
    loadSystems,
    importFromDirectoryPicker,
    loadPlans,
    selectPlan,
    startInspection,
    cancelGate,
    subscribeRunEvents
  }
}
