/**
 * alert 投递器（通知片·投递侧）：按 py 巡检任务台既有 alert 协议投递——
 * 产生方把告警落成 alert 文件、框架定时扫描发送，产生与发送解耦
 * （设计 11.1）。本类只负责「落文件到投递目录」这一段：通道端点、凭据、
 * 实际发送与重试都在框架侧（设计 11.3 归属结论），本类不直调任何通道。
 *
 * 落点与格式（本棒假设，设计文档未给确切目录/文件名，按「投递目录可
 * 配置 + 默认按文档口径」处理）：投递目录经服务选项 alertDir 配置，
 * 缺省 <注册目录>/alerts/outbox/（框架扫描目录就位后改配置指向即可）；
 * 每个 alert 一个 JSON 文件 alert-<时间>-<alertId>.json，内容即
 * InspectionAlert 结构（系统/包版本/条目/定性结论/证据摘录/报告位置/
 * 通道路由建议）。
 *
 * 发送失败不丢（设计 11.3）：投递目录不可达/写入失败 → alert 进持久化
 * 待发队列（alerts/queue.json），deliverAll 在每次投递前先补发队列；
 * 队列条数供报告明示「N 条通知待补发」。去重状态落 alerts/state.json
 * （指纹 → 已通知定性），持续异常不重复投递；恢复通知投出后解除对应
 * 指纹。全部投递动作留痕 alerts/delivered.jsonl（投了什么/何时/成败）。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import type { InspectionAlert } from './inspection-report'
import { alertFingerprint, formatTimestamp } from './inspection-report'

export interface AlertDeliveryOutcome {
  alertId: string
  /** 已写入投递目录。 */
  delivered: boolean
  /** 因去重被跳过（持续异常、状态未变）。 */
  skippedDuplicate: boolean
  /** 写入失败已入待发队列。 */
  queued: boolean
  /** 本次是从待发队列补发成功的。 */
  flushed?: boolean
  error?: string
}

export interface DeliverAllOutcome {
  outcomes: AlertDeliveryOutcome[]
  /** 本批实际投递成功数（不含队列补发）。 */
  delivered: number
  /** 本批新入队数。 */
  queued: number
  /** 本批开始前补发成功的队列条数。 */
  flushedFromQueue: number
  /** 结束后待发队列总条数（进报告明示）。 */
  pendingTotal: number
}

interface NotifiedState {
  /** fingerprint → 已通知的定性与时间。 */
  entries: Record<string, { qualifier: string; at: number; runId: string }>
}

interface QueuedAlert {
  alert: InspectionAlert
  queuedAt: number
  lastError: string
}

export interface AlertDispatcherOptions {
  /** alert 文件投递目录（框架扫描落点，可配置）。 */
  outboxDir: string
  /** 队列/状态/日志的落盘目录（注册目录下 alerts/）。 */
  stateDir: string
  /** 时间注入（单测用）。 */
  now?: () => number
}

export class AlertDispatcher {
  private readonly outboxDir: string
  private readonly stateDir: string
  private readonly now: () => number

  constructor(options: AlertDispatcherOptions) {
    this.outboxDir = options.outboxDir
    this.stateDir = options.stateDir
    this.now = options.now ?? (() => Date.now())
  }

  private get queuePath(): string {
    return path.join(this.stateDir, 'queue.json')
  }
  private get statePath(): string {
    return path.join(this.stateDir, 'state.json')
  }
  private get logPath(): string {
    return path.join(this.stateDir, 'delivered.jsonl')
  }

  private readJson<T>(file: string, fallback: T): T {
    try {
      if (!existsSync(file)) return fallback
      return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch {
      return fallback
    }
  }

  private writeJson(file: string, value: unknown): void {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  }

  /** 待发队列（落盘可查）。 */
  listQueue(): QueuedAlert[] {
    const doc = this.readJson<QueuedAlert[]>(this.queuePath, [])
    return Array.isArray(doc) ? doc : []
  }

  pendingCount(): number {
    return this.listQueue().length
  }

  private loadState(): NotifiedState {
    const doc = this.readJson<NotifiedState>(this.statePath, { entries: {} })
    return doc && typeof doc === 'object' && doc.entries ? doc : { entries: {} }
  }

  private log(entry: Record<string, unknown>): void {
    try {
      mkdirSync(this.stateDir, { recursive: true })
      appendFileSync(this.logPath, `${JSON.stringify({ at: this.now(), ...entry })}\n`, 'utf8')
    } catch {
      // 留痕失败不拖垮投递（与审计落盘同一口径：检测层不反噬执行层）。
    }
  }

  private writeAlertFile(alert: InspectionAlert): string {
    mkdirSync(this.outboxDir, { recursive: true })
    const stamp = formatTimestamp(alert.createdAt).replace(/[-: ]/g, '')
    const file = path.join(this.outboxDir, `alert-${stamp}-${alert.id}.json`)
    writeFileSync(file, `${JSON.stringify(alert, null, 2)}\n`, 'utf8')
    return file
  }

  /**
   * 去重过滤：剔除指纹已通知且定性未变的条目（持续异常不重复投递）；
   * 恢复类 alert（items 指纹为 null）不走过滤，其作用是解除已通知状态。
   * 返回过滤后的 alert（条目全被剔除时为 null）与被剔除数。
   */
  private dedup(alert: InspectionAlert, state: NotifiedState): InspectionAlert | null {
    const fingerprinted = alert.items.filter(i => i.fingerprint)
    if (fingerprinted.length === 0) return alert
    const kept = alert.items.filter(item => {
      if (!item.fingerprint) return true
      const notified = state.entries[item.fingerprint]
      return !notified || notified.qualifier !== item.fingerprint.split('::')[2]
    })
    if (kept.length === 0) return null
    return { ...alert, items: kept }
  }

  /** 投递成功后更新去重状态：即时/攒批类登记指纹；恢复类解除对应指纹。 */
  private applyState(alert: InspectionAlert, state: NotifiedState): void {
    if (alert.kind === 'recovery') {
      for (const item of alert.items) {
        for (const qualifier of ['red', 'yellow']) {
          delete state.entries[alertFingerprint(alert.system, item.itemId, qualifier)]
        }
      }
      return
    }
    for (const item of alert.items) {
      if (!item.fingerprint) continue
      state.entries[item.fingerprint] = {
        qualifier: item.fingerprint.split('::')[2] ?? '',
        at: this.now(),
        runId: alert.runId
      }
    }
  }

  /** 投递一条（不含队列补发）：去重 → 写文件 → 留痕/更新状态；失败入队。 */
  deliver(alert: InspectionAlert): AlertDeliveryOutcome {
    const state = this.loadState()
    const deduped = this.dedup(alert, state)
    if (!deduped) {
      this.log({ alertId: alert.id, kind: alert.kind, ok: false, skippedDuplicate: true })
      return { alertId: alert.id, delivered: false, skippedDuplicate: true, queued: false }
    }
    try {
      const file = this.writeAlertFile(deduped)
      this.applyState(deduped, state)
      this.writeJson(this.statePath, state)
      this.log({ alertId: alert.id, kind: alert.kind, ok: true, file })
      return { alertId: alert.id, delivered: true, skippedDuplicate: false, queued: false }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const queue = this.listQueue()
      if (!queue.some(q => q.alert.id === alert.id)) {
        queue.push({ alert: deduped, queuedAt: this.now(), lastError: message })
        try {
          this.writeJson(this.queuePath, queue)
        } catch {
          // 队列落盘也失败（如 stateDir 本身不可达）：留痕里记明，本条只能靠日志追溯。
        }
      }
      this.log({ alertId: alert.id, kind: alert.kind, ok: false, queued: true, error: message })
      return { alertId: alert.id, delivered: false, skippedDuplicate: false, queued: true, error: message }
    }
  }

  /** 补发待发队列：逐条重试写入，成功出队并更新去重状态，失败留队更新错误。 */
  flushQueue(): { flushed: number; remaining: number } {
    const queue = this.listQueue()
    if (queue.length === 0) return { flushed: 0, remaining: 0 }
    const state = this.loadState()
    const remaining: QueuedAlert[] = []
    let flushed = 0
    for (const entry of queue) {
      try {
        const file = this.writeAlertFile(entry.alert)
        this.applyState(entry.alert, state)
        flushed++
        this.log({ alertId: entry.alert.id, kind: entry.alert.kind, ok: true, file, flushed: true })
      } catch (err) {
        remaining.push({
          ...entry,
          lastError: err instanceof Error ? err.message : String(err)
        })
        this.log({ alertId: entry.alert.id, kind: entry.alert.kind, ok: false, queued: true, retry: true })
      }
    }
    this.writeJson(this.queuePath, remaining)
    this.writeJson(this.statePath, state)
    return { flushed, remaining: remaining.length }
  }

  /**
   * 一批投递：先补发待发队列（上一轮失败的先走），再投本批新 alert。
   * 这是「下一轮或下次投递时补发」的落点——每轮报告生成前调用一次。
   */
  deliverAll(alerts: InspectionAlert[]): DeliverAllOutcome {
    const { flushed } = this.flushQueue()
    const outcomes = alerts.map(a => this.deliver(a))
    return {
      outcomes,
      delivered: outcomes.filter(o => o.delivered).length,
      queued: outcomes.filter(o => o.queued).length,
      flushedFromQueue: flushed,
      pendingTotal: this.pendingCount()
    }
  }
}
