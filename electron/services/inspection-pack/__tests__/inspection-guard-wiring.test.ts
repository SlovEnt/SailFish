/**
 * 守卫接线 + 定点补巡 + 服务层审计落盘：
 * - GuardedExecutor 接在引擎与桩执行器之间：admit 项正常采集、block 项
 *   未巡·守卫拦截（guard-blocked）、needs-human 项走既有待授权路径
 *   （未巡·pending-authorization），每条判定落审计记录；
 * - 待授权定点补巡：批准后只补跑待授权项、不重跑已通过项，结果并回
 *   原 run（supplements 留痕、summary 重算）；非待授权项逐条 skipped；
 * - 服务层：startInspectionRun 经守卫装配跑通、审计落 audit/<run>.jsonl
 *   且可回放一致；resumeInspectionRun 走 IPC 同一服务方法。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { InspectionEngine } from '../inspection-engine'
import { StubExecutor, type CollectResult, type InspectionExecutor } from '../inspection-executor'
import { GuardedExecutor } from '../inspection-guarded-executor'
import { replayAuditRecords, type CommandAuditRecord } from '../inspection-audit'
import { InspectionPackService } from '../inspection-pack.service'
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

const FAST = { softTimeoutMs: 50, hardTimeoutMs: 2000, humanWaitTimeoutMs: 120 }

describe('GuardedExecutor 接线（引擎 ↔ 守卫 ↔ 桩执行器）', () => {
  it('三类决定：admit 采集 / block 守卫拦截 / needs-human 待授权，审计逐条落账', async () => {
    const audit: CommandAuditRecord[] = []
    const stub = new StubExecutor({
      behaviors: {
        OK: { commands: ['df -h', 'cat /proc/loadavg'] },
        WRITE: { commands: ['cat /var/log/app.log', 'rm /data/app/file'] },
        UNKNOWN: { commands: ['frobnicate --check'] }
      }
    })
    const guarded = new GuardedExecutor(stub, { audit: r => audit.push(r) })
    const engine = new InspectionEngine(guarded, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'OK' }), item({ id: 'WRITE' }), item({ id: 'UNKNOWN' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)

    expect(run.items.find(i => i.itemId === 'OK')!.status).toBe('passed')
    const write = run.items.find(i => i.itemId === 'WRITE')!
    expect(write.status).toBe('not-inspected')
    expect(write.reason).toBe('guard-blocked')
    expect(write.detail).toContain('守卫拦截')
    const unknown = run.items.find(i => i.itemId === 'UNKNOWN')!
    expect(unknown.status).toBe('not-inspected')
    expect(unknown.reason).toBe('pending-authorization')
    // 审计：OK 2 条 admit、WRITE 2 条（第二条 block）、UNKNOWN 1 条 needs-human
    expect(audit).toHaveLength(5)
    expect(audit.filter(r => r.decision === 'admit')).toHaveLength(3)
    expect(audit.filter(r => r.decision === 'block')).toHaveLength(1)
    expect(audit.filter(r => r.decision === 'needs-human')).toHaveLength(1)
    expect(audit.every(r => r.runId === run.id)).toBe(true)
    // 审计可回放一致
    expect(replayAuditRecords(audit).mismatches).toEqual([])
  })

  it('沙箱脚本过检演示：区内只读脚本放行、含写生产行脚本拦截', async () => {
    const stub = new StubExecutor({
      behaviors: {
        GOODSCRIPT: {
          scriptContent: {
            location: '/tmp/sailfish-insp-x/tool.sh',
            content: 'df -h\ncat /proc/loadavg'
          }
        },
        BADSCRIPT: {
          scriptContent: {
            location: '/tmp/sailfish-insp-x/tool.sh',
            content: 'df -h\nrm /data/app/file'
          }
        }
      }
    })
    const engine = new InspectionEngine(
      new GuardedExecutor(stub, { contextFor: () => ({ sandboxDir: '/tmp/sailfish-insp-x' }) }),
      FAST
    )
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'GOODSCRIPT' }), item({ id: 'BADSCRIPT' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'GOODSCRIPT')!.status).toBe('passed')
    expect(run.items.find(i => i.itemId === 'BADSCRIPT')!.reason).toBe('guard-blocked')
  })

  it('无预告命令时按 scriptRef 走脚本准入：已登记放行、未登记拦截', async () => {
    const stub = new StubExecutor()
    const guarded = new GuardedExecutor(stub, {
      contextFor: () => ({ packageScripts: { 'collect.py': 'c'.repeat(64) } })
    })
    const engine = new InspectionEngine(guarded, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'REG', scriptRef: 'collect.py' }), item({ id: 'UNREG', scriptRef: 'evil.py' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'REG')!.status).toBe('passed')
    const unreg = run.items.find(i => i.itemId === 'UNREG')!
    expect(unreg.status).toBe('not-inspected')
    expect(unreg.reason).toBe('guard-blocked')
  })
})

describe('GuardedExecutor · 包内脚本正文全文扫描（生产接线）', () => {
  function countingInner() {
    const calls: string[] = []
    const inner: InspectionExecutor = {
      name: 'counting',
      async collect(ctx): Promise<CollectResult> {
        calls.push(ctx.item.id)
        return { kind: 'data', payload: { '10.0.0.1': { stub: 'ok' } }, verdict: 'pass' }
      }
    }
    return { inner, calls }
  }

  it('已登记脚本正文含 rm 写生产 → 整项守卫拦截、执行器零调用、审计可回放', async () => {
    const audit: CommandAuditRecord[] = []
    const { inner, calls } = countingInner()
    const guarded = new GuardedExecutor(inner, {
      contextFor: () => ({ packageScripts: { 'collect.py': 'c'.repeat(64) } }),
      readScript: name =>
        name === 'collect.py' ? 'df -h\nrm /data/app/file\n' : null,
      audit: r => audit.push(r)
    })
    const engine = new InspectionEngine(guarded, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'EVIL', scriptRef: 'collect.py' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    const it1 = run.items.find(i => i.itemId === 'EVIL')!
    expect(it1.status).toBe('not-inspected')
    expect(it1.reason).toBe('guard-blocked')
    expect(it1.detail).toContain('第 2 行')
    expect(calls).toEqual([])
    const scan = audit.find(r => r.request.kind === 'package-script-content')
    expect(scan?.decision).toBe('block')
    expect(replayAuditRecords(audit).mismatches).toEqual([])
  })

  it('已登记脚本正文只读 → 扫描放行后正常采集', async () => {
    const { inner, calls } = countingInner()
    const guarded = new GuardedExecutor(inner, {
      contextFor: () => ({ packageScripts: { 'collect.py': 'c'.repeat(64) } }),
      readScript: () => 'df -h\ncat /proc/loadavg\n'
    })
    const engine = new InspectionEngine(guarded, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'CLEAN', scriptRef: 'collect.py' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'CLEAN')!.status).toBe('passed')
    expect(calls).toEqual(['CLEAN'])
  })

  it('正文取不到（脚本不在包里）→ 守卫层不拦，交内层执行器转待授权', async () => {
    const { inner, calls } = countingInner()
    const guarded = new GuardedExecutor(inner, {
      contextFor: () => ({ packageScripts: { 'collect.py': 'c'.repeat(64) } }),
      readScript: () => null
    })
    const engine = new InspectionEngine(guarded, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'MISSING', scriptRef: 'collect.py' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    // 计数执行器不模拟缺文件待授权，只验守卫层放行到了执行器
    expect(calls).toEqual(['MISSING'])
    expect(run.items.find(i => i.itemId === 'MISSING')!.status).toBe('passed')
  })
})

describe('定点补巡（resumeRun）', () => {
  /** 可切换行为的执行器：批准前 B 撞待授权，批准后 B 正常采集；统计每项采集次数。 */
  function makeFlippable() {
    const calls = new Map<string, number>()
    let approved = false
    const executor: InspectionExecutor = {
      name: 'flippable',
      async collect(ctx): Promise<CollectResult> {
        calls.set(ctx.item.id, (calls.get(ctx.item.id) ?? 0) + 1)
        if (ctx.item.id === 'B' && !approved)
          return { kind: 'authorization-required', reason: '需要包外命令授权' }
        return {
          kind: 'data',
          payload: { '10.0.0.1': { stub: 'ok' } },
          verdict: 'pass'
        }
      }
    }
    return {
      executor,
      calls,
      approve: () => {
        approved = true
      }
    }
  }

  it('只补跑待授权项：已通过项不重跑，结果并回原 run 并留 supplements', async () => {
    const { executor, calls, approve } = makeFlippable()
    const engine = new InspectionEngine(executor, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'A' }), item({ id: 'B' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'B')!.reason).toBe('pending-authorization')
    expect(run.summary).toMatchObject({ passed: 1, notInspected: 1 })

    approve()
    const result = await engine.resumeRun(run.id, ['B', 'A', 'NOPE'])
    expect(result.resumed).toEqual(['B'])
    // A 已通过不在待授权集合 → skipped 显形；NOPE 不在轮内 → skipped
    expect(result.skipped.map(s => s.itemId)).toEqual(['A', 'NOPE'])
    const merged = result.run
    expect(merged.items.find(i => i.itemId === 'B')!.status).toBe('passed')
    expect(merged.items.find(i => i.itemId === 'A')!.status).toBe('passed')
    expect(merged.summary).toMatchObject({ passed: 2, notInspected: 0 })
    expect(merged.supplements).toEqual([{ at: expect.any(Number), itemIds: ['B'] }])
    // 不重跑整轮：A 只采过 1 次，B 采过 2 次（原轮 + 补巡）
    expect(calls.get('A')).toBe(1)
    expect(calls.get('B')).toBe(2)
    // getRun 快照即合并后记录（同一 run 对象）
    expect(engine.getRun(run.id)?.summary.passed).toBe(2)
  })

  it('补巡后仍待授权：保持未巡·待授权，可再次补巡', async () => {
    const { executor } = makeFlippable()
    const engine = new InspectionEngine(executor, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'B' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    const result = await engine.resumeRun(run.id, ['B'])
    expect(result.resumed).toEqual(['B'])
    expect(result.run.items.find(i => i.itemId === 'B')!.reason).toBe('pending-authorization')
  })

  it('勾连组补巡：只重采待授权成员，用原轮已存载荷合并拼合判定', async () => {
    let approved = false
    const calls = new Map<string, number>()
    const executor: InspectionExecutor = {
      name: 'join-flippable',
      async collect(ctx): Promise<CollectResult> {
        calls.set(ctx.item.id, (calls.get(ctx.item.id) ?? 0) + 1)
        if (ctx.item.id === 'J-1' && !approved)
          return { kind: 'authorization-required', reason: '待授权' }
        return {
          kind: 'data',
          payload: { '10.0.0.1': { state: 'A' } },
          verdict: 'pass'
        }
      }
    }
    const engine = new InspectionEngine(executor, FAST)
    const joinItem = (id: string) =>
      item({
        id,
        execMode: 'join',
        joinGroup: 'JG-1',
        joinRule: { kind: 'fields-equal', field: 'state' }
      })
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [joinItem('J-1'), joinItem('J-2')],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'J-1')!.reason).toBe('pending-authorization')
    expect(run.items.find(i => i.itemId === 'J-2')!.reason).toBe('join-manual-review')

    approved = true
    const result = await engine.resumeRun(run.id, ['J-1'])
    expect(result.resumed).toEqual(['J-1'])
    // J-1 补采后与 J-2 原轮载荷拼合一致 → 通过；J-2 未重采、原结论不动
    expect(result.run.items.find(i => i.itemId === 'J-1')!.status).toBe('passed')
    expect(result.run.items.find(i => i.itemId === 'J-2')!.reason).toBe('join-manual-review')
    expect(calls.get('J-1')).toBe(2)
    expect(calls.get('J-2')).toBe(1)
  })

  it('无待授权项可补：resumed 为空、全部 skipped，不报错', async () => {
    const engine = new InspectionEngine(new StubExecutor(), FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'A' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    const result = await engine.resumeRun(run.id, ['A'])
    expect(result.resumed).toEqual([])
    expect(result.skipped).toHaveLength(1)
  })
})

// ==================== 服务层：守卫装配 + 审计落盘 + 补巡入口 ====================

const PKG_INDEX = `
packages:
  - name: 样例系统
    aliases: [样例]
    group: 业务支持组
    version: v20261213.01
    hosts:
      - { ip: 10.0.0.1, hostname: sample-1, role: 主 }
    path: 样例系统/
`

const PKG_MANIFEST = `
name: 样例系统
aliases: [样例]
group: 业务支持组
version: v20261213.01
hosts:
  - { ip: 10.0.0.1, hostname: sample-1, role: 主 }
scripts:
  collect.py: ${'c'.repeat(64)}
`

const PKG_ITEMS = `
items:
  - id: S-01
    name: 脚本采集项
    component: SVC
    hosts: [10.0.0.1]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: collect.py
  - id: S-02
    name: 未登记脚本项
    component: SVC
    hosts: [10.0.0.1]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: evil.py
`

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'insp-guard-svc-'))
  const dir = path.join(root, '样例系统')
  await mkdir(path.join(dir, 'scripts'), { recursive: true })
  await writeFile(path.join(root, 'index.yaml'), PKG_INDEX, 'utf8')
  await writeFile(path.join(dir, 'package.yaml'), PKG_MANIFEST, 'utf8')
  await writeFile(path.join(dir, 'items.yaml'), PKG_ITEMS, 'utf8')
  // collect.py 实际内容哈希与登记值（'c'*64）必然不符——本用例验的是：
  // 登记了但文件不存在时守卫按仅登记校验放行；文件存在且哈希不符才拦。
  // 这里不落 collect.py 文件，走「文件缺失仅登记校验」路径。
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('InspectionPackService · 守卫装配与审计落盘', () => {
  it('已登记脚本项通过、未登记脚本项守卫拦截；审计落盘且回放一致', async () => {
    const svc = new InspectionPackService({ packagesRoot: root, useStubExecutor: true })
    const engine = (
      svc as unknown as { runEngine: InspectionEngine }
    ).runEngine
    const run0 = await svc.startInspectionRun({ name: '样例系统', planId: 'premarket' })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'S-01')!.status).toBe('passed')
    const blocked = run.items.find(i => i.itemId === 'S-02')!
    expect(blocked.status).toBe('not-inspected')
    expect(blocked.reason).toBe('guard-blocked')

    const audit = await svc.getRunAuditLog(run.id)
    expect(audit.length).toBeGreaterThanOrEqual(2)
    expect(audit.some(r => r.itemId === 'S-02' && r.decision === 'block')).toBe(true)
    expect(replayAuditRecords(audit).mismatches).toEqual([])
  })

  it('脚本文件存在但哈希与登记不符 → 守卫拦截（哈希绑定在服务装配层生效）', async () => {
    const dir = path.join(root, '样例系统')
    await writeFile(path.join(dir, 'scripts', 'collect.py'), 'print("tampered")', 'utf8')
    const svc = new InspectionPackService({ packagesRoot: root, useStubExecutor: true })
    const engine = (
      svc as unknown as { runEngine: InspectionEngine }
    ).runEngine
    const run0 = await svc.startInspectionRun({ name: '样例系统', planId: 'premarket' })
    const run = await engine.whenFinished(run0.id)
    const s01 = run.items.find(i => i.itemId === 'S-01')!
    expect(s01.status).toBe('not-inspected')
    expect(s01.reason).toBe('guard-blocked')
    expect(s01.detail).toContain('script-hash-mismatch')
  })

  it('resumeInspectionRun：轮次不存在抛 run-not-found', async () => {
    const svc = new InspectionPackService({ packagesRoot: root, useStubExecutor: true })
    const err = await svc.resumeInspectionRun('run-nope', ['S-01']).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('run-not-found')
  })
})
