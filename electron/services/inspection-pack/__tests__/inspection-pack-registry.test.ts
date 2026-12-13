/**
 * 注册/导入/导出测试：临时目录真实文件，验导入全流程（校验拒绝、成功拷贝+注册+索引）、
 * 注销/启停语义与导出往返一致（导入→导出→再导入，清单与关键文件一致）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { InspectionPackError, InspectionPackService } from '../inspection-pack.service'

const MANIFEST_A = `
name: 金证做市商系统
aliases: [做市商, KSMM]
group: 业务支持组
version: v20261213.02
hosts:
  - { ip: 10.2.10.180, hostname: zss-db-main, role: 主, os: linux }
ip_ranges: [10.2.10.176/28]
`

const MANIFEST_B = `
name: 顶点柜台系统
aliases: [顶点]
group: 业务支持组
version: v20261210.01
hosts:
  - { ip: 10.8.20.11, hostname: apex-main, role: 单机 }
`

let packagesRoot: string
let sourceA: string
let sourceB: string
let exportDir: string

async function makeSource(dir: string, manifest: string) {
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'package.yaml'), manifest, 'utf8')
  await writeFile(path.join(dir, '01-巡检项.md'), '# 巡检项\n', 'utf8')
  await mkdir(path.join(dir, 'scripts'), { recursive: true })
  await writeFile(path.join(dir, 'scripts', 'collect.py'), 'print("ok")\n', 'utf8')
}

const exists = async (p: string) =>
  stat(p).then(
    () => true,
    () => false
  )

beforeEach(async () => {
  packagesRoot = await mkdtemp(path.join(tmpdir(), 'insp-reg-root-'))
  const srcBase = await mkdtemp(path.join(tmpdir(), 'insp-reg-src-'))
  sourceA = path.join(srcBase, '金证做市商系统')
  sourceB = path.join(srcBase, '顶点柜台系统')
  exportDir = await mkdtemp(path.join(tmpdir(), 'insp-reg-export-'))
  await makeSource(sourceA, MANIFEST_A)
  await makeSource(sourceB, MANIFEST_B)
})

afterEach(async () => {
  await rm(packagesRoot, { recursive: true, force: true })
  await rm(exportDir, { recursive: true, force: true })
})

describe('importPackage · 导入全流程', () => {
  it('成功：整包拷贝 + 注册记录 + 索引更新，discover 可命中', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    const reg = await svc.importPackage(sourceA)
    expect(reg.name).toBe('金证做市商系统')
    expect(reg.path).toBe('金证做市商系统/')
    expect(reg.enabled).toBe(true)
    expect(reg.registeredVersion).toBe('v20261213.02')
    expect(reg.source).toEqual({ kind: 'folder', location: sourceA })
    expect(reg.importedAt).toBeGreaterThan(0)

    // 副本含全部文件
    expect(await exists(path.join(packagesRoot, '金证做市商系统', 'package.yaml'))).toBe(true)
    expect(await exists(path.join(packagesRoot, '金证做市商系统', 'scripts', 'collect.py'))).toBe(true)

    // 注册表落盘可重读
    const regs = await svc.listRegistrations()
    expect(regs).toHaveLength(1)
    expect(regs[0].name).toBe('金证做市商系统')

    // 索引已生成且 discover 命中
    const indexText = await readFile(path.join(packagesRoot, 'index.yaml'), 'utf8')
    expect(indexText).toContain('金证做市商系统')
    const { result } = await svc.discover({ ips: ['10.2.10.180'] })
    expect(result.kind).toBe('matched')
  })

  it('多包导入：索引汇总两包', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    await svc.importPackage(sourceA)
    await svc.importPackage(sourceB)
    const { index } = await svc.loadIndex()
    expect(index.entries.map((e) => e.name)).toEqual(['金证做市商系统', '顶点柜台系统'])
  })

  it('校验失败：拒绝导入，结构化 issues 原样带回，注册表与副本都不落', async () => {
    const badDir = path.join(exportDir, '坏包')
    await mkdir(badDir, { recursive: true })
    await writeFile(
      path.join(badDir, 'package.yaml'),
      'name: 坏包\ngroup: 业务支持组\nversion: 不是版本\nhosts:\n  - { ip: 999.1.1.1, role: 主力 }\n',
      'utf8'
    )
    const svc = new InspectionPackService({ packagesRoot })
    const err = await svc.importPackage(badDir).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    const packErr = err as InspectionPackError
    expect(packErr.code).toBe('manifest-invalid')
    expect(packErr.issues?.map((i) => i.code)).toEqual(
      expect.arrayContaining(['invalid-version-format', 'invalid-ip', 'invalid-role'])
    )
    expect(await svc.listRegistrations()).toEqual([])
    expect(await exists(path.join(packagesRoot, '坏包'))).toBe(false)
  })

  it('源目录没有 package.yaml → manifest-not-found', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    const err = await svc.importPackage(exportDir).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('manifest-not-found')
  })

  it('同名重复导入 → package-already-registered，不覆盖副本', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    await svc.importPackage(sourceA)
    const err = await svc.importPackage(sourceA).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('package-already-registered')
    expect(await svc.listRegistrations()).toHaveLength(1)
  })
})

describe('setRegistrationEnabled / unregister · 启停与注销', () => {
  it('停用：discover 不再命中、索引不含该包，但注册与副本保留；重新启用恢复', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    await svc.importPackage(sourceA)
    await svc.importPackage(sourceB)

    const reg = await svc.setRegistrationEnabled('金证做市商系统', false)
    expect(reg.enabled).toBe(false)
    expect(await svc.listRegistrations()).toHaveLength(2)
    expect(await exists(path.join(packagesRoot, '金证做市商系统', 'package.yaml'))).toBe(true)

    const { index } = await svc.loadIndex()
    expect(index.entries.map((e) => e.name)).toEqual(['顶点柜台系统'])
    const { result } = await svc.discover({ ips: ['10.2.10.180'] })
    expect(result.kind).toBe('none')

    await svc.setRegistrationEnabled('金证做市商系统', true)
    const again = await svc.discover({ ips: ['10.2.10.180'] })
    expect(again.result.kind).toBe('matched')
  })

  it('注销：删注册记录与注册副本，源目录不动，索引同步移除', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    await svc.importPackage(sourceA)
    await svc.unregister('金证做市商系统')
    expect(await svc.listRegistrations()).toEqual([])
    expect(await exists(path.join(packagesRoot, '金证做市商系统'))).toBe(false)
    // 源不动
    expect(await exists(path.join(sourceA, 'package.yaml'))).toBe(true)
    // 索引为空但文件存在，loadIndex 不抛错
    const { index } = await svc.loadIndex()
    expect(index.entries).toEqual([])
  })

  it('未注册的包启停/注销 → package-not-registered', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    const e1 = await svc.setRegistrationEnabled('没导入的包', false).catch((e: unknown) => e)
    expect((e1 as InspectionPackError).code).toBe('package-not-registered')
    const e2 = await svc.unregister('没导入的包').catch((e: unknown) => e)
    expect((e2 as InspectionPackError).code).toBe('package-not-registered')
  })
})

describe('exportPackage · 导出与往返一致', () => {
  it('目录导出 → 再导入：清单等值、关键文件内容一致', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    await svc.importPackage(sourceA)
    const before = await svc.loadPackage('金证做市商系统')

    const out = await svc.exportPackage('金证做市商系统', exportDir)
    expect(out.format).toBe('directory')
    expect(out.targetPath).toBe(path.join(exportDir, '金证做市商系统'))

    const root2 = await mkdtemp(path.join(tmpdir(), 'insp-reg-root2-'))
    try {
      const svc2 = new InspectionPackService({ packagesRoot: root2 })
      const reg2 = await svc2.importPackage(out.targetPath)
      expect(reg2.registeredVersion).toBe('v20261213.02')
      const after = await svc2.loadPackage('金证做市商系统')
      expect(after).toEqual(before)
      // 关键文件逐字一致
      for (const rel of ['package.yaml', '01-巡检项.md', path.join('scripts', 'collect.py')]) {
        const a = await readFile(path.join(sourceA, rel), 'utf8')
        const b = await readFile(path.join(root2, '金证做市商系统', rel), 'utf8')
        expect(b).toBe(a)
      }
    } finally {
      await rm(root2, { recursive: true, force: true })
    }
  })

  it('zip 导出：zip 内含以系统名打头的整包文件，可解开再导入', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    await svc.importPackage(sourceA)
    const out = await svc.exportPackage('金证做市商系统', exportDir, { format: 'zip' })
    expect(out.format).toBe('zip')
    expect(await exists(out.targetPath)).toBe(true)

    const unzipDir = path.join(exportDir, 'unzipped')
    new AdmZip(out.targetPath).extractAllTo(unzipDir, true)
    const root2 = await mkdtemp(path.join(tmpdir(), 'insp-reg-root3-'))
    try {
      const svc2 = new InspectionPackService({ packagesRoot: root2 })
      await svc2.importPackage(path.join(unzipDir, '金证做市商系统'))
      const manifest = await svc2.loadPackage('金证做市商系统')
      expect(manifest.version).toBe('v20261213.02')
      expect(manifest.hosts[0].hostname).toBe('zss-db-main')
    } finally {
      await rm(root2, { recursive: true, force: true })
    }
  })

  it('导出未注册的包 → package-not-registered', async () => {
    const svc = new InspectionPackService({ packagesRoot })
    const err = await svc.exportPackage('没导入的包', exportDir).catch((e: unknown) => e)
    expect((err as InspectionPackError).code).toBe('package-not-registered')
  })
})
