/**
 * 巡检执行引擎测试：并发上限、硬/软超时熔断、依赖顺序与依赖未巡、
 * 勾连组先采集后判定（结构化口径自动判 + 缺口径人工汇总降级）、
 * 待授权立即跳过不阻塞、等人 120 秒降级机制（以短时限验机制本身）。
 */
import { describe, it, expect } from 'vitest'
import { InspectionEngine, type InspectionRunEvent } from '../inspection-engine'
import { StubExecutor } from '../inspection-executor'
import type { InspectionItem } from '../inspection-items'

function item(partial: Partial<InspectionItem> & { id: string }): InspectionItem {
  return {
    name: partial.id,
    component: 'SVC',
    hosts: ['10.0.0.1'],
    tier: '必查',
    slots: ['盘前'],
    execMode: 'parallel',
    dependsOn: [],
    scriptRef: 'collect.py',
    ...partial
  }
}

const FAST = { softTimeoutMs: 50, hardTimeoutMs: 300, humanWaitTimeoutMs: 120 }

async function runAll(
  engine: InspectionEngine,
  items: InspectionItem[],
  events?: InspectionRunEvent[]
) {
  if (events) engine.onEvent(e => events.push(e))
  const run = engine.startRun({
    packageName: '样例系统',
    packageVersion: 'v20261213.01',
    items,
    planId: 'premarket',
    at: new Date(2026, 11, 14, 8, 0)
  })
  return engine.whenFinished(run.id)
}

describe('InspectionEngine', () => {
  it('并发上限不被突破：12 条并行项、上限 3，实测峰值并发 = 3', async () => {
    let active = 0
    let peak = 0
    const tracking = {
      name: 'tracking',
      async collect() {
        active++
        peak = Math.max(peak, active)
        await new Promise(r => setTimeout(r, 30))
        active--
        return {
          kind: 'data' as const,
          payload: { '10.0.0.1': { stub: 'ok' } },
          verdict: 'pass' as const
        }
      }
    }
    const engine = new InspectionEngine(tracking, { ...FAST, concurrency: 3, softTimeoutMs: 500, hardTimeoutMs: 2000 })
    const items = Array.from({ length: 12 }, (_, i) => item({ id: `P-${i}` }))
    const run = await runAll(engine, items)
    expect(peak).toBe(3)
    expect(run.summary.passed).toBe(12)
  })

  it('硬超时熔断：超时项记未巡·超时跳过，其余项继续跑完', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({ behaviors: { SLOW: { delayMs: 5000 } } }),
      { ...FAST, hardTimeoutMs: 100 }
    )
    const run = await runAll(engine, [item({ id: 'SLOW' }), item({ id: 'OK-1' })])
    const slow = run.items.find(i => i.itemId === 'SLOW')!
    expect(slow.status).toBe('not-inspected')
    expect(slow.reason).toBe('timeout')
    expect(run.items.find(i => i.itemId === 'OK-1')!.status).toBe('passed')
    expect(run.status).toBe('finished')
  })

  it('软超时：超软超时才返回的结果记异常并标注', async () => {
    const engine = new InspectionEngine(new StubExecutor({ behaviors: { S: { delayMs: 120 } } }), {
      ...FAST,
      softTimeoutMs: 40,
      hardTimeoutMs: 1000
    })
    const run = await runAll(engine, [item({ id: 'S' })])
    const s = run.items.find(i => i.itemId === 'S')!
    expect(s.status).toBe('abnormal')
    expect(s.detail).toContain('软超时')
  })

  it('依赖顺序：被依赖项先于依赖项完成；依赖异常不阻塞', async () => {
    const finishedOrder: string[] = []
    const engine = new InspectionEngine(
      new StubExecutor({ behaviors: { GATE: { verdict: 'abnormal' } } }),
      FAST
    )
    engine.onEvent(e => {
      if (e.type === 'item-updated' && (e.item.status === 'passed' || e.item.status === 'abnormal'))
        finishedOrder.push(e.item.itemId)
    })
    const run = await runAll(engine, [
      item({ id: 'CHILD', execMode: 'depends', dependsOn: ['GATE'] }),
      item({ id: 'GATE', execMode: 'depends' })
    ])
    expect(run.items.find(i => i.itemId === 'CHILD')!.status).toBe('passed')
    expect(finishedOrder.indexOf('GATE')).toBeLessThan(finishedOrder.indexOf('CHILD'))
  })

  it('依赖未巡：前置项待授权时，依赖项标未巡·依赖未巡且不采集', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({ behaviors: { GATE: { authorizationRequired: '需要包外命令' } } }),
      FAST
    )
    const run = await runAll(engine, [
      item({ id: 'GATE', execMode: 'depends' }),
      item({ id: 'CHILD', execMode: 'depends', dependsOn: ['GATE'] })
    ])
    expect(run.items.find(i => i.itemId === 'GATE')!.reason).toBe('pending-authorization')
    const child = run.items.find(i => i.itemId === 'CHILD')!
    expect(child.status).toBe('not-inspected')
    expect(child.reason).toBe('dependency-not-inspected')
  })

  it('待授权跳过不阻塞：撞授权项立即未巡·待授权，其余项照常通过', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({ behaviors: { NEED: { authorizationRequired: '脚本未过审' } } }),
      FAST
    )
    const run = await runAll(engine, [item({ id: 'NEED' }), item({ id: 'FREE' })])
    expect(run.items.find(i => i.itemId === 'NEED')!.reason).toBe('pending-authorization')
    expect(run.items.find(i => i.itemId === 'FREE')!.status).toBe('passed')
    expect(run.summary).toMatchObject({ planned: 2, passed: 1, notInspected: 1 })
  })

  it('勾连组：先并行采集各端、再按结构化口径统一拼合判定', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({
        behaviors: {
          VIP: {
            payload: { '10.0.0.1': { vip: '1' }, '10.0.0.2': { vip: '0' } }
          }
        }
      }),
      FAST
    )
    const run = await runAll(engine, [
      item({
        id: 'VIP',
        execMode: 'join',
        joinGroup: 'JG-T',
        hosts: ['10.0.0.1', '10.0.0.2'],
        joinRule: { kind: 'exactly-one', field: 'vip', value: '1', expectHost: '10.0.0.1' }
      })
    ])
    const vip = run.items.find(i => i.itemId === 'VIP')!
    expect(vip.status).toBe('passed')
    expect(vip.detail).toContain('拼合通过')
  })

  it('勾连组拼合异常：两台都持有 VIP → 整组判异常', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({
        behaviors: { VIP: { payload: { '10.0.0.1': { vip: '1' }, '10.0.0.2': { vip: '1' } } } }
      }),
      FAST
    )
    const run = await runAll(engine, [
      item({
        id: 'VIP',
        execMode: 'join',
        joinGroup: 'JG-T',
        hosts: ['10.0.0.1', '10.0.0.2'],
        joinRule: { kind: 'exactly-one', field: 'vip', value: '1' }
      })
    ])
    expect(run.items.find(i => i.itemId === 'VIP')!.status).toBe('abnormal')
  })

  it('勾连组缺结构化口径：采集齐全后降级未巡·待人工拼合，汇总含各端数据', async () => {
    const engine = new InspectionEngine(new StubExecutor(), FAST)
    const run = await runAll(engine, [
      item({ id: 'J-1', execMode: 'join', joinGroup: 'JG-X', hosts: ['10.0.0.1', '10.0.0.2'] }),
      item({ id: 'J-2', execMode: 'join', joinGroup: 'JG-X', hosts: ['10.0.0.1'] })
    ])
    for (const id of ['J-1', 'J-2']) {
      const ir = run.items.find(i => i.itemId === id)!
      expect(ir.status).toBe('not-inspected')
      expect(ir.reason).toBe('join-manual-review')
      expect(ir.detail).toContain('人工判定')
      expect(ir.payload).toBeDefined()
    }
  })

  it('等人降级机制：短时限内无人响应 → 未巡·待授权且整轮继续（120 秒口径同机制）', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({ behaviors: { WAIT: { awaitingHuman: { respondAfterMs: null } } } }),
      { ...FAST, humanWaitTimeoutMs: 80 }
    )
    const started = Date.now()
    const run = await runAll(engine, [item({ id: 'WAIT' }), item({ id: 'OK' })])
    const waited = Date.now() - started
    const w = run.items.find(i => i.itemId === 'WAIT')!
    expect(w.status).toBe('not-inspected')
    expect(w.reason).toBe('pending-authorization')
    expect(w.detail).toContain('无人响应')
    expect(waited).toBeLessThan(2000)
    expect(run.items.find(i => i.itemId === 'OK')!.status).toBe('passed')
  })

  it('等人后获批：人工响应后补采并正常判定', async () => {
    let calls = 0
    const executor = {
      name: 'human-then-data',
      async collect(): Promise<import('../inspection-executor').CollectResult> {
        calls++
        if (calls === 1)
          return {
            kind: 'awaiting-human',
            reason: 'SSH 首次指纹确认',
            response: new Promise<boolean>(r => setTimeout(() => r(true), 20))
          }
        return { kind: 'data', payload: { '10.0.0.1': { stub: 'ok' } }, verdict: 'pass' as const }
      }
    }
    const engine = new InspectionEngine(executor, { ...FAST, humanWaitTimeoutMs: 500 })
    const run = await runAll(engine, [item({ id: 'H' })])
    expect(run.items.find(i => i.itemId === 'H')!.status).toBe('passed')
    expect(calls).toBe(2)
  })

  it('停用与套餐外条目建轮即标未巡并留原因；事件流含 run-started/run-finished', async () => {
    const events: InspectionRunEvent[] = []
    const engine = new InspectionEngine(new StubExecutor(), FAST)
    const run = await runAll(
      engine,
      [item({ id: 'IN' }), item({ id: 'OFF', tier: '停用' }), item({ id: 'OUT', slots: ['盘后'] })],
      events
    )
    expect(run.items.find(i => i.itemId === 'OFF')!.reason).toBe('disabled')
    expect(run.items.find(i => i.itemId === 'OUT')!.reason).toBe('not-in-plan')
    expect(run.summary.total).toBe(3)
    expect(run.summary.planned).toBe(1)
    expect(events[0].type).toBe('run-started')
    expect(events[events.length - 1].type).toBe('run-finished')
  })

  it('执行器抛错：该项未巡·执行失败，整轮照常结束', async () => {
    const engine = new InspectionEngine(
      new StubExecutor({ behaviors: { BOOM: { throwError: '脚本退出码 1' } } }),
      FAST
    )
    const run = await runAll(engine, [item({ id: 'BOOM' }), item({ id: 'OK' })])
    const boom = run.items.find(i => i.itemId === 'BOOM')!
    expect(boom.status).toBe('not-inspected')
    expect(boom.reason).toBe('executor-error')
    expect(run.status).toBe('finished')
  })
})
