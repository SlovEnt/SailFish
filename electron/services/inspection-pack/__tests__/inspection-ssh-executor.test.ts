/**
 * 真实 SSH 巡检执行器：Mock 主机执行口覆盖成功、超时、守卫拦截、
 * 交互提示与未连接落待授权。审计按 runId 落在当轮文件里。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { InspectionEngine } from '../inspection-engine'
import { GuardedExecutor } from '../inspection-guarded-executor'
import { SshInspectionExecutor, planInspectionCommands } from '../ssh-inspection-executor'
import { InspectionPackService } from '../inspection-pack.service'
import { replayAuditRecords } from '../inspection-audit'
import type { InspectionHostExec } from '../ssh-inspection-executor'
import type { SshControlledExecResult } from '../../ssh-remote-exec'
import type { InspectionItem } from '../inspection-items'
import type { CommandAuditRecord } from '../inspection-audit'

const FAST = { softTimeoutMs: 50, hardTimeoutMs: 2000, humanWaitTimeoutMs: 40 }

function item(partial: Partial<InspectionItem> & { id: string; scriptRef: string }): InspectionItem {
  return {
    name: partial.id,
    component: 'SVC',
    hosts: ['10.0.0.8'],
    tier: '必查',
    slots: ['盘前'],
    execMode: 'parallel',
    dependsOn: [],
    ...partial
  }
}

function okResult(partial: Partial<SshControlledExecResult> = {}): SshControlledExecResult {
  return {
    status: 'ok',
    stdout: 'ok=1\n',
    stderr: '',
    exitCode: 0,
    durationMs: 5,
    ...partial
  }
}

function runner(impl: InspectionHostExec['execOnHost']): InspectionHostExec {
  return { execOnHost: impl }
}

describe('planInspectionCommands', () => {
  it('命令原文、包内脚本、说明文字三种形态', () => {
    const command = planInspectionCommands(item({ id: 'A', scriptRef: 'df -h' }), 'run-1')
    expect(command.commands).toEqual(['df -h'])
    expect(command.requests[0]).toEqual({ kind: 'command', command: 'df -h' })

    const script = planInspectionCommands(item({ id: 'B', scriptRef: 'collect.py' }), 'run-1')
    expect(script.script?.command).toBe('python3 -')
    expect(script.requests[0]).toEqual({ kind: 'script', scriptRef: 'collect.py' })

    const prose = planInspectionCommands(item({ id: 'C', scriptRef: '无（执行端判定）' }), 'run-1')
    expect(prose.commands).toEqual([])
    expect(prose.requests).toEqual([])
  })
})

describe('SshInspectionExecutor × 守卫 × 引擎', () => {
  it('成功采集进通过；非零退出码记异常', async () => {
    const exec = new SshInspectionExecutor({
      runner: runner(async (_host, command) =>
        command === 'false' ? okResult({ stdout: '', exitCode: 1 }) : okResult()
      ),
      commandTimeoutMs: 1000
    })
    const engine = new InspectionEngine(new GuardedExecutor(exec), FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [
        item({ id: 'OK', scriptRef: 'echo ok=1' }),
        item({ id: 'BAD', scriptRef: 'false' })
      ],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.executorName).toBe('ssh')
    expect(run.items.find(i => i.itemId === 'OK')!.status).toBe('passed')
    expect(run.items.find(i => i.itemId === 'OK')!.payload?.['10.0.0.8'].ok).toBe('1')
    expect(run.items.find(i => i.itemId === 'BAD')!.status).toBe('abnormal')
  })

  it('超时记未巡·超时；交互提示、未连接、鉴权受阻记待授权，且不挂死', async () => {
    const exec = new SshInspectionExecutor({
      runner: runner(async (_host, command) => {
        if (command.startsWith('sleep')) return okResult({ status: 'timeout', exitCode: null, error: '超时' })
        if (command.includes('need-prompt'))
          return okResult({ status: 'interactive', prompt: '[sudo] password', error: '需要密码' })
        if (command.startsWith('df'))
          return okResult({ status: 'not-connected', exitCode: null, error: '没有会话' })
        return okResult({ status: 'auth-blocked', exitCode: null, error: '认证失败' })
      }),
      commandTimeoutMs: 1000
    })
    const engine = new InspectionEngine(new GuardedExecutor(exec), FAST)
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [
        item({ id: 'TIME', scriptRef: 'sleep 9' }),
        item({ id: 'SUDO', scriptRef: 'echo need-prompt' }),
        item({ id: 'DOWN', scriptRef: 'df -h' }),
        item({ id: 'AUTH', scriptRef: 'id' })
      ],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'TIME')!.reason).toBe('timeout')
    for (const id of ['SUDO', 'DOWN', 'AUTH']) {
      const row = run.items.find(i => i.itemId === id)!
      expect(row.status).toBe('not-inspected')
      expect(row.reason).toBe('pending-authorization')
    }
    expect(run.items.find(i => i.itemId === 'DOWN')!.detail).toContain('未连接')
    expect(run.items.find(i => i.itemId === 'AUTH')!.detail).toContain('鉴权')
    expect(run.items.find(i => i.itemId === 'SUDO')!.detail).toContain('交互')
  })

  it('写操作在采集前被守卫拦住，执行口不会被调用', async () => {
    let called = 0
    const exec = new SshInspectionExecutor({
      runner: runner(async () => {
        called++
        return okResult()
      })
    })
    const audit: CommandAuditRecord[] = []
    const engine = new InspectionEngine(
      new GuardedExecutor(exec, { audit: record => audit.push(record) }),
      FAST
    )
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [item({ id: 'RM', scriptRef: 'rm /data/app.log' }), item({ id: 'OK', scriptRef: 'echo ok=1' })],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'RM')!.reason).toBe('guard-blocked')
    expect(called).toBe(1)
    expect(audit.filter(record => record.itemId === 'RM').every(record => record.runId === run.id)).toBe(true)
    expect(audit.some(record => record.decision === 'block' && record.runId === run.id)).toBe(true)
  })

  it('包内脚本经标准输入下发；文件不在时转待授权', async () => {
    const stdin: string[] = []
    const exec = new SshInspectionExecutor({
      readScript: name => (name === 'collect.py' ? 'print("ok=1")\n' : null),
      runner: runner(async (_host, _command, _timeout, body) => {
        stdin.push(body ?? '')
        return okResult()
      })
    })
    const engine = new InspectionEngine(
      new GuardedExecutor(exec, {
        // 两支脚本都已登记（缺清单时守卫按新口径一律拦截，本用例不在此验）；
        // missing.py 登记了但文件不在包里，实际哈希缺席、仅登记校验放行，
        // 再由执行器按「文件不在」转待授权。
        contextFor: () => ({
          packageScripts: { 'collect.py': 'a'.repeat(64), 'missing.py': 'b'.repeat(64) }
        })
      }),
      FAST
    )
    const run0 = engine.startRun({
      packageName: '样例系统',
      packageVersion: 'v20261213.01',
      items: [
        item({ id: 'PY', scriptRef: 'collect.py' }),
        item({ id: 'MISS', scriptRef: 'missing.py' })
      ],
      planId: 'premarket',
      at: new Date(2026, 11, 14, 8, 0)
    })
    const run = await engine.whenFinished(run0.id)
    expect(stdin[0]).toContain('print')
    expect(run.items.find(i => i.itemId === 'PY')!.status).toBe('passed')
    expect(run.items.find(i => i.itemId === 'MISS')!.reason).toBe('pending-authorization')
  })
})

describe('InspectionPackService 默认走 SSH 执行器', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'insp-ssh-svc-'))
    const dir = path.join(root, '样例系统')
    await mkdir(path.join(dir, 'scripts'), { recursive: true })
    await writeFile(
      path.join(root, 'index.yaml'),
      `packages:
  - name: 样例系统
    aliases: []
    group: 业务支持组
    version: v20261213.01
    hosts:
      - { ip: 10.0.0.8, hostname: sample, role: 主 }
    path: 样例系统/
`,
      'utf8'
    )
    await writeFile(
      path.join(dir, 'package.yaml'),
      `name: 样例系统
aliases: []
group: 业务支持组
version: v20261213.01
hosts:
  - { ip: 10.0.0.8, hostname: sample, role: 主 }
`,
      'utf8'
    )
    await writeFile(
      path.join(dir, 'items.yaml'),
      `items:
  - id: OK
    name: 只读
    component: SVC
    hosts: [10.0.0.8]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: echo ok=1
`,
      'utf8'
    )
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('不注入桩时执行器名是 ssh，命令经注入的执行口跑完并按 runId 记审计', async () => {
    const seen: string[] = []
    const svc = new InspectionPackService({
      packagesRoot: root,
      sshRunner: {
        async execOnHost(host, command) {
          seen.push(`${host} ${command}`)
          return okResult()
        }
      }
    })
    const engine = (svc as unknown as { runEngine: InspectionEngine }).runEngine
    const run0 = await svc.startInspectionRun({ name: '样例系统', planId: 'premarket' })
    expect(run0.executorName).toBe('ssh')
    const run = await engine.whenFinished(run0.id)
    expect(run.items.find(i => i.itemId === 'OK')!.status).toBe('passed')
    expect(seen).toEqual(['10.0.0.8 echo ok=1'])
    const audit = await svc.getRunAuditLog(run.id)
    expect(audit.length).toBeGreaterThan(0)
    expect(audit.every(record => record.runId === run.id)).toBe(true)
  })
})

describe('InspectionPackService · 脚本正文扫描（生产装配）', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'insp-ssh-scan-'))
    const dir = path.join(root, '样例系统')
    await mkdir(path.join(dir, 'scripts'), { recursive: true })
    const evilBody = 'import subprocess\nrm /data/app/file\n'
    const cleanBody = 'df -h\ncat /proc/loadavg\n'
    const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
    await writeFile(
      path.join(root, 'index.yaml'),
      `packages:
  - name: 样例系统
    aliases: []
    group: 业务支持组
    version: v20261213.01
    hosts:
      - { ip: 10.0.0.8, hostname: sample, role: 主 }
    path: 样例系统/
`,
      'utf8'
    )
    await writeFile(
      path.join(dir, 'package.yaml'),
      `name: 样例系统
aliases: []
group: 业务支持组
version: v20261213.01
hosts:
  - { ip: 10.0.0.8, hostname: sample, role: 主 }
scripts:
  evil.py: ${hash(evilBody)}
  clean.sh: ${hash(cleanBody)}
`,
      'utf8'
    )
    await writeFile(
      path.join(dir, 'items.yaml'),
      `items:
  - id: EVIL
    name: 正文带写操作
    component: SVC
    hosts: [10.0.0.8]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: evil.py
  - id: CLEAN
    name: 正文只读
    component: SVC
    hosts: [10.0.0.8]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: clean.sh
`,
      'utf8'
    )
    await writeFile(path.join(dir, 'scripts', 'evil.py'), evilBody, 'utf8')
    await writeFile(path.join(dir, 'scripts', 'clean.sh'), cleanBody, 'utf8')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('哈希与登记一致但正文含 rm → 守卫拦截、主机执行口零调用；只读脚本正常下发', async () => {
    const seen: string[] = []
    const svc = new InspectionPackService({
      packagesRoot: root,
      sshRunner: {
        async execOnHost(host, command) {
          seen.push(`${host} ${command}`)
          return okResult()
        }
      }
    })
    const engine = (svc as unknown as { runEngine: InspectionEngine }).runEngine
    const run0 = await svc.startInspectionRun({ name: '样例系统', planId: 'premarket' })
    const run = await engine.whenFinished(run0.id)
    const evil = run.items.find(i => i.itemId === 'EVIL')!
    expect(evil.status).toBe('not-inspected')
    expect(evil.reason).toBe('guard-blocked')
    expect(evil.detail).toContain('第 2 行')
    expect(run.items.find(i => i.itemId === 'CLEAN')!.status).toBe('passed')
    // 只有 clean.sh 经 stdin 下发过（解释器命令 bash -s），evil.py 一次都没发
    expect(seen).toEqual(['10.0.0.8 bash -s'])
    const audit = await svc.getRunAuditLog(run.id)
    expect(
      audit.some(
        r => r.itemId === 'EVIL' && r.request.kind === 'package-script-content' && r.decision === 'block'
      )
    ).toBe(true)
    expect(replayAuditRecords(audit).mismatches).toEqual([])
  })
})
