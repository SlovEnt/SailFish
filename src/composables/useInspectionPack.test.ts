/**
 * 版本门决策单测：五态 → 发起/确认的映射（落后提示先同步、源不可达明示
 * 「未能确认最新」仍可继续、比源新提示核对、本地缺失不直接发起）。
 */
import { describe, it, expect } from 'vitest'
import { decideVersionGate } from './useInspectionPack'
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
