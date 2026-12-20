/**
 * alert 投递器（通知片·投递侧）：按 py 巡检任务台既有 alert 协议，先把告警
 * 落成本地 outbox JSON（产生与发送解耦，设计 11.1），再按通道配置做真实推送。
 *
 * 落点：投递目录经服务选项 alertDir 配置，缺省 <注册目录>/alerts/outbox/；
 * 每个 alert 一个 JSON 文件 alert-<时间>-<alertId>.json。通道配置在
 * alerts/channel.json（local / im / webhook / im+webhook，外加 PushPlus
 * token；投递层按 alert 自带路由与已配置通道的交集发送）。
 *
 * 真实推送（transport 注入时）：红项、恢复、日报即时发；黄项先写入
 * alerts/yellow-batch.json 攒批，由 flushYellowBatch 或日报时一次发出。
 * 未注入 transport 或模式为 local 时，行为与原先只落 outbox 一致。
 *
 * 发送失败不丢（设计 11.3）：outbox 写失败或真实通道失败都进持久化待发
 * 队列（alerts/queue.json）。deliverAll 每次先补发队列。队列条数供报告
 * 明示「N 条通知待补发」。去重状态落 alerts/state.json。留痕
 * alerts/delivered.jsonl。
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
import {
  DEFAULT_ALERT_CHANNEL,
  formatAlertText,
  normalizeAlertChannelConfig,
  validateAlertChannelConfig,
  type AlertTransport,
  type InspectionAlertChannelConfig
} from './inspection-alert-transport'

export interface AlertDeliveryOutcome {
  alertId: string
  /** 已写入投递目录。 */
  delivered: boolean
  /** 因去重被跳过（持续异常、状态未变）。 */
  skippedDuplicate: boolean
  /** 写入失败或真实通道失败，已入待发队列。 */
  queued: boolean
  /** 本次是从待发队列补发成功的。 */
  flushed?: boolean
  /** 真实通道已发出。没配外部通道时，落盘成功即视为已完成。 */
  transported?: boolean
  /** 黄项已进入攒批，尚未推送。 */
  batched?: boolean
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
  /** 本批进入黄项攒批、尚未推送的条数。 */
  batched: number
}

interface NotifiedState {
  /** fingerprint → 已通知的定性与时间。 */
  entries: Record<string, { qualifier: string; at: number; runId: string }>
}

interface QueuedAlert {
  alert: InspectionAlert
  queuedAt: number
  lastError: string
  /** outbox = 文件没写成；transport = 文件已落、通道失败。缺省按 outbox。 */
  stage?: 'outbox' | 'transport'
}

interface YellowBatchFile {
  alerts: InspectionAlert[]
  lastError?: string
}

export interface AlertDispatcherOptions {
  /** alert 文件投递目录（框架扫描落点，可配置）。 */
  outboxDir: string
  /** 队列/状态/日志的落盘目录（注册目录下 alerts/）。 */
  stateDir: string
  /** 时间注入（单测用）。 */
  now?: () => number
  /**
   * 真实通道。不传则只落本地 outbox（既有测试与未配置环境）。
   * 通道模式仍看 alerts/channel.json，local 时即使传了也不外发。
   */
  transport?: AlertTransport
}

export class AlertDispatcher {
  private readonly outboxDir: string
  private readonly stateDir: string
  private readonly now: () => number
  private readonly transport?: AlertTransport

  constructor(options: AlertDispatcherOptions) {
    this.outboxDir = options.outboxDir
    this.stateDir = options.stateDir
    this.now = options.now ?? (() => Date.now())
    this.transport = options.transport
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
  private get channelPath(): string {
    return path.join(this.stateDir, 'channel.json')
  }
  private get yellowPath(): string {
    return path.join(this.stateDir, 'yellow-batch.json')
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

  getChannel(): InspectionAlertChannelConfig {
    return normalizeAlertChannelConfig(this.readJson(this.channelPath, DEFAULT_ALERT_CHANNEL))
  }

  /** 校验通过后落盘。不合法抛 Error，消息可直接给设置页。 */
  setChannel(config: InspectionAlertChannelConfig): InspectionAlertChannelConfig {
    const normalized = normalizeAlertChannelConfig(config)
    const invalid = validateAlertChannelConfig(normalized)
    if (invalid) throw new Error(invalid)
    this.writeJson(this.channelPath, normalized)
    return normalized
  }

  /** 外部通道是否打开：mode 非 local，或单独配了 PushPlus token。 */
  private externalPushEnabled(): boolean {
    const channel = this.getChannel()
    return channel.mode !== 'local' || (channel.pushplusToken ?? '').length > 0
  }

  private loadYellow(): YellowBatchFile {
    const doc = this.readJson<YellowBatchFile>(this.yellowPath, { alerts: [] })
    if (!doc || !Array.isArray(doc.alerts)) return { alerts: [] }
    return doc
  }

  yellowBatchCount(): number {
    return this.loadYellow().alerts.length
  }

  listYellowBatch(): InspectionAlert[] {
    return this.loadYellow().alerts
  }

  private enqueue(alert: InspectionAlert, message: string, stage: QueuedAlert['stage']): void {
    const queue = this.listQueue()
    const existing = queue.find(q => q.alert.id === alert.id)
    if (existing) {
      existing.lastError = message
      existing.stage = stage
    } else {
      queue.push({ alert, queuedAt: this.now(), lastError: message, stage })
    }
    try {
      this.writeJson(this.queuePath, queue)
    } catch {
      // 队列落盘也失败：留痕里记明，本条只能靠日志追溯。
    }
  }

  /** 黄项在外部通道打开时不即时推，追加到攒批文件。 */
  private acceptYellowBatch(alert: InspectionAlert): void {
    const batch = this.loadYellow()
    if (!batch.alerts.some(item => item.id === alert.id)) batch.alerts.push(alert)
    batch.lastError = undefined
    this.writeJson(this.yellowPath, batch)
  }

  /**
   * 真实通道推送。黄项只入攒批。失败抛错，由调用方入队。
   * 通道是 local 或没注入 transport 时直接返回（只落 outbox）。
   */
  private async pushExternal(alert: InspectionAlert): Promise<'sent' | 'batched' | 'local'> {
    if (!this.externalPushEnabled()) return 'local'
    if (alert.kind === 'yellow-batch') {
      this.acceptYellowBatch(alert)
      return 'batched'
    }
    if (!this.transport) throw new Error('告警通道未接入（没有可用的发送器）')
    await this.transport.send({
      alert,
      title: alert.title,
      text: formatAlertText(alert)
    })
    return 'sent'
  }

  /** 投递一条（不含队列补发）：去重 → 写文件 → 真实通道；失败入队。 */
  async deliver(alert: InspectionAlert): Promise<AlertDeliveryOutcome> {
    const state = this.loadState()
    const deduped = this.dedup(alert, state)
    if (!deduped) {
      this.log({ alertId: alert.id, kind: alert.kind, ok: false, skippedDuplicate: true })
      return { alertId: alert.id, delivered: false, skippedDuplicate: true, queued: false, transported: false }
    }
    let file = ''
    try {
      file = this.writeAlertFile(deduped)
      this.applyState(deduped, state)
      this.writeJson(this.statePath, state)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.enqueue(deduped, message, 'outbox')
      this.log({ alertId: alert.id, kind: alert.kind, ok: false, queued: true, stage: 'outbox', error: message })
      return {
        alertId: alert.id,
        delivered: false,
        skippedDuplicate: false,
        queued: true,
        transported: false,
        error: message
      }
    }
    try {
      const pushed = await this.pushExternal(deduped)
      this.log({ alertId: alert.id, kind: alert.kind, ok: true, file, transported: pushed === 'sent', batched: pushed === 'batched' })
      return {
        alertId: alert.id,
        delivered: true,
        skippedDuplicate: false,
        queued: false,
        transported: pushed === 'sent' || pushed === 'local',
        batched: pushed === 'batched'
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.enqueue(deduped, message, 'transport')
      this.log({ alertId: alert.id, kind: alert.kind, ok: false, queued: true, stage: 'transport', file, error: message })
      return {
        alertId: alert.id,
        delivered: false,
        skippedDuplicate: false,
        queued: true,
        transported: false,
        error: message
      }
    }
  }

  /** 补发待发队列：outbox 失败重写文件，通道失败重推。成功出队。 */
  async flushQueue(): Promise<{ flushed: number; remaining: number }> {
    const queue = this.listQueue()
    if (queue.length === 0) return { flushed: 0, remaining: 0 }
    const state = this.loadState()
    const remaining: QueuedAlert[] = []
    let flushed = 0
    for (const entry of queue) {
      try {
        if (entry.stage !== 'transport') {
          const file = this.writeAlertFile(entry.alert)
          this.applyState(entry.alert, state)
          const pushed = await this.pushExternal(entry.alert)
          flushed++
          this.log({
            alertId: entry.alert.id,
            kind: entry.alert.kind,
            ok: true,
            file,
            flushed: true,
            batched: pushed === 'batched'
          })
        } else {
          await this.pushExternal(entry.alert)
          flushed++
          this.log({ alertId: entry.alert.id, kind: entry.alert.kind, ok: true, flushed: true, stage: 'transport' })
        }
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
   * 把攒批的黄项合成一条推出去。通道仍是 local 时留在攒批里不丢。
   * 推送失败留在攒批并记下错误，交给下次重试。
   */
  async flushYellowBatch(): Promise<{ flushed: number; remaining: number }> {
    const batch = this.loadYellow()
    if (batch.alerts.length === 0) return { flushed: 0, remaining: 0 }
    if (!this.externalPushEnabled()) return { flushed: 0, remaining: batch.alerts.length }
    if (!this.transport) {
      const error = '告警通道未接入（没有可用的发送器）'
      this.writeJson(this.yellowPath, { ...batch, lastError: error })
      return { flushed: 0, remaining: batch.alerts.length }
    }
    const combined = combineYellowAlerts(batch.alerts, this.now())
    try {
      await this.transport.send({
        alert: combined,
        title: combined.title,
        text: formatAlertText(combined)
      })
      this.writeJson(this.yellowPath, { alerts: [] })
      this.log({ alertId: combined.id, kind: 'yellow-batch', ok: true, batchedFlush: batch.alerts.length })
      return { flushed: batch.alerts.length, remaining: 0 }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.writeJson(this.yellowPath, { alerts: batch.alerts, lastError: message })
      this.log({ alertId: combined.id, kind: 'yellow-batch', ok: false, error: message })
      return { flushed: 0, remaining: batch.alerts.length }
    }
  }

  /**
   * 一批投递：先补发待发队列，再投本批新 alert。
   * 黄项在外部通道打开时进入攒批，不在这一步即时推送。
   */
  async deliverAll(alerts: InspectionAlert[]): Promise<DeliverAllOutcome> {
    const { flushed } = await this.flushQueue()
    const outcomes: AlertDeliveryOutcome[] = []
    for (const alert of alerts) outcomes.push(await this.deliver(alert))
    return {
      outcomes,
      delivered: outcomes.filter(o => o.delivered).length,
      queued: outcomes.filter(o => o.queued).length,
      flushedFromQueue: flushed,
      pendingTotal: this.pendingCount(),
      batched: outcomes.filter(o => o.batched).length
    }
  }
}

/** 多条黄项合成一条推送视图（各条 outbox 文件仍单独留着）。 */
export function combineYellowAlerts(alerts: InspectionAlert[], now: number): InspectionAlert {
  const first = alerts[0]
  const systems = [...new Set(alerts.map(alert => alert.system))]
  return {
    id: `alert-yellow-batch-${now}`,
    kind: 'yellow-batch',
    level: 'yellow',
    system: systems.join('、'),
    packageVersion: first?.packageVersion ?? '',
    runId: alerts.map(alert => alert.runId).join(','),
    createdAt: now,
    title: `黄项攒批｜${alerts.length} 条`,
    channels: ['pushplus'],
    items: alerts.flatMap(alert => alert.items),
    reportPath: alerts.map(alert => alert.reportPath).filter(Boolean).join('；')
  }
}
