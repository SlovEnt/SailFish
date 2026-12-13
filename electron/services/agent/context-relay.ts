/**
 * 原地接力（压缩五期·第二步）的纯逻辑：交接单格式契约与接力标记。
 *
 * 接力 = 同一个对话窗口内，底层上下文在干净节点整体换新：接力前的对话
 * 整体归档（编号续走），新上下文以一条接力消息起步——交接单 + 钉死事实 +
 * 归档目录（后两块由 ContextWindowManager 机械拼，与小结消息同一套拼法，
 * 不进交接单正文）。本文件只管交接单正文的格式与接力标记头，不碰 run。
 *
 * 交接单四段是与摘要四段并列的另一份格式契约：生成提示词
 * （agent.compress_relay_prompt）与这里的解析/渲染按段标题咬合，改一处同步另一处。
 */
import { getLocale } from './i18n'

// ==================== 交接单四段 ====================

/** 交接单的四段（顺序固定）。 */
export type HandoverSectionKey = 'goal' | 'done' | 'pending' | 'values'

export const HANDOVER_SECTION_KEYS: HandoverSectionKey[] = ['goal', 'done', 'pending', 'values']

/** 两套段标题都认：生成按当前语言，解析中英都吃（历史交接单可能是另一种语言写的）。 */
const HANDOVER_TITLES: Record<HandoverSectionKey, { 'zh-CN': string; 'en-US': string }> = {
  goal: { 'zh-CN': '当前任务目标', 'en-US': 'Current goal' },
  done: { 'zh-CN': '已完成', 'en-US': 'Done' },
  pending: { 'zh-CN': '未完成步骤', 'en-US': 'Pending steps' },
  values: { 'zh-CN': '关键现场值', 'en-US': 'Key values' }
}

const HANDOVER_TITLE_TO_KEY = new Map<string, HandoverSectionKey>()
for (const key of HANDOVER_SECTION_KEYS) {
  HANDOVER_TITLE_TO_KEY.set(HANDOVER_TITLES[key]['zh-CN'], key)
  HANDOVER_TITLE_TO_KEY.set(HANDOVER_TITLES[key]['en-US'], key)
}

/** 当前语言下某段的标题行。 */
export function handoverSectionHeading(key: HandoverSectionKey): string {
  return `## ${HANDOVER_TITLES[key][getLocale()]}`
}

/** 当前语言下「本段无内容」的占位词（与提示词契约一致）。 */
function emptySectionWord(): string {
  return getLocale() === 'en-US' ? 'None' : '无'
}

/**
 * 把任意文本按交接单四段标题切开。认不出的段返回空串；一个标题都没认出时
 * 四段全空（调用方据此判定「不是结构化交接单」）。
 */
export function parseHandoverNote(text: string): Record<HandoverSectionKey, string> {
  const sections: Record<HandoverSectionKey, string> = { goal: '', done: '', pending: '', values: '' }
  const lines = text.split('\n')
  let current: HandoverSectionKey | null = null
  const buf: string[] = []
  const flush = () => {
    if (current) sections[current] = buf.join('\n').trim()
    buf.length = 0
  }
  for (const line of lines) {
    // 只认恰好二级的标题行（### 子标题是正文的一部分，不切段）
    const m = /^##(?!#)\s*(.+?)\s*$/.exec(line)
    const key = m ? HANDOVER_TITLE_TO_KEY.get(m[1]) : undefined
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

/** 文本里是否至少认得出一段交接单标题。 */
export function hasHandoverSections(text: string): boolean {
  return text.split('\n').some(line => {
    const m = /^##(?!#)\s*(.+?)\s*$/.exec(line)
    return m ? HANDOVER_TITLE_TO_KEY.has(m[1]) : false
  })
}

/** 按四段顺序拼回交接单文本（段标题用当前语言，空段补占位词）。 */
export function renderHandoverNote(sections: Record<HandoverSectionKey, string>): string {
  const empty = emptySectionWord()
  return HANDOVER_SECTION_KEYS
    .map(key => `${handoverSectionHeading(key)}\n${sections[key].trim() || empty}`)
    .join('\n\n')
}

/**
 * 把模型产物规范化成交接单：认得出段的按段归位渲染；一个段都没认出时
 * 原文原样保留、不强套结构——散文交接单也是交接单，硬拆反而丢信息。
 */
export function normalizeHandoverNote(text: string): string {
  const trimmed = text.trim()
  if (!hasHandoverSections(trimmed)) return trimmed
  return renderHandoverNote(parseHandoverNote(trimmed))
}

// ==================== 接力标记 ====================

/**
 * 接力消息正文的固定标记头。与小结标记头（COMPRESSED_SUMMARY_MARKER_RE）
 * 刻意区分：接力消息不是增量小结的锚点，增量压缩不认它——接力后的第一次
 * 压缩走全量路径（SPEC 已定这条取舍）。
 */
const RELAY_MARKER_RE = /^\[上下文已原地接力，归档 ID: "(ca-\d+)"。/

/** 接力标记头（单行，含取回提示；交接单正文接在它后面）。 */
export function buildRelayMarker(archiveId: string): string {
  return (
    `[上下文已原地接力，归档 ID: "${archiveId}"。接力前的全部对话已归档，` +
    `如需查看原始内容，请调用 recall(archive_id: "${archiveId}")。以下是交接单。]`
  )
}

/** 是接力消息则返回其归档 ID，否则 null。 */
export function parseRelayArchiveId(content: string | null | undefined): string | null {
  if (!content) return null
  const match = RELAY_MARKER_RE.exec(content)
  return match ? match[1] : null
}

// ==================== 模板兜底 ====================

/**
 * 摘要服务不可用时的模板交接单（与 buildEmergencySummary 同一先例：硬编码
 * 中文、只陈述事实）。它不假装知道任务进展：目标取第一条真实用户原话，
 * 未完成步骤只给出「按归档原文继续」的取回路径——原文已整段归档，
 * 接手者 recall 一次就能看到停在哪里，比编一份像模像样的清单安全。
 */
export function buildFallbackHandoverNote(input: {
  /** 第一条真实用户消息原文（目标段的来源）；没有则目标段写占位词 */
  firstUserText?: string
  /** 本次接力归档的消息条数 */
  archivedMessageCount: number
  /** 本次接力的归档编号 */
  archiveId: string
}): string {
  const goal = input.firstUserText?.trim()
  // 段标题写死中文（与 buildEmergencySummary 的硬编码先例一致）：兜底文本
  // 本身是中文，标题随语言渲染只会拼出中英混排；解析侧中英都认，不受影响。
  return [
    `## 当前任务目标\n${goal ? goal.slice(0, 500) : '无'}`,
    `## 已完成\n（交接单由系统按模板生成：摘要服务本次不可用）接力前的 ${input.archivedMessageCount} 条对话已整体归档为 ${input.archiveId}。`,
    `## 未完成步骤\n按归档原文继续：先 recall(archive_id: "${input.archiveId}") 查看接力前最后的用户要求与进行中的步骤，再接着做。`,
    `## 关键现场值\n无`
  ].join('\n\n')
}
