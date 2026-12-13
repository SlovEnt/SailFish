/**
 * 归档目录纯逻辑测试（压缩五期·第一步）。
 *
 * 目录的契约：编号与 recall 寻址一一对得上、总体积封顶、超限降级时
 * 编号留全（可发现性优先）、最新一份永远完整。
 */
import { describe, it, expect } from 'vitest'
import {
  ARCHIVE_CATALOG_BUDGET_TOKENS,
  archiveGist,
  formatCatalogTime,
  renderArchiveCatalog,
  type ArchiveCatalogEntry
} from '../archive-catalog'
import { estimateTextTokens } from '../token-estimate'

const entry = (n: number, gist = `第${n}份归档的大意说明`): ArchiveCatalogEntry => ({
  id: `ca-${n}`,
  timestamp: 1765000000000 + n * 60000,
  summary: `## 已定事项\n- ${gist}\n## 关键事实\n- 若干`,
  messageCount: 10 + n,
  approxTokens: 1000 + n
})

describe('归档目录 — 大意提取', () => {
  it('跳过段标题与占位行，取第一个实质行并去掉条目符号', () => {
    expect(archiveGist('## 已定事项\n无\n## 关键事实\n- 真正的第一句在这里')).toBe(
      '真正的第一句在这里'
    )
    expect(archiveGist('散文摘要第一行就是大意\n第二行')).toBe('散文摘要第一行就是大意')
    expect(archiveGist('## 只有标题\n无')).toBe('')
    expect(archiveGist('')).toBe('')
  })

  it('超长大意截断到上限并带省略号', () => {
    const gist = archiveGist('长'.repeat(200))
    expect(gist.endsWith('…')).toBe(true)
    expect(gist.length).toBe(81)
  })
})

describe('归档目录 — 渲染与预算', () => {
  it('无归档不渲染；单份归档一行齐全（编号/时间/大意/规模/条数）', () => {
    expect(renderArchiveCatalog([])).toBe('')
    const out = renderArchiveCatalog([entry(1)])
    const line = out.split('\n').find(l => l.startsWith('- ca-1'))
    expect(line).toBeTruthy()
    expect(line).toContain(formatCatalogTime(1765000000000 + 60000))
    expect(line).toContain('第1份归档的大意说明')
    expect(line).toContain('~1,001 tokens')
    expect(line).toContain('11')
  })

  it('超预算先降级：老归档去掉大意、最新一份保留，编号逐行留全', () => {
    const entries = Array.from({ length: 30 }, (_, i) => entry(i + 1, '长'.repeat(80)))
    const out = renderArchiveCatalog(entries)
    expect(estimateTextTokens(out)).toBeLessThanOrEqual(ARCHIVE_CATALOG_BUDGET_TOKENS)
    // 30 份都在，逐行可寻址
    for (let n = 1; n <= 30; n++) {
      expect(out).toMatch(new RegExp(`- ca-${n}(?![0-9])`))
    }
    // 最新一份的大意还在；最老一份的大意已被降级去掉
    const lines = out.split('\n')
    const last = lines.find(l => l.startsWith('- ca-30'))
    const first = lines.find(l => l.startsWith('- ca-1 '))
    expect(last).toContain('长')
    expect(first).not.toContain('长')
  })

  it('再超预算合并最老一批只列编号：全部编号仍可发现，最新一份完整', () => {
    const entries = Array.from({ length: 120 }, (_, i) => entry(i + 1))
    const out = renderArchiveCatalog(entries)
    expect(estimateTextTokens(out)).toBeLessThanOrEqual(ARCHIVE_CATALOG_BUDGET_TOKENS)
    for (let n = 1; n <= 120; n++) {
      expect(out, `ca-${n} 应可在目录中找到`).toMatch(new RegExp(`ca-${n}(?![0-9])`))
    }
    const last = out.split('\n').find(l => l.startsWith('- ca-120'))
    expect(last).toContain('第120份归档的大意说明')
    // 最老的编号进了合并行（不再是独立行）
    expect(out.split('\n').some(l => l.startsWith('- ca-1 '))).toBe(false)
  })
})
