import { describe, expect, it } from 'vitest'
import { mapPool, planDistribution, summarizeDistribution } from '../sftp-distribute'

describe('sftp 多主机分发计划', () => {
  it('没有 targets 时保持单机', () => {
    expect(planDistribution({ local_path: '/a', remote_path: '/opt/a' }, '/opt/a')).toEqual({ run: [], skipped: [] })
  })

  it('按主机展开，only_failed_ids 只留下失败主机', () => {
    const plan = planDistribution({
      remote_path: '/opt/app/pkg.tar',
      targets: [
        { session_id: 's1' },
        { pane_id: 'p2', remote_path: '/srv/pkg.tar' },
        { session_id: 's3' },
      ],
      only_failed_ids: ['s3', 'p2'],
    }, '/opt/app/pkg.tar')
    expect(plan.run.map(item => item.id)).toEqual(['p2', 's3'])
    expect(plan.run[0].remotePath).toBe('/srv/pkg.tar')
    expect(plan.skipped.map(item => item.id)).toEqual(['s1'])
    expect(plan.skipped[0].status).toBe('skipped')
  })

  it('汇总里能看出失败主机，便于只重跑它们', () => {
    const text = summarizeDistribution([
      { id: 's1', kind: 'session', remotePath: '/opt/a', status: 'success', detail: 'checksum_tool: python3' },
      { id: 's2', kind: 'session', remotePath: '/opt/a', status: 'failed', error: 'Permission denied' },
      { id: 's3', kind: 'session', remotePath: '/opt/a', status: 'skipped' },
    ])
    expect(text).toContain('distribution_ok: 1')
    expect(text).toContain('distribution_failed: 1')
    expect(text).toContain('failed_host_ids: s2')
    expect(text).toContain('only_failed_ids')
    expect(text).toContain('Permission denied')
    expect(text).toContain('python3')
  })

  it('并行时保持结果顺序', async () => {
    const values = await mapPool([1, 2, 3, 4], 2, async (n) => {
      await new Promise(resolve => setTimeout(resolve, 5))
      return n * 2
    })
    expect(values).toEqual([2, 4, 6, 8])
  })
})