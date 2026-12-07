import { describe, it, expect } from 'vitest'
import {
  evaluateInspectionCheck,
  diffInspectionRuns,
  sortInspectionDiff,
  summarizeInspectionRun,
  truncateInspectionOutput,
  inspectionOutputExcerpt,
  buildInspectionReport,
  type InspectionRun,
  type InspectionCheck,
  type InspectionTemplate,
} from './inspection'

const check: InspectionCheck = {
  id: 'c1',
  name: '磁盘',
  command: 'df -h / | tail -1',
  expectContains: '/dev/',
  expectNotContains: '100%',
  expectNonEmpty: true,
}

function run(hosts: Array<{ sessionId: string; sessionName: string; host: string; status: 'pass' | 'fail' | 'error'; output: string; checkId?: string; checkName?: string }>): InspectionRun {
  return {
    id: 'r1',
    templateId: 't1',
    templateName: '盘前巡检',
    startedAt: 1,
    finishedAt: 2,
    hosts: hosts.map(h => ({
      sessionId: h.sessionId,
      sessionName: h.sessionName,
      host: h.host,
      results: [{
        checkId: h.checkId || 'c1',
        checkName: h.checkName || '磁盘',
        status: h.status,
        output: h.output,
        durationMs: 10,
      }],
    })),
  }
}

describe('evaluateInspectionCheck', () => {
  it('命中期望关键字且无禁用关键字时通过', () => {
    expect(evaluateInspectionCheck(check, '/dev/sda1  50% /')).toBe('pass')
  })
  it('缺期望关键字时不通过', () => {
    expect(evaluateInspectionCheck(check, 'tmpfs  50% /')).toBe('fail')
  })
  it('出现禁用关键字时不通过', () => {
    expect(evaluateInspectionCheck(check, '/dev/sda1  100% /')).toBe('fail')
  })
  it('输出为空时不通过', () => {
    expect(evaluateInspectionCheck(check, '   \n')).toBe('fail')
  })
  it('无判定规则时只要有输出就通过', () => {
    expect(evaluateInspectionCheck({ id: 'c', name: 'x', command: 'uptime' }, 'ok')).toBe('pass')
  })
})

describe('diffInspectionRuns', () => {
  it('首次跑无上一轮时不标任何差异（基线）', () => {
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'ok' }])
    expect(diffInspectionRuns(null, next)).toEqual([])
  })
  it('状态翻转被标出', () => {
    const prev = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: '/dev/sda1 50%' }])
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: '/dev/sda1 100%' }])
    const diff = diffInspectionRuns(prev, next)
    expect(diff).toHaveLength(1)
    expect(diff[0].kind).toBe('status-changed')
    expect(diff[0].prevStatus).toBe('pass')
    expect(diff[0].nextStatus).toBe('fail')
  })
  it('状态不变但输出变了被标出', () => {
    const prev = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'up 10 days' }])
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'up 11 days' }])
    const diff = diffInspectionRuns(prev, next)
    expect(diff).toHaveLength(1)
    expect(diff[0].kind).toBe('output-changed')
  })
  it('完全一致时不标', () => {
    const prev = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'same' }])
    const next = run([{ sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'same' }])
    expect(diffInspectionRuns(prev, next)).toEqual([])
  })
  it('新增主机/检查项与消失项都被标出', () => {
    const prev = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a' },
      { sessionId: 's2', sessionName: '主机2', host: '10.0.10.15', status: 'pass', output: 'b' },
    ])
    const next = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a' },
      { sessionId: 's3', sessionName: '主机3', host: '10.0.10.16', status: 'pass', output: 'c' },
    ])
    const diff = diffInspectionRuns(prev, next)
    expect(diff.map(d => d.kind).sort()).toEqual(['added', 'removed'])
  })
  it('排序：状态翻转排在输出变化前面', () => {
    const prev = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a', checkId: 'c1', checkName: '甲' },
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'x', checkId: 'c2', checkName: '乙' },
    ])
    const next = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a2', checkId: 'c1', checkName: '甲' },
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: 'x', checkId: 'c2', checkName: '乙' },
    ])
    const sorted = sortInspectionDiff(diffInspectionRuns(prev, next))
    expect(sorted[0].kind).toBe('status-changed')
    expect(sorted[1].kind).toBe('output-changed')
  })
})

describe('summarizeInspectionRun', () => {
  it('统计通过/失败/异常与主机数', () => {
    const r = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'a' },
      { sessionId: 's2', sessionName: '主机2', host: '10.0.10.15', status: 'fail', output: 'b' },
      { sessionId: 's3', sessionName: '主机3', host: '10.0.10.16', status: 'error', output: '' },
    ])
    expect(summarizeInspectionRun(r, 2)).toEqual({ total: 3, pass: 1, fail: 1, error: 1, hostCount: 3, changedCount: 2 })
  })
})

describe('truncateInspectionOutput / excerpt', () => {
  it('超长输出截断并注明原长度', () => {
    const out = truncateInspectionOutput('x'.repeat(5000))
    expect(out.length).toBeLessThan(5000)
    expect(out).toContain('5000')
  })
  it('摘要取首个非空行', () => {
    expect(inspectionOutputExcerpt('\n  \nfirst line\nsecond')).toBe('first line')
  })
})

describe('buildInspectionReport', () => {
  const tpl: InspectionTemplate = {
    id: 't1',
    name: '盘前巡检',
    checks: [check],
    createdAt: 1,
    updatedAt: 1,
  }

  it('基线轮：报告写明首次基线措辞，无异常时明说全部通过', () => {
    const r = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: '/dev/sda1 50% /' },
    ])
    const md = buildInspectionReport(tpl, r, [], { isBaseline: true })
    expect(md).toContain('# 巡检报告 · 盘前巡检')
    expect(md).toContain('首次执行，已存为基线')
    expect(md).toContain('本轮全部通过，无异常')
    expect(md).toContain('| 磁盘 | 通过 |')
    expect(md).not.toContain('## 输出详情')
  })

  it('基线轮含异常：异常项进置顶清单并附完整输出', () => {
    const r = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: '/dev/sda1 100% /' },
    ])
    const md = buildInspectionReport(tpl, r, [], { isBaseline: true })
    expect(md).toContain('以下只列本轮异常项')
    expect(md).toContain('【异常】主机1 · 磁盘')
    expect(md).toContain('## 输出详情（异常与变化项）')
    expect(md).toContain('/dev/sda1 100% /')
  })

  it('全正常无变化轮：写明无变化无异常', () => {
    const r = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'ok' },
    ])
    const md = buildInspectionReport(tpl, r, [])
    expect(md).toContain('与上一轮对比：无变化')
    expect(md).toContain('本轮无变化、无异常')
  })

  it('含状态翻转与输出变化：变化置顶、含上次/本此次摘要，异常不重复列', () => {
    const prev = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'v1', checkId: 'c1', checkName: '甲' },
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'same', checkId: 'c2', checkName: '乙' },
    ])
    const next = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: 'v2', checkId: 'c1', checkName: '甲' },
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'pass', output: 'changed', checkId: 'c2', checkName: '乙' },
    ])
    const diff = sortInspectionDiff(diffInspectionRuns(prev, next))
    const md = buildInspectionReport(tpl, next, diff)
    expect(md).toContain('2 处变化')
    expect(md).toContain('【异常】主机1 · 甲（状态变化）')
    expect(md).toContain('上次：v1')
    expect(md).toContain('本次：v2')
    expect(md).toContain('（输出变化）')
    // 甲已在差异清单里，异常清单不得重复出现同一条
    expect(md.match(/【异常】主机1 · 甲/g)).toHaveLength(1)
    // 全量表与附录都在
    expect(md).toContain('| 乙 | 通过 | changed |')
    expect(md).toContain('## 输出详情（异常与变化项）')
  })

  it('输出沿用快照截断口径：截断标记原样进附录', () => {
    const truncated = truncateInspectionOutput('x'.repeat(5000))
    const r = run([
      { sessionId: 's1', sessionName: '主机1', host: '10.0.10.2', status: 'fail', output: truncated },
    ])
    const md = buildInspectionReport(tpl, r, [], { isBaseline: true })
    expect(md).toContain('输出过长，已截断，共 5000 字')
    expect(md).toContain(truncated)
  })
})
