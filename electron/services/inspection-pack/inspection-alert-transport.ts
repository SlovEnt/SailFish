/**
 * 巡检告警的真实投递：本地 outbox 之外，按告警自带的路由（alert.channels，
 * 报告层按定级给：红=企微+PushPlus、黄=PushPlus）与已配置通道的交集发送。
 *
 * 通道是否「已配置」决定它参不参与：Webhook 看 mode 与地址、IM 看 mode、
 * PushPlus 看 token 有没有填。路由想要的通道没配上时不整单失败——还有
 * 别的已配置通道就走那些（黄项未配 PushPlus 时回落既有通道，不丢告警）；
 * 一个已配置通道都没有（local 且无 token）就不外发。
 *
 * 外发正文先脱敏截断：evidence 是主机原始输出，里面可能夹口令/令牌，
 * 出门前把敏感键值与常见密钥形态打码、按上限截断。本地 outbox 与报告
 * 保持完整，本模块只动外发副本。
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
  /** local = 只落本地 outbox，不推外部（PushPlus 单独配了 token 时仍走 PushPlus）。 */
  mode: AlertChannelMode
  /** 空字符串表示沿用 IM 最近联系人，不指定平台。 */
  imPlatform: '' | AlertImPlatform
  webhookUrl: string
  webhookFormat: WebhookFormat
  /** PushPlus token（pushplus.plus 个人中心）；空 = PushPlus 通道未配置。 */
  pushplusToken?: string
}

export const DEFAULT_ALERT_CHANNEL: InspectionAlertChannelConfig = {
  mode: 'local',
  imPlatform: '',
  webhookUrl: '',
  webhookFormat: 'generic',
  pushplusToken: ''
}

export const PUSHPLUS_SEND_URL = 'https://www.pushplus.plus/send'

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
  postPushplus?: (
    token: string,
    title: string,
    content: string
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
    webhookFormat: isFormat(doc.webhookFormat) ? doc.webhookFormat : 'generic',
    pushplusToken: typeof doc.pushplusToken === 'string' ? doc.pushplusToken.trim() : ''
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

// ==================== 外发脱敏与截断 ====================

/** 单条 evidence 外发上限（字符）；本地报告不受此限。 */
export const ALERT_EVIDENCE_MAX_CHARS = 500
/** 告警正文外发上限（字符）；本地 outbox 不受此限。 */
export const ALERT_TEXT_MAX_CHARS = 4000

const SENSITIVE_KEY_VALUE_RE =
  /((?:password|passwd|pwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth|口令|密码|密钥)\s*[:=：]\s*["']?)([^\s,;，；"']+)/gi

/** 把一段文本里的敏感键值与常见密钥形态打码（外发前用；不改本地原文）。 */
export function maskSensitiveText(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      '[私钥已打码]'
    )
    .replace(SENSITIVE_KEY_VALUE_RE, '$1***')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '***')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '***')
}

export function truncateForAlert(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}…（已截断，完整内容见本地报告）`
}

/** 外发副本：每条 evidence 先打码再截断，其余字段原样（本地 alert 不动）。 */
export function sanitizeAlertForTransport(alert: InspectionAlert): InspectionAlert {
  return {
    ...alert,
    items: alert.items.map(item =>
      item.evidence
        ? {
            ...item,
            evidence: truncateForAlert(maskSensitiveText(item.evidence), ALERT_EVIDENCE_MAX_CHARS)
          }
        : item
    )
  }
}

/** 外发正文：整体打码 + 总长截断。 */
export function sanitizeAlertText(text: string): string {
  return truncateForAlert(maskSensitiveText(text), ALERT_TEXT_MAX_CHARS)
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
 * PushPlus 发送：HTTP 200 不等于成功，响应 JSON 的 code 才是结果
 * （token 错时也是 200 + code 非 200），必须看 code。
 */
export async function postPushplusMessage(
  token: string,
  title: string,
  content: string
): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const response = await fetch(PUSHPLUS_SEND_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, title, content, template: 'markdown' }),
      signal: AbortSignal.timeout(15_000)
    })
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300)
      return {
        ok: false,
        status: response.status,
        error: `PushPlus HTTP ${response.status}${detail ? `：${detail}` : ''}`
      }
    }
    const data = (await response.json().catch(() => null)) as
      | { code?: number; msg?: string }
      | null
    if (!data || data.code !== 200) {
      return {
        ok: false,
        status: response.status,
        error: `PushPlus 未受理：${data?.msg ?? '响应无结果码'}`
      }
    }
    return { ok: true, status: response.status }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 按当前通道配置发送一条。配置由调用方每次传入（调度器刚从磁盘读过），
 * 这样设置页改完下一跳就生效，不用重启。
 *
 * 发送目标 = 告警路由（alert.channels）∩ 已配置通道；路由想要的通道
 * 一个都没配上、但有别的已配置通道时，回落到已配置通道（不丢告警）；
 * 一个已配置通道都没有则不外发。正文与 alert 副本先脱敏截断再出门。
 */
export function createAlertTransport(
  deps: AlertTransportDeps,
  readConfig: () => InspectionAlertChannelConfig
): AlertTransport {
  return {
    async send(message) {
      const config = readConfig()
      const wantsIm = config.mode === 'im' || config.mode === 'im+webhook'
      const wantsWebhook = config.mode === 'webhook' || config.mode === 'im+webhook'
      const pushplusToken = config.pushplusToken?.trim() ?? ''
      const hasPushplus = pushplusToken.length > 0
      if (!wantsIm && !wantsWebhook && !hasPushplus) return

      const routed = new Set<string>(message.alert.channels)
      let useIm = wantsIm && (routed.has('wecom') || !routed.has('pushplus'))
      let useWebhook = wantsWebhook && (routed.has('wecom') || !routed.has('pushplus'))
      const usePushplus = hasPushplus && (routed.has('pushplus') || (!useIm && !useWebhook))
      // 路由想要的通道一个都没配上：回落到已配置的 IM/Webhook，不丢告警
      //（例如黄项只路由 PushPlus、但用户只配了 Webhook 时走 Webhook 发）。
      if (!useIm && !useWebhook && !usePushplus) {
        useIm = wantsIm
        useWebhook = wantsWebhook
      }

      const safeAlert = sanitizeAlertForTransport(message.alert)
      // 标准正文（调度器以 formatAlertText 生成）按脱敏截断后的 alert 重建，
      // 让单条 evidence 的上限在正文里也生效；调用方自带正文时只做整体
      // 打码 + 总长截断，不改写其组织方式。
      const safeText =
        message.text === formatAlertText(message.alert)
          ? sanitizeAlertText(formatAlertText(safeAlert))
          : sanitizeAlertText(message.text)
      const errors: string[] = []
      if (useIm) {
        if (!deps.sendIm) errors.push('IM 通道未接入')
        else {
          const platform = config.imPlatform ? (config.imPlatform as IMPlatform) : undefined
          const result = await deps.sendIm(safeText, message.title, platform)
          if (!result.success) errors.push(result.error || 'IM 发送失败')
        }
      }
      // IM 没发出去就不要再打其余通道，避免重试时把后面的通道打第二次。
      if (errors.length > 0) throw new Error(errors.join('；'))
      if (useWebhook) {
        const invalid = validateAlertChannelConfig(config)
        if (invalid) errors.push(invalid)
        else {
          const post = deps.postJson ?? postAlertJson
          const body = buildWebhookBody(config.webhookFormat, message.title, safeText, safeAlert)
          const result = await post(config.webhookUrl, body)
          if (!result.ok) errors.push(result.error || `Webhook HTTP ${result.status}`)
        }
      }
      if (usePushplus) {
        const sendPushplus = deps.postPushplus ?? postPushplusMessage
        const result = await sendPushplus(pushplusToken, message.title, safeText)
        if (!result.ok) errors.push(result.error || `PushPlus HTTP ${result.status}`)
      }
      if (errors.length > 0) throw new Error(errors.join('；'))
    }
  }
}
