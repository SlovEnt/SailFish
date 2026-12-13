/**
 * 巡检包地基纯逻辑测试：package.yaml 校验、index.yaml 解析、四类键发现、版本比较。
 *
 * 契约要点（《一键巡检功能最优设计》三/四/十二节）：
 * - 校验失败必须结构化显形（issues 带 path/code），不许静默吞、不许编造默认值；
 * - 发现只靠程序匹配：系统名/别名、IP、主机名四类键，IP 未逐台登记时才看网段；
 * - 多命中不猜（交人选）、无命中明示；名字与 IP 指向不同包 = 冲突，按多命中处理；
 * - 版本主键是包内自增 vYYYYMMDD.NN，比较只认日期+序号。
 */
import { describe, it, expect } from 'vitest'
import {
  comparePackageVersions,
  discoverInIndex,
  ipInCidr,
  isValidPackageVersion,
  nextPackageVersion,
  parsePackageIndex,
  parsePackageManifest,
  serializePackageManifest,
  type PackageIndex
} from '../inspection-pack'

const KSMM_YAML = `
name: 金证做市商系统
aliases: [做市商, KSMM]
group: 业务支持组
version: v20261213.02
svnRevision: 1073
hosts:
  - { ip: 10.2.10.180, hostname: zss-db-main, role: 主, os: linux }
  - { ip: 10.2.10.182, hostname: zss-kcxp-1, role: 双活, os: linux }
ip_ranges: [10.2.10.176/28]
parts:
  archive: v20261213.01
  items: v20261213.02
`

const INDEX_YAML = `
packages:
  - name: 金证做市商系统
    aliases: [做市商, KSMM]
    group: 业务支持组
    version: v20261213.02
    hosts:
      - { ip: 10.2.10.180, hostname: zss-db-main, role: 主 }
      - { ip: 10.2.10.182, hostname: zss-kcxp-1, role: 双活 }
    ip_ranges: [10.2.10.176/28]
    path: 金证做市商系统/
  - name: 根网投资交易系统
    aliases: [根网]
    group: 业务支持组
    version: v20261210.01
    hosts:
      - { ip: 10.0.10.92, hostname: gw-app-01, role: 主 }
      - { ip: 10.0.10.93, hostname: gw-app-02, role: 备 }
    path: 根网投资交易系统/
`

function loadIndex(): PackageIndex {
  const { entries, issues } = parsePackageIndex(INDEX_YAML)
  expect(issues).toEqual([])
  return { entries }
}

describe('package.yaml 解析与校验', () => {
  it('完整清单解析通过，字段原样保留', () => {
    const r = parsePackageManifest(KSMM_YAML)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.manifest.name).toBe('金证做市商系统')
    expect(r.manifest.aliases).toEqual(['做市商', 'KSMM'])
    expect(r.manifest.version).toBe('v20261213.02')
    expect(r.manifest.svnRevision).toBe(1073)
    expect(r.manifest.hosts).toHaveLength(2)
    expect(r.manifest.hosts[0]).toEqual({ ip: '10.2.10.180', hostname: 'zss-db-main', role: '主', os: 'linux' })
    expect(r.manifest.ipRanges).toEqual(['10.2.10.176/28'])
    expect(r.manifest.parts).toEqual({ archive: 'v20261213.01', items: 'v20261213.02' })
  })

  it('缺系统名 → missing-field，定位到 package.name', () => {
    const r = parsePackageManifest('group: 业务支持组\nversion: v20261213.01\nhosts:\n  - { ip: 10.0.0.1, role: 主 }\n')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toContainEqual(expect.objectContaining({ path: 'package.name', code: 'missing-field' }))
  })

  it('版本格式不对 → invalid-version-format', () => {
    const r = parsePackageManifest(
      'name: 某系统\ngroup: 业务支持组\nversion: 1.2.3\nhosts:\n  - { ip: 10.0.0.1, role: 主 }\n'
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toContainEqual(expect.objectContaining({ path: 'package.version', code: 'invalid-version-format' }))
  })

  it('主机 IP 不合格式 → invalid-ip，定位到具体条目', () => {
    const r = parsePackageManifest(
      'name: 某系统\ngroup: 业务支持组\nversion: v20261213.01\nhosts:\n  - { ip: 10.0.0.999, role: 主 }\n'
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toContainEqual(expect.objectContaining({ path: 'package.hosts[0].ip', code: 'invalid-ip' }))
  })

  it('角色不在受控词表 → invalid-role', () => {
    const r = parsePackageManifest(
      'name: 某系统\ngroup: 业务支持组\nversion: v20261213.01\nhosts:\n  - { ip: 10.0.0.1, role: 主力 }\n'
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toContainEqual(expect.objectContaining({ path: 'package.hosts[0].role', code: 'invalid-role' }))
  })

  it('主机清单为空 → empty-list；缺失 → missing-field', () => {
    const empty = parsePackageManifest('name: 某系统\ngroup: 业务支持组\nversion: v20261213.01\nhosts: []\n')
    expect(empty.ok).toBe(false)
    if (!empty.ok)
      expect(empty.issues).toContainEqual(expect.objectContaining({ path: 'package.hosts', code: 'empty-list' }))
    const missing = parsePackageManifest('name: 某系统\ngroup: 业务支持组\nversion: v20261213.01\n')
    expect(missing.ok).toBe(false)
    if (!missing.ok)
      expect(missing.issues).toContainEqual(expect.objectContaining({ path: 'package.hosts', code: 'missing-field' }))
  })

  it('网段格式不对 → invalid-cidr', () => {
    const r = parsePackageManifest(
      'name: 某系统\ngroup: 业务支持组\nversion: v20261213.01\nhosts:\n  - { ip: 10.0.0.1, role: 主 }\nip_ranges: [10.0.0.0/33]\n'
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'invalid-cidr' }))
  })

  it('分部版本格式不对 → 定位到 parts.<键>', () => {
    const r = parsePackageManifest(
      'name: 某系统\ngroup: 业务支持组\nversion: v20261213.01\nhosts:\n  - { ip: 10.0.0.1, role: 主 }\nparts:\n  items: v20261213\n'
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toContainEqual(
      expect.objectContaining({ path: 'package.parts.items', code: 'invalid-version-format' })
    )
  })

  it('多处问题一次全量返回，不在第一处停下', () => {
    const r = parsePackageManifest('version: 9.9\nhosts:\n  - { ip: bad, role: 主力 }\n')
    expect(r.ok).toBe(false)
    if (r.ok) return
    const codes = r.issues.map((i) => i.code)
    expect(codes).toContain('missing-field') // name、group
    expect(codes).toContain('invalid-version-format')
    expect(codes).toContain('invalid-ip')
    expect(codes).toContain('invalid-role')
    expect(r.issues.length).toBeGreaterThanOrEqual(5)
  })

  it('YAML 语法错误 → yaml-parse-error，不抛异常', () => {
    const r = parsePackageManifest('name: [未闭合\n  - 乱')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].code).toBe('yaml-parse-error')
  })
})

describe('index.yaml 解析', () => {
  it('合法索引全量解析', () => {
    const { entries, issues } = parsePackageIndex(INDEX_YAML)
    expect(issues).toEqual([])
    expect(entries).toHaveLength(2)
    expect(entries[0].path).toBe('金证做市商系统/')
  })

  it('单条不合规只剔除该条并留记录，其余条目可用', () => {
    const bad = INDEX_YAML.replace('    path: 根网投资交易系统/\n', '')
    const { entries, issues } = parsePackageIndex(bad)
    expect(entries).toHaveLength(1)
    expect(entries[0].name).toBe('金证做市商系统')
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'index.packages[1].path', code: 'missing-field' })
    )
  })

  it('缺 packages 数组 → 整体问题显形', () => {
    const { entries, issues } = parsePackageIndex('foo: bar\n')
    expect(entries).toEqual([])
    expect(issues).toContainEqual(expect.objectContaining({ path: 'index.packages', code: 'missing-field' }))
  })
})

describe('自动发现（四类键）', () => {
  it('系统名命中（文本出现全名）', () => {
    const r = discoverInIndex(loadIndex(), { text: '巡检一下金证做市商系统' })
    expect(r.kind).toBe('matched')
    if (r.kind !== 'matched') return
    expect(r.entry.name).toBe('金证做市商系统')
    expect(r.matchedBy).toContainEqual({ type: 'name', value: '金证做市商系统' })
  })

  it('别名命中（中文别名与英文缩写各一）', () => {
    const zh = discoverInIndex(loadIndex(), { text: '做市商盘前巡检' })
    expect(zh.kind).toBe('matched')
    if (zh.kind === 'matched') expect(zh.matchedBy).toContainEqual({ type: 'alias', value: '做市商' })
    const en = discoverInIndex(loadIndex(), { name: 'ksmm' })
    expect(en.kind).toBe('matched')
    if (en.kind === 'matched') expect(en.matchedBy).toContainEqual({ type: 'alias', value: 'KSMM' })
  })

  it('IP 命中（显式传入与文本抽取各一）', () => {
    const explicit = discoverInIndex(loadIndex(), { ips: ['10.2.10.180'] })
    expect(explicit.kind).toBe('matched')
    if (explicit.kind === 'matched')
      expect(explicit.matchedBy).toContainEqual({ type: 'ip', value: '10.2.10.180' })
    const fromText = discoverInIndex(loadIndex(), { text: '看看 10.0.10.93 这台备机' })
    expect(fromText.kind).toBe('matched')
    if (fromText.kind === 'matched') expect(fromText.entry.name).toBe('根网投资交易系统')
  })

  it('主机名命中（不分大小写）', () => {
    const r = discoverInIndex(loadIndex(), { hostnames: ['GW-APP-01'] })
    expect(r.kind).toBe('matched')
    if (r.kind === 'matched') {
      expect(r.entry.name).toBe('根网投资交易系统')
      expect(r.matchedBy).toContainEqual({ type: 'hostname', value: 'gw-app-01' })
    }
    const fromText = discoverInIndex(loadIndex(), { text: 'zss-db-main 昨晚告警了' })
    expect(fromText.kind).toBe('matched')
    if (fromText.kind === 'matched') expect(fromText.entry.name).toBe('金证做市商系统')
  })

  it('未逐台登记的 IP 落网段 → ip_range 命中', () => {
    const r = discoverInIndex(loadIndex(), { ips: ['10.2.10.185'] })
    expect(r.kind).toBe('matched')
    if (r.kind !== 'matched') return
    expect(r.entry.name).toBe('金证做市商系统')
    expect(r.matchedBy).toContainEqual({ type: 'ip_range', value: '10.2.10.176/28' })
  })

  it('多 IP 同属一个包 → 唯一命中且依据列全', () => {
    const r = discoverInIndex(loadIndex(), { ips: ['10.2.10.180', '10.2.10.182'] })
    expect(r.kind).toBe('matched')
    if (r.kind !== 'matched') return
    expect(r.matchedBy.filter((m) => m.type === 'ip')).toHaveLength(2)
  })

  it('IP 跨两个包 → multiple，不猜', () => {
    const r = discoverInIndex(loadIndex(), { ips: ['10.2.10.180', '10.0.10.92'] })
    expect(r.kind).toBe('multiple')
    if (r.kind !== 'multiple') return
    expect(r.candidates.map((c) => c.entry.name).sort()).toEqual(['根网投资交易系统', '金证做市商系统'])
  })

  it('系统名与 IP 指向不同包 → 冲突按 multiple 交人选', () => {
    const r = discoverInIndex(loadIndex(), { text: '巡检金证做市商系统', ips: ['10.0.10.92'] })
    expect(r.kind).toBe('multiple')
    if (r.kind !== 'multiple') return
    expect(r.candidates).toHaveLength(2)
  })

  it('无任何命中 → none（含空查询）', () => {
    expect(discoverInIndex(loadIndex(), { text: '今天天气不错' }).kind).toBe('none')
    expect(discoverInIndex(loadIndex(), {}).kind).toBe('none')
    expect(discoverInIndex(loadIndex(), { ips: ['192.168.99.99'] }).kind).toBe('none')
  })
})

describe('包版本比较', () => {
  it('格式判定', () => {
    expect(isValidPackageVersion('v20261213.02')).toBe(true)
    expect(isValidPackageVersion('v20261213.2')).toBe(false)
    expect(isValidPackageVersion('v2026123.02')).toBe(false)
    expect(isValidPackageVersion('20261213.02')).toBe(false)
    expect(isValidPackageVersion(20261213)).toBe(false)
  })

  it('先比日期再比序号，序号按数值比（02 < 10）', () => {
    expect(comparePackageVersions('v20261213.02', 'v20261213.02')).toBe(0)
    expect(comparePackageVersions('v20261213.02', 'v20261213.10')).toBe(-1)
    expect(comparePackageVersions('v20261214.01', 'v20261213.99')).toBe(1)
    expect(comparePackageVersions('v20261213.01', 'bad')).toBeNull()
  })

  it('ipInCidr 基本归属', () => {
    expect(ipInCidr('10.2.10.185', '10.2.10.176/28')).toBe(true)
    expect(ipInCidr('10.2.10.200', '10.2.10.176/28')).toBe(false)
    expect(ipInCidr('10.2.10.185', 'bad')).toBe(false)
  })

  it('版本递增：同日序号 +1、跨天归 .01、不许倒退', () => {
    expect(nextPackageVersion('v20261213.02', 20261213)).toBe('v20261213.03')
    expect(nextPackageVersion('v20261213.09', 20261213)).toBe('v20261213.10')
    expect(nextPackageVersion('v20261213.02', 20261214)).toBe('v20261214.01')
    expect(nextPackageVersion('v20261213.02', 20261212)).toBeNull()
    expect(nextPackageVersion('bad', 20261213)).toBeNull()
  })
})

describe('清单序列化（导出口子）', () => {
  it('序列化后可原样再解析，往返一致（除登记侧 svnRevision 不写回）', () => {
    const first = parsePackageManifest(KSMM_YAML)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const text = serializePackageManifest(first.manifest)
    const second = parsePackageManifest(text)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    const { svnRevision: _dropped, ...expected } = first.manifest
    expect(second.manifest).toEqual(expected)
  })
})
