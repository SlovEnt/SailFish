/**
 * 压缩四期摘要引擎（compaction-quality.ts）纯逻辑测试：
 * 切块边界与工具序列完整性、结构化四段的解析/规范化、关键事实抽取与
 * 程序化逐字核对、模型校验补丁的解析与应用、并发池。
 */
import { describe, it, expect } from 'vitest'
import type { AiMessage } from '../../ai.service'
import {
  chunkMessages,
  splitIntoTurnGroups,
  runWithConcurrency,
  buildChunkPlaceholder,
  parseStructuredSummary,
  normalizeStructuredSummary,
  renderStructuredSummary,
  hasStructuredSections,
  extractKeyFacts,
  programmaticVerifySummary,
  parseSummaryPatch,
  applySummaryPatch
} from '../compaction-quality'

const user = (content: string): AiMessage => ({ role: 'user', content })
const asst = (content: string): AiMessage => ({ role: 'assistant', content })
const asstTool = (id: string, body = ''): AiMessage => ({
  role: 'assistant',
  content: body,
  tool_calls: [{ id, type: 'function', function: { name: 'exec', arguments: '{}' } }]
})
const tool = (id: string, content: string): AiMessage => ({ role: 'tool', tool_call_id: id, content })

describe('切块', () => {
  it('工具调用组不被拆散：tool 结果永远跟在自己的 assistant 后面', () => {
    const msgs: AiMessage[] = [
      user('查一下'),
      asstTool('a', ''),
      tool('a', 'X'.repeat(500)),
      asstTool('b', ''),
      tool('b', 'Y'.repeat(500)),
      asst('结论')
    ]
    const groups = splitIntoTurnGroups(msgs)
    expect(groups.map(g => g.length)).toEqual([1, 2, 2, 1])
    const chunks = chunkMessages(msgs, 600)
    for (const chunk of chunks) {
      const ids = new Set(chunk.flatMap(m => (m.tool_calls ?? []).map(c => c.id)))
      for (const m of chunk) {
        if (m.role === 'tool') expect(ids.has(m.tool_call_id!)).toBe(true)
      }
    }
  })

  it('每块不超过上限（单个原子组超限时自成一块）', () => {
    const msgs: AiMessage[] = [
      user('任务一'),
      asst('A'.repeat(300)),
      user('任务二'),
      asst('B'.repeat(300)),
      user('任务三'),
      asst('C'.repeat(2000))
    ]
    const chunks = chunkMessages(msgs, 700)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    const sizes = chunks.map(c => c.reduce((n, m) => n + (m.content?.length ?? 0), 0))
    // 前面的块守上限；最后一块是单个超限原子组（2000 字答复），自成一块允许超
    expect(sizes[0]).toBeLessThanOrEqual(700)
    expect(sizes[sizes.length - 1]).toBe(2000)
    // 顺序与完整性：拼回去等于原文
    expect(chunks.flat()).toEqual(msgs)
  })

  it('空输入返回空', () => {
    expect(chunkMessages([], 100)).toEqual([])
  })
})

describe('并发池', () => {
  it('结果按输入顺序回，并发不超过上限', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const results = await runWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(r => setTimeout(r, 5))
      inFlight--
      return n * 10
    })
    expect(results).toEqual([10, 20, 30, 40, 50])
    expect(maxInFlight).toBeLessThanOrEqual(2)
  })
})

describe('结构化四段', () => {
  it('散文摘要规范化：全文进关键事实段，四段齐全', () => {
    const out = normalizeStructuredSummary('做完了三件事，结论是系统正常。')
    const sections = parseStructuredSummary(out)
    expect(sections.facts).toContain('做完了三件事')
    expect(hasStructuredSections(out)).toBe(true)
    expect(out).toContain('## 已定事项')
    expect(out).toContain('## 关键事实')
    expect(out).toContain('## 未完成事项')
    expect(out).toContain('## 关键原文')
  })

  it('已有分段的按段归位，缺的段补占位', () => {
    const out = normalizeStructuredSummary('## 已定事项\n- 端口用 3306\n\n## 关键原文\n- 10.2.10.180')
    const sections = parseStructuredSummary(out)
    expect(sections.decided).toContain('端口用 3306')
    expect(sections.verbatim).toContain('10.2.10.180')
    expect(sections.open).toBe('无')
  })

  it('英文标题同样认得出、拼得回', () => {
    const sections = parseStructuredSummary('## Decided\n- Use port 3306\n\n## Verbatim facts\n- 10.2.10.180')
    expect(sections.decided).toContain('Use port 3306')
    expect(sections.verbatim).toContain('10.2.10.180')
    const rendered = renderStructuredSummary({ decided: 'a', facts: '', open: '', verbatim: '', gist: '' })
    expect(rendered).toContain('a')
  })
})

describe('关键事实抽取', () => {
  it('各类形态都抽得到，裸小数字不抽', () => {
    const text = [
      '主库在 10.2.10.180:2881，VIP 是 10.2.10.196',
      '同步差 176 字节，膨胀率 98.3%，处理了 12 个进程',
      'license 2026-12-31 到期，金额 619,658.15 元',
      '备份在 /data/backup 目录，版本 v11.16.0，port=3306',
      '开了 3 次会，第 2 次'
    ].join('\n')
    const facts = extractKeyFacts(text)
    expect(facts).toContain('10.2.10.180:2881')
    expect(facts).toContain('10.2.10.196')
    expect(facts).toContain('176 字节')
    expect(facts).toContain('98.3%')
    expect(facts).toContain('12 个')
    expect(facts).toContain('2026-12-31')
    expect(facts).toContain('619,658.15 元')
    expect(facts).toContain('/data/backup')
    expect(facts).toContain('v11.16.0')
    expect(facts).toContain('port=3306')
    expect(facts).not.toContain('3')
    expect(facts).not.toContain('2')
  })

  it('长填充文本不回溯爆炸（43 万字 2 秒内抽完）', () => {
    const pad = (head: string, n: number) => head + 'x'.repeat(Math.max(0, n - head.length))
    const parts: string[] = []
    for (let i = 0; i < 32; i++) parts.push(pad(`巡检输出${i}`, 8400))
    for (let i = 0; i < 40; i++) parts.push(pad(`历史任务${i}答复`, 2000))
    const text = parts.join('\n')
    const started = Date.now()
    extractKeyFacts(text)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('程序化逐字核对', () => {
  const SOURCE = '主库 10.2.10.180 同步差 176 字节；VIP 10.2.10.196；license 2026-12-31 到期；备份目录 /data/backup。'

  it('补入摘要缺失的关键信息（带原文上下文）', () => {
    const summary = '## 已定事项\n无\n\n## 关键事实\n主库同步正常。\n\n## 未完成事项\n无\n\n## 关键原文\n- 10.2.10.180'
    const { summary: out, addedCount } = programmaticVerifySummary(summary, SOURCE)
    expect(addedCount).toBeGreaterThan(0)
    expect(out).toContain('10.2.10.196')
    expect(out).toContain('2026-12-31')
    expect(out).toContain('/data/backup')
    expect(out).toContain('176 字节')
  })

  it('剔除关键原文段里源中不存在的数值，不动散文段', () => {
    const summary = '## 已定事项\n无\n\n## 关键事实\n同步差约 200 字节（转述估算）。\n\n## 未完成事项\n无\n\n## 关键原文\n- 主库 10.2.10.180\n- 备库 10.2.10.199\n- 同步差 176 字节'
    const { summary: out, removedCount } = programmaticVerifySummary(summary, SOURCE)
    expect(removedCount).toBeGreaterThan(0)
    expect(out).not.toContain('10.2.10.199')
    expect(out).toContain('10.2.10.180')
    // 散文段的转述数字不在剔除范围
    expect(out).toContain('200 字节')
  })

  it('散文摘要：缺失项追加到文末，不做反向剔除', () => {
    const { summary: out } = programmaticVerifySummary('主库同步正常，备库 10.2.10.199 也提了一句。', SOURCE)
    expect(out).toContain('10.2.10.196')
    expect(out).toContain('10.2.10.199')
  })
})

describe('模型校验补丁', () => {
  it('解析补漏项（按段分组）与纠正', () => {
    const patch = parseSummaryPatch([
      '## 补漏项',
      '### 未完成事项',
      '- license 续期还没办',
      '### 关键原文',
      '- VIP 10.2.10.196',
      '## 纠正',
      '- 「176 字节」→「167 字节」'
    ].join('\n'))
    expect(patch.additions.open).toEqual(['license 续期还没办'])
    expect(patch.additions.verbatim).toEqual(['VIP 10.2.10.196'])
    expect(patch.corrections).toEqual([{ sourceText: '176 字节', summaryText: '167 字节' }])
  })

  it('哨兵与空输出都是空补丁', () => {
    expect(parseSummaryPatch('无补丁')).toEqual({ additions: {}, corrections: [] })
    expect(parseSummaryPatch('NO_PATCH')).toEqual({ additions: {}, corrections: [] })
    expect(parseSummaryPatch('')).toEqual({ additions: {}, corrections: [] })
    expect(parseSummaryPatch('模型胡言乱语没有段')).toEqual({ additions: {}, corrections: [] })
  })

  it('应用补丁：纠正逐字替换、补漏项进对应段、已有的不重复补', () => {
    const summary = '## 已定事项\n无\n\n## 关键事实\n同步差 167 字节。\n\n## 未完成事项\n无\n\n## 关键原文\n- 10.2.10.180'
    const { summary: out, appliedCount } = applySummaryPatch(summary, {
      additions: { open: ['license 续期还没办'], verbatim: ['10.2.10.180'] },
      corrections: [{ sourceText: '176 字节', summaryText: '167 字节' }]
    })
    expect(out).toContain('176 字节')
    expect(out).not.toContain('167 字节')
    expect(parseStructuredSummary(out).open).toContain('license 续期还没办')
    // 关键原文里已有的不重复追加
    expect(out.split('10.2.10.180').length - 1).toBe(1)
    expect(appliedCount).toBe(2)
  })

  it('纠正的原文写法与小结写法相同、或小结里根本没有该写法时不生效', () => {
    const summary = '## 关键事实\n同步差 176 字节。'
    const { appliedCount } = applySummaryPatch(summary, {
      additions: {},
      corrections: [
        { sourceText: '176 字节', summaryText: '176 字节' },
        { sourceText: '999 字节', summaryText: '888 字节' }
      ]
    })
    expect(appliedCount).toBe(0)
  })
})

describe('块失败占位', () => {
  it('占位文案明示摘要失败并带原文摘录', () => {
    const text = buildChunkPlaceholder([user('开头内容'), asst('结尾内容')], 1, 4)
    expect(text).toContain('摘要失败')
    expect(text).toContain('开头内容')
    expect(text).toContain('结尾内容')
  })
})
