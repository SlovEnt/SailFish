/**
 * 钉死区（压缩五期·第一步）：关键事实的钉入 / 取消 / 淘汰 / 渲染的纯逻辑。
 *
 * 钉死的事实由代码逐字携带穿过每次压缩——不进摘要合并、不经模型改写，
 * 渲染时原样拼回小结消息尾部。这里只放可单测的确定性逻辑：容量与淘汰
 * 都在这里裁决，淘汰结果随返回值带出，调用方负责记日志与告知，绝不无声挤掉。
 *
 * 与程序核对补入「关键原文」段的通道（programmaticVerifySummary，200 条封顶）
 * 是两回事：那边补的是形态 token 的兜底，这边钉的是成句的事实（口径、目标、
 * 未决事项、关键编号），互不合并、互不占用额度。
 *
 * 设计依据：electron/services/agent/SPEC.md「压缩极限处理·第一步（压缩五期）」。
 */
import type { PinnedFact } from '@shared/types'
import { t } from './i18n'
import { estimateTextTokens } from './token-estimate'

/** 钉死区条数上限。钉死是给极少数硬事实的，几十条量级封顶防它膨胀成第二份摘要。 */
export const MAX_PINNED_FACTS = 50
/**
 * 钉死区总体积上限（tokens）。取向与评估一致：不超过摘要预算上限（8192）的 25%。
 * 钉死区是每次请求都要全额带上的固定开销，必须有硬顶。
 */
export const MAX_PINNED_TOKENS = 2048

/** 优先级数值：越大越晚被淘汰。用户亲口钉的高于模型自钉的。 */
function sourceRank(source: PinnedFact['source']): number {
  return source === 'user' ? 1 : 0
}

/** 一条事实的体积（tokens 估算，与窗口预算同一把尺）。 */
export function pinnedFactTokens(fact: Pick<PinnedFact, 'text'>): number {
  return estimateTextTokens(fact.text)
}

/** 钉死区当前总体积（tokens 估算）。 */
export function pinnedFactsTokens(facts: readonly PinnedFact[]): number {
  return facts.reduce((sum, f) => sum + pinnedFactTokens(f), 0)
}

/** 这场下一个钉死条目编号。看已有最大号，不看条数，避免缺号时撞上旧 ID（与归档编号同一口径）。 */
export function nextPinnedFactId(facts: readonly PinnedFact[]): string {
  let max = 0
  for (const fact of facts) {
    if (!fact.id.startsWith('pin-')) continue
    const n = Number(fact.id.slice(4))
    if (Number.isInteger(n) && n > max) max = n
  }
  return `pin-${max + 1}`
}

export type PinFactResult =
  | {
      ok: true
      facts: PinnedFact[]
      /** 本次实际在册的条目（新钉的或被刷新的） */
      fact: PinnedFact
      /** true = 新钉入；false = 同文已在册，只是刷新了时间与来源 */
      added: boolean
      /** 为腾地方被淘汰的条目（按淘汰先后）；调用方必须留痕，不许默默丢 */
      evicted: PinnedFact[]
    }
  | { ok: false; reason: 'empty'; facts: PinnedFact[] }
  | {
      ok: false
      reason: 'too_large'
      /** 这条事实本身的体积（tokens 估算） */ tokens: number
      facts: PinnedFact[]
    }

/**
 * 钉入一条事实。规则（全部确定性，不靠模型自觉）：
 * - 正文为空 → 拒绝（reason: 'empty'）；
 * - 单条体积超过钉死区总预算 → 拒绝（reason: 'too_large'）——一条巨文钉进来
 *   会把整个钉死区顶爆，这种只能进归档/摘要，不能进钉死区；
 * - 同文已在册 → 不新增，只刷新 pinnedAt，来源只升不降（user 覆盖 model）；
 * - 超出条数或体积上限时淘汰：先淘汰优先级低的（model 先于 user），
 *   同级淘汰 pinnedAt 最早的；刚钉入的条目若自身就是最低优先级且区已满，
 *   可能被自己挤掉——此时 added 为真但 fact 不在 facts 里，evicted 含它，
 *   调用方据此如实告知，不假装钉成功了。
 */
export function pinFact(
  current: readonly PinnedFact[],
  text: string,
  source: PinnedFact['source'],
  now: number = Date.now()
): PinFactResult {
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, reason: 'empty', facts: [...current] }
  const tokens = estimateTextTokens(trimmed)
  if (tokens > MAX_PINNED_TOKENS) {
    return { ok: false, reason: 'too_large', tokens, facts: [...current] }
  }

  const facts = [...current]
  const existingIdx = facts.findIndex(f => f.text === trimmed)
  let fact: PinnedFact
  let added = false
  if (existingIdx !== -1) {
    const prev = facts[existingIdx]
    fact = {
      ...prev,
      pinnedAt: now,
      source: sourceRank(source) > sourceRank(prev.source) ? source : prev.source
    }
    facts[existingIdx] = fact
  } else {
    fact = { id: nextPinnedFactId(facts), text: trimmed, source, pinnedAt: now }
    facts.push(fact)
    added = true
  }

  const evicted: PinnedFact[] = []
  while (facts.length > MAX_PINNED_FACTS || pinnedFactsTokens(facts) > MAX_PINNED_TOKENS) {
    // 淘汰候选：优先级最低、同级最早钉的
    let victimIdx = 0
    for (let i = 1; i < facts.length; i++) {
      const cand = facts[i]
      const victim = facts[victimIdx]
      if (
        sourceRank(cand.source) < sourceRank(victim.source) ||
        (sourceRank(cand.source) === sourceRank(victim.source) && cand.pinnedAt < victim.pinnedAt)
      ) {
        victimIdx = i
      }
    }
    evicted.push(facts[victimIdx])
    facts.splice(victimIdx, 1)
  }

  return { ok: true, facts, fact, added, evicted }
}

export type RevisePinnedFactResult =
  | { ok: true; facts: PinnedFact[]; fact: PinnedFact }
  | {
      ok: false
      reason: 'empty' | 'not_found' | 'too_large' | 'duplicate'
      facts: PinnedFact[]
      tokens?: number
    }

/**
 * 改一条已经钉着的事实的正文。编号、来源、钉入时间都不动
 * （改一句不该把它变成「最新钉的」、也不该把用户钉的降成模型钉的）。
 * 改长了装不下时，先按原淘汰规则挤掉别人；挤完仍装不下，或会把自己挤掉，
 * 就整次拒绝、原清单不动。和另一条正文完全相同也不改，免得两行变成一行还看不出是哪次改的。
 */
export function revisePinnedFact(
  current: readonly PinnedFact[],
  id: string,
  text: string
): RevisePinnedFactResult {
  const facts = current.map(f => ({ ...f }))
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, reason: 'empty', facts }
  const idx = facts.findIndex(f => f.id === id)
  if (idx === -1) return { ok: false, reason: 'not_found', facts }
  const tokens = estimateTextTokens(trimmed)
  if (tokens > MAX_PINNED_TOKENS) {
    return { ok: false, reason: 'too_large', tokens, facts }
  }
  if (facts.some(f => f.id !== id && f.text === trimmed)) {
    return { ok: false, reason: 'duplicate', facts }
  }

  const next = facts.map(f => (f.id === id ? { ...f, text: trimmed } : f))
  const evictable = () => next.findIndex(f => f.id !== id)
  while (next.length > MAX_PINNED_FACTS || pinnedFactsTokens(next) > MAX_PINNED_TOKENS) {
    let victimIdx = evictable()
    if (victimIdx === -1) return { ok: false, reason: 'too_large', tokens, facts }
    for (let i = victimIdx + 1; i < next.length; i++) {
      if (next[i].id === id) continue
      const cand = next[i]
      const victim = next[victimIdx]
      if (
        sourceRank(cand.source) < sourceRank(victim.source) ||
        (sourceRank(cand.source) === sourceRank(victim.source) && cand.pinnedAt < victim.pinnedAt)
      ) {
        victimIdx = i
      }
    }
    next.splice(victimIdx, 1)
  }
  const fact = next.find(f => f.id === id)
  if (!fact) return { ok: false, reason: 'too_large', tokens, facts }
  return { ok: true, facts: next, fact }
}

/** 取消钉死：按条目 ID 或正文精确匹配。返回是否移除了、移除的是哪条。 */
export function unpinFact(
  current: readonly PinnedFact[],
  match: string
): { facts: PinnedFact[]; removed: PinnedFact | null } {
  const key = match.trim()
  const idx = current.findIndex(f => f.id === key || f.text === key)
  if (idx === -1) return { facts: [...current], removed: null }
  const facts = [...current]
  const [removed] = facts.splice(idx, 1)
  return { facts, removed }
}

/** 从落盘记录恢复时收形状：只收字段齐全的条目，坏数据整条丢弃（不许一条坏数据毁掉整场恢复）；重复编号只留第一条。 */
export function sanitizePinnedFacts(raw: unknown): PinnedFact[] {
  if (!Array.isArray(raw)) return []
  const facts: PinnedFact[] = []
  const seenIds = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const f = item as Partial<PinnedFact>
    if (typeof f.id !== 'string' || !f.id || seenIds.has(f.id)) continue
    if (typeof f.text !== 'string' || !f.text.trim()) continue
    if (f.source !== 'user' && f.source !== 'model') continue
    seenIds.add(f.id)
    facts.push({
      id: f.id,
      text: f.text,
      source: f.source,
      pinnedAt: Number.isFinite(f.pinnedAt) ? (f.pinnedAt as number) : 0
    })
  }
  return facts
}

/**
 * 把钉死区渲染成拼在小结消息尾部的文本块：标题 + 逐条原文。
 * 由 doCompress 在每次重建小结消息时机械拼上——模型写的小结正文里没有这一块，
 * 它也不进归档存的那份摘要，格式契约不受影响。空区返回空串（不拼）。
 */
export function renderPinnedFactsBlock(facts: readonly PinnedFact[]): string {
  if (facts.length === 0) return ''
  const lines = facts.map(f => `- ${f.text}`)
  return `${t('agent.compress_pinned_heading')}\n${lines.join('\n')}`
}
