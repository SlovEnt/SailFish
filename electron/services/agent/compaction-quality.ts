/**
 * 压缩四期摘要引擎：分块并行 / 结构化四段 / 双遍校验回补的纯逻辑部分。
 *
 * 这里只放可单测的确定性逻辑：切块（按回合边界装箱）、结构化分段的解析与
 * 规范化、关键事实的抽取与逐字核对、模型校验补丁的解析与应用、并发池。
 * 真正调模型的部分在 ContextWindowManager 里，经 deps 的 summarizeSegment
 * 原语进来——引擎不直接依赖 Agent，宿主没提供原语时整条四期管线自动退回
 * 三期单遍路径。
 *
 * 设计依据：electron/services/agent/SPEC.md「摘要质量极致化（压缩四期）」。
 */
import type { AiMessage } from '../ai.service'
import { t, getLocale } from './i18n'
import { createLogger } from '../../utils/logger'

const log = createLogger('CompactionQuality')

/** 待摘段总字数超过这个值才切块；小历史走单遍，避免无谓开销。可经 deps 覆盖。 */
export const COMPACTION_CHUNK_THRESHOLD_CHARS = 60000
/** 单块字数上限：块再大，分块摘要自己又啃不动。可经 deps 覆盖。 */
export const COMPACTION_CHUNK_MAX_CHARS = 30000
/** 分块摘要的并发上限。可经 deps 覆盖。 */
export const COMPACTION_CHUNK_CONCURRENCY = 3
/** 块摘要失败时的原文摘录总字数（首尾各半）。 */
export const COMPACTION_CHUNK_PLACEHOLDER_CHARS = 1200
/**
 * 滚动预摘要的增长阈值：距上次预摘要覆盖点新增的可压缩内容超过这个字数，
 * 就在后台把预摘要往前滚一截。可经 deps 覆盖。
 */
export const COMPACTION_ROLLING_GROWTH_CHARS = 20000

/** 四期能力开关（由 config 注入；缺省全开）。 */
export interface CompactionQualityFlags {
  chunking: boolean
  structured: boolean
  verify: boolean
  rolling: boolean
}

export const DEFAULT_COMPACTION_QUALITY_FLAGS: CompactionQualityFlags = {
  chunking: true,
  structured: true,
  verify: true,
  rolling: true
}

/** 四期可调常量（生产用缺省值，测试可经 deps 注入更小的值）。 */
export interface CompactionQualityTunables {
  chunkThresholdChars: number
  chunkMaxChars: number
  chunkConcurrency: number
  rollingGrowthChars: number
}

export const DEFAULT_COMPACTION_QUALITY_TUNABLES: CompactionQualityTunables = {
  chunkThresholdChars: COMPACTION_CHUNK_THRESHOLD_CHARS,
  chunkMaxChars: COMPACTION_CHUNK_MAX_CHARS,
  chunkConcurrency: COMPACTION_CHUNK_CONCURRENCY,
  rollingGrowthChars: COMPACTION_ROLLING_GROWTH_CHARS
}

// ==================== 结构化五段（四期四段 + 五期大意段） ====================

/**
 * 结构化摘要的段（顺序固定）。前四段是四期的细段；第五段「历史大意」是
 * 五期第二步加的降精度：较老的内容从细段降入此段、只留一句话级。
 * 大意段是增量格式：为空时不渲染——存量四段旧摘要解析/渲染往返逐字不变，
 * 只有真有内容降进来时摘要才长出第五段。
 */
export type SummarySectionKey = 'decided' | 'facts' | 'open' | 'verbatim' | 'gist'

export const SUMMARY_SECTION_KEYS: SummarySectionKey[] = ['decided', 'facts', 'open', 'verbatim', 'gist']

/** 两套段标题都认：生成按当前语言，解析中英都吃（历史摘要可能是另一种语言写的）。 */
const SECTION_TITLES: Record<SummarySectionKey, { 'zh-CN': string; 'en-US': string }> = {
  decided: { 'zh-CN': '已定事项', 'en-US': 'Decided' },
  facts: { 'zh-CN': '关键事实', 'en-US': 'Key facts' },
  open: { 'zh-CN': '未完成事项', 'en-US': 'Open items' },
  verbatim: { 'zh-CN': '关键原文', 'en-US': 'Verbatim facts' },
  gist: { 'zh-CN': '历史大意', 'en-US': 'Earlier history' }
}

const TITLE_TO_KEY = new Map<string, SummarySectionKey>()
for (const key of SUMMARY_SECTION_KEYS) {
  TITLE_TO_KEY.set(SECTION_TITLES[key]['zh-CN'], key)
  TITLE_TO_KEY.set(SECTION_TITLES[key]['en-US'], key)
}

/** 当前语言下某段的标题行。 */
export function summarySectionHeading(key: SummarySectionKey): string {
  return `## ${SECTION_TITLES[key][getLocale()]}`
}

/** 当前语言下「本段无内容」的占位词（与提示词契约一致）。 */
function emptySectionWord(): string {
  return getLocale() === 'en-US' ? 'None' : '无'
}

/**
 * 把任意摘要文本按四段标题切开。认不出的段返回空串；一个标题都没认出时
 * 四段全空（调用方据此判定「不是结构化产物」）。
 */
export function parseStructuredSummary(text: string): Record<SummarySectionKey, string> {
  const sections: Record<SummarySectionKey, string> = { decided: '', facts: '', open: '', verbatim: '', gist: '' }
  const lines = text.split('\n')
  let current: SummarySectionKey | null = null
  const buf: string[] = []
  const flush = () => {
    if (current) sections[current] = buf.join('\n').trim()
    buf.length = 0
  }
  for (const line of lines) {
    // 只认恰好二级的标题行（### 子标题是正文的一部分，不切段）
    const m = /^##(?!#)\s*(.+?)\s*$/.exec(line)
    const key = m ? TITLE_TO_KEY.get(m[1]) : undefined
    if (key) {
      flush()
      current = key
      continue
    }
    if (current) buf.push(line)
  }
  flush()
  return sections
}

/** 文本里是否至少认得出一段结构化标题。 */
export function hasStructuredSections(text: string): boolean {
  return text.split('\n').some(line => {
    const m = /^##(?!#)\s*(.+?)\s*$/.exec(line)
    return m ? TITLE_TO_KEY.has(m[1]) : false
  })
}

/**
 * 按段顺序拼回摘要文本（段标题用当前语言）。前四段永远齐全（空段补占位词）；
 * 大意段只在有内容时才渲染——这是它作为增量格式的兼容口径：没有内容降进
 * 大意段的摘要（含全部存量旧摘要）渲染结果与四期逐字一致。
 */
export function renderStructuredSummary(sections: Record<SummarySectionKey, string>): string {
  const empty = emptySectionWord()
  // 容忍缺段的记录（旧代码/旧测试按四段构造的对象字面量）：缺哪段按空段渲染，
  // 大意段缺失即按无大意处理——渲染器不许因为增量格式的新段对旧形态入参崩掉
  const keys = SUMMARY_SECTION_KEYS.filter(key => key !== 'gist' || (sections.gist ?? '').trim().length > 0)
  return keys
    .map(key => `${summarySectionHeading(key)}\n${(sections[key] ?? '').trim() || empty}`)
    .join('\n\n')
}

/**
 * 把模型产物规范化成固定分段——段齐全由这一步用代码保证，不靠模型自觉：
 * 认得出段的按段归位；一个段都没认出时全文进「关键事实」段（散文摘要最接近
 * 的归宿），其余段补占位词。
 */
export function normalizeStructuredSummary(text: string): string {
  const trimmed = text.trim()
  if (!hasStructuredSections(trimmed)) {
    return renderStructuredSummary({ decided: '', facts: trimmed, open: '', verbatim: '', gist: '' })
  }
  return renderStructuredSummary(parseStructuredSummary(trimmed))
}

/** 往某一段末尾追加条目行（条目自带「- 」也行、不带也行，统一成「- 」）。 */
export function appendToSection(
  sections: Record<SummarySectionKey, string>,
  key: SummarySectionKey,
  items: string[]
): void {
  const empty = emptySectionWord()
  const existing = sections[key].trim() === empty ? '' : sections[key].trim()
  const lines = items.map(item => {
    const body = item.trim().replace(/^[-*]\s*/, '')
    return body ? `- ${body}` : ''
  }).filter(Boolean)
  if (lines.length === 0) return
  sections[key] = existing ? `${existing}\n${lines.join('\n')}` : lines.join('\n')
}

// ==================== 段级降精（压缩五期·第二步） ====================

/**
 * 降精启用线一：已有归档份数。本次合并将生成第 N+1 份归档，N 达到这个数
 * （即第 3 份起）启用——评估口径：覆盖率从第 3–5 次压缩起跌破 2%，摘要
 * 已由「记录」退化为「提纲」，衰减区从这里开始算。
 */
export const GIST_ACTIVATION_MIN_ARCHIVES = 2
/** 降精启用线二：覆盖率（摘要预算 tokens ÷ 累计归档 tokens）低于此值启用。 */
export const GIST_ACTIVATION_MAX_COVERAGE = 0.02
/** 启用降精后，细段（已定事项 + 关键事实）合计占摘要预算字数的份额上限。 */
export const GIST_DETAIL_SHARE = 0.5
/** 大意段自身占摘要预算字数的份额上限。 */
export const GIST_SECTION_SHARE = 0.3
/** 大意段里一句话的字数上限（与归档目录的一句话大意同一量级）。 */
export const GIST_LINE_MAX_CHARS = 80

/** 降精触发判定（量化口径见 SPEC「压缩极限处理·第二步」）。 */
export function shouldDegradeSummary(input: {
  /** 本次合并之前已有的归档份数 */
  priorArchiveCount: number
  /** 已有归档的累计规模（tokens 估算） */
  priorArchivedTokens: number
  /** 摘要预算（tokens） */
  summaryBudgetTokens: number
}): boolean {
  if (input.priorArchiveCount >= GIST_ACTIVATION_MIN_ARCHIVES) return true
  if (input.priorArchivedTokens > 0 && input.summaryBudgetTokens > 0) {
    return input.summaryBudgetTokens / input.priorArchivedTokens < GIST_ACTIVATION_MAX_COVERAGE
  }
  return false
}

/** 把一段正文收成一句话：折叠空白，在字数上限内找句末标点断句，找不到就硬截断加省略号。 */
export function gistOneSentence(text: string): string {
  const body = text.replace(/\s+/g, ' ').trim()
  if (body.length <= GIST_LINE_MAX_CHARS) return body
  const window = body.slice(0, GIST_LINE_MAX_CHARS)
  const cut = Math.max(window.lastIndexOf('。'), window.lastIndexOf('；'))
  if (cut >= 20) return window.slice(0, cut + 1)
  return `${window}…`
}

/** 段内容的条目行（去掉空行与占位词行）；保留原始行形（带不带「- 」都原样）。 */
function sectionItemLines(content: string): string[] {
  const empty = emptySectionWord()
  return content
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && l !== empty)
}

/** 条目正文（剥掉条目符号），逐字沿用判定与一句话化都以它为准。 */
function itemBody(line: string): string {
  return line.replace(/^[-*]\s*/, '').trim()
}

export interface SummaryAgingResult {
  summary: string
  /** 从细段搬进大意段的条数 */
  movedCount: number
  /** 大意段封顶时丢掉的最老条数（丢的只是大意行，原文在归档里） */
  droppedCount: number
}

/**
 * 段级降精：把细段里较老的内容降入「历史大意」段。确定性规则（不靠模型自觉）：
 *
 * - 只搬「逐字沿用」的条目：本轮细段（已定事项 / 关键事实）里与上次小结同段
 *   逐字相同的行。模型本轮重写过的条目视为仍然活跃，不动。
 * - 只在细段合计超出份额（GIST_DETAIL_SHARE × 预算字数）时才搬，从关键事实段
 *   最老的条目先搬（已定事项相对更硬，后搬）；搬够到份额内为止。
 * - 「未完成事项」「关键原文」永不降精：未完成降了就没人知道要做，关键原文
 *   是逐字地板。
 * - 大意段封顶（GIST_SECTION_SHARE × 预算字数）：超限先把全部大意行截成
 *   一句话，仍超限才从最老一行起丢弃并计数（调用方记日志）。
 * - active 为 false 时不搬移，只做大意段封顶（格式不变量，任何时候都成立）。
 * - 没有任何变化时原样返回入参字符串，不做解析/渲染往返——存量摘要零风险。
 *
 * 执行点在摘要管线末端（规范化与双遍校验之后）：程序核对的逐字补入不会
 * 把刚降精的内容补回细段；且大意段里出现过的 token 在核对时算「已在册」。
 */
export function degradeStructuredSummary(
  summary: string,
  input: { previousSummary: string | null; budgetChars: number; active: boolean }
): SummaryAgingResult {
  const unchanged: SummaryAgingResult = { summary, movedCount: 0, droppedCount: 0 }
  if (!hasStructuredSections(summary) || input.budgetChars <= 0) return unchanged
  const sections = parseStructuredSummary(summary)
  let movedCount = 0
  let droppedCount = 0
  let changed = false

  // —— 搬移：启用降精且有上次小结可比对时才发生 ——
  if (input.active && input.previousSummary && hasStructuredSections(input.previousSummary)) {
    const prev = parseStructuredSummary(input.previousSummary)
    const detailAllowance = Math.floor(input.budgetChars * GIST_DETAIL_SHARE)
    let detailChars = sections.decided.length + sections.facts.length
    const gistLines = sectionItemLines(sections.gist)
    for (const key of ['facts', 'decided'] as const) {
      if (detailChars <= detailAllowance) break
      const prevBodies = new Set(sectionItemLines(prev[key]).map(itemBody))
      if (prevBodies.size === 0) continue
      const kept: string[] = []
      for (const line of sectionItemLines(sections[key])) {
        if (detailChars > detailAllowance && prevBodies.has(itemBody(line))) {
          gistLines.push(`- ${gistOneSentence(itemBody(line))}`)
          detailChars -= line.length + 1
          movedCount++
          changed = true
        } else {
          kept.push(line)
        }
      }
      sections[key] = kept.join('\n')
    }
    if (movedCount > 0) sections.gist = gistLines.join('\n')
  }

  // —— 大意段封顶：格式不变量，启用与否都执行 ——
  const gistCap = Math.floor(input.budgetChars * GIST_SECTION_SHARE)
  let gistLines = sectionItemLines(sections.gist)
  if (gistLines.length > 0 && gistLines.join('\n').length > gistCap) {
    gistLines = gistLines.map(line => `- ${gistOneSentence(itemBody(line))}`)
    changed = true
    while (gistLines.length > 1 && gistLines.join('\n').length > gistCap) {
      gistLines.shift()
      droppedCount++
    }
    if (gistLines.join('\n').length > gistCap) {
      // 只剩一行仍超限：把这一行硬截到封顶字数（大意行而已，原文在归档）
      gistLines = [`- ${gistLines[0].replace(/^[-*]\s*/, '').slice(0, Math.max(0, gistCap - 2))}…`]
    }
    sections.gist = gistLines.join('\n')
  }

  if (!changed) return unchanged
  return { summary: renderStructuredSummary(sections), movedCount, droppedCount }
}

// ==================== 切块 ====================

/** 一条消息的正文字数（切块装箱的度量）。 */
export function messageChars(msg: AiMessage): number {
  let n = msg.content?.length ?? 0
  if (msg.tool_calls) {
    for (const call of msg.tool_calls) n += (call.function?.arguments?.length ?? 0) + (call.function?.name?.length ?? 0)
  }
  return n
}

export function messagesChars(messages: AiMessage[]): number {
  return messages.reduce((sum, m) => sum + messageChars(m), 0)
}

/**
 * 把消息序列切成「原子组」：断点只允许落在组与组之间，保证工具调用序列不被拆散。
 * 组界规则：
 * - 一条真实 user 消息起一组（一个任务/回合的起头）；
 * - 一条带 tool_calls 的 assistant 与其后连续的 tool 结果合为一组；
 * - 其余消息各自成组（纯文本 assistant、系统注入消息等）。
 */
export function splitIntoTurnGroups(messages: AiMessage[]): AiMessage[][] {
  const groups: AiMessage[][] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      const group = [msg]
      const pending = new Set(msg.tool_calls.map(c => c.id))
      i++
      while (i < messages.length && pending.size > 0) {
        const next = messages[i]
        group.push(next)
        if (next.role === 'tool' && next.tool_call_id) pending.delete(next.tool_call_id)
        i++
      }
      groups.push(group)
      continue
    }
    groups.push([msg])
    i++
  }
  return groups
}

/**
 * 按回合边界把待摘段切块：原子组贪心装箱，每块不超过 maxChars。
 * 单个原子组自身就超限时自成一块（不再细拆——拆了会拆散工具序列，
 * 那一块交给摘要调用自己处理，超限由调用方的拟合检查兜底）。
 * 断点优先落在真实 user 消息起头的组之前（装箱时若下一组是 user 起头
 * 且当前块已过半箱，提前收块，让块界尽量对齐任务界）。
 */
export function chunkMessages(messages: AiMessage[], maxChars: number): AiMessage[][] {
  if (messages.length === 0) return []
  const groups = splitIntoTurnGroups(messages)
  const chunks: AiMessage[][] = []
  let current: AiMessage[] = []
  let currentChars = 0
  const flush = () => {
    if (current.length > 0) chunks.push(current)
    current = []
    currentChars = 0
  }
  for (const group of groups) {
    const groupChars = messagesChars(group)
    const startsWithUser = group[0].role === 'user' && !group[0]._systemInjected
    if (current.length > 0 && currentChars + groupChars > maxChars) {
      flush()
    } else if (current.length > 0 && startsWithUser && currentChars > maxChars / 2 && currentChars + groupChars > maxChars * 0.75) {
      // 块界对齐任务界：下一组是新任务起头、当前块已装过半且再装就接近上限时提前收块
      flush()
    }
    current.push(...group)
    currentChars += groupChars
  }
  flush()
  return chunks
}

/** 并发池：最多 concurrency 个任务同时跑，结果按输入顺序回。单个任务抛错由调用方在任务内自行兜底。 */
export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** 块摘要失败时的原文摘录占位：首尾各半 + 失败明示（合并时模型能看见这块没摘成）。 */
export function buildChunkPlaceholder(chunk: AiMessage[], index: number, total: number): string {
  const text = chunk
    .map(m => (typeof m.content === 'string' ? m.content : ''))
    .filter(Boolean)
    .join('\n')
  const half = Math.floor(COMPACTION_CHUNK_PLACEHOLDER_CHARS / 2)
  const excerpt = text.length <= COMPACTION_CHUNK_PLACEHOLDER_CHARS
    ? text
    : `${text.slice(0, half)}\n……\n${text.slice(text.length - half)}`
  return t('agent.compress_chunk_placeholder', { index: index + 1, total, excerpt })
}

// ==================== 关键事实抽取与逐字核对 ====================

/**
 * 从文本里抽「易错关键信息」候选：IP、日期时间、金额/带单位数值、路径、
 * 版本号、长数字串、UUID、key=value。只抽形态明确的，裸小数字不抽
 * （噪声太大，逐个核对反而会把摘要灌满）。
 * 返回去重后的 token 列表，并剔除被更长 token 完全包含的短 token
 * （如日期里的时间部分）。
 */
export function extractKeyFacts(text: string): string[] {
  if (!text) return []
  // 廉价预筛：关键事实必然含数字或 . : / = \ 之一，只对含这些字符的
  // 空白分隔片段跑正则。长工具输出里的大片填充文本（日志噪声、重复字符）
  // 就此跳过——否则「贪心词组 + 稀有点号」一类正则会在长串上反复回溯，
  // 43 万字样本实测能慢到 10 秒以上。命中片段的后一片段一并保留：
  // 「176 字节」这类数字与单位被空格分开时，单位在后一片段里。
  // 代价：key = value 带空格的写法、含空格的路径抽不到，
  // 核对是兜底不是唯一防线，可接受。
  const segments = text.split(/\s+/)
  const kept: string[] = []
  for (let i = 0; i < segments.length; i++) {
    if (/[\d.:/=\\]/.test(segments[i])) {
      kept.push(segments[i])
      if (i + 1 < segments.length) kept.push(segments[i + 1])
    }
  }
  const haystack = kept.join(' ')
  if (!haystack) return []
  const patterns: RegExp[] = [
    /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, // IPv4（可带端口）
    /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b/g, // 日期（可带时间）
    /\b\d{1,2}:\d{2}:\d{2}\b/g, // 时分秒
    /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, // UUID
    /(?:[A-Za-z]:\\|\/)(?:[^\s"'「」“”,，;；、）)\]]){1,200}/g, // 文件路径（Windows 盘符或 POSIX）
    /\b[\w-]{1,100}(?:\.[\w-]{1,60}){1,4}\.(?:md|ts|tsx|js|jsx|json|txt|log|ya?ml|toml|docx|xlsx|csv|sh|py|sql|conf|ini)\b/g, // 带扩展名的文件名
    /\bv?\d+\.\d+\.\d+(?:\.\d+)?\b/g, // 版本号
    /\d[\d,]*(?:\.\d+)?\s*(?:万元|亿元|元|美元|%|％|GB|MB|KB|TB|字节|毫秒|秒|分钟|小时|天|台|条|次|人|户|笔|个)/g, // 带单位数值
    /[\w.-]{1,80}\s*=\s*[^\s,;，；、]{1,120}/g, // key=value
    /\b\d{6,}\b/g // 长数字串（单号/ID 等）
  ]
  const found = new Set<string>()
  for (const pattern of patterns) {
    for (const match of haystack.matchAll(pattern)) {
      const token = match[0].trim()
      if (token.length >= 2) found.add(token)
    }
  }
  const all = [...found]
  return all.filter(token => !all.some(other => other !== token && other.includes(token)))
}

/** token 在文本中的一小段上下文（前后各约 30 字），补入摘要时帮读者定位。 */
export function factContext(text: string, token: string): string {
  const idx = text.indexOf(token)
  if (idx === -1) return token
  const start = Math.max(0, idx - 30)
  const end = Math.min(text.length, idx + token.length + 30)
  const snippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return snippet
}

export interface ProgrammaticCheckResult {
  summary: string
  /** 从源里检出、摘要缺失、已补入的关键信息条数 */
  addedCount: number
  /** 关键原文段里源中不存在、已剔除的数值 token 数 */
  removedCount: number
}

/**
 * 程序化逐字核对（双遍校验的确定性兜底，不依赖模型）：
 * 1. 补入：源历史里抽到的关键信息，凡终版摘要全文里逐字找不到的，
 *    连同一小段原文上下文补进「关键原文」段（散文摘要则补在文末）。
 * 2. 剔除：仅对「关键原文」段——逐行抽 token，源里不存在的 token 从行内
 *    删掉，行被删空则整行去掉。散文段不做反向剔除：转述里算出来的数
 *    （百分比、计数汇总）本来就不在原文里，误伤比漏网更糟。
 */
export function programmaticVerifySummary(summary: string, sourceText: string): ProgrammaticCheckResult {
  const sourceFacts = extractKeyFacts(sourceText)
  let result = summary
  let removedCount = 0

  const structured = hasStructuredSections(result)
  if (structured) {
    const sections = parseStructuredSummary(result)
    const keptLines: string[] = []
    for (const line of sections.verbatim.split('\n')) {
      if (!line.trim()) continue
      let next = line
      for (const token of extractKeyFacts(line)) {
        if (!sourceText.includes(token)) {
          next = next.split(token).join('')
          removedCount++
        }
      }
      next = next.replace(/[-*]\s*$/, '').trimEnd()
      if (next.replace(/^[-*]\s*/, '').trim().length > 0) keptLines.push(next)
    }
    sections.verbatim = keptLines.join('\n')
    result = renderStructuredSummary(sections)
  }

  // 补入条数封顶：关键信息多到这个量级，摘要本身已经写坏了，
  // 全补进来只会把小结灌爆；按源中出现顺序取前面的，超限记日志
  const MAX_PROGRAM_ADDED_FACTS = 200
  const missingAll = sourceFacts.filter(token => !result.includes(token))
  const missing = missingAll.slice(0, MAX_PROGRAM_ADDED_FACTS)
  if (missingAll.length > missing.length) {
    log.warn(`Programmatic summary check: ${missingAll.length} missing key facts exceed the cap ${MAX_PROGRAM_ADDED_FACTS}, adding the first ${missing.length}`)
  }
  if (missing.length > 0) {
    const items = missing.map(token => {
      const ctx = factContext(sourceText, token)
      return ctx !== token ? `${token}（原文：「${ctx}」）` : token
    })
    if (structured) {
      const sections = parseStructuredSummary(result)
      const note = t('agent.compress_program_added_facts')
      appendToSection(sections, 'verbatim', [note, ...items])
      result = renderStructuredSummary(sections)
    } else {
      const note = t('agent.compress_program_added_facts')
      result = `${result.trim()}\n\n${note}\n${items.map(item => `- ${item}`).join('\n')}`
    }
    log.info(`Programmatic summary check: added ${items.length} missing key facts`)
  }
  if (removedCount > 0) {
    log.info(`Programmatic summary check: removed ${removedCount} verbatim tokens not present in source`)
  }
  return { summary: result, addedCount: missing.length, removedCount }
}

// ==================== 模型校验补丁 ====================

/** 模型校验产出的补丁：补漏项（按段分组）+ 纠正（原文写法 → 小结写法）。 */
export interface SummaryPatch {
  additions: Partial<Record<SummarySectionKey, string[]>>
  corrections: Array<{ sourceText: string; summaryText: string }>
}

/** 补丁段标题（中英都认，与校验提示词的输出契约一致）。 */
const PATCH_ADDITIONS_TITLES = new Set(['补漏项', 'Additions'])
const PATCH_CORRECTIONS_TITLES = new Set(['纠正', 'Corrections'])

/**
 * 解析校验调用的输出。认不出任何补丁段、或只有哨兵行（无补丁 / NO_PATCH）
 * 时返回空补丁——解析失败与「没有问题」同等对待，绝不因为解析问题毁掉摘要。
 */
export function parseSummaryPatch(text: string): SummaryPatch {
  const patch: SummaryPatch = { additions: {}, corrections: [] }
  if (!text?.trim()) return patch
  const lines = text.split('\n')
  let mode: 'additions' | 'corrections' | null = null
  let currentSection: SummarySectionKey | null = null
  for (const line of lines) {
    // 先判三级标题（补漏项的段名分组），否则会被二级标题正则误吞
    const h3 = /^###\s*(.+?)\s*$/.exec(line)
    if (h3) {
      if (mode === 'additions') {
        const key = TITLE_TO_KEY.get(h3[1])
        if (key) currentSection = key
      }
      continue
    }
    const h2 = /^##(?!#)\s*(.+?)\s*$/.exec(line)
    if (h2) {
      if (PATCH_ADDITIONS_TITLES.has(h2[1])) { mode = 'additions'; currentSection = null; continue }
      if (PATCH_CORRECTIONS_TITLES.has(h2[1])) { mode = 'corrections'; currentSection = null; continue }
      // 补漏项内部的段名小标题也可能是 ## 形式
      const key = TITLE_TO_KEY.get(h2[1])
      if (key && mode === 'additions') { currentSection = key; continue }
      mode = null
      continue
    }
    const item = /^[-*]\s+(.+)$/.exec(line.trim())
    if (!item) continue
    if (mode === 'additions') {
      // 没写段名分组的补漏项默认进「关键事实」段——总比丢掉强
      const key = currentSection ?? 'facts'
      ;(patch.additions[key] ??= []).push(item[1].trim())
    } else if (mode === 'corrections') {
      const m = /[「"](.+?)[」"]\s*(?:→|->)\s*[「"](.+?)[」"]/.exec(item[1])
      if (m) patch.corrections.push({ sourceText: m[1], summaryText: m[2] })
    }
  }
  return patch
}

/**
 * 把补丁应用到摘要上：纠正做逐字替换（小结里的写法在摘要中逐字存在、
 * 且与原文写法不同才换，防误伤）；补漏项按段追加。
 * 摘要是结构化产物时按段处理；散文摘要的补漏项统一追加到文末。
 * 返回应用后的摘要与实际生效的条数。
 */
export function applySummaryPatch(
  summary: string,
  patch: SummaryPatch
): { summary: string; appliedCount: number } {
  let applied = 0
  let result = summary
  for (const { sourceText, summaryText } of patch.corrections) {
    if (sourceText === summaryText || summaryText.length < 2) continue
    if (result.includes(summaryText)) {
      result = result.split(summaryText).join(sourceText)
      applied++
    }
  }
  const additionEntries = Object.entries(patch.additions) as Array<[SummarySectionKey, string[]]>
  if (additionEntries.length > 0) {
    if (hasStructuredSections(result)) {
      const sections = parseStructuredSummary(result)
      for (const [key, items] of additionEntries) {
        const fresh = items.filter(item => !result.includes(item.trim().replace(/^[-*]\s*/, '')))
        if (fresh.length > 0) {
          appendToSection(sections, key, fresh)
          applied += fresh.length
        }
      }
      result = renderStructuredSummary(sections)
    } else {
      const flat = additionEntries.flatMap(([, items]) => items)
      const fresh = flat.filter(item => !result.includes(item.trim().replace(/^[-*]\s*/, '')))
      if (fresh.length > 0) {
        result = `${result.trim()}\n${fresh.map(item => `- ${item.trim().replace(/^[-*]\s*/, '')}`).join('\n')}`
        applied += fresh.length
      }
    }
  }
  return { summary: result, appliedCount: applied }
}
