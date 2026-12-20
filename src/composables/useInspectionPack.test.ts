/**
 * 版本门决策单测：五态 → 发起/确认的映射（落后提示先同步、源不可达明示
 * 「未能确认最新」仍可继续、比源新提示核对、本地缺失不直接发起）。
 * 另覆盖主页闭环要用的纯函数，以及 composable 对补巡、误报、历史对比、
 * 告警重发这些 IPC 的接通。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { effectScope } from 'vue'
import {
  abnormalItems,
  comparisonSummary,
  decideVersionGate,
  pendingAuthorizationItems,
  useInspectionPack
} from './useInspectionPack'
import type { RunComparison } from '../../electron/services/inspection-pack/inspection-report'
import type { InspectionItemRun } from '../../electron/services/inspection-pack/inspection-engine'
import type { VersionSyncResult } from '../../electron/services/inspection-pack/inspection-pack.service'

function sync(partial: Partial<VersionSyncResult>): VersionSyncResult {
  return {
    packageName: '样例系统',
    status: 'up-to-date',
    localVersion: 'v20261213.01',
    sourceVersion: 'v20261213.01',
    confirmedLatest: true,
    unconfirmedLatest: false,
    detail: '',
    checkedAt: 0,
    ...partial
  }
}

describe('decideVersionGate', () => {
  it('up-to-date 直接发起', () => {
    expect(decideVersionGate(sync({ status: 'up-to-date' }))).toEqual({ action: 'start' })
  })
  it('behind 需确认，文案带本地/源版本与先同步建议', () => {
    const d = decideVersionGate(
      sync({
        status: 'behind',
        localVersion: 'v20261213.01',
        sourceVersion: 'v20261213.02',
        confirmedLatest: false
      })
    )
    expect(d.action).toBe('confirm')
    if (d.action === 'confirm') {
      expect(d.kind).toBe('behind')
      expect(d.message).toContain('先同步')
    }
  })
  it('source-unreachable 需确认，文案明示「未能确认最新」且可继续', () => {
    const d = decideVersionGate(
      sync({
        status: 'source-unreachable',
        sourceVersion: null,
        confirmedLatest: false,
        unconfirmedLatest: true,
        detail: '源索引不存在（源不可达）'
      })
    )
    expect(d.action).toBe('confirm')
    if (d.action === 'confirm') {
      expect(d.kind).toBe('unconfirmed')
      expect(d.message).toContain('未能确认最新')
    }
  })
  it('ahead 需确认核对；local-missing 不直接发起', () => {
    const ahead = decideVersionGate(sync({ status: 'ahead', confirmedLatest: false }))
    expect(ahead.action).toBe('confirm')
    if (ahead.action === 'confirm') expect(ahead.kind).toBe('ahead')
    const missing = decideVersionGate(
      sync({ status: 'local-missing', localVersion: null, detail: '索引中没有这个包' })
    )
    expect(missing.action).toBe('confirm')
  })
})

function row(partial: Partial<InspectionItemRun> & { itemId: string; status: InspectionItemRun['status'] }): InspectionItemRun {
  return {
    name: partial.itemId,
    component: 'DB',
    tier: '必查',
    execMode: 'parallel',
    hosts: ['10.0.0.1'],
    ...partial
  }
}

describe('巡检主页条目与差异文案', () => {
  it('待授权和异常项分开挑出来', () => {
    const run = {
      items: [
        row({ itemId: 'A', status: 'not-inspected', reason: 'pending-authorization' }),
        row({ itemId: 'B', status: 'abnormal' }),
        row({ itemId: 'C', status: 'passed' }),
        row({ itemId: 'D', status: 'not-inspected', reason: 'guard-blocked' })
      ]
    }
    expect(pendingAuthorizationItems(run).map(item => item.itemId)).toEqual(['A'])
    expect(abnormalItems(run).map(item => item.itemId)).toEqual(['B'])
  })

  it('没有上一轮时说明新发；有变化时按桶列出来', () => {
    const empty: RunComparison = {
      hasPrevious: false,
      previousRunId: null,
      newAbnormal: [],
      persistent: [],
      recovered: [],
      aggravated: [],
      relieved: []
    }
    expect(comparisonSummary(empty)[0]).toContain('没有上一轮')
    expect(
      comparisonSummary({
        ...empty,
        hasPrevious: true,
        previousRunId: 'prev',
        newAbnormal: [{ itemId: 'DB-01', name: '角色', severity: 'red', previousSeverity: null }],
        recovered: [{ itemId: 'DB-02', name: '磁盘', severity: null, previousSeverity: 'yellow' }]
      })
    ).toEqual(['新发异常：DB-01 角色', '已恢复：DB-02 磁盘'])
  })
})

describe('useInspectionPack 接通补巡、误报、对比和告警重发', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('这些动作都打到 inspectionPack IPC，不再停在界面层', async () => {
    const resumeRun = vi.fn(async () => ({
      success: true,
      data: { run: { id: 'run-1', packageName: '样例', items: [] }, resumed: ['A'], skipped: [] }
    }))
    const markFalseAlarm = vi.fn(async () => ({ success: true, data: { id: 'prop-1' } }))
    const listProposals = vi.fn(async () => ({ success: true, data: [] }))
    const retryPendingAlerts = vi.fn(async () => ({ success: true, data: { flushed: 2, remaining: 0 } }))
    const listPendingAlerts = vi.fn(async () => ({
      success: true,
      data: {
        count: 1,
        queue: [{ alert: { title: '红项' }, lastError: 'down', queuedAt: 1 }],
        yellowBatch: { count: 1, alerts: [{ title: '黄项' }] }
      }
    }))
    const getRunReport = vi.fn(async () => ({
      success: true,
      data: { markdown: '# 巡检报告', reportPath: '/tmp/r.md' }
    }))
    const exportReportFile = vi.fn(async () => ({
      success: true,
      data: { canceled: false, filePath: '/tmp/r.md' }
    }))
    const getRunResult = vi.fn(async (_name: string, runId: string) => ({
      success: true,
      data: {
        runId,
        packageName: '样例',
        packageVersion: 'v20261213.01',
        planId: 'premarket',
        planLabel: '盘前',
        planRecommended: true,
        executorName: 'ssh',
        startedAt: runId === 'new' ? 20 : 10,
        finishedAt: runId === 'new' ? 20 : 10,
        versionSync: null,
        summary: { total: 1, planned: 1, passed: 0, abnormal: 1, notInspected: 0, pending: 0, running: 0 },
        items: [
          {
            itemId: 'DB-01',
            name: '角色',
            component: 'DB',
            tier: '必查',
            execMode: 'parallel',
            hosts: [],
            status: 'abnormal',
            severity: runId === 'new' ? 'red' : 'yellow'
          }
        ],
        supplements: [],
        savedAt: 20
      }
    }))
    vi.stubGlobal('window', {
      electronAPI: {
        inspectionPack: {
          resumeRun,
          markFalseAlarm,
          listProposals,
          retryPendingAlerts,
          listPendingAlerts,
          getRunReport,
          exportReportFile,
          getRunResult,
          onRunEvent: () => () => {}
        },
        xshell: { selectDirectory: vi.fn() }
      }
    })

    const scope = effectScope()
    const pack = scope.run(() => useInspectionPack())!
    await pack.openReport('run-1')
    expect(pack.reportMarkdown.value).toContain('巡检报告')
    await pack.exportReport('run-1')
    expect(exportReportFile).toHaveBeenCalledWith('run-1')

    await pack.resumePending('run-1', ['A'])
    expect(resumeRun).toHaveBeenCalledWith('run-1', ['A'])

    await pack.markItemFalseAlarm('样例', 'run-1', 'DB-01', '抖动')
    expect(markFalseAlarm).toHaveBeenCalledWith({
      packageName: '样例',
      runId: 'run-1',
      itemId: 'DB-01',
      markedBy: '桌面端确认',
      reason: '抖动'
    })
    expect(listProposals).toHaveBeenCalled()

    await pack.loadPendingAlerts()
    expect(pack.pendingAlerts.value).toMatchObject({ count: 1, yellowCount: 1 })
    expect(pack.pendingAlerts.value.lines.join('\n')).toContain('黄项')
    await pack.retryAlerts()
    expect(retryPendingAlerts).toHaveBeenCalled()

    pack.compareLeft.value = { 样例: 'old' }
    pack.compareRight.value = { 样例: 'new' }
    await pack.compareHistory('样例')
    expect(getRunResult).toHaveBeenCalledTimes(2)
    expect(pack.comparisonBySystem.value['样例'].some(line => line.includes('加重'))).toBe(true)
    scope.stop()
  })
})
