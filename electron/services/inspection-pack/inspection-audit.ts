/**
 * 巡检命令审计日志（设计 5.2 第三层 · 审计与回放）：巡检模式下每条过守卫的
 * 命令/脚本落一条审计记录——时间、运行号、包/项/主机、请求原文、决定、
 * 理由码、区判定，连同可重建守卫上下文的序列化字段（沙箱目录、脚本登记
 * 表、声明账号、本地工作区根、路径解析表、文件龄表）。
 *
 * 落盘形态：注册目录下 audit/<运行号>.jsonl，一行一条 JSON（仓库既有
 * result.jsonl 的逐行结构化习惯）。回放校验：对一份审计日志按记录内
 * 上下文重跑守卫分类，决定与理由码应与记录一致——不一致即守卫规则或
 * 上下文在记录后被改动，必须显形（replayAuditRecords 返回 mismatches）。
 *
 * 本模块纯逻辑：记录构造/序列化/解析/回放都不碰文件系统，落盘在服务层。
 */
import {
  evaluateGuard,
  type GuardContext,
  type GuardDecision,
  type GuardRequest,
  type GuardZone
} from './inspection-guard'

/** 审计记录里保存的守卫上下文（可序列化子集，足够回放重建判定）。 */
export interface AuditContextSnapshot {
  sandboxDir: string
  packageScripts?: Record<string, string>
  actualScriptHashes?: Record<string, string>
  declaredAccounts?: string[]
  localWorkspaceRoot?: string
  cwd?: string
  pathResolutions?: Record<string, string>
  fileAgesMs?: Record<string, number>
}

export interface CommandAuditRecord {
  /** 记录时间（毫秒时间戳）。 */
  at: number
  runId: string
  packageName?: string
  itemId?: string
  host?: string
  request: GuardRequest
  decision: GuardDecision['decision']
  reasonCode: string
  detail: string
  zone: GuardZone
  context: AuditContextSnapshot
}

export function snapshotContext(ctx: GuardContext): AuditContextSnapshot {
  const snap: AuditContextSnapshot = { sandboxDir: ctx.sandboxDir }
  if (ctx.packageScripts) snap.packageScripts = { ...ctx.packageScripts }
  if (ctx.actualScriptHashes) snap.actualScriptHashes = { ...ctx.actualScriptHashes }
  if (ctx.declaredAccounts) snap.declaredAccounts = [...ctx.declaredAccounts]
  if (ctx.localWorkspaceRoot) snap.localWorkspaceRoot = ctx.localWorkspaceRoot
  if (ctx.cwd) snap.cwd = ctx.cwd
  if (ctx.pathResolutions) snap.pathResolutions = { ...ctx.pathResolutions }
  if (ctx.fileAgesMs) snap.fileAgesMs = { ...ctx.fileAgesMs }
  return snap
}

/** 由一次守卫判定构造审计记录（决定字段以判定结果为准，不另行推导）。 */
export function buildAuditRecord(
  request: GuardRequest,
  decision: GuardDecision,
  ctx: GuardContext,
  at: number = Date.now()
): CommandAuditRecord {
  const record: CommandAuditRecord = {
    at,
    runId: ctx.runId,
    request,
    decision: decision.decision,
    reasonCode: decision.reasonCode,
    detail: decision.detail,
    zone: decision.zone,
    context: snapshotContext(ctx)
  }
  if (ctx.packageName) record.packageName = ctx.packageName
  if (ctx.itemId) record.itemId = ctx.itemId
  if (ctx.host) record.host = ctx.host
  return record
}

export function serializeAuditRecords(records: CommandAuditRecord[]): string {
  return records.map(r => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : '')
}

/** 解析 JSONL 审计日志：坏行不静默吞，收进 issues 显形。 */
export function parseAuditLog(text: string): { records: CommandAuditRecord[]; issues: string[] } {
  const records: CommandAuditRecord[] = []
  const issues: string[] = []
  text.split(/\r?\n/).forEach((line, idx) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const parsed = JSON.parse(trimmed) as CommandAuditRecord
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof parsed.runId !== 'string' ||
        typeof parsed.decision !== 'string' ||
        typeof parsed.reasonCode !== 'string' ||
        typeof parsed.request !== 'object' ||
        parsed.request === null
      ) {
        issues.push(`第 ${idx + 1} 行不是合法审计记录（缺 runId/decision/reasonCode/request）`)
        return
      }
      records.push(parsed)
    } catch {
      issues.push(`第 ${idx + 1} 行 JSON 解析失败`)
    }
  })
  return { records, issues }
}

/** 由审计记录重建守卫上下文（回放专用：解析/文件龄走记录内的序列化表）。 */
export function contextFromAuditRecord(record: CommandAuditRecord): GuardContext {
  const snap = record.context
  const ctx: GuardContext = {
    runId: record.runId,
    sandboxDir: snap.sandboxDir
  }
  if (record.packageName) ctx.packageName = record.packageName
  if (record.itemId) ctx.itemId = record.itemId
  if (record.host) ctx.host = record.host
  if (snap.packageScripts) ctx.packageScripts = { ...snap.packageScripts }
  if (snap.actualScriptHashes) ctx.actualScriptHashes = { ...snap.actualScriptHashes }
  if (snap.declaredAccounts) ctx.declaredAccounts = [...snap.declaredAccounts]
  if (snap.localWorkspaceRoot) ctx.localWorkspaceRoot = snap.localWorkspaceRoot
  if (snap.cwd) ctx.cwd = snap.cwd
  if (snap.pathResolutions) ctx.pathResolutions = { ...snap.pathResolutions }
  if (snap.fileAgesMs) ctx.fileAgesMs = { ...snap.fileAgesMs }
  return ctx
}

export interface AuditReplayMismatch {
  index: number
  itemId?: string
  recorded: { decision: string; reasonCode: string }
  replayed: { decision: string; reasonCode: string }
}

export interface AuditReplayResult {
  checked: number
  mismatches: AuditReplayMismatch[]
}

/**
 * 回放校验：逐条按记录内上下文重跑守卫，比对决定与理由码。
 * 全部一致 → mismatches 为空；不一致说明守卫规则或上下文已变，逐条列出。
 */
export function replayAuditRecords(records: CommandAuditRecord[]): AuditReplayResult {
  const mismatches: AuditReplayMismatch[] = []
  records.forEach((record, index) => {
    const replayed = evaluateGuard(record.request, contextFromAuditRecord(record))
    if (replayed.decision !== record.decision || replayed.reasonCode !== record.reasonCode) {
      mismatches.push({
        index,
        ...(record.itemId ? { itemId: record.itemId } : {}),
        recorded: { decision: record.decision, reasonCode: record.reasonCode },
        replayed: { decision: replayed.decision, reasonCode: replayed.reasonCode }
      })
    }
  })
  return { checked: records.length, mismatches }
}
