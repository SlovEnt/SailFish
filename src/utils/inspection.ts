/**
 * 巡检模板与差异对比（纯函数，不依赖 Electron / Pinia，可单测）
 *
 * 一条巡检 = 一个模板（名称 + 一组检查项）在一个主机组上跑一轮。
 * 每轮结果按模板 + 主机 + 检查项存快照；跑完把本次与上一轮逐项对比，
 * 只把变化顶出来，用户每天只看“今天哪里不一样”。
 *
 * 输出治理沿用 Agent 工具的口径：单条 exec 输出上限 16KB（exec.ts
 * OUTPUT_TRUNCATE），这里存快照时再收紧到 4000 字，只留判断所需的
 * 摘要，不把全文堆进配置存储和 DOM。
 */

import type {
  InspectionCheck,
  InspectionTemplate,
  InspectionStatus,
  InspectionCheckResult,
  InspectionHostResult,
  InspectionRun,
} from '@shared/types'

export type {
  InspectionCheck,
  InspectionTemplate,
  InspectionStatus,
  InspectionCheckResult,
  InspectionHostResult,
  InspectionRun,
}

export type InspectionDiffKind =
  | 'added' // 本轮新增的主机 / 检查项
  | 'removed' // 上轮有、本轮没了的主机 / 检查项
  | 'status-changed' // 通过 ↔ 异常 翻转
  | 'output-changed' // 状态没变，但输出变了
  | 'unchanged' // 完全一致（默认不展示，只供计数）

export interface InspectionDiffItem {
  sessionId: string
  sessionName: string
  host: string
  checkId: string
  checkName: string
  kind: InspectionDiffKind
  prevStatus?: InspectionStatus
  nextStatus?: InspectionStatus
  prevExcerpt?: string
  nextExcerpt?: string
}

/** 单条检查结果存快照时截断到的长度（Agent exec 上限 16KB，这里再收紧） */
export const INSPECTION_OUTPUT_MAX_CHARS = 4000
/** 每个模板最多保留的轮次数（防配置存储无限膨胀） */
export const INSPECTION_RUNS_KEEP_PER_TEMPLATE = 10
/** 单条检查命令超时（毫秒），与 pty executeInTerminal 默认 30s 对齐 */
export const INSPECTION_CHECK_TIMEOUT_MS = 30_000
/** 同时跑的主机数上限（16 台巡检不至于同时建 16 条 SSH 连接） */
export const INSPECTION_HOST_PARALLEL = 4

export function truncateInspectionOutput(output: string): string {
  const text = (output || '').replace(/\r\n/g, '\n')
  if (text.length <= INSPECTION_OUTPUT_MAX_CHARS) return text
  return text.slice(0, INSPECTION_OUTPUT_MAX_CHARS) + `\n…（输出过长，已截断，共 ${text.length} 字）`
}

/** 摘要行：取输出首个非空行，供列表里一眼看结果 */
export function inspectionOutputExcerpt(output: string, maxLen = 120): string {
  const line = (output || '').split('\n').map(l => l.trim()).find(l => l.length > 0) || ''
  return line.length > maxLen ? line.slice(0, maxLen) + '…' : line
}

/** 按检查项的判定规则给一条输出打分：error 由执行层直接写，不走这里 */
export function evaluateInspectionCheck(check: InspectionCheck, output: string): InspectionStatus {
  const text = output || ''
  if (check.expectNonEmpty && text.trim().length === 0) return 'fail'
  if (check.expectContains && !text.includes(check.expectContains)) return 'fail'
  if (check.expectNotContains && text.includes(check.expectNotContains)) return 'fail'
  return 'pass'
}

/** 一轮里某主机某检查项的取键 */
function diffKey(sessionId: string, checkId: string): string {
  return `${sessionId}\u0000${checkId}`
}

/**
 * 两轮结果逐项对比。上一轮为 null 表示首次跑（基线），返回空数组，
 * 调用方用“首次基线”单独提示，不把全部项标成新增。
 */
export function diffInspectionRuns(
  prev: InspectionRun | null,
  next: InspectionRun
): InspectionDiffItem[] {
  if (!prev) return []
  const prevMap = new Map<string, { host: InspectionHostResult; result: InspectionCheckResult }>()
  for (const host of prev.hosts) {
    for (const result of host.results) {
      prevMap.set(diffKey(host.sessionId, result.checkId), { host, result })
    }
  }
  const nextKeys = new Set<string>()
  const items: InspectionDiffItem[] = []
  for (const host of next.hosts) {
    for (const result of host.results) {
      const key = diffKey(host.sessionId, result.checkId)
      nextKeys.add(key)
      const old = prevMap.get(key)
      const base = {
        sessionId: host.sessionId,
        sessionName: host.sessionName,
        host: host.host,
        checkId: result.checkId,
        checkName: result.checkName,
      }
      if (!old) {
        items.push({ ...base, kind: 'added', nextStatus: result.status, nextExcerpt: inspectionOutputExcerpt(result.output) })
        continue
      }
      if (old.result.status !== result.status) {
        items.push({
          ...base,
          kind: 'status-changed',
          prevStatus: old.result.status,
          nextStatus: result.status,
          prevExcerpt: inspectionOutputExcerpt(old.result.output),
          nextExcerpt: inspectionOutputExcerpt(result.output),
        })
        continue
      }
      if (old.result.output !== result.output) {
        items.push({
          ...base,
          kind: 'output-changed',
          prevStatus: old.result.status,
          nextStatus: result.status,
          prevExcerpt: inspectionOutputExcerpt(old.result.output),
          nextExcerpt: inspectionOutputExcerpt(result.output),
        })
      }
    }
  }
  for (const [key, old] of prevMap) {
    if (nextKeys.has(key)) continue
    items.push({
      sessionId: old.host.sessionId,
      sessionName: old.host.sessionName,
      host: old.host.host,
      checkId: old.result.checkId,
      checkName: old.result.checkName,
      kind: 'removed',
      prevStatus: old.result.status,
      prevExcerpt: inspectionOutputExcerpt(old.result.output),
    })
  }
  return items
}

/** 差异项排序：状态翻转最先，其次新增/消失，再次输出变化；同类内按主机、检查名排 */
const DIFF_KIND_ORDER: Record<InspectionDiffKind, number> = {
  'status-changed': 0,
  added: 1,
  removed: 2,
  'output-changed': 3,
  unchanged: 4,
}

export function sortInspectionDiff(items: InspectionDiffItem[]): InspectionDiffItem[] {
  return [...items].sort((a, b) => {
    const byKind = DIFF_KIND_ORDER[a.kind] - DIFF_KIND_ORDER[b.kind]
    if (byKind !== 0) return byKind
    const byHost = a.sessionName.localeCompare(b.sessionName, 'zh-CN')
    if (byHost !== 0) return byHost
    return a.checkName.localeCompare(b.checkName, 'zh-CN')
  })
}

const REPORT_STATUS_LABELS: Record<InspectionStatus, string> = {
  pass: '通过',
  fail: '异常',
  error: '执行失败',
  skipped: '已跳过',
}

const REPORT_DIFF_KIND_LABELS: Record<Exclude<InspectionDiffKind, 'unchanged'>, string> = {
  added: '新增',
  removed: '消失',
  'status-changed': '状态变化',
  'output-changed': '输出变化',
}

function reportTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export interface InspectionReportOptions {
  /** 首次执行（基线轮）：没有上一轮可对比，报告措辞相应调整 */
  isBaseline?: boolean
}

/**
 * 把一轮巡检结果生成 Markdown 报告：标题与概览、变化与异常清单
 * （置顶）、全量结果表、异常与变化项的完整输出（附后）。
 * 输出文本直接用快照里已截断的口径（单项 ≤4000 字），不再二次加工。
 */
export function buildInspectionReport(
  template: InspectionTemplate,
  run: InspectionRun,
  diff: InspectionDiffItem[],
  options: InspectionReportOptions = {}
): string {
  const isBaseline = options.isBaseline === true
  const summary = summarizeInspectionRun(run, diff.length)
  const lines: string[] = []

  lines.push(`# 巡检报告 · ${run.templateName || template.name}`)
  lines.push('')
  lines.push(`- 执行时间：${new Date(run.finishedAt).toLocaleString('zh-CN')}`)
  lines.push(
    `- 主机 ${summary.hostCount} 台 · 检查 ${summary.total} 项：通过 ${summary.pass} / 异常 ${summary.fail} / 执行失败 ${summary.error} / 已跳过 ${summary.total - summary.pass - summary.fail - summary.error}`
  )
  if (isBaseline) {
    lines.push('- 与上一轮对比：首次执行，已存为基线，下轮起对比变化')
  } else if (diff.length > 0) {
    lines.push(`- 与上一轮对比：${diff.length} 处变化`)
  } else {
    lines.push('- 与上一轮对比：无变化')
  }
  lines.push('')

  // 变化与异常清单（置顶）：差异项 + 不在差异里的异常/失败项（去重）
  const sortedDiff = sortInspectionDiff(diff)
  const diffKeys = new Set(sortedDiff.map(d => diffKey(d.sessionId, d.checkId)))
  const anomalies: Array<{ host: InspectionHostResult; result: InspectionCheckResult }> = []
  for (const host of run.hosts) {
    for (const result of host.results) {
      if ((result.status === 'fail' || result.status === 'error') && !diffKeys.has(diffKey(host.sessionId, result.checkId))) {
        anomalies.push({ host, result })
      }
    }
  }
  lines.push('## 变化与异常')
  lines.push('')
  if (isBaseline) {
    lines.push('本轮为基线轮，无上一轮可对比；以下只列本轮异常项。')
    lines.push('')
  }
  if (sortedDiff.length === 0 && anomalies.length === 0) {
    lines.push(isBaseline ? '本轮全部通过，无异常。' : '本轮无变化、无异常。')
    lines.push('')
  }
  for (const item of sortedDiff) {
    const kind = item.kind === 'unchanged' ? '' : REPORT_DIFF_KIND_LABELS[item.kind]
    const status = item.nextStatus ? REPORT_STATUS_LABELS[item.nextStatus] : ''
    lines.push(`- 【${status}】${item.sessionName} · ${item.checkName}${kind ? `（${kind}）` : ''}`)
    if (item.prevExcerpt) lines.push(`  - 上次：${item.prevExcerpt}`)
    if (item.nextExcerpt) lines.push(`  - 本次：${item.nextExcerpt}`)
  }
  for (const { host, result } of anomalies) {
    lines.push(`- 【${REPORT_STATUS_LABELS[result.status]}】${host.sessionName} · ${result.checkName}`)
    const excerpt = inspectionOutputExcerpt(result.output)
    if (excerpt) lines.push(`  - 本次：${excerpt}`)
    if (result.error) lines.push(`  - 错误：${result.error}`)
  }
  if (sortedDiff.length > 0 || anomalies.length > 0) lines.push('')

  // 全量结果表
  lines.push('## 全量结果')
  for (const host of run.hosts) {
    lines.push('')
    lines.push(`### ${host.sessionName} · ${host.host}`)
    lines.push('')
    lines.push('| 检查项 | 状态 | 输出摘要 |')
    lines.push('| --- | --- | --- |')
    for (const result of host.results) {
      const excerpt = inspectionOutputExcerpt(result.output) || (result.error ? result.error : '')
      lines.push(`| ${reportTableCell(result.checkName)} | ${REPORT_STATUS_LABELS[result.status]} | ${reportTableCell(excerpt)} |`)
    }
  }
  lines.push('')

  // 附录：异常与变化项的完整输出（快照口径，已截断）
  const detailKeys = new Set<string>([
    ...sortedDiff.map(d => diffKey(d.sessionId, d.checkId)),
    ...anomalies.map(a => diffKey(a.host.sessionId, a.result.checkId)),
  ])
  const details: Array<{ host: InspectionHostResult; result: InspectionCheckResult }> = []
  for (const host of run.hosts) {
    for (const result of host.results) {
      if (detailKeys.has(diffKey(host.sessionId, result.checkId)) && (result.output || result.error)) {
        details.push({ host, result })
      }
    }
  }
  if (details.length > 0) {
    lines.push('## 输出详情（异常与变化项）')
    for (const { host, result } of details) {
      lines.push('')
      lines.push(`### ${host.sessionName} · ${result.checkName}（${REPORT_STATUS_LABELS[result.status]}）`)
      lines.push('')
      if (result.error) lines.push(`错误：${result.error}`)
      if (result.output) {
        lines.push('```text')
        lines.push(result.output)
        lines.push('```')
      }
    }
    lines.push('')
  }

  return lines.join('\n')
}

export interface InspectionRunSummary {
  total: number
  pass: number
  fail: number
  error: number
  hostCount: number
  changedCount: number
}

export function summarizeInspectionRun(run: InspectionRun, changedCount = 0): InspectionRunSummary {
  let total = 0
  let pass = 0
  let fail = 0
  let error = 0
  for (const host of run.hosts) {
    for (const result of host.results) {
      total += 1
      if (result.status === 'pass') pass += 1
      else if (result.status === 'fail') fail += 1
      else if (result.status === 'error') error += 1
    }
  }
  return { total, pass, fail, error, hostCount: run.hosts.length, changedCount }
}
