/**
 * 巡检告警的真实投递：本地 outbox 之外，走旗鱼已经配好的 IM，和/或一条
 * Webhook。红项和日报、恢复通知即时发；黄项由调度器攒批后再调用这里。
 *
 * 本模块不读配置文件、不写队列。调度器决定何时发、失败了怎么入队。
 */
import type { IMPlatform } from '../im/types'
import type { InspectionAlert } from './inspection-report'

export const ALERT_CHANNEL_MODES = ['local', 'im', 'webhook', 'im+webhook'] as const
export type AlertChannelMode = (typeof ALERT_CHANNEL_MODES)[number]

export const WEBHOOK_FORMATS = ['generic', 'wecom', 'dingtalk', 'feishu'] as const
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number]

export const ALERT_IM_PLATFORMS = ['wecom', 'dingtalk', 'feishu', 'slack', 'telegram', 'wechat'] as const
export type AlertImPlatform = (typeof ALERT_IM_PLATFORMS)[number]

export interface InspectionAlertChannelConfig {
  /** local = 只落本地 outbox，不推外部。 */
  mode: AlertChannelMode
  /** 空字符串表示沿用 IM 最近联系人，不指定平台。 */
  imPlatform: '' | AlertImPlatform
  webhookUrl: string
  webhookFormat: WebhookFormat
}

export const DEFAULT_ALERT_CHANNEL: InspectionAlertChannelConfig = {
  mode: 'local',
  imPlatform: '',
  webhookUrl: '',
  webhookFormat: 'generic'
}

export interface AlertTransportMessage {
  alert: InspectionAlert
  title: string
  text: string
}

export interface AlertTransport {
  send(message: AlertTransportMessage): Promise<void>
}

export interface AlertTransportDeps {
  sendIm?: (
    text: string,
    title: string,
    platform?: IMPlatform
  ) => Promise<{ success: boolean; error?: string }>
  postJson?: (
    url: string,
    body: unknown
  ) => Promise<{ ok: boolean; status: number; error?: string }>
}

function isMode(value: unknown): value is AlertChannelMode {
  return typeof value === 'string' && (ALERT_CHANNEL_MODES as readonly string[]).includes(value)
}

function isFormat(value: unknown): value is WebhookFormat {
  return typeof value === 'string' && (WEBHOOK_FORMATS as readonly string[]).includes(value)
}

function isImPlatform(value: unknown): value is AlertImPlatform {
  return typeof value === 'string' && (ALERT_IM_PLATFORMS as readonly string[]).includes(value)
}

export function normalizeAlertChannelConfig(raw: unknown): InspectionAlertChannelConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_ALERT_CHANNEL }
  const doc = raw as Record<string, unknown>
  return {
    mode: isMode(doc.mode) ? doc.mode : 'local',
    imPlatform: isImPlatform(doc.imPlatform) ? doc.imPlatform : '',
    webhookUrl: typeof doc.webhookUrl === 'string' ? doc.webhookUrl.trim() : '',
    webhookFormat: isFormat(doc.webhookFormat) ? doc.webhookFormat : 'generic'
  }
}

/** 配置不合法时返回给人看的原因；合法返回 null。 */
export function validateAlertChannelConfig(config: InspectionAlertChannelConfig): string | null {
  const wantsWebhook = config.mode === 'webhook' || config.mode === 'im+webhook'
  if (!wantsWebhook) return null
  if (!config.webhookUrl) return '选了 Webhook 还没填地址'
  try {
    const url = new URL(config.webhookUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Webhook 只接受 http 或 https 地址'
  } catch {
    return 'Webhook 地址不是合法 URL'
  }
  return null
}

export function formatAlertText(alert: InspectionAlert): string {
  const lines = [
    alert.title,
    `系统：${alert.system}`,
    `版本：${alert.packageVersion}`,
    `运行号：${alert.runId}`
  ]
  for (const item of alert.items) {
    lines.push(`- ${item.itemId} ${item.name}：${item.conclusion}`)
    if (item.evidence) lines.push(`  证据：${item.evidence}`)
  }
  if (alert.reportPath) lines.push(`报告：${alert.reportPath}`)
  return lines.join('\n')
}

export function buildWebhookBody(
  format: WebhookFormat,
  title: string,
  text: string,
  alert: InspectionAlert
): unknown {
  if (format === 'wecom') {
    return { msgtype: 'markdown', markdown: { content: `**${title}**\n${text}` } }
  }
  if (format === 'dingtalk') {
    return { msgtype: 'markdown', markdown: { title, text: `### ${title}\n${text}` } }
  }
  if (format === 'feishu') {
    return { msg_type: 'text', content: { text: `${title}\n${text}` } }
  }
  return { title, text, alert }
}

export async function postAlertJson(
  url: string,
  body: unknown
): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    })
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300)
      return { ok: false, status: response.status, error: `Webhook HTTP ${response.status}${detail ? `：${detail}` : ''}` }
    }
    return { ok: true, status: response.status }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 按当前通道配置发送一条。配置由调用方每次传入（调度器刚从磁盘读过），
 * 这样设置页改完下一跳就生效，不用重启。
 */
export function createAlertTransport(
  deps: AlertTransportDeps,
  readConfig: () => InspectionAlertChannelConfig
): AlertTransport {
  return {
    async send(message) {
      const config = readConfig()
      if (config.mode === 'local') return
      const errors: string[] = []
      if (config.mode === 'im' || config.mode === 'im+webhook') {
        if (!deps.sendIm) errors.push('IM 通道未接入')
        else {
          const platform = config.imPlatform ? (config.imPlatform as IMPlatform) : undefined
          const result = await deps.sendIm(message.text, message.title, platform)
          if (!result.success) errors.push(result.error || 'IM 发送失败')
        }
      }
      // IM 没发出去就不要再打 Webhook，避免重试时只把 Webhook 打第二次。
      if (errors.length > 0) throw new Error(errors.join('；'))
      if (config.mode === 'webhook' || config.mode === 'im+webhook') {
        const invalid = validateAlertChannelConfig(config)
        if (invalid) errors.push(invalid)
        else {
          const post = deps.postJson ?? postAlertJson
          const body = buildWebhookBody(config.webhookFormat, message.title, message.text, message.alert)
          const result = await post(config.webhookUrl, body)
          if (!result.ok) errors.push(result.error || `Webhook HTTP ${result.status}`)
        }
      }
      if (errors.length > 0) throw new Error(errors.join('；'))
    }
  }
}
