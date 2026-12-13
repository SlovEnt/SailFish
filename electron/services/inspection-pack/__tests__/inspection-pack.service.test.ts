/**
 * 巡检包服务层测试：临时目录里摆真实 index.yaml / package.yaml 文件，
 * 验发现、装载（含校验失败结构化抛错）与版本同步三态（含源不可达「未能确认最新」）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { InspectionPackError, InspectionPackService } from '../inspection-pack.service'

const INDEX = (ksmmVersion: string) => `
packages:
  - name: 金证做市商系统
    aliases: [做市商, KSMM]
    group: 业务支持组
    version: ${ksmmVersion}
    hosts:
      - { ip: 10.2.10.180, hostname: zss-db-main, role: 主 }
    path: 金证做市商系统/
`

const MANIFEST = (version: string) => `
name: 金证做市商系统
aliases: [做市商, KSMM]
group: 业务支持组
version: ${version}
hosts:
  - { ip: 10.2.10.180, hostname: zss-db-main, role: 主, os: linux }
`

let localRoot: string
let sourceRoot: string

async function writePack(root: string, indexVersion: string, manifestVersion: string) {
  await mkdir(path.join(root, '金证做市商系统'), { recursive: true })
  await writeFile(path.join(root, 'index.yaml'), INDEX(indexVersion), 'utf8')
  await writeFile(path.join(root, '金证做市商系统', 'package.yaml'), MANIFEST(manifestVersion), 'utf8')
}

beforeEach(async () => {
  localRoot = await mkdtemp(path.join(tmpdir(), 'insp-pack-local-'))
  sourceRoot = await mkdtemp(path.join(tmpdir(), 'insp-pack-source-'))
})

afterEach(async () => {
  await rm(localRoot, { recursive: true, force: true })
  await rm(sourceRoot, { recursive: true, force: true })
})

describe('InspectionPackService · 发现与装载', () => {
  it('按 IP 在真实索引文件上发现包', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    const svc = new InspectionPackService({ packagesRoot: localRoot })
    const { result, indexIssues } = await svc.discover({ ips: ['10.2.10.180'] })
    expect(indexIssues).toEqual([])
    expect(result.kind).toBe('matched')
    if (result.kind === 'matched') expect(result.entry.name).toBe('金证做市商系统')
  })

  it('装载清单成功并带回包路径', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    const svc = new InspectionPackService({ packagesRoot: localRoot })
    const manifest = await svc.loadPackage('金证做市商系统')
    expect(manifest.version).toBe('v20261213.02')
    expect(manifest.path).toBe('金证做市商系统/')
    expect(manifest.hosts[0].role).toBe('主')
  })

  it('清单校验失败 → 抛结构化错误且 issues 全量挂在错误上', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    await writeFile(
      path.join(localRoot, '金证做市商系统', 'package.yaml'),
      'name: 金证做市商系统\ngroup: 业务支持组\nversion: 不是版本\nhosts:\n  - { ip: 999.1.1.1, role: 主力 }\n',
      'utf8'
    )
    const svc = new InspectionPackService({ packagesRoot: localRoot })
    const err = await svc.loadPackage('金证做市商系统').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    const packErr = err as InspectionPackError
    expect(packErr.code).toBe('manifest-invalid')
    expect(packErr.issues?.map((i) => i.code)).toEqual(
      expect.arrayContaining(['invalid-version-format', 'invalid-ip', 'invalid-role'])
    )
  })

  it('索引里没有的包 → package-not-found', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    const svc = new InspectionPackService({ packagesRoot: localRoot })
    const err = await svc.loadPackage('不存在的系统').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('package-not-found')
  })

  it('索引文件缺失 → index-not-found，不静默返回空', async () => {
    const svc = new InspectionPackService({ packagesRoot: localRoot })
    const err = await svc.loadIndex().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InspectionPackError)
    expect((err as InspectionPackError).code).toBe('index-not-found')
  })
})

describe('InspectionPackService · 版本同步校验', () => {
  it('本地与源一致 → up-to-date 且 confirmedLatest', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    await writeFile(path.join(sourceRoot, 'index.yaml'), INDEX('v20261213.02'), 'utf8')
    const svc = new InspectionPackService({ packagesRoot: localRoot, sourceRoot })
    const r = await svc.checkVersionSync('金证做市商系统')
    expect(r.status).toBe('up-to-date')
    expect(r.confirmedLatest).toBe(true)
    expect(r.unconfirmedLatest).toBe(false)
    expect(r.localVersion).toBe('v20261213.02')
    expect(r.sourceVersion).toBe('v20261213.02')
  })

  it('源比本地新 → behind', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    await writeFile(path.join(sourceRoot, 'index.yaml'), INDEX('v20261214.01'), 'utf8')
    const svc = new InspectionPackService({ packagesRoot: localRoot, sourceRoot })
    const r = await svc.checkVersionSync('金证做市商系统')
    expect(r.status).toBe('behind')
    expect(r.confirmedLatest).toBe(false)
    expect(r.unconfirmedLatest).toBe(false)
    expect(r.sourceVersion).toBe('v20261214.01')
  })

  it('本地比源还新 → ahead（异常态显形，不冒充最新）', async () => {
    await writePack(localRoot, 'v20261215.01', 'v20261215.01')
    await writeFile(path.join(sourceRoot, 'index.yaml'), INDEX('v20261214.01'), 'utf8')
    const svc = new InspectionPackService({ packagesRoot: localRoot, sourceRoot })
    const r = await svc.checkVersionSync('金证做市商系统')
    expect(r.status).toBe('ahead')
    expect(r.confirmedLatest).toBe(false)
  })

  it('源目录不存在 → source-unreachable 且标记「未能确认最新」', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    const svc = new InspectionPackService({
      packagesRoot: localRoot,
      sourceRoot: path.join(sourceRoot, '不存在的源目录')
    })
    const r = await svc.checkVersionSync('金证做市商系统')
    expect(r.status).toBe('source-unreachable')
    expect(r.unconfirmedLatest).toBe(true)
    expect(r.confirmedLatest).toBe(false)
    expect(r.localVersion).toBe('v20261213.02')
    expect(r.sourceVersion).toBeNull()
  })

  it('未配置源路径 → 同样 source-unreachable + 未能确认最新', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    const svc = new InspectionPackService({ packagesRoot: localRoot })
    const r = await svc.checkVersionSync('金证做市商系统')
    expect(r.status).toBe('source-unreachable')
    expect(r.unconfirmedLatest).toBe(true)
  })

  it('本地索引里没有这个包 → local-missing', async () => {
    await writePack(localRoot, 'v20261213.02', 'v20261213.02')
    const svc = new InspectionPackService({ packagesRoot: localRoot, sourceRoot })
    const r = await svc.checkVersionSync('没建包的系统')
    expect(r.status).toBe('local-missing')
    expect(r.localVersion).toBeNull()
  })
})
