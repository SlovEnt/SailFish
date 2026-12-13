/**
 * 索引生成器测试：多包汇总、四类键齐全、序列化与解析严格对齐（往返一致）。
 */
import { describe, it, expect } from 'vitest'
import {
  buildPackageIndex,
  discoverInIndex,
  parsePackageIndex,
  serializePackageIndex,
  type PackageManifest
} from '../inspection-pack'

const KSMM: PackageManifest = {
  name: '金证做市商系统',
  aliases: ['做市商', 'KSMM'],
  group: '业务支持组',
  version: 'v20261213.02',
  hosts: [
    { ip: '10.2.10.180', hostname: 'zss-db-main', role: '主', os: 'linux' },
    { ip: '10.2.10.181', hostname: 'zss-db-back', role: '备' }
  ],
  ipRanges: ['10.2.10.176/28'],
  path: '金证做市商系统/'
}

const APEX: PackageManifest = {
  name: '顶点柜台系统',
  aliases: ['顶点', 'APEX'],
  group: '业务支持组',
  version: 'v20261210.01',
  hosts: [{ ip: '10.8.20.11', hostname: 'apex-main', role: '单机' }],
  ipRanges: [],
  path: '顶点柜台系统/'
}

describe('buildPackageIndex · 索引生成器', () => {
  it('多包汇总：每包一条，字段与清单一致', () => {
    const index = buildPackageIndex([KSMM, APEX])
    expect(index.entries).toHaveLength(2)
    expect(index.entries.map((e) => e.name)).toEqual(['金证做市商系统', '顶点柜台系统'])
    expect(index.entries[0].version).toBe('v20261213.02')
    expect(index.entries[1].path).toBe('顶点柜台系统/')
  })

  it('四类键齐全：系统名/别名/IP（含网段）/主机名都在生成条目里', () => {
    const [entry] = buildPackageIndex([KSMM]).entries
    expect(entry.name).toBe('金证做市商系统')
    expect(entry.aliases).toEqual(['做市商', 'KSMM'])
    expect(entry.hosts.map((h) => h.ip)).toEqual(['10.2.10.180', '10.2.10.181'])
    expect(entry.hosts.map((h) => h.hostname)).toEqual(['zss-db-main', 'zss-db-back'])
    expect(entry.ipRanges).toEqual(['10.2.10.176/28'])
  })

  it('没有 path 的清单不入索引（索引条目必须能定位包目录）', () => {
    const noPath: PackageManifest = { ...APEX, path: undefined }
    expect(buildPackageIndex([noPath]).entries).toHaveLength(0)
  })

  it('生成索引可被 discover 四类键命中', () => {
    const index = buildPackageIndex([KSMM, APEX])
    expect(discoverInIndex(index, { name: 'KSMM' }).kind).toBe('matched')
    expect(discoverInIndex(index, { ips: ['10.8.20.11'] }).kind).toBe('matched')
    expect(discoverInIndex(index, { hostnames: ['apex-main'] }).kind).toBe('matched')
    // 网段命中：10.2.10.190 落在 10.2.10.176/28 内且未逐台登记
    const byRange = discoverInIndex(index, { ips: ['10.2.10.190'] })
    expect(byRange.kind).toBe('matched')
    if (byRange.kind === 'matched') expect(byRange.matchedBy[0].type).toBe('ip_range')
  })
})

describe('serializePackageIndex · 与解析器往返一致', () => {
  it('序列化 → parsePackageIndex 解析回等值条目且零问题', () => {
    const index = buildPackageIndex([KSMM, APEX])
    const text = serializePackageIndex(index)
    const { entries, issues } = parsePackageIndex(text)
    expect(issues).toEqual([])
    expect(entries).toEqual(index.entries)
  })

  it('空索引也能往返（无包时生成只有 packages: [] 的文件）', () => {
    const { entries, issues } = parsePackageIndex(serializePackageIndex({ entries: [] }))
    expect(issues).toEqual([])
    expect(entries).toEqual([])
  })
})
