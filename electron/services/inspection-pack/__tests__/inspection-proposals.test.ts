/**
 * 变更建议最小闭环测试：四源生成（误报/漂移/固化/手动）、确认流状态机、
 * 批准改包落盘（版本递增 + changelog + 注册/索引同步）、驳回不改包、
 * 改包校验失败整单回滚。夹具为临时目录里的合成包（不碰真实包与用户数据）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { InspectionPackError, InspectionPackService } from '../inspection-pack.service'
import { nextPackageVersion } from '../inspection-pack'
import {
  appendChangelogEntry,
  appendHostInManifestText,
  commandSkeleton,
  detectDriftFindings,
  findSolidifyCandidates,
  registerScriptInManifestText,
  setVersionInManifestText,
  sha256Hex,
  todayNumber,
  validateProposalAction
} from '../inspection-proposals'
import type { StoredRunResult } from '../inspection-report'
import type { CommandAuditRecord } from '../inspection-audit'

const PKG = '测试巡检系统'
const BASE_VERSION = 'v20261213.01'

const MANIFEST = `name: ${PKG}
aliases: [测试系统]
group: 业务支持组
version: ${BASE_VERSION}
hosts:
  - { ip: 10.0.0.1, hostname: tst-main, role: 主, os: linux }
  - { ip: 10.0.0.2, hostname: tst-back, role: 备, os: linux }
`

const ITEMS = `package: ${PKG}
version: ${BASE_VERSION}
items:
  - id: TST-01
    name: 主机存活
    component: HOST
    hosts: ["10.0.0.1"]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: check_alive.sh
    riskLevel: 纯只读
  - id: TST-02
    name: 端口监听
    component: NET
    hosts: ["10.0.0.1"]
    tier: 必查
    slots: [盘前]
    execMode: parallel
    scriptRef: check_port.sh
    riskLevel: 纯只读
`

const ITEMS_MD = `# 巡检项

**TST-01 主机存活**〔HOST〕
- 基线与定级：ping 通即绿

**TST-02 端口监听**〔NET〕
- 基线与定级：8080 监听即绿
`

let registryRoot: string
let sourceDir: string
let svc: InspectionPackService

async function writeFixturePackage(dir: string) {
  await mkdir(path.join(dir, 'scripts'), { recursive: true })
  await writeFile(path.join(dir, 'package.yaml'), MANIFEST, 'utf8')
  await writeFile(path.join(dir, 'items.yaml'), ITEMS, 'utf8')
  await writeFile(path.join(dir, '01-巡检项.md'), ITEMS_MD, 'utf8')
  await writeFile(path.join(dir, '02-判定规则.md'), '# 判定规则\n\n初始规则。\n', 'utf8')
  await writeFile(path.join(dir, 'changelog.md'), `# ${PKG}巡检包 · 变更记录\n\n## ${BASE_VERSION} — 2026-12-13\n\n- 变更摘要：初始建包\n- 确认人：测试\n`, 'utf8')
}

function storedResult(overrides: Partial<StoredRunResult> = {}): StoredRunResult {
  return {
    runId: 'run-test-1',
    packageName: PKG,
    packageVersion: BASE_VERSION,
    planId: 'premarket',
    planLabel: '盘前套餐',
    planRecommended: false,
    executorName: 'stub',
    startedAt: 1000,
    finishedAt: 2000,
    versionSync: null,
    summary: { total: 2, planned: 2, passed: 1, abnormal: 1, notInspected: 0, pending: 0, running: 0 },
    items: [
      {
        itemId: 'TST-01', name: '主机存活', component: 'HOST', tier: '必查', execMode: 'parallel',
        hosts: ['10.0.0.1'], status: 'abnormal', severity: 'red',
        detail: '桩判定：主机无响应', summary: 'ping 超时'
      },
      {
        itemId: 'TST-02', name: '端口监听', component: 'NET', tier: '必查', execMode: 'parallel',
        hosts: ['10.0.0.1'], status: 'passed', severity: null,
        payload: { '10.0.0.9': { version: 'v20000101.01' }, '10.0.0.1': { hostname: 'wrong-name' } }
      }
    ],
    supplements: [],
    savedAt: 2000,
    ...overrides
  }
}

async function seedStoredResult(result: StoredRunResult) {
  const dir = path.join(registryRoot, 'runs', PKG)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${result.runId}.json`), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
}

function expectedNext(version: string): string {
  const next = nextPackageVersion(version, todayNumber(new Date()))
  if (!next) throw new Error('测试日期无法递增版本')
  return next
}

beforeEach(async () => {
  registryRoot = await mkdtemp(path.join(tmpdir(), 'insp-prop-registry-'))
  sourceDir = await mkdtemp(path.join(tmpdir(), 'insp-prop-source-'))
  const srcPack = path.join(sourceDir, PKG)
  await writeFixturePackage(srcPack)
  svc = new InspectionPackService({ packagesRoot: registryRoot })
  await svc.importPackage(srcPack)
})

afterEach(async () => {
  await rm(registryRoot, { recursive: true, force: true })
  await rm(sourceDir, { recursive: true, force: true })
})

describe('纯逻辑 · 改包原语与生成器', () => {
  it('changelog 追加：条目含版本/摘要/来源/建议号/确认人', () => {
    const text = appendChangelogEntry('# 变更记录\n', {
      version: 'v20261214.01', date: '2026-12-14', summary: '修订基线',
      confirmedBy: '组长', source: 'false-alarm', proposalId: 'prop-1'
    })
    expect(text).toContain('## v20261214.01 — 2026-12-14')
    expect(text).toContain('变更摘要：修订基线')
    expect(text).toContain('来源：误报回流（建议 prop-1）')
    expect(text).toContain('确认人：组长')
  })

  it('package.yaml 文本原语：改版本不动其余、脚本登记新建块与替换哈希、主机追加', () => {
    const v = setVersionInManifestText(MANIFEST, 'v20261214.01')
    expect(v).toContain('version: v20261214.01')
    expect(v).toContain('hostname: tst-main')
    const withScript = registerScriptInManifestText(MANIFEST, 'a.sh', 'a'.repeat(64))
    expect(withScript).toContain(`scripts:\n  a.sh: ${'a'.repeat(64)}`)
    const replaced = registerScriptInManifestText(withScript, 'a.sh', 'b'.repeat(64))
    expect(replaced).toContain(`a.sh: ${'b'.repeat(64)}`)
    expect(replaced).not.toContain(`a.sh: ${'a'.repeat(64)}`)
    const withHost = appendHostInManifestText(MANIFEST, { ip: '10.0.0.3', role: '单机' })
    expect(withHost).toContain('- { ip: 10.0.0.3, role: 单机 }')
  })

  it('漂移比对：未登记主机/主机名不符/版本指纹不符各产一条，比不了的不产', () => {
    const findings = detectDriftFindings(
      { name: PKG, aliases: [], group: '业务支持组', version: BASE_VERSION, hosts: [{ ip: '10.0.0.1', hostname: 'tst-main', role: '主' }], ipRanges: [] },
      [{ itemId: 'TST-02', name: '端口监听', hosts: ['10.0.0.1'], payload: { '10.0.0.9': { version: 'v1' }, '10.0.0.1': { hostname: 'wrong' } } }]
    )
    expect(findings.map(f => f.kind).sort()).toEqual(['host-not-registered', 'hostname-mismatch', 'version-fingerprint'])
  })

  it('固化骨架归一：不同运行号的沙箱路径归为同类，≥2 次成候选', () => {
    expect(commandSkeleton('bash /tmp/sailfish-insp-20261214000123-7/run.sh')).toBe('bash /tmp/sailfish-insp-*/run.sh')
    const rec = (runId: string, dir: string): CommandAuditRecord => ({
      at: 1, runId, packageName: PKG, itemId: 'TST-01',
      request: { kind: 'command', command: `bash /tmp/${dir}/run.sh` },
      decision: 'needs-human', reasonCode: 'not-in-whitelist', detail: '', zone: 'sandbox',
      context: { sandboxDir: `/tmp/${dir}` }
    })
    const candidates = findSolidifyCandidates(
      [rec('r1', 'sailfish-insp-aaa'), rec('r2', 'sailfish-insp-bbb'), { ...rec('r3', 'sailfish-insp-ccc'), decision: 'admit' }],
      PKG
    )
    // admit 的一条不计入（既非 needs-human 也非 script-content），同类 needs-human 恰 2 次
    expect(candidates).toHaveLength(1)
    expect(candidates[0].count).toBe(2)
  })

  it('手动动作校验：空动作/缺字段被结构化拒绝', () => {
    expect(validateProposalAction({ kind: 'update-item', itemId: 'TST-01' }).issues.length).toBeGreaterThan(0)
    expect(validateProposalAction({ kind: 'nope' }).issues.length).toBeGreaterThan(0)
    expect(validateProposalAction({ kind: 'remove-item', itemId: 'TST-01' }).action).toBeTruthy()
  })
})

describe('服务层 · 误报闭环', () => {
  it('标记误报 → 建议 pending + 结果回写 → 批准 → 版本递增/changelog/索引/注册同步', async () => {
    await seedStoredResult(storedResult())
    const proposal = await svc.markFalseAlarm({
      packageName: PKG, runId: 'run-test-1', itemId: 'TST-01', markedBy: '组长', reason: '基线不对'
    })
    expect(proposal.source).toBe('false-alarm')
    expect(proposal.status).toBe('pending')
    expect(proposal.baseVersion).toBe(BASE_VERSION)
    // 结果文件回写了误报留痕
    const stored = await svc.getStoredRunResult(PKG, 'run-test-1')
    expect(stored?.items.find(i => i.itemId === 'TST-01')?.falseAlarm?.reason).toBe('基线不对')
    // 重复标记返回同一条，不重复生成
    const again = await svc.markFalseAlarm({
      packageName: PKG, runId: 'run-test-1', itemId: 'TST-01', markedBy: '组长', reason: '基线不对'
    })
    expect(again.id).toBe(proposal.id)

    const want = expectedNext(BASE_VERSION)
    const { proposal: applied, newVersion, baseVersionStale } = await svc.applyProposal({
      packageName: PKG, proposalId: proposal.id, confirmedBy: '组长'
    })
    expect(newVersion).toBe(want)
    expect(baseVersionStale).toBe(false)
    expect(applied.status).toBe('applied')
    expect(applied.appliedVersion).toBe(want)

    const manifest = await svc.loadPackage(PKG)
    expect(manifest.version).toBe(want)
    const registrations = await svc.listRegistrations()
    expect(registrations[0].registeredVersion).toBe(want)
    const indexText = await readFile(path.join(registryRoot, 'index.yaml'), 'utf8')
    expect(indexText).toContain(`version: ${want}`)
    const changelog = await readFile(path.join(registryRoot, PKG, 'changelog.md'), 'utf8')
    expect(changelog).toContain(`## ${want}`)
    expect(changelog).toContain('误报修订')
    expect(changelog).toContain(proposal.id)
    const rules = await readFile(path.join(registryRoot, PKG, '02-判定规则.md'), 'utf8')
    expect(rules).toContain('误报修订记录 · TST-01')
    expect(rules).toContain('原判定：桩判定：主机无响应')
    // 建议列表里不再是 pending
    expect(await svc.listProposals(PKG, 'pending')).toHaveLength(0)
  })

  it('非异常项标记误报 → 结构化拒绝', async () => {
    await seedStoredResult(storedResult())
    const err = await svc.markFalseAlarm({
      packageName: PKG, runId: 'run-test-1', itemId: 'TST-02', markedBy: '组长', reason: 'x'
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('proposal-target-not-abnormal')
  })

  it('驳回只改状态：包版本、规则文件、changelog 都不动', async () => {
    await seedStoredResult(storedResult())
    const proposal = await svc.markFalseAlarm({
      packageName: PKG, runId: 'run-test-1', itemId: 'TST-01', markedBy: '组长', reason: '环境特殊'
    })
    const rulesBefore = await readFile(path.join(registryRoot, PKG, '02-判定规则.md'), 'utf8')
    const rejected = await svc.rejectProposal({ packageName: PKG, proposalId: proposal.id, decidedBy: '组长', reason: '判定无误' })
    expect(rejected.status).toBe('rejected')
    expect((await svc.loadPackage(PKG)).version).toBe(BASE_VERSION)
    expect(await readFile(path.join(registryRoot, PKG, '02-判定规则.md'), 'utf8')).toBe(rulesBefore)
  })
})

describe('服务层 · 漂移与固化生成', () => {
  it('漂移：由结构化结果生成建议、重复扫描去重、批准后规则文件留痕且升版', async () => {
    await seedStoredResult(storedResult())
    const first = await svc.detectDriftProposals({ packageName: PKG, runId: 'run-test-1' })
    expect(first.findings).toBe(3)
    expect(first.created).toHaveLength(3)
    expect(first.created.every(p => p.source === 'drift')).toBe(true)
    const second = await svc.detectDriftProposals({ packageName: PKG, runId: 'run-test-1' })
    expect(second.created).toHaveLength(0)
    expect(second.skippedDuplicates).toBe(3)
    const { newVersion } = await svc.applyProposal({ packageName: PKG, proposalId: first.created[0].id, confirmedBy: '组长' })
    expect(newVersion).toBe(expectedNext(BASE_VERSION))
    const rules = await readFile(path.join(registryRoot, PKG, '02-判定规则.md'), 'utf8')
    expect(rules).toContain('标准漂移记录')
  })

  it('固化：审计同类 needs-human ≥2 次生成建议，批准后脚本入包并登记哈希', async () => {
    const auditDir = path.join(registryRoot, 'audit')
    await mkdir(auditDir, { recursive: true })
    const rec = (runId: string, dir: string) => JSON.stringify({
      at: 1, runId, packageName: PKG, itemId: 'TST-01',
      request: { kind: 'command', command: `bash /tmp/${dir}/adhoc.sh` },
      decision: 'needs-human', reasonCode: 'not-in-whitelist', detail: '白名单外', zone: 'sandbox',
      context: { sandboxDir: `/tmp/${dir}` }
    })
    await writeFile(path.join(auditDir, 'run-a.jsonl'), `${rec('run-a', 'sailfish-insp-aaa')}\n${rec('run-a', 'sailfish-insp-aaa')}\n`, 'utf8')
    const { created, candidates } = await svc.detectSolidifyProposals({ packageName: PKG })
    expect(candidates).toBe(1)
    expect(created).toHaveLength(1)
    expect(created[0].source).toBe('solidify')
    await svc.applyProposal({ packageName: PKG, proposalId: created[0].id, confirmedBy: '组长' })
    const manifest = await svc.loadPackage(PKG)
    const scriptName = Object.keys(manifest.scripts ?? {})[0]
    expect(scriptName).toMatch(/^solidified-/)
    const scriptFile = path.join(registryRoot, PKG, 'scripts', scriptName)
    expect(existsSync(scriptFile)).toBe(true)
    expect(manifest.scripts?.[scriptName]).toBe(sha256Hex(readFileSync(scriptFile, 'utf8')))
  })
})

describe('服务层 · 手动建议四类目标与回滚', () => {
  it('增项/改基线/登记主机三类手动建议批准后逐项落盘', async () => {
    const addItem = await svc.createManualProposal({
      packageName: PKG, summary: '新增磁盘水位项',
      action: {
        kind: 'add-item',
        item: { id: 'TST-03', name: '磁盘水位', component: 'HOST', hosts: ['10.0.0.1'], tier: '选查', slots: ['盘后'], execMode: 'parallel', scriptRef: 'check_disk.sh' }
      }
    })
    await svc.applyProposal({ packageName: PKG, proposalId: addItem.id, confirmedBy: '组长' })
    let loaded = await svc.loadPackageItems(PKG)
    expect(loaded.items.map(i => i.id)).toContain('TST-03')

    const baseline = await svc.createManualProposal({
      packageName: PKG, summary: '修订 TST-01 基线',
      action: { kind: 'update-baseline', itemId: 'TST-01', baselineText: '连续两次 ping 超时才判红' }
    })
    await svc.applyProposal({ packageName: PKG, proposalId: baseline.id, confirmedBy: '组长' })
    loaded = await svc.loadPackageItems(PKG)
    expect(loaded.items.find(i => i.id === 'TST-01')?.baseline).toBe('连续两次 ping 超时才判红')

    const host = await svc.createManualProposal({
      packageName: PKG, summary: '登记新主机',
      action: { kind: 'add-host', host: { ip: '10.0.0.3', hostname: 'tst-new', role: '单机' } }
    })
    await svc.applyProposal({ packageName: PKG, proposalId: host.id, confirmedBy: '组长' })
    const manifest = await svc.loadPackage(PKG)
    expect(manifest.hosts.map(h => h.ip)).toContain('10.0.0.3')
  })

  it('改不存在的条目 → 整单回滚：版本/条目/注册全还原，建议仍 pending', async () => {
    const bad = await svc.createManualProposal({
      packageName: PKG, summary: '改不存在的项',
      action: { kind: 'update-item', itemId: 'NOPE-99', patch: { tier: '选查' } }
    })
    const itemsBefore = await readFile(path.join(registryRoot, PKG, 'items.yaml'), 'utf8')
    const err = await svc.applyProposal({ packageName: PKG, proposalId: bad.id, confirmedBy: '组长' })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('proposal-apply-failed')
    expect((await svc.loadPackage(PKG)).version).toBe(BASE_VERSION)
    expect(await readFile(path.join(registryRoot, PKG, 'items.yaml'), 'utf8')).toBe(itemsBefore)
    expect((await svc.listRegistrations())[0].registeredVersion).toBe(BASE_VERSION)
    const pending = await svc.listProposals(PKG, 'pending')
    expect(pending.map(p => p.id)).toContain(bad.id)
  })

  it('无可落盘动作的手动建议 → 结构化拒绝且不生成', async () => {
    const err = await svc.createManualProposal({
      packageName: PKG, summary: '空建议', action: { kind: 'update-item', itemId: 'TST-01' }
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('proposal-invalid')
    expect(await svc.listProposals(PKG)).toHaveLength(0)
  })
})
