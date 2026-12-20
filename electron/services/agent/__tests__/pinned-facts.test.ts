/**
 * 钉死区纯逻辑测试（压缩五期·第一步）。
 *
 * 钉死区的全部价值在「可预期」：钉进去的东西什么时候在、什么时候被淘汰、
 * 淘汰了谁，都必须有确定答案且留痕。这里把容量与淘汰口径逐条钉死。
 */
import { describe, it, expect } from 'vitest'
import {
  MAX_PINNED_FACTS,
  MAX_PINNED_TOKENS,
  pinFact,
  revisePinnedFact,
  unpinFact,
  sanitizePinnedFacts,
  pinnedFactsTokens,
  renderPinnedFactsBlock
} from '../pinned-facts'
import type { PinnedFact } from '@shared/types'

/** 体积可控的事实：n 个 ASCII 字符 ≈ n/4 tokens */
const factOf = (label: string, chars = 40) => `${label}:${'x'.repeat(chars)}`

describe('钉死区 — 钉入与刷新', () => {
  it('钉入分配递增编号，来源与时间戳如实记录', () => {
    const r1 = pinFact([], '口径：付款须发票加截图双证', 'user', 1000)
    expect(r1.ok).toBe(true)
    if (!r1.ok) return
    expect(r1.added).toBe(true)
    expect(r1.fact.id).toBe('pin-1')
    expect(r1.fact.source).toBe('user')
    expect(r1.fact.pinnedAt).toBe(1000)
    expect(r1.evicted).toEqual([])

    const r2 = pinFact(r1.facts, '目标：12 月 19 日上线', 'model', 2000)
    expect(r2.ok && r2.fact.id).toBe('pin-2')
  })

  it('同文重复钉入只刷新不新增；来源只升不降（user 高于 model）', () => {
    const r1 = pinFact([], '红线甲', 'model', 1000)
    if (!r1.ok) throw new Error('setup failed')
    const r2 = pinFact(r1.facts, '红线甲', 'user', 2000)
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r2.added).toBe(false)
    expect(r2.facts).toHaveLength(1)
    expect(r2.facts[0].source).toBe('user')
    expect(r2.facts[0].pinnedAt).toBe(2000)

    // 反过来：user 钉过的，模型再钉不能把来源降回去
    const r3 = pinFact(r2.facts, '红线甲', 'model', 3000)
    expect(r3.ok && r3.facts[0].source).toBe('user')
  })

  it('空正文拒绝；单条超过总预算拒绝且带出体积', () => {
    const empty = pinFact([], '   ', 'user')
    expect(empty.ok).toBe(false)
    if (empty.ok) return
    expect(empty.reason).toBe('empty')

    const huge = pinFact([], 'x'.repeat(9000), 'user') // 2250 tokens > 2048
    expect(huge.ok).toBe(false)
    if (huge.ok || huge.reason !== 'too_large') return
    expect(huge.tokens).toBeGreaterThan(MAX_PINNED_TOKENS)
    expect(huge.facts).toEqual([])
  })

  it('不原地修改传入的数组', () => {
    const before: PinnedFact[] = []
    pinFact(before, '事实一', 'user')
    expect(before).toEqual([])
  })
})

describe('钉死区 — 容量与淘汰', () => {
  it('条数封顶：满员后新钉淘汰最早钉的同级条目，淘汰名单如实带出', () => {
    let facts: PinnedFact[] = []
    for (let i = 1; i <= MAX_PINNED_FACTS; i++) {
      const r = pinFact(facts, factOf(`事实${i}`), 'model', i)
      if (!r.ok) throw new Error('setup failed')
      facts = r.facts
    }
    expect(facts).toHaveLength(MAX_PINNED_FACTS)

    const r = pinFact(facts, factOf('事实51'), 'model', 999)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.facts).toHaveLength(MAX_PINNED_FACTS)
    expect(r.evicted.map(f => f.text)).toEqual([factOf('事实1')])
    expect(r.facts.some(f => f.text === factOf('事实51'))).toBe(true)
    expect(r.facts.some(f => f.text === factOf('事实1'))).toBe(false)
  })

  it('体积封顶：总量超预算时按同样的顺序淘汰到装得下为止', () => {
    // 每条恰好 500 tokens（1999 字节），4 条 = 2000 ≤ 2048；第 5 条进来挤掉最早的 1 条
    const bigFact = (i: number) => 'x'.repeat(1996) + '##' + i
    let facts: PinnedFact[] = []
    for (let i = 1; i <= 4; i++) {
      const r = pinFact(facts, bigFact(i), 'model', i)
      if (!r.ok) throw new Error('setup failed')
      facts = r.facts
    }
    expect(pinnedFactsTokens(facts)).toBe(2000)

    const r = pinFact(facts, bigFact(5), 'model', 5)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.evicted.map(f => f.text)).toEqual([bigFact(1)])
    expect(pinnedFactsTokens(r.facts)).toBe(2000)
  })

  it('优先级：用户钉的先于模型自钉的被保留——满员淘汰先出模型自钉的', () => {
    let facts: PinnedFact[] = []
    // 先钉 1 条用户事实，再钉满模型事实
    const u = pinFact(facts, '用户红线', 'user', 1)
    if (!u.ok) throw new Error('setup failed')
    facts = u.facts
    for (let i = 1; i <= MAX_PINNED_FACTS - 1; i++) {
      const r = pinFact(facts, factOf(`模型事实${i}`), 'model', 100 + i)
      if (!r.ok) throw new Error('setup failed')
      facts = r.facts
    }
    expect(facts).toHaveLength(MAX_PINNED_FACTS)

    const r = pinFact(facts, '新模型事实', 'model', 9999)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // 被淘汰的是最早的模型事实，不是更早钉入的用户红线
    expect(r.evicted.map(f => f.text)).toEqual([factOf('模型事实1')])
    expect(r.facts.some(f => f.text === '用户红线')).toBe(true)
  })

  it('全是用户钉的且已满：模型自钉的新条目被自己挤掉，结果如实带出', () => {
    let facts: PinnedFact[] = []
    for (let i = 1; i <= MAX_PINNED_FACTS; i++) {
      const r = pinFact(facts, factOf(`用户事实${i}`), 'user', i)
      if (!r.ok) throw new Error('setup failed')
      facts = r.facts
    }
    const r = pinFact(facts, '模型想钉的', 'model', 9999)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.evicted.map(f => f.text)).toEqual(['模型想钉的'])
    expect(r.facts.some(f => f.text === '模型想钉的')).toBe(false)
    expect(r.facts).toHaveLength(MAX_PINNED_FACTS)
  })

  it('用户新钉可以挤掉模型自钉的：优先级在新条目一侧同样成立', () => {
    let facts: PinnedFact[] = []
    for (let i = 1; i <= MAX_PINNED_FACTS; i++) {
      const r = pinFact(facts, factOf(`模型事实${i}`), 'model', i)
      if (!r.ok) throw new Error('setup failed')
      facts = r.facts
    }
    const r = pinFact(facts, '用户新红线', 'user', 9999)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.evicted.map(f => f.text)).toEqual([factOf('模型事实1')])
    expect(r.facts.some(f => f.text === '用户新红线')).toBe(true)
  })
})

describe('钉死区 — 取消与恢复', () => {
  it('按编号与按全文都能取消；找不到返回 null 且不动原清单', () => {
    let facts: PinnedFact[] = []
    for (const text of ['事实甲', '事实乙', '事实丙']) {
      const r = pinFact(facts, text, 'user')
      if (!r.ok) throw new Error('setup failed')
      facts = r.facts
    }
    const byId = unpinFact(facts, 'pin-2')
    expect(byId.removed?.text).toBe('事实乙')
    expect(byId.facts.map(f => f.text)).toEqual(['事实甲', '事实丙'])

    const byText = unpinFact(byId.facts, '事实丙')
    expect(byText.removed?.text).toBe('事实丙')

    const miss = unpinFact(byText.facts, '不存在的事实')
    expect(miss.removed).toBeNull()
    expect(miss.facts.map(f => f.text)).toEqual(['事实甲'])
  })

  it('落盘恢复收形状：坏条目整条丢弃、重复编号只留第一条', () => {
    const clean = sanitizePinnedFacts([
      { id: 'pin-1', text: '好事实', source: 'user', pinnedAt: 5 },
      { id: 'pin-1', text: '重复编号', source: 'user', pinnedAt: 6 },
      { id: 'pin-2', text: '', source: 'user', pinnedAt: 7 },
      { id: 'pin-3', text: '来源非法', source: 'admin', pinnedAt: 8 },
      { text: '没有编号', source: 'user', pinnedAt: 9 },
      'not-an-object',
      null
    ])
    // 来源非法的整条丢弃——出处不明的事实不许被悄悄改挂到 model 名下
    expect(clean).toEqual([{ id: 'pin-1', text: '好事实', source: 'user', pinnedAt: 5 }])
    expect(sanitizePinnedFacts(undefined)).toEqual([])
  })

  it('改一句：编号、来源、钉入时间不动；正文换成新的', () => {
    const pinned = pinFact([], '上线日 2026-12-19', 'user', 5)
    if (!pinned.ok) throw new Error('setup failed')
    const revised = revisePinnedFact(pinned.facts, pinned.fact.id, '  上线日改到 2026-12-20  ')
    expect(revised.ok).toBe(true)
    if (!revised.ok) return
    expect(revised.fact).toEqual({
      id: pinned.fact.id,
      text: '上线日改到 2026-12-20',
      source: 'user',
      pinnedAt: 5,
    })
  })

  it('改一句：空的、找不到的、和另一条重复的、单条超预算的，都不改原清单', () => {
    const pinned = pinFact([], '保留原文', 'user', 1)
    if (!pinned.ok) throw new Error('setup failed')
    const other = pinFact(pinned.facts, '另一条', 'model', 2)
    if (!other.ok) throw new Error('setup failed')
    expect(revisePinnedFact(other.facts, other.fact.id, '   ').ok).toBe(false)
    const missing = revisePinnedFact(other.facts, 'pin-missing', '新的')
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toBe('not_found')
    const duplicate = revisePinnedFact(other.facts, other.fact.id, '保留原文')
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.reason).toBe('duplicate')
    const tooLong = revisePinnedFact(other.facts, pinned.fact.id, 'x'.repeat(20_000))
    expect(tooLong.ok).toBe(false)
    if (!tooLong.ok) expect(tooLong.reason).toBe('too_large')
    expect(tooLong.facts.map(f => f.text)).toEqual(['保留原文', '另一条'])
  })

  it('渲染：空区不占位；非空逐条逐字列出', () => {
    expect(renderPinnedFactsBlock([])).toBe('')
    const block = renderPinnedFactsBlock([
      { id: 'pin-1', text: '编号 IT2025164 不得写错', source: 'user', pinnedAt: 1 },
      { id: 'pin-2', text: '上线日 2026-12-19', source: 'model', pinnedAt: 2 }
    ])
    expect(block).toContain('编号 IT2025164 不得写错')
    expect(block).toContain('上线日 2026-12-19')
    expect(block.split('\n').filter(l => l.startsWith('- '))).toHaveLength(2)
  })
})
