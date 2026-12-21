/**
 * 本地采集器执行器（路线 B）：
 * - 解析层：package.yaml 的 collectors 登记（结构校验 + 往返序列化）、
 *   items.yaml 的 collector 字段；
 * - 执行器：整批预告形态（入口/配套脚本 + 命令串全集）、整轮只跑
 *   一次、产物按条目回填、未登记转待授权、缺产出抛错；
 * - 守卫接线：登记+哈希+正文扫描+命令全集逐条过检——正文含写操作
 *   整批拦截、命令串混写命令整批拦截并明示、未登记脚本拦截，
 *   runner 均零调用，审计可回放；
 * - 引擎超时覆盖：采集器条目按整轮预算申报软/硬超时，不套单项口径；
 * - 服务层：包带 collectors 登记跑通一轮；生产装配下正文扫描生效；
 * - LocalCollectorRunner：真进程冒烟（node 脚本充当采集器）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { InspectionEngine } from '../inspection-engine'
import { StubExecutor } from '../inspection-executor'
import { GuardedExecutor } from '../inspection-guarded-executor'
import { replayAuditRecords, type CommandAuditRecord } from '../inspection-audit'
import { parsePackageItems, type InspectionItem } from '../inspection-items'
import {
  parsePackageManifest,
  serializePackageManifest
} from '../inspection-pack'
import {
  CollectorAwareExecutor,
  CollectorExecutor,
  LocalCollectorRunner,
  parseCollectorStdout,
  type CollectorRunRequest,
  type CollectorRunner,
  type ResolvedCollector
} from '../inspection-collector-executor'
import { InspectionPackService } from '../inspection-pack.service'

function item(partial: Partial<InspectionItem> & { id: string }): InspectionItem {
  return {
    name: partial.id,
    component: 'SVC',
    hosts: ['10.0.0.1'],
    tier: '必查',
    slots: ['盘前'],
    execMode: 'parallel',
    dependsOn: [],
    scriptRef: 'collect_ksmm.py + verdict-table.yaml',
    ...partial
  }
}

const FAST = { softTimeoutMs: 50, hardTimeoutMs: 2000, humanWaitTimeoutMs: 120 }
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const COLLECT_BODY = 'df -h\ncat /proc/loadavg\n'
const VERDICT_BODY = 'df -h\n'
const BATCH = ['cat /proc/loadavg', 'ss -ltnp', 'ps aux']

function resolvedCollector(commands: string[] = BATCH): ResolvedCollector {
  return {
    name: 'ksmm',
    script: 'collect_ksmm.py',
    extraScripts: ['verdict_ksmm.py'],
    commands,
    scriptPath: '/pkg/scripts/collect_ksmm.py',
    packageDir: '/pkg'
  }
}

function fakeRunner(opts: {
  outputs?: Map<string, { payload: Record<string, Record<string, string>>; verdict?: 'pass' | 'abnormal'; summary?: string }>
  delayMs?: number
  throwError?: string
}) {
  const calls: CollectorRunRequest[] = []
  const runner: CollectorRunner = {
    async runCollector(req) {
      calls.push(req)
      if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs))
      if (opts.throwError) throw new Error(opts.throwError)
      return opts.outputs ?? new Map()
    }
  }
  return { runner, calls }
}

const TWO_OUTPUTS = new Map([
  ['C-01', { payload: { '10.0.0.1': { load: '0.10' } }, verdict: 'pass' as const, summary: '采集器回填 C-01' }],
  ['C-02', { payload: { '10.0.0.1': { load: '9.99' } }, verdict: 'abnormal' as const }]
])

// ==================== 解析层 ====================

describe('collectors 登记解析（package.yaml）', () => {
  const BASE = [
    'name: 样例系统',
    'group: 业务支持组',
    'version: v20261213.01',
    'hosts:',
    '  - { ip: 10.0.0.1, role: 主 }'
  ].join('\n')

  it('合法 collectors 解析 + 序列化往返一致', () => {
    const text = [
      BASE,
      'collectors:',
      '  ksmm:',
      '    script: collect_ksmm.py',
      '    extraScripts: [verdict_ksmm.py]',
      '    commands:',
      '      - cat /proc/loadavg',
      '      - ss -ltnp'
    ].join('\n')
    const parsed = parsePackageManifest(text)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.manifest.collectors).toEqual({
      ksmm: {
        script: 'collect_ksmm.py',
        extraScripts: ['verdict_ksmm.py'],
        commands: ['cat /proc/loadavg', 'ss -ltnp']
      }
    })
    const roundTripped = parsePackageManifest(serializePackageManifest(parsed.manifest))
    expect(roundTripped.ok).toBe(true)
    if (roundTripped.ok) expect(roundTripped.manifest.collectors).toEqual(parsed.manifest.collectors)
  })

  it('采集器缺 script / commands 含空串 → 结构化问题、整单不过', () => {
    const text = [
      BASE,
      'collectors:',
      '  bad:',
      '    commands: [df -h, ""]'
    ].join('\n')
    const parsed = parsePackageManifest(text)
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues.some(i => i.path.endsWith('collectors.bad.script'))).toBe(true)
    expect(parsed.issues.some(i => i.path.includes('commands[1]'))).toBe(true)
  })
})

describe('items.yaml 的 collector 字段解析', () => {
  const wrap = (extra: string) =>
    [
      'items:',
      '  - id: C-01',
      '    name: 采集项',
      '    component: SVC',
      '    hosts: [10.0.0.1]',
      '    tier: 必查',
      '    slots: [盘前]',
      '    execMode: parallel',
      '    scriptRef: collect_ksmm.py + verdict-table.yaml',
      extra
    ].join('\n')

  it('collector: ksmm 正常解析', () => {
    const { items, issues } = parsePackageItems(wrap('    collector: ksmm'))
    expect(issues).toEqual([])
    expect(items).toHaveLength(1)
    expect(items[0].collector).toBe('ksmm')
  })

  it('collector 非字符串 → 条目剔除并留 issue', () => {
    const { items, issues } = parsePackageItems(wrap('    collector: 42'))
    expect(items).toEqual([])
    expect(issues.some(i => i.path.endsWith('.collector'))).toBe(true)
  })
})

// ==================== 执行器单元 ====================

describe('CollectorExecutor（替身 runner）', () => {
  it('planCommands：入口+配套脚本请求 + 命令串全集逐条', () => {
    const { runner } = fakeRunner({})
    const executor = new CollectorExecutor({
      runner,
      resolveCollector: name => (name === 'ksmm' ? resolvedCollector() : null)
    })
    const plan = executor.planCommands({ runId: 'r1', item: item({ id: 'C-01', collector: 'ksmm' }) })
    expect(plan).toEqual([
      { kind: 'script', scriptRef: 'collect_ksmm.py' },
      { kind: 'script', scriptRef: 'verdict_ksmm.py' },
      { kind: 'command', command: 'cat /proc/loadavg' },
      { kind: 'command', command: 'ss -ltnp' },
      { kind: 'command', command: 'ps aux' }
    ])
  })

  it('整轮只跑一次：同采集器两条目共享一次运行、itemIds 为全集、各自回填', async () => {
    const { runner, calls } = fakeRunner({ outputs: TWO_OUTPUTS })
    const executor = new CollectorExecutor({
      runner,
      resolveCollector: name => (name === 'ksmm' ? resolvedCollector() : null)
    })
    const items = [item({ id: 'C-01', collector: 'ksmm' }), item({ id: 'C-02', collector: 'ksmm' })]
    const r1 = await executor.collect({ runId: 'run-1', item: items[0], runItems: items })
    const r2 = await executor.collect({ runId: 'run-1', item: items[1], runItems: items })
    expect(calls).toHaveLength(1)
    expect(calls[0].itemIds).toEqual(['C-01', 'C-02'])
    expect(r1).toMatchObject({ kind: 'data', verdict: 'pass', summary: '采集器回填 C-01' })
    expect(r2).toMatchObject({ kind: 'data', verdict: 'abnormal' })
    if (r1.kind === 'data') expect(r1.payload).toEqual({ '10.0.0.1': { load: '0.10' } })
  })

  it('未登记采集器 → 转待授权（不跑 runner）', async () => {
    const { runner, calls } = fakeRunner({})
    const executor = new CollectorExecutor({ runner, resolveCollector: () => null })
    const result = await executor.collect({
      runId: 'r1',
      item: item({ id: 'C-01', collector: 'ghost' })
    })
    expect(result.kind).toBe('authorization-required')
    expect(calls).toEqual([])
  })

  it('采集器未产出某条目 → 抛错（按执行失败记账，不冒充通过）', async () => {
    const { runner } = fakeRunner({ outputs: new Map([['C-01', { payload: {} }]]) })
    const executor = new CollectorExecutor({
      runner,
      resolveCollector: () => resolvedCollector()
    })
    const items = [item({ id: 'C-01', collector: 'ksmm' }), item({ id: 'C-02', collector: 'ksmm' })]
    await expect(
      executor.collect({ runId: 'r1', item: items[1], runItems: items })
    ).rejects.toThrow('未产出条目 C-02')
  })

  it('runner 失败 → collect 同因抛错', async () => {
    const { runner } = fakeRunner({ throwError: '采集器退出码 1' })
    const executor = new CollectorExecutor({
      runner,
      resolveCollector: () => resolvedCollector()
    })
    await expect(
      executor.collect({ runId: 'r1', item: item({ id: 'C-01', collector: 'ksmm' }) })
    ).rejects.toThrow('退出码 1')
  })
})

// ==================== 守卫接线 ====================

describe('采集器守卫接线（GuardedExecutor + 分发 + 引擎）', () => {
  function stack(opts: {
    collectBody?: string
    commands?: string[]
    registered?: boolean
    timeoutMs?: number
    delayMs?: number
  }) {
    const audit: CommandAuditRecord[] = []
    const { runner, calls } = fakeRunner({ outputs: TWO_OUTPUTS, delayMs: opts.delayMs })
    const collector = new CollectorExecutor({
      runner,
      resolveCollector: name => (name === 'ksmm' ? resolvedCollector(opts.commands) : null),
      timeoutMs: opts.timeoutMs
    })
    const aware = new CollectorAwareExecutor(new StubExecutor(), collector)
    const bodies: Record<string, string> = {
      'collect_ksmm.py': opts.collectBody ?? COLLECT_BODY,
      'verdict_ksmm.py': VERDICT_BODY
    }
    const hashes = Object.fromEntries(
      Object.entries(bodies).map(([k, v]) => [k, sha256(v)])
    )
    const guarded = new GuardedExecutor(aware, {
      contextFor: () => ({
        packageScripts: opts.registered === false ? {} : hashes,
        actualScriptHashes: hashes
      }),
      readScript: name => bodies[name] ?? null,
      audit: r => audit.push(r)
    })
    return { guarded, audit, calls }
  }

  const twoItems = () => [
    item({ id: 'C-01', collector: 'ksmm' }),
    item({ id: 'C-02', collector: 'ksmm' })
  ]

  async function runWith(guarded: GuardedExecutor, items: InspectionItem[]) {
    const engine = new InspectionEngine(guarded, FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items,
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    return engine.whenFinished(run0.id)
  }

  it('登记+扫描+命令全只读 → 整轮跑一次、两条回填，审计可回放', async () => {
    const { guarded, audit, calls } = stack({})
    const run = await runWith(guarded, twoItems())
    expect(run.items.find(i => i.itemId === 'C-01')!.status).toBe('passed')
    expect(run.items.find(i => i.itemId === 'C-02')!.status).toBe('abnormal')
    expect(calls).toHaveLength(1)
    expect(calls[0].itemIds).toEqual(['C-01', 'C-02'])
    // 每条目都整批过检：script 请求、package-script-content 扫描、command 请求都在账上
    expect(audit.some(r => r.request.kind === 'script' && r.decision === 'admit')).toBe(true)
    expect(
      audit.some(r => r.request.kind === 'package-script-content' && r.decision === 'admit')
    ).toBe(true)
    expect(audit.some(r => r.request.kind === 'command' && r.decision === 'admit')).toBe(true)
    expect(replayAuditRecords(audit).mismatches).toEqual([])
  })

  it('采集器正文含 rm 写生产 → 整批守卫拦截、runner 零调用', async () => {
    const { guarded, audit, calls } = stack({
      collectBody: 'df -h\nrm /data/app/file\n'
    })
    const run = await runWith(guarded, twoItems())
    for (const id of ['C-01', 'C-02']) {
      const ir = run.items.find(i => i.itemId === id)!
      expect(ir.status).toBe('not-inspected')
      expect(ir.reason).toBe('guard-blocked')
      expect(ir.detail).toContain('第 2 行')
    }
    expect(calls).toEqual([])
    expect(
      audit.some(r => r.request.kind === 'package-script-content' && r.decision === 'block')
    ).toBe(true)
  })

  it('命令串混入一条写命令 → 整批拦截并明示、runner 零调用', async () => {
    const { guarded, calls } = stack({
      commands: ['cat /proc/loadavg', 'rm /data/app/file', 'ps aux']
    })
    const run = await runWith(guarded, twoItems())
    for (const id of ['C-01', 'C-02']) {
      const ir = run.items.find(i => i.itemId === id)!
      expect(ir.status).toBe('not-inspected')
      expect(ir.reason).toBe('guard-blocked')
      // 明示被拦的是哪条：成因里带写目标路径
      expect(ir.detail).toContain('/data/app/file')
    }
    expect(calls).toEqual([])
  })

  it('入口脚本未登记 → 守卫拦截、runner 零调用', async () => {
    const { guarded, calls } = stack({ registered: false })
    const run = await runWith(guarded, twoItems())
    const ir = run.items.find(i => i.itemId === 'C-01')!
    expect(ir.status).toBe('not-inspected')
    expect(ir.reason).toBe('guard-blocked')
    expect(ir.detail).toContain('script-not-registered')
    expect(calls).toEqual([])
  })

  it('命令串含白名单外命令 → 整批转待授权、runner 零调用', async () => {
    const { guarded, calls } = stack({ commands: ['cat /proc/loadavg', 'frobnicate --check'] })
    const run = await runWith(guarded, twoItems())
    const ir = run.items.find(i => i.itemId === 'C-01')!
    expect(ir.status).toBe('not-inspected')
    expect(ir.reason).toBe('pending-authorization')
    expect(calls).toEqual([])
  })

  it('超时覆盖：整轮预算内慢采集不被单项软超时记异常', async () => {
    const { guarded } = stack({ timeoutMs: 5000, delayMs: 300 })
    const run = await runWith(guarded, twoItems())
    // 引擎 FAST 软超时 50ms：无覆盖时 300ms 采集会被记异常（软超时），
    // 采集器申报整轮预算 5000ms 后按自身口径走 → C-01 正常通过。
    expect(run.items.find(i => i.itemId === 'C-01')!.status).toBe('passed')
  })

  it('超时覆盖：整轮预算小于采集耗时 → 硬超时熔断（覆盖值生效）', async () => {
    const { guarded } = stack({ timeoutMs: 100, delayMs: 300 })
    const run = await runWith(guarded, twoItems())
    const ir = run.items.find(i => i.itemId === 'C-01')!
    expect(ir.status).toBe('not-inspected')
    expect(ir.reason).toBe('timeout')
  })
})

// ==================== LocalCollectorRunner ====================

describe('LocalCollectorRunner 与输出解析', () => {
  it('parseCollectorStdout：日志行/坏行忽略，verdict 与 summary 透传', () => {
    const stdout = [
      '采集开始，共 2 项',
      '{"itemId":"C-01","hosts":{"10.0.0.1":{"load":"0.10"}},"verdict":"pass","summary":"正常"}',
      '{坏行',
      '{"itemId":"C-02","hosts":{"10.0.0.1":{"load":3}}}',
      ''
    ].join('\n')
    const outputs = parseCollectorStdout(stdout)
    expect(outputs.size).toBe(2)
    expect(outputs.get('C-01')).toEqual({
      payload: { '10.0.0.1': { load: '0.10' } },
      verdict: 'pass',
      summary: '正常'
    })
    expect(outputs.get('C-02')!.payload['10.0.0.1'].load).toBe('3')
  })

  it('真进程冒烟：node 脚本充当采集器，产物回填', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'insp-collector-run-'))
    try {
      const scriptPath = path.join(dir, 'collect.js')
      await writeFile(
        scriptPath,
        [
          "console.log('流水线启动日志')",
          "console.log(JSON.stringify({ itemId: 'C-01', hosts: { '10.0.0.1': { load: '0.5' } }, verdict: 'pass' }))"
        ].join('\n'),
        'utf8'
      )
      const runner = new LocalCollectorRunner({ timeoutMs: 15000 })
      const outputs = await runner.runCollector({
        collector: {
          name: 'js',
          script: 'collect.js',
          extraScripts: [],
          commands: [],
          scriptPath,
          packageDir: dir
        },
        runId: 'run-smoke',
        itemIds: ['C-01']
      })
      expect(outputs.get('C-01')!.payload).toEqual({ '10.0.0.1': { load: '0.5' } })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('真进程冒烟：采集器退出码非 0 → 抛错带 stderr', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'insp-collector-fail-'))
    try {
      const scriptPath = path.join(dir, 'collect.js')
      await writeFile(
        scriptPath,
        "console.error('采集通道未就绪'); process.exit(3)",
        'utf8'
      )
      const runner = new LocalCollectorRunner({ timeoutMs: 15000 })
      await expect(
        runner.runCollector({
          collector: {
            name: 'js',
            script: 'collect.js',
            extraScripts: [],
            commands: [],
            scriptPath,
            packageDir: dir
          },
          runId: 'run-fail',
          itemIds: ['C-01']
        })
      ).rejects.toThrow('退出码 3')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ==================== 服务层集成 ====================

const SVC_INDEX = `
packages:
  - name: 样例系统
    aliases: [样例]
    group: 业务支持组
    version: v20261213.01
    hosts:
      - { ip: 10.0.0.1, hostname: sample-1, role: 主 }
    path: 样例系统/
`

const SVC_COLLECT_BODY = 'df -h\ncat /proc/loadavg\n'
const SVC_VERDICT_BODY = 'df -h\n'

function svcManifest(collectBody: string): string {
  return `
name: 样例系统
aliases: [样例]
group: 业务支持组
version: v20261213.01
hosts:
  - { ip: 10.0.0.1, hostname: sample-1, role: 主 }
scripts:
  collect_ksmm.py: ${sha256(collectBody)}
  verdict_ksmm.py: ${sha256(SVC_VERDICT_BODY)}
collectors:
  ksmm:
    script: collect_ksmm.py
    extraScripts: [verdict_ksmm.py]
    commands:
      - cat /proc/loadavg
      - ss -ltnp
`
}

const SVC_ITEMS = `
items:
  - id: C-01
    name: 采集项一
    component: SVC
    hosts: [10.0.0.1]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: collect_ksmm.py + verdict-table.yaml
    collector: ksmm
  - id: C-02
    name: 采集项二
    component: SVC
    hosts: [10.0.0.1]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: collect_ksmm.py + verdict-table.yaml
    collector: ksmm
`

let svcRoot: string

async function buildSvcPackage(collectBody: string): Promise<void> {
  svcRoot = await mkdtemp(path.join(tmpdir(), 'insp-collector-svc-'))
  const dir = path.join(svcRoot, '样例系统')
  await mkdir(path.join(dir, 'scripts'), { recursive: true })
  await writeFile(path.join(svcRoot, 'index.yaml'), SVC_INDEX, 'utf8')
  await writeFile(path.join(dir, 'package.yaml'), svcManifest(collectBody), 'utf8')
  await writeFile(path.join(dir, 'items.yaml'), SVC_ITEMS, 'utf8')
  await writeFile(path.join(dir, 'scripts', 'collect_ksmm.py'), collectBody, 'utf8')
  await writeFile(path.join(dir, 'scripts', 'verdict_ksmm.py'), SVC_VERDICT_BODY, 'utf8')
}

afterEach(async () => {
  if (svcRoot) await rm(svcRoot, { recursive: true, force: true })
})

describe('InspectionPackService · 采集器装配', () => {
  beforeEach(async () => {
    await buildSvcPackage(SVC_COLLECT_BODY)
  })

  it('带 collectors 登记的包跑通一轮：整轮一次、两条回填', async () => {
    const { runner, calls } = fakeRunner({ outputs: TWO_OUTPUTS })
    const svc = new InspectionPackService({
      packagesRoot: svcRoot,
      useStubExecutor: true,
      collectorRunner: runner
    })
    const engine = (svc as unknown as { runEngine: InspectionEngine }).runEngine
    const run0 = await svc.startInspectionRun({ name: '样例系统', planId: 'premarket' })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'C-01')!.status).toBe('passed')
    expect(run.items.find(i => i.itemId === 'C-02')!.status).toBe('abnormal')
    expect(calls).toHaveLength(1)
    expect(calls[0].itemIds).toEqual(['C-01', 'C-02'])
    expect(calls[0].collector.scriptPath).toContain(path.join('scripts', 'collect_ksmm.py'))
  })

  it('生产装配（非桩）：采集器正文含写操作 → 守卫拦截、runner 零调用', async () => {
    await rm(svcRoot, { recursive: true, force: true })
    await buildSvcPackage('df -h\nrm /data/app/file\n')
    const { runner, calls } = fakeRunner({ outputs: TWO_OUTPUTS })
    const svc = new InspectionPackService({
      packagesRoot: svcRoot,
      collectorRunner: runner
    })
    const engine = (svc as unknown as { runEngine: InspectionEngine }).runEngine
    const run0 = await svc.startInspectionRun({ name: '样例系统', planId: 'premarket' })
    const run = await engine.whenFinished(run0.id)
    for (const id of ['C-01', 'C-02']) {
      const ir = run.items.find(i => i.itemId === id)!
      expect(ir.status).toBe('not-inspected')
      expect(ir.reason).toBe('guard-blocked')
    }
    expect(calls).toEqual([])
  })
})
