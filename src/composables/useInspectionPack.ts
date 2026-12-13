/**
 * 一键巡检（巡检包）主页状态：系统列表（注册表）、导入、版本门、套餐与发起、
 * 执行事件流订阅。数据全部经 window.electronAPI.inspectionPack（主进程服务层），
 * 本 composable 只做界面状态与门控决策，不复制包/引擎逻辑。
 */
import { computed, onUnmounted, ref } from 'vue'
import type {
  PackageChangeProposal,
  PackageRegistration,
  ValidationIssue
} from '../../electron/services/inspection-pack/inspection-pack'
import type { VersionSyncResult } from '../../electron/services/inspection-pack/inspection-pack.service'
import type { InspectionPlanId } from '../../electron/services/inspection-pack/inspection-items'
import type {
  InspectionRun,
  InspectionRunEvent
} from '../../electron/services/inspection-pack/inspection-engine'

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

  async function openReport(runId: string): Promise<void> {
    reportError.value = null
    const res = await api().getRunReport(runId)
    if (res.success) reportMarkdown.value = res.data.markdown
    else reportError.value = res.error
  }

  function closeReport(): void {
    reportMarkdown.value = null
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
      }
    })
  }

  onUnmounted(() => {
    offRunEvent?.()
    offRunEvent = null
  })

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
    reportError,
    openReport,
    closeReport,
    loadSystems,
    importFromDirectoryPicker,
    loadPlans,
    selectPlan,
    startInspection,
    cancelGate,
    subscribeRunEvents
  }
}
