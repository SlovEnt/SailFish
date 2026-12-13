/**
 * 报告片纯逻辑单测：红黄分级、遗留比对（新发/持续/恢复/加重/减轻）、
 * 报告生成（报告头版本与「未能确认最新」落字、完整性、未巡逐条、勾连
 * 降级、待授权清单、补巡留痕）、alert 构建（红即时/黄攒批/恢复/日报、
 * 持续异常不进即时）。夹具形态与引擎 InspectionRun 快照一致（第二/三棒
 * 联调形态：通过/异常/未巡·待授权/勾连降级/补巡后各至少一例）。
 */
import { describe, it, expect } from 'vitest'
import type { InspectionItemRun, InspectionRun } from '../inspection-engine'
import type { VersionSyncResult } from '../inspection-pack.service'
import {
  buildDailyDigestAlert,
  buildRunAlerts,
  classifyItemSeverity,
  compareRunResults,
  generateReportMarkdown,
  toStoredRunResult,
  type StoredRunResult
} from '../inspection-report'

function item(partial: Partial<InspectionItemRun> & { itemId: string }): InspectionItemRun {
  return {
    name: partial.itemId,
    component: 'DB',
    tier: '必查',
    execMode: 'parallel',
    hosts: ['10.0.0.1'],
    status: 'passed',
    ...partial
  }
}

function run(partial: Partial<InspectionRun> & { items: InspectionItemRun[] }): InspectionRun {
  const items = partial.items
  return {
    id: 'run-test-1',
    packageName: '金证做市商系统',
    packageVersion: 'v20261213.01',
    planId: 'premarket',
    planLabel: '盘前套餐',
    planRecommended: true,
    executorName: 'stub',
    status: 'finished',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_060_000,
    summary: {
      total: items.length,
      planned: items.filter(i => i.reason !== 'disabled' && i.reason !== 'not-in-plan').length,
      passed: items.filter(i => i.status === 'passed').length,
      abnormal: items.filter(i => i.status === 'abnormal').length,
      notInspected: items.filter(i => i.status === 'not-inspected').length,
      pending: 0,
      running: 0
    },
    ...partial
  }
}

const unreachableSync: VersionSyncResult = {
  packageName: '金证做市商系统',
  status: 'source-unreachable',
  localVersion: 'v20261213.01',
  sourceVersion: null,
  confirmedLatest: false,
  unconfirmedLatest: true,
  detail: '源索引不存在（源不可达）',
  checkedAt: 1_700_000_000_000
}

function stored(r: InspectionRun, sync: VersionSyncResult | null = unreachableSync): StoredRunResult {
  return toStoredRunResult(r, sync, r.finishedAt ?? 0)
}

/** 联调形态的一轮：通过 + 红异常（必查）+ 黄异常（选查）+ 未巡待授权 + 勾连降级。 */
function mixedRun(): InspectionRun {
  return run({
    items: [
      item({ itemId: 'DB-01', status: 'passed', summary: '集群状态 Normal', durationMs: 120 }),
      item({
        itemId: 'DB-02',
        status: 'abnormal',
        detail: '主备角色不符：180 返回 t（备）',
        payload: { '10.0.0.1': { role: 't' } },
        durationMs: 200
      }),
      item({
        itemId: 'PERF-01',
        name: '磁盘水位',
        tier: '选查',
        status: 'abnormal',
        detail: '使用率 82%，达黄档',
        durationMs: 90
      }),
      item({
        itemId: 'SEC-01',
        name: '证书到期检查',
        status: 'not-inspected',
        reason: 'pending-authorization',
        detail: '脚本未入包，缺授权：openssl s_client 采集证书'
      }),
      item({
        itemId: 'JG-A',
        name: '双活左端',
        execMode: 'join',
        joinGroup: 'JG-01',
        status: 'not-inspected',
        reason: 'join-manual-review',
        detail: '勾连组 JG-01 采集齐全（2 条），但包内拼合口径未结构化，降级为人工判定。',
        payload: { '10.0.0.1': { count: '42' } }
      }),
      item({
        itemId: 'JG-B',
        name: '双活右端',
        execMode: 'join',
        joinGroup: 'JG-01',
        status: 'not-inspected',
        reason: 'join-manual-review',
        detail: '勾连组 JG-01 采集齐全（2 条），但包内拼合口径未结构化，降级为人工判定。',
        payload: { '10.0.0.2': { count: '42' } }
      })
    ]
  })
}

describe('红黄分级（结构口径）', () => {
  it('必查异常 → 红；选查异常 → 黄；勾连异常 → 红；非异常 → null', () => {
    expect(classifyItemSeverity(item({ itemId: 'A', status: 'abnormal' }))).toBe('red')
    expect(classifyItemSeverity(item({ itemId: 'B', status: 'abnormal', tier: '选查' }))).toBe('yellow')
    expect(
      classifyItemSeverity(item({ itemId: 'C', status: 'abnormal', tier: '选查', joinGroup: 'JG-01' }))
    ).toBe('red')
    expect(classifyItemSeverity(item({ itemId: 'D', status: 'passed' }))).toBeNull()
    expect(classifyItemSeverity(item({ itemId: 'E', status: 'not-inspected' }))).toBeNull()
  })
})

describe('遗留比对（只报状态变化）', () => {
  const prev = stored(
    run({
      id: 'run-prev',
      items: [
        item({ itemId: 'PERSIST', status: 'abnormal', tier: '选查', detail: '黄' }),
        item({ itemId: 'RELIEVED', status: 'abnormal', detail: '红' }),
        item({ itemId: 'RECOVERED', status: 'abnormal', detail: '红' }),
        item({ itemId: 'AGGRAVATED', status: 'abnormal', tier: '选查', detail: '黄' }),
        item({ itemId: 'FRESH', status: 'passed' })
      ]
    })
  )
  const cur = stored(
    run({
      id: 'run-cur',
      items: [
        item({ itemId: 'PERSIST', status: 'abnormal', tier: '选查', detail: '仍黄' }),
        item({ itemId: 'RELIEVED', status: 'abnormal', tier: '选查', detail: '降为黄' }),
        item({ itemId: 'RECOVERED', status: 'passed' }),
        item({ itemId: 'AGGRAVATED', status: 'abnormal', detail: '升为红' }),
        item({ itemId: 'FRESH', status: 'abnormal', detail: '新发红' })
      ]
    })
  )

  it('五类变化各归其位', () => {
    const cmp = compareRunResults(cur, prev)
    expect(cmp.hasPrevious).toBe(true)
    expect(cmp.previousRunId).toBe('run-prev')
    expect(cmp.persistent.map(e => e.itemId)).toEqual(['PERSIST'])
    expect(cmp.relieved.map(e => e.itemId)).toEqual(['RELIEVED'])
    expect(cmp.recovered.map(e => e.itemId)).toEqual(['RECOVERED'])
    expect(cmp.aggravated.map(e => e.itemId)).toEqual(['AGGRAVATED'])
    expect(cmp.newAbnormal.map(e => e.itemId)).toEqual(['FRESH'])
  })

  it('无上轮 → hasPrevious=false，本轮异常全算新发', () => {
    const cmp = compareRunResults(cur, null)
    expect(cmp.hasPrevious).toBe(false)
    expect(cmp.newAbnormal.map(e => e.itemId).sort()).toEqual([
      'AGGRAVATED',
      'FRESH',
      'PERSIST',
      'RELIEVED'
    ])
    expect(cmp.persistent).toEqual([])
  })

  it('alert 构建：持续异常不进即时；新发红+加重进红即时；减轻进黄攒批；红恢复进恢复通知', () => {
    const alerts = buildRunAlerts(cur, prev, '/tmp/report.md', Date.now())
    const red = alerts.find(a => a.kind === 'red-instant')
    expect(red?.channels).toEqual(['wecom', 'pushplus'])
    expect(red?.items.map(i => i.itemId).sort()).toEqual(['AGGRAVATED', 'FRESH'])
    const yellow = alerts.find(a => a.kind === 'yellow-batch')
    expect(yellow?.channels).toEqual(['pushplus'])
    expect(yellow?.items.map(i => i.itemId)).toEqual(['RELIEVED'])
    const recovery = alerts.find(a => a.kind === 'recovery')
    expect(recovery?.items.map(i => i.itemId)).toEqual(['RECOVERED'])
    for (const a of alerts) expect(a.items.map(i => i.itemId)).not.toContain('PERSIST')
  })
})

describe('报告生成（联调形态一轮）', () => {
  const result = stored(mixedRun())
  const markdown = generateReportMarkdown({
    result,
    comparison: compareRunResults(result, null),
    auditLogRef: 'audit/run-test-1.jsonl',
    reportPath: '/data/reports/金证做市商系统/run-test-1.md',
    notifications: { delivered: 1, pending: 0 }
  })

  it('报告头：包版本、版本同步「未能确认最新」原样落字、套餐与时点推荐、执行器桩标注、审计引用', () => {
    expect(markdown).toContain('金证做市商系统')
    expect(markdown).toContain('包版本：v20261213.01')
    expect(markdown).toContain('未能确认最新')
    expect(markdown).toContain('盘前套餐')
    expect(markdown).toContain('时点推荐')
    expect(markdown).toContain('桩执行器')
    expect(markdown).toContain('audit/run-test-1.jsonl')
    expect(markdown).toContain('运行号：run-test-1')
  })

  it('完整性标记与未巡逐条（含 reason 子状态说明，不只给汇总数字）', () => {
    expect(markdown).toContain('完整性标记')
    expect(markdown).toContain('应巡 6 项')
    expect(markdown).toContain('完整性不足')
    expect(markdown).toContain('SEC-01')
    expect(markdown).toContain('未巡·待授权')
    expect(markdown).toContain('JG-A')
    expect(markdown).toContain('未巡·待人工拼合')
  })

  it('红黄分级逐条列依据', () => {
    expect(markdown).toContain('### 红（需立即介入）')
    expect(markdown).toContain('DB-02')
    expect(markdown).toContain('必查项异常')
    expect(markdown).toContain('### 黄（需观察）')
    expect(markdown).toContain('PERF-01')
    expect(markdown).toContain('选查项异常')
  })

  it('勾连组拼合结论带降级标注', () => {
    expect(markdown).toContain('勾连组拼合结论')
    expect(markdown).toContain('JG-01')
    expect(markdown).toContain('降级')
    expect(markdown).toContain('不冒充通过')
  })

  it('待授权清单与首轮无上轮可比明示；通过项折叠汇总', () => {
    expect(markdown).toContain('待授权项清单')
    expect(markdown).toContain('SEC-01')
    expect(markdown).toContain('定点补巡')
    expect(markdown).toContain('无上轮可比')
    expect(markdown).toContain('<details>')
    expect(markdown).toContain('通过项 1 条')
  })

  it('遗留节：持续异常标注「持续异常、状态未变」', () => {
    const prev = stored(
      run({
        id: 'run-prev',
        items: [item({ itemId: 'DB-02', status: 'abnormal', detail: '上轮已异常' })]
      })
    )
    const md2 = generateReportMarkdown({
      result,
      comparison: compareRunResults(result, prev),
      auditLogRef: 'audit/run-test-1.jsonl',
      reportPath: '/tmp/r.md',
      notifications: { delivered: 0, pending: 2 }
    })
    expect(md2).toContain('遗留项（持续异常、状态未变）')
    expect(md2).toContain('DB-02：持续异常、状态未变')
    expect(md2).toContain('通知待补发：2 条')
  })

  it('补巡后的 run：补巡留痕进报告头、补巡项按新状态呈现', () => {
    const supplemented = mixedRun()
    supplemented.supplements = [{ at: 1_700_000_120_000, itemIds: ['SEC-01'] }]
    const sec = supplemented.items.find(i => i.itemId === 'SEC-01')!
    sec.status = 'passed'
    sec.reason = undefined
    sec.detail = undefined
    sec.summary = '证书 2027-06-30 到期'
    supplemented.summary = {
      ...supplemented.summary,
      passed: 2,
      notInspected: 2
    }
    const md3 = generateReportMarkdown({
      result: stored(supplemented),
      comparison: compareRunResults(stored(supplemented), null),
      auditLogRef: 'audit/run-test-1.jsonl',
      reportPath: '/tmp/r.md',
      notifications: { delivered: 0, pending: 0 }
    })
    expect(md3).toContain('补巡留痕')
    expect(md3).toContain('补巡 SEC-01')
    expect(md3).toContain('无待授权项')
  })
})

describe('日报生成', () => {
  it('当日各轮汇总一条：轮数、异常数、企微单通道', () => {
    const alert = buildDailyDigestAlert([stored(mixedRun())], '2026-12-14', Date.now())
    expect(alert.kind).toBe('daily')
    expect(alert.channels).toEqual(['wecom'])
    expect(alert.title).toContain('巡检日报 2026-12-14')
    expect(alert.title).toContain('1 轮')
    expect(alert.items.map(i => i.itemId).sort()).toEqual(['DB-02', 'PERF-01'])
  })
})

describe('待授权 alert', () => {
  it('首轮待授权项生成红即时汇总；上轮已待授权不重复', () => {
    const first = buildRunAlerts(stored(mixedRun()), null, '/tmp/r.md', Date.now())
    const pendingAlert = first.find(a => a.title.includes('待授权'))
    expect(pendingAlert?.kind).toBe('red-instant')
    expect(pendingAlert?.items.map(i => i.itemId)).toEqual(['SEC-01'])
    const second = buildRunAlerts(stored(mixedRun()), stored(mixedRun()), '/tmp/r.md', Date.now())
    expect(second.find(a => a.title.includes('待授权'))).toBeUndefined()
  })
})
