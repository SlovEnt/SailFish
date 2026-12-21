/**
 * 巡检执行引擎（主进程服务层）：一轮 = 选系统 + 选套餐后，对选中条目按
 * 设计第八节调度执行——独立并发（并发上限调度）、顺序依赖（依赖分层）、
 * 勾连判定（先并行采集各端、再统一拼合判定）；单项超时熔断、待授权立即
 * 跳过、等人等待超时降级，全程事件流供 UI 订阅。
 *
 * 口径来源（《一键巡检功能最优设计_v20261213_01.md》）：
 * - 并发上限 6：8.1 Linux 路径主机级并发实测口径（保守默认，可配）；
 * - 软超时 20 秒：无进展记异常（本引擎实现为：超软超时才返回的结果即使
 * 判定通过也记异常并标注软超时）；硬超时 90 秒：熔断，该项记未巡·超时跳过；
 * - 等人兜底 120 秒：5.3，等待人工响应超时自动按拒绝降级为未巡·待授权；
 * - 勾连拼合缺结构化口径时降级「采集齐全 + 人工可读汇总」（判定表未收编的
 * 现实形态），该组条目标未巡·待人工拼合，不冒充通过（9.4 漏检 > 误报）。
 *
 * InspectionRun / InspectionItemRun 即整轮的结构化
 * 结果（对应设计 9.1 的 result.jsonl 口径）：run 带包名/包版本/套餐/起止时间/
 * 完整性汇总（应巡 planned / 实巡 passed+abnormal / 未巡清单），item 带状态、
 * 未巡子状态（reason）、逐台载荷 payload、证据摘要 summary、耗时。报告棒直接
 * 消费 getRun() 的快照或订阅事件流落盘，不需要再回引擎取数；待授权项即
 * items 里 reason='pending-authorization' 的集合，用户批准后经 resumeRun
 * 按 itemId 定点补巡、结果并回原轮（授权棒已落地，见 resumeRun）。
 */
import {
  getInspectionPlan,
  recommendPlanId,
  selectPlanItems,
  type InspectionItem,
  type InspectionPlanId
} from './inspection-items'
import type {
  CollectContext,
  CollectResult,
  CollectedPayload,
  InspectionExecutor
} from './inspection-executor'

export interface InspectionEngineOptions {
  /** 独立并发上限（设计 8.1 口径 6）。 */
  concurrency?: number
  /** 软超时（毫秒）：超过才返回的结果记异常。设计口径 20 秒。 */
  softTimeoutMs?: number
  /** 硬超时（毫秒）：熔断上限，超时记未巡·超时跳过。设计口径 90 秒。 */
  hardTimeoutMs?: number
  /** 等人兜底时限（毫秒）：等待人工响应超时自动降级。设计口径 120 秒。 */
  humanWaitTimeoutMs?: number
}

export const INSPECTION_ENGINE_DEFAULTS = {
  concurrency: 6,
  softTimeoutMs: 20_000,
  hardTimeoutMs: 90_000,
  humanWaitTimeoutMs: 120_000
} as const

/** 逐项状态机（设计 9.1 结论口径）：待执行/执行中/通过/异常/未巡。 */
export type InspectionItemStatus = 'pending' | 'running' | 'passed' | 'abnormal' | 'not-inspected'

/**
 * 未巡子状态（reason，仅 status='not-inspected' 时有值）：
 * - pending-authorization：未巡·待授权（包外项/需人决定/等人超时降级）；
 * - guard-blocked：未巡·守卫拦截（授权棒扩展：命令守卫工具层硬拦截——写
 *   操作/脚本哈希不符/未登记脚本等，命中即拒绝不等待，设计 5.2 第一层；
 *   与 pending-authorization 分工：guard-blocked 是规则明文禁止、批准也
 *   不能在本轮放行，须先改包/修脚本；pending-authorization 是包外待授权、
 *   用户批准后可定点补巡）；
 * - timeout：未巡·超时跳过（硬超时熔断）；
 * - dependency-not-inspected：未巡·依赖未巡（前置条目未巡，本项不跑）；
 * - join-manual-review：未巡·待人工拼合（勾连组缺结构化拼合口径，采集已齐）；
 * - executor-error：未巡·执行失败（执行器抛错/脚本失败）；
 * - disabled：未巡·停用项（不进任何套餐）；not-in-plan：未巡·不在本套餐。
 */
export type InspectionNotInspectedReason =
  | 'pending-authorization'
  | 'guard-blocked'
  | 'timeout'
  | 'dependency-not-inspected'
  | 'join-manual-review'
  | 'executor-error'
  | 'disabled'
  | 'not-in-plan'

export interface InspectionItemRun {
  itemId: string
  name: string
  component: string
  tier: string
  execMode: string
  joinGroup?: string
  hosts: string[]
  status: InspectionItemStatus
  reason?: InspectionNotInspectedReason
  /** 状态成因/判定说明（给报告与界面看）。 */
  detail?: string
  /** 证据摘要（执行器 summary 或勾连人工汇总）。 */
  summary?: string
  /** 逐台采集载荷（勾连拼合的输入，也是报告的证据指针）。 */
  payload?: CollectedPayload
  startedAt?: number
  finishedAt?: number
  durationMs?: number
}

export interface InspectionRunSummary {
  /** 包内条目总数。 */
  total: number
  /** 本轮应巡（套餐选中）数。 */
  planned: number
  passed: number
  abnormal: number
  notInspected: number
  pending: number
  running: number
}

export interface InspectionRun {
  id: string
  packageName: string
  packageVersion: string
  planId: InspectionPlanId
  planLabel: string
  /** 套餐是否由时点推荐自动选定（界面明示用）。 */
  planRecommended: boolean
  /** 发起本轮的执行器名（桩/真实，报告须可辨）。 */
  executorName: string
  status: 'running' | 'finished'
  startedAt: number
  finishedAt?: number
  items: InspectionItemRun[]
  summary: InspectionRunSummary
  /**
   * 定点补巡记录（授权棒）：用户批准后只补跑待授权项、结果并回本轮记录，
   * 每次补巡在此留一条（时间 + 补巡条目），原轮 item 的状态/载荷被补巡
   * 结果覆盖，报告消费 getRun() 即见合并后全貌，不另立一轮。
   */
  supplements?: Array<{ at: number; itemIds: string[] }>
}

/** 事件流：UI 订阅后按 item-updated 增量刷新节点，run-finished 收整轮汇总。 */
export type InspectionRunEvent =
  | { type: 'run-started'; run: InspectionRun }
  | { type: 'item-updated'; runId: string; item: InspectionItemRun }
  | { type: 'run-finished'; run: InspectionRun }

/** 定点补巡结果：实际补跑的条目 + 被跳过的条目及原因（跳过必须显形）。 */
export interface ResumeRunResult {
  run: InspectionRun
  resumed: string[]
  skipped: Array<{ itemId: string; reason: string }>
}

export interface StartRunInput {
  packageName: string
  packageVersion: string
  /** 全部解析后的巡检项（服务层经 loadPackageItems 提供）。 */
  items: InspectionItem[]
  /** 未指定时按时点推荐自动选（planRecommended=true）。 */
  planId?: InspectionPlanId
  /** 推荐时点（缺省当前时间，单测可注入）。 */
  at?: Date
}

let runSeq = 0

function summarize(items: InspectionItemRun[]): InspectionRunSummary {
  const s: InspectionRunSummary = {
    total: items.length,
    // 应巡 = 未被套餐排除的条目数（排除项建轮时已标 disabled / not-in-plan）。
    planned: items.filter(i => i.reason !== 'disabled' && i.reason !== 'not-in-plan').length,
    passed: 0,
    abnormal: 0,
    notInspected: 0,
    pending: 0,
    running: 0
  }
  for (const i of items) {
    if (i.status === 'passed') s.passed++
    else if (i.status === 'abnormal') s.abnormal++
    else if (i.status === 'not-inspected') s.notInspected++
    else if (i.status === 'pending') s.pending++
    else if (i.status === 'running') s.running++
  }
  return s
}

/** 简单信号量：并发 collect 调用数不越上限（设计 8.1）。 */
class Semaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []
  constructor(private readonly limit: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++
      return
    }
    await new Promise<void>(resolve => this.waiters.push(resolve))
    this.active++
  }
  release(): void {
    this.active--
    const next = this.waiters.shift()
    if (next) next()
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }
}

type CollectOutcome =
  | {
      kind: 'data'
      payload: CollectedPayload
      verdict?: 'pass' | 'abnormal'
      summary?: string
      detail?: string
      softTimedOut: boolean
      /** 本项实际生效的软超时（执行器申报覆盖时为覆盖值，软超时标注文案用）。 */
      softTimeoutMs: number
    }
  | { kind: 'not-inspected'; reason: InspectionNotInspectedReason; detail: string }

export class InspectionEngine {
  private readonly executor: InspectionExecutor
  private readonly options: Required<InspectionEngineOptions>
  private readonly listeners = new Set<(event: InspectionRunEvent) => void>()
  private readonly runs = new Map<string, InspectionRun>()
  /** 每轮的原始条目清单（定点补巡按 itemId 回查条目定义用）。 */
  private readonly runSources = new Map<string, InspectionItem[]>()

  constructor(executor: InspectionExecutor, options: InspectionEngineOptions = {}) {
    this.executor = executor
    this.options = {
      concurrency: options.concurrency ?? INSPECTION_ENGINE_DEFAULTS.concurrency,
      softTimeoutMs: options.softTimeoutMs ?? INSPECTION_ENGINE_DEFAULTS.softTimeoutMs,
      hardTimeoutMs: options.hardTimeoutMs ?? INSPECTION_ENGINE_DEFAULTS.hardTimeoutMs,
      humanWaitTimeoutMs:
        options.humanWaitTimeoutMs ?? INSPECTION_ENGINE_DEFAULTS.humanWaitTimeoutMs
    }
  }

  onEvent(listener: (event: InspectionRunEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: InspectionRunEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 订阅方异常不许拖垮引擎（UI 订阅坏了也不能停巡检）。
      }
    }
  }

  getRun(runId: string): InspectionRun | undefined {
    return this.runs.get(runId)
  }

  listRuns(): InspectionRun[] {
    return [...this.runs.values()]
  }

  /**
   * 发起一轮：建轮（选中条目 pending、排除条目直接标未巡+原因）后异步调度，
   * 立即返回快照；进度经事件流推送，整轮完成可 await whenFinished。
   */
  startRun(input: StartRunInput): InspectionRun {
    const planRecommended = input.planId === undefined
    const planId = input.planId ?? recommendPlanId(input.at ?? new Date())
    const plan = getInspectionPlan(planId)
    const { selected, excluded } = selectPlanItems(input.items, planId)

    const itemRuns: InspectionItemRun[] = []
    for (const { item, reason } of excluded) {
      itemRuns.push({
        itemId: item.id,
        name: item.name,
        component: item.component,
        tier: item.tier,
        execMode: item.execMode,
        ...(item.joinGroup ? { joinGroup: item.joinGroup } : {}),
        hosts: [...item.hosts],
        status: 'not-inspected',
        reason,
        detail:
          reason === 'disabled' ? '停用项：不进任何套餐，只登记不执行' : `不在${plan.label}范围内`
      })
    }
    for (const item of selected) {
      itemRuns.push({
        itemId: item.id,
        name: item.name,
        component: item.component,
        tier: item.tier,
        execMode: item.execMode,
        ...(item.joinGroup ? { joinGroup: item.joinGroup } : {}),
        hosts: [...item.hosts],
        status: 'pending'
      })
    }
    // 呈现顺序按包内条目原序（解析顺序），不按选中/排除分组打乱。
    const order = new Map(input.items.map((it, idx) => [it.id, idx]))
    itemRuns.sort((a, b) => (order.get(a.itemId) ?? 0) - (order.get(b.itemId) ?? 0))

    const run: InspectionRun = {
      id: `run-${Date.now()}-${++runSeq}`,
      packageName: input.packageName,
      packageVersion: input.packageVersion,
      planId,
      planLabel: plan.label,
      planRecommended,
      executorName: this.executor.name,
      status: 'running',
      startedAt: Date.now(),
      items: itemRuns,
      summary: summarize(itemRuns)
    }
    this.runs.set(run.id, run)
    this.runSources.set(run.id, input.items)
    this.emit({ type: 'run-started', run })
    void this.execute(run, selected)
      .catch(err => {
        // 调度层兜底：整轮异常也不能把 run 悬在 running（未巡显形口径）。
        for (const ir of run.items) {
          if (ir.status === 'pending' || ir.status === 'running') {
            ir.status = 'not-inspected'
            ir.reason = 'executor-error'
            ir.detail = `引擎调度异常：${err instanceof Error ? err.message : String(err)}`
          }
        }
      })
      .finally(() => {
        run.status = 'finished'
        run.finishedAt = Date.now()
        run.summary = summarize(run.items)
        this.emit({ type: 'run-finished', run })
      })
    return run
  }

  /** 等整轮结束（单测与服务层同步等待用）。 */
  async whenFinished(runId: string): Promise<InspectionRun> {
    const run = this.runs.get(runId)
    if (!run) throw new Error(`巡检轮次不存在：${runId}`)
    if (run.status === 'finished') return run
    return new Promise(resolve => {
      const off = this.onEvent(event => {
        if (event.type === 'run-finished' && event.run.id === runId) {
          off()
          resolve(event.run)
        }
      })
    })
  }

  /**
   * 定点补巡（设计 5.3）：用户批准后只补跑指定 itemId 集合中的待授权项
   * （status='not-inspected' 且 reason='pending-authorization'），不重跑整轮；
   * 其余 id 逐条 skipped 并给原因（不在轮内/并非待授权）。补巡结果并回
   * 原 run 记录（item 状态/载荷原地更新、summary 重算、supplements 留痕），
   * 不另立新轮——报告只消费一份 getRun() 即见合并全貌。勾连组条目补巡时
   * 只重采被批准的成员，拼合用原轮已存载荷 + 本次新载荷合并判定，结论
   * 只落被补巡的成员（其余成员原结论不动）。
   */
  async resumeRun(runId: string, itemIds: string[]): Promise<ResumeRunResult> {
    const run = this.runs.get(runId)
    if (!run) throw new Error(`巡检轮次不存在：${runId}`)
    if (run.status === 'running') throw new Error(`巡检轮次仍在执行中，不能补巡：${runId}`)
    const sources = this.runSources.get(runId) ?? []
    const sourceById = new Map(sources.map(it => [it.id, it]))
    const itemRunById = new Map(run.items.map(ir => [ir.itemId, ir]))

    const skipped: ResumeRunResult['skipped'] = []
    const eligible: InspectionItem[] = []
    for (const itemId of [...new Set(itemIds)]) {
      const ir = itemRunById.get(itemId)
      if (!ir) {
        skipped.push({ itemId, reason: '轮次中无此条目' })
        continue
      }
      if (ir.status !== 'not-inspected' || ir.reason !== 'pending-authorization') {
        skipped.push({
          itemId,
          reason: `条目当前状态为 ${ir.status}${ir.reason ? `·${ir.reason}` : ''}，不是待授权项，不补巡`
        })
        continue
      }
      const source = sourceById.get(itemId)
      if (!source) {
        skipped.push({ itemId, reason: '条目定义缺失（原轮清单未保留），不能补巡' })
        continue
      }
      eligible.push(source)
    }
    if (eligible.length === 0) return { run, resumed: [], skipped }

    run.status = 'running'
    for (const item of eligible) {
      const ir = itemRunById.get(item.id)!
      this.setItem(run, ir, {
        status: 'pending',
        reason: undefined,
        detail: undefined,
        summary: undefined
      })
    }

    try {
      // 先补勾连组（其结论可能被单条的依赖引用），再跑单条（依赖走原轮定论）。
      const joinGroups = new Map<string, InspectionItem[]>()
      const singles: InspectionItem[] = []
      for (const item of eligible) {
        if (item.execMode === 'join' && item.joinGroup) {
          const list = joinGroups.get(item.joinGroup) ?? []
          list.push(item)
          joinGroups.set(item.joinGroup, list)
        } else singles.push(item)
      }
      const semaphore = new Semaphore(this.options.concurrency)
      for (const [group, members] of joinGroups) {
        const startedAt = Date.now()
        for (const m of members)
          this.setItem(run, itemRunById.get(m.id)!, { status: 'running', startedAt })
        const outcomes = await Promise.all(
          members.map(m => this.collectOne(run, m, semaphore, sources))
        )
        const finishedAt = Date.now()
        const newPayloads = new Map<string, CollectedPayload>()
        members.forEach((m, idx) => {
          const outcome = outcomes[idx]
          const ir = itemRunById.get(m.id)!
          if (outcome.kind === 'not-inspected') {
            this.setItem(run, ir, {
              status: 'not-inspected',
              reason: outcome.reason,
              detail: outcome.detail,
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          } else {
            newPayloads.set(m.id, outcome.payload)
          }
        })
        const collected = members.filter(m => newPayloads.has(m.id))
        if (collected.length === 0) continue
        // 拼合载荷 = 全组各成员（原轮已存 ∪ 本次新采）；缺任一成员载荷则拼不齐。
        const groupItemRuns = run.items.filter(ir => ir.joinGroup === group)
        const merged = new Map<string, CollectedPayload>()
        for (const ir of groupItemRuns) {
          const payload = newPayloads.get(ir.itemId) ?? ir.payload
          if (payload) merged.set(ir.itemId, payload)
        }
        const groupSources = sources.filter(it => it.joinGroup === group)
        if (groupSources.every(s => merged.has(s.id))) {
          const judged = this.judgeJoinGroup(groupSources, merged)
          for (const m of collected) {
            const ir = itemRunById.get(m.id)!
            if (judged.verdict === 'manual') {
              this.setItem(run, ir, {
                status: 'not-inspected',
                reason: 'join-manual-review',
                detail: judged.detail,
                summary: judged.detail,
                payload: newPayloads.get(m.id),
                finishedAt,
                durationMs: finishedAt - startedAt
              })
            } else {
              this.setItem(run, ir, {
                status: judged.verdict === 'pass' ? 'passed' : 'abnormal',
                detail: `补巡拼合：${judged.detail}`,
                payload: newPayloads.get(m.id),
                finishedAt,
                durationMs: finishedAt - startedAt
              })
            }
          }
        } else {
          for (const m of collected) {
            this.setItem(run, itemRunById.get(m.id)!, {
              status: 'not-inspected',
              reason: 'join-manual-review',
              detail: `勾连组 ${group} 补巡后仍有成员无载荷，拼合未完成，待人工拼合`,
              payload: newPayloads.get(m.id),
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          }
        }
      }
      if (singles.length > 0) {
        const externalDepStatus = new Map(
          run.items.map(ir => [ir.itemId, ir.status] as [string, InspectionItemStatus])
        )
        await this.execute(run, singles, externalDepStatus)
      }
    } finally {
      run.supplements = [
        ...(run.supplements ?? []),
        { at: Date.now(), itemIds: eligible.map(it => it.id) }
      ]
      run.status = 'finished'
      run.finishedAt = Date.now()
      run.summary = summarize(run.items)
      this.emit({ type: 'run-finished', run })
    }
    return { run, resumed: eligible.map(it => it.id), skipped }
  }

  private setItem(
    run: InspectionRun,
    itemRun: InspectionItemRun,
    patch: Partial<InspectionItemRun>
  ): void {
    Object.assign(itemRun, patch)
    run.summary = summarize(run.items)
    this.emit({ type: 'item-updated', runId: run.id, item: { ...itemRun } })
  }

  /**
   * 单条采集（含熔断/降级全机制）：信号量内调执行器 →
   * - authorization-required：立即未巡·待授权；
   * - awaiting-human：以等人时限赛跑，批准后补采一次，超时/拒绝 → 未巡·待授权；
   * - 硬超时：未巡·超时跳过；超软超时才回：结果照用但标注软超时（判定通过也记异常）；
   * - 执行器抛错：未巡·执行失败。
   */
  private async collectOne(
    run: InspectionRun,
    item: InspectionItem,
    semaphore: Semaphore,
    runItems?: InspectionItem[]
  ): Promise<CollectOutcome> {
    const ctx: CollectContext = { runId: run.id, item, runItems }
    // 超时口径：执行器可按条目申报覆盖（整轮型执行器整轮预算以分钟计，
    // 不套单项默认软/硬超时）；未申报沿用引擎默认。
    const overrides = this.executor.collectTimeoutsFor?.(ctx)
    const softTimeoutMs = overrides?.softTimeoutMs ?? this.options.softTimeoutMs
    const hardTimeoutMs = overrides?.hardTimeoutMs ?? this.options.hardTimeoutMs
    // 软超时只计实际采集耗时（信号量排队不算条目自己的账）：每次真正调
    // 执行器时起算，返回时比对；超软超时在 outcome 里标注。
    let softTimedOut = false
    const collectWithTimeout = async (): Promise<CollectResult> => {
      const collectStartedAt = Date.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`__hard_timeout__:${hardTimeoutMs}`)),
          hardTimeoutMs
        )
      })
      try {
        const result = await Promise.race([this.executor.collect(ctx), timeout])
        if (Date.now() - collectStartedAt > softTimeoutMs) softTimedOut = true
        return result
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    try {
      let result = await semaphore.run(collectWithTimeout)
      if (result.kind === 'awaiting-human') {
        const reason = result.reason
        const waitMs = this.options.humanWaitTimeoutMs
        let timer: ReturnType<typeof setTimeout> | undefined
        const verdict = await Promise.race([
          result.response.then(approved => ({ approved, timedOut: false })),
          new Promise<{ approved: boolean; timedOut: boolean }>(resolve => {
            timer = setTimeout(() => resolve({ approved: false, timedOut: true }), waitMs)
          })
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (!verdict.approved) {
          return {
            kind: 'not-inspected',
            reason: 'pending-authorization',
            detail: verdict.timedOut
              ? `等待人工响应超时（${Math.round(waitMs / 1000)} 秒无人响应）自动降级跳过：${reason}`
              : `人工拒绝/未批准，转待授权：${reason}`
          }
        }
        // 人已处理 → 补采一次；再撞等待/授权即按待授权收口，不无限循环。
        result = await semaphore.run(collectWithTimeout)
        if (result.kind === 'awaiting-human' || result.kind === 'authorization-required') {
          return {
            kind: 'not-inspected',
            reason: 'pending-authorization',
            detail: `人工处理后仍需授权：${result.reason}`
          }
        }
      }
      if (result.kind === 'authorization-required') {
        return { kind: 'not-inspected', reason: 'pending-authorization', detail: result.reason }
      }
      if (result.kind === 'guard-blocked') {
        return { kind: 'not-inspected', reason: 'guard-blocked', detail: result.reason }
      }
      return {
        kind: 'data',
        payload: result.payload,
        verdict: result.verdict,
        summary: result.summary,
        detail: result.detail,
        softTimedOut,
        softTimeoutMs
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.startsWith('__hard_timeout__:')) {
        return {
          kind: 'not-inspected',
          reason: 'timeout',
          detail: `单项硬超时熔断（${Math.round(hardTimeoutMs / 1000)} 秒），跳过不拖整轮`
        }
      }
      return { kind: 'not-inspected', reason: 'executor-error', detail: `采集失败：${message}` }
    }
  }

  /** 勾连拼合判定：有结构化口径按口径判；没有 → 人工汇总降级（返回 manual）。 */
  private judgeJoinGroup(
    members: InspectionItem[],
    payloads: Map<string, CollectedPayload>
  ): { verdict: 'pass' | 'abnormal' | 'manual'; detail: string } {
    const rule = members.find(m => m.joinRule)?.joinRule
    const group = members[0]?.joinGroup ?? ''
    if (!rule) {
      const lines: string[] = [
        `勾连组 ${group} 采集齐全（${members.length} 条），但包内拼合口径未结构化（判定表待收编），降级为人工判定。`
      ]
      for (const m of members) {
        const payload = payloads.get(m.id) ?? {}
        const perHost = Object.entries(payload)
          .map(
            ([ip, fields]) =>
              `${ip}: ${Object.entries(fields)
                .map(([k, v]) => `${k}=${v}`)
                .join(', ')}`
          )
          .join('；')
        lines.push(`${m.id} ${m.name} —— ${perHost || '（执行端判定，无主机载荷）'}`)
      }
      return { verdict: 'manual', detail: lines.join('\n') }
    }
    const fail = (detail: string) => ({
      verdict: 'abnormal' as const,
      detail: `勾连组 ${group} 拼合（${rule.kind}）：${detail}`
    })
    if (rule.kind === 'fields-equal') {
      for (const m of members) {
        const values = Object.values(payloads.get(m.id) ?? {}).map(fields => fields[rule.field])
        if (values.some(v => v === undefined))
          return fail(`条目 ${m.id} 缺字段 ${rule.field}，无法拼合`)
        if (new Set(values).size > 1)
          return fail(`条目 ${m.id} 各端 ${rule.field} 不一致：${values.join(' / ')}`)
      }
      return {
        verdict: 'pass',
        detail: `勾连组 ${group} 拼合通过（${rule.kind}:${rule.field} 各端一致）`
      }
    }
    if (rule.kind === 'exactly-one') {
      for (const m of members) {
        const holders = Object.entries(payloads.get(m.id) ?? {})
          .filter(([, fields]) => fields[rule.field] === rule.value)
          .map(([ip]) => ip)
        if (holders.length !== 1)
          return fail(
            `条目 ${m.id} 字段 ${rule.field}=${rule.value} 的持有端为 ${holders.length} 台（${holders.join(',') || '无'}），应恰一台`
          )
        if (rule.expectHost && holders[0] !== rule.expectHost)
          return fail(`条目 ${m.id} 持有端为 ${holders[0]}，应为 ${rule.expectHost}`)
      }
      return {
        verdict: 'pass',
        detail: `勾连组 ${group} 拼合通过（${rule.kind}:${rule.field} 恰一台持有）`
      }
    }
    // per-host-equals
    for (const m of members) {
      const payload = payloads.get(m.id) ?? {}
      for (const [ip, expect] of Object.entries(rule.expect)) {
        const actual = payload[ip]?.[rule.field]
        if (actual !== expect)
          return fail(
            `条目 ${m.id} 主机 ${ip} 字段 ${rule.field}=${actual ?? '（缺）'}，期望 ${expect}`
          )
      }
    }
    return {
      verdict: 'pass',
      detail: `勾连组 ${group} 拼合通过（${rule.kind}:${rule.field} 逐台符合期望）`
    }
  }

  /**
   * 调度：执行单元 = 单条（parallel/depends）或勾连组（join，按组号聚合）。
   * 单元依赖 = 成员 dependsOn 指向的其他单元；依赖单元全部结束后才启动；
   * 依赖里任一条未巡 → 本单元条目全部标未巡·依赖未巡（不空跑采集）；
   * 依赖异常不阻塞（数据仍可采，判定照走）。
   */
  private async execute(
    run: InspectionRun,
    selected: InspectionItem[],
    externalDepStatus?: Map<string, InspectionItemStatus>
  ): Promise<void> {
    const itemRunById = new Map(run.items.map(ir => [ir.itemId, ir]))
    const semaphore = new Semaphore(this.options.concurrency)

    interface Unit {
      key: string
      members: InspectionItem[]
      deps: Set<string>
      done: Promise<void>
      resolve: () => void
    }
    const units = new Map<string, Unit>()
    const unitKeyOf = (item: InspectionItem) =>
      item.execMode === 'join' && item.joinGroup ? `join:${item.joinGroup}` : `item:${item.id}`

    const makeUnit = (key: string): Unit => {
      let resolve!: () => void
      const done = new Promise<void>(r => (resolve = r))
      const unit: Unit = { key, members: [], deps: new Set(), done, resolve }
      units.set(key, unit)
      return unit
    }
    for (const item of selected) {
      const key = unitKeyOf(item)
      ;(units.get(key) ?? makeUnit(key)).members.push(item)
    }
    const itemUnit = new Map<string, string>()
    for (const unit of units.values()) for (const m of unit.members) itemUnit.set(m.id, unit.key)
    for (const unit of units.values()) {
      for (const m of unit.members) {
        for (const depId of m.dependsOn) {
          const depKey = itemUnit.get(depId)
          if (depKey && depKey !== unit.key) unit.deps.add(depKey)
          else if (!depKey) unit.deps.add(`missing:${depId}`)
        }
      }
    }

    const runUnit = async (unit: Unit): Promise<void> => {
      try {
        // 先等依赖：依赖未巡（含缺失依赖）→ 本单元整体标依赖未巡。
        for (const depKey of unit.deps) {
          const depUnit = units.get(depKey)
          if (!depUnit) {
            const depId = depKey.replace('missing:', '')
            // 定点补巡场景：依赖项不在本次补巡集合内，但其在原轮已有定论——
            // 已巡（通过/异常）视为满足；未巡则本项仍按依赖未巡收口。
            const external = externalDepStatus?.get(depId)
            if (external === 'passed' || external === 'abnormal') continue
            for (const m of unit.members) {
              this.setItem(run, itemRunById.get(m.id)!, {
                status: 'not-inspected',
                reason: 'dependency-not-inspected',
                detail:
                  external === 'not-inspected'
                    ? `依赖条目 ${depId} 在原轮未巡，补巡本项仍缺前置`
                    : `依赖条目 ${depId} 不在本轮清单中`
              })
            }
            return
          }
          await depUnit.done
        }
        const depNotInspected = [...unit.deps].some(depKey => {
          const depUnit = units.get(depKey)!
          return depUnit.members.some(m => itemRunById.get(m.id)?.status === 'not-inspected')
        })
        if (depNotInspected) {
          for (const m of unit.members) {
            this.setItem(run, itemRunById.get(m.id)!, {
              status: 'not-inspected',
              reason: 'dependency-not-inspected',
              detail: '前置依赖条目未巡，本项跳过'
            })
          }
          return
        }

        if (unit.members.length === 1 && unit.members[0].execMode !== 'join') {
          const item = unit.members[0]
          const ir = itemRunById.get(item.id)!
          const startedAt = Date.now()
          this.setItem(run, ir, { status: 'running', startedAt })
          const outcome = await this.collectOne(run, item, semaphore, selected)
          const finishedAt = Date.now()
          if (outcome.kind === 'not-inspected') {
            this.setItem(run, ir, {
              status: 'not-inspected',
              reason: outcome.reason,
              detail: outcome.detail,
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          } else {
            const softNote = outcome.softTimedOut
              ? `（超软超时 ${Math.round(outcome.softTimeoutMs / 1000)} 秒，记异常）`
              : ''
            const abnormal = outcome.verdict === 'abnormal' || outcome.softTimedOut
            this.setItem(run, ir, {
              status: abnormal ? 'abnormal' : 'passed',
              detail: [outcome.detail, softNote].filter(Boolean).join(' ') || undefined,
              summary: outcome.summary,
              payload: outcome.payload,
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          }
          return
        }

        // 勾连组：先并行采集各端，再统一拼合判定（设计 8.1）。
        const startedAt = Date.now()
        for (const m of unit.members)
          this.setItem(run, itemRunById.get(m.id)!, { status: 'running', startedAt })
        const outcomes = await Promise.all(
          unit.members.map(m => this.collectOne(run, m, semaphore, selected))
        )
        const finishedAt = Date.now()
        const payloads = new Map<string, CollectedPayload>()
        let anyFailed = false
        unit.members.forEach((m, idx) => {
          const outcome = outcomes[idx]
          const ir = itemRunById.get(m.id)!
          if (outcome.kind === 'not-inspected') {
            anyFailed = true
            this.setItem(run, ir, {
              status: 'not-inspected',
              reason: outcome.reason,
              detail: outcome.detail,
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          } else {
            payloads.set(m.id, outcome.payload)
          }
        })
        if (anyFailed) {
          // 组未齐：已采到的成员也不冒充结论，标待人工拼合（组未齐）。
          for (const m of unit.members) {
            const ir = itemRunById.get(m.id)!
            if (ir.status === 'running') {
              this.setItem(run, ir, {
                status: 'not-inspected',
                reason: 'join-manual-review',
                detail: `勾连组 ${m.joinGroup} 有成员未巡，拼合未完成，待补巡后人工拼合`,
                payload: payloads.get(m.id),
                finishedAt,
                durationMs: finishedAt - startedAt
              })
            }
          }
          return
        }
        const judged = this.judgeJoinGroup(unit.members, payloads)
        for (const m of unit.members) {
          const ir = itemRunById.get(m.id)!
          if (judged.verdict === 'manual') {
            this.setItem(run, ir, {
              status: 'not-inspected',
              reason: 'join-manual-review',
              detail: judged.detail,
              summary: judged.detail,
              payload: payloads.get(m.id),
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          } else {
            this.setItem(run, ir, {
              status: judged.verdict === 'pass' ? 'passed' : 'abnormal',
              detail: judged.detail,
              payload: payloads.get(m.id),
              finishedAt,
              durationMs: finishedAt - startedAt
            })
          }
        }
      } finally {
        unit.resolve()
      }
    }

    // 依赖成环兜底：环上单元互等会死锁，先标未巡并放行其 done，其余单元照常。
    const cyclic = new Set<string>()
    const visitState = new Map<string, 'visiting' | 'done'>()
    const visit = (key: string, stack: string[]) => {
      if (visitState.get(key) === 'done') return
      if (visitState.get(key) === 'visiting') {
        for (const k of stack.slice(stack.indexOf(key))) cyclic.add(k)
        return
      }
      visitState.set(key, 'visiting')
      for (const dep of units.get(key)?.deps ?? []) if (units.has(dep)) visit(dep, [...stack, key])
      visitState.set(key, 'done')
    }
    for (const key of units.keys()) visit(key, [])
    for (const key of cyclic) {
      const unit = units.get(key)!
      for (const m of unit.members) {
        this.setItem(run, itemRunById.get(m.id)!, {
          status: 'not-inspected',
          reason: 'executor-error',
          detail: '条目依赖成环，无法调度（包内 dependsOn 口径错误）'
        })
      }
      unit.resolve()
    }

    await Promise.all(
      [...units.values()].filter(u => !cyclic.has(u.key)).map(unit => runUnit(unit))
    )
  }
}
