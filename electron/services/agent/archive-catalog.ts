/**
 * 归档目录（压缩五期·第一步）：历次压缩归档在上下文里的索引。
 *
 * 现行上下文里只有最新一份归档的编号露在小结标记头里，更早的归档编号埋在
 * 历次小结里，模型事实上找不到。这份目录由代码在每次压缩重建小结消息时
 * 机械拼在尾部：每份归档一行（编号 / 时间 / 一句话大意 / 规模 / 条数），
 * 编号与 recall(archive_id, message_index, offset) 的寻址一一对得上。
 *
 * 目录自身也占上下文，总体积硬封顶；超限时降级顺序固定：先去掉老归档的
 * 大意，再把最老的一批合并成一行只列编号——编号必须留全（可发现性是目录
 * 存在的意义），最新一份永远完整。
 *
 * 设计依据：electron/services/agent/SPEC.md「压缩极限处理·第一步（压缩五期）」。
 */
import { t } from './i18n'
import { estimateTextTokens } from './token-estimate'

/** 归档目录总体积上限（tokens）。目录是索引不是正文，千级封顶。 */
export const ARCHIVE_CATALOG_BUDGET_TOKENS = 1000
/** 一句话大意的最大字数（超出截断）。 */
export const ARCHIVE_GIST_MAX_CHARS = 80

/** 目录渲染所需的归档最小信息（规模由调用方用窗口同一把尺估算后传入）。 */
export interface ArchiveCatalogEntry {
  id: string
  timestamp: number
  summary: string
  messageCount: number
  approxTokens: number
}

/**
 * 从归档摘要里取一句话大意：第一个有实质内容的行——跳过段标题行（## 开头）
 * 与「无 / None」占位行，去掉条目符号，折叠空白，超长截断。
 * 摘要是散文时就是它的第一句行。取不到返回空串（该行就不带大意）。
 */
export function archiveGist(summary: string): string {
  if (!summary) return ''
  for (const rawLine of summary.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#')) continue
    if (line === '无' || line === 'None') continue
    const body = line
      .replace(/^[-*]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!body) continue
    return body.length > ARCHIVE_GIST_MAX_CHARS ? `${body.slice(0, ARCHIVE_GIST_MAX_CHARS)}…` : body
  }
  return ''
}

/** 目录里的时间写法：本地时间到分钟（不用 locale 格式化，保证各环境输出一致）。 */
export function formatCatalogTime(timestamp: number): string {
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function catalogLine(entry: ArchiveCatalogEntry, withGist: boolean): string {
  const parts = [entry.id, formatCatalogTime(entry.timestamp)]
  if (withGist) {
    const gist = archiveGist(entry.summary)
    if (gist) parts.push(gist)
  }
  parts.push(`~${entry.approxTokens.toLocaleString()} tokens`)
  parts.push(t('agent.compress_catalog_messages', { count: entry.messageCount }))
  return `- ${parts.join(' | ')}`
}

function renderBlock(lines: string[]): string {
  return `${t('agent.compress_catalog_heading')}\n${lines.join('\n')}`
}

/**
 * 渲染整份归档目录（按归档先后顺序，最新在最后）。没有归档返回空串（不拼）。
 * 降级在函数内完成：返回的文本保证不超过 ARCHIVE_CATALOG_BUDGET_TOKENS
 * （极端情形——编号多到合并行本身都超限——返回合并行版本并接受略超，
 * 编号留全优先于预算，见模块头注释）。
 */
export function renderArchiveCatalog(entries: readonly ArchiveCatalogEntry[]): string {
  if (entries.length === 0) return ''

  // 第一级：全部完整行
  let lines = entries.map(e => catalogLine(e, true))
  if (estimateTextTokens(renderBlock(lines)) <= ARCHIVE_CATALOG_BUDGET_TOKENS) {
    return renderBlock(lines)
  }

  // 第二级：从最老的开始逐条去掉大意（最新一份不动），到达标为止
  lines = entries.map((e, i) => catalogLine(e, i === entries.length - 1))
  if (estimateTextTokens(renderBlock(lines)) <= ARCHIVE_CATALOG_BUDGET_TOKENS) {
    return renderBlock(lines)
  }

  // 第三级：最老的一批合并成一行只列编号，保留的尾部仍逐行（不带大意，最新带大意）
  for (let k = 1; k <= entries.length - 1; k++) {
    const older = entries.slice(0, k)
    const rest = entries.slice(k)
    const merged = `- ${t('agent.compress_catalog_older', {
      count: older.length,
      ids: older.map(e => e.id).join(', ')
    })}`
    const candidate = [merged, ...rest.map((e, i) => catalogLine(e, i === rest.length - 1))]
    if (estimateTextTokens(renderBlock(candidate)) <= ARCHIVE_CATALOG_BUDGET_TOKENS) {
      return renderBlock(candidate)
    }
    lines = candidate
  }
  return renderBlock(lines)
}
