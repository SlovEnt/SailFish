/**
 * 巡检包地基（纯逻辑层）：包清单解析校验、全局索引解析、四类键自动发现、包版本比较。
 *
 * 一键巡检的组织单元是「系统巡检包」：一个系统一个以系统命名的目录，包清单
 * package.yaml 是其机器可读清单（系统名/别名/维护组/包版本/主机清单），根目录
 * index.yaml 汇总各包供自动发现。设计依据：
 * 《一键巡检功能最优设计_v20261213_01.md》第三节（目录即包）、第四节（自动发现）、
 * 第十二节（版本机制：包内自增 vYYYYMMDD.NN 为主键，SVN 修订号只作溯源）。
 *
 * 本模块只做纯函数：文本进、结构化结果出，不碰文件系统（IO 在 service 层）。
 * 校验纪律：一切不合规都收进 issues 数组结构化返回，绝不静默吞、绝不编造默认值。
 */
import { dump as yamlDump, load as yamlLoad } from 'js-yaml'

/** 结构化校验问题：path 定位到字段（如 hosts[2].ip），code 供程序分支，message 给人看。 */
export interface ValidationIssue {
  path: string
  code: string
  message: string
}

/** 节点角色受控词表（设计 2.3）：判定先看角色再看数值，包外取值不许入包。 */
export const PACKAGE_HOST_ROLES = ['主', '备', '冷备', '双活', '单机'] as const
export type PackageHostRole = (typeof PACKAGE_HOST_ROLES)[number]

export interface PackageHost {
  ip: string
  hostname?: string
  role: PackageHostRole
  os?: string
}

/**
 * 包内本地采集器登记（路线 B）：整轮在本机跑一次的流水线脚本（如
 * collect_ksmm.py），不是逐台下发。collectors 是它的登记面：
 * 入口/配套脚本按 scripts 清单同口径登记哈希 +正文全文扫描；
 * commands 是采集器整轮将下发到各主机的命令串全集，运行前整批预告
 * 守卫逐条过检，任一条不过整批不跑。条目在 items.yaml 以 collector
 * 字段引用本表的键。
 */
export interface PackageCollectorDef {
  /** 入口脚本名（包内 scripts/ 下，须在 scripts 清单登记）。 */
  script: string
  /** 配套脚本名（判定器等）：与入口同批登记 +全文扫描，runner 只拉起入口。 */
  extraScripts?: string[]
  /** 整轮下发到各主机的命令串全集（预告守卫用，逐条过只读判定）。 */
  commands: string[]
}

/** package.yaml 解析后的清单。parts 为五部分各自版本（可选，存在时逐项校验格式）。 */
export interface PackageManifest {
  name: string
  aliases: string[]
  group: string
  version: string
  hosts: PackageHost[]
  ipRanges: string[]
  /** 五部分版本（档案/巡检项/脚本/判定规则/执行规程），键名不约束、值须为版本格式。 */
  parts?: Record<string, string>
  /**
   * 包内脚本登记表（scripts 清单）：脚本名 → sha256 登记值（设计 5.2/5.4）。
   * 守卫按此校验脚本哈希：未登记/哈希不符一律 block；
   * 字段缺失 = 脚本待收编，守卫无从核验、同样 block（script-registry-absent），不凭条目引用放行。
   */
  scripts?: Record<string, string>
  /** 本地采集器登记表（collectors 清单）：采集器名 → 定义（路线 B）。字段缺失 = 本包无采集器。 */
  collectors?: Record<string, PackageCollectorDef>
  /** 本版入库的 SVN 修订号，只作溯源、不参与版本比较。 */
  svnRevision?: number
  /** 清单所在目录相对包根的路径（索引条目才有；package.yaml 本身不写）。 */
  path?: string
}

/** index.yaml 的一条 = 一个包的发现索引（由各包 package.yaml 汇总生成，人不手改）。 */
export interface PackageIndexEntry {
  name: string
  aliases: string[]
  group: string
  version: string
  hosts: PackageHost[]
  ipRanges: string[]
  path: string
}

export interface PackageIndex {
  entries: PackageIndexEntry[]
}

/** 包版本格式：vYYYYMMDD.NN（设计 12.2，与现行文件命名口径一致）。 */
export const PACKAGE_VERSION_RE = /^v(\d{8})\.(\d{2})$/

export function isValidPackageVersion(version: unknown): version is string {
  return typeof version === 'string' && PACKAGE_VERSION_RE.test(version)
}

/** 解析版本为可比较的数值对；格式不合返回 null（不抛错，交调用方按结构化问题处理）。 */
export function parsePackageVersion(version: string): { date: number; seq: number } | null {
  const m = PACKAGE_VERSION_RE.exec(version)
  if (!m) return null
  return { date: Number(m[1]), seq: Number(m[2]) }
}

/** 比较两个包版本：a<b 返回 -1、相等 0、a>b 返回 1；任一格式不合返回 null。 */
export function comparePackageVersions(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parsePackageVersion(a)
  const pb = parsePackageVersion(b)
  if (!pa || !pb) return null
  if (pa.date !== pb.date) return pa.date < pb.date ? -1 : 1
  if (pa.seq !== pb.seq) return pa.seq < pb.seq ? -1 : 1
  return 0
}

/**
 * 递增包版本（包内容每次确认变更后升版用，设计 12.2）：
 * 同一天内序号 +1（v20261213.02 → v20261213.03），跨天归到新日期的 .01。
 * 入参版本格式不合、或目标日期早于现版本日期 → 返回 null（不许倒退升版）。
 * today 由调用方以 YYYYMMDD 数值传入（如 20261214），便于测试与统一时钟口径。
 */
export function nextPackageVersion(current: string, today: number): string | null {
  const parsed = parsePackageVersion(current)
  if (!parsed) return null
  if (today < parsed.date) return null
  if (today === parsed.date) {
    if (parsed.seq >= 99) return null
    return `v${today}.${String(parsed.seq + 1).padStart(2, '0')}`
  }
  return `v${today}.01`
}

/**
 * 把清单序列化回 package.yaml 文本（导出/回存源的序列化口子）：
 * 导出物与源同格式、可被 parsePackageManifest 原样再导入（往返一致在本模块单测钉死）。
 * 字段顺序固定为人阅读友好的顺序；svnRevision/path 是登记侧信息，不写回清单文件
 * （path 本就不属于清单；svnRevision 在导出时由导出方按入库修订另行记录）。
 */
export function serializePackageManifest(manifest: PackageManifest): string {
  const doc: Record<string, unknown> = {
    name: manifest.name,
    aliases: manifest.aliases,
    group: manifest.group,
    version: manifest.version,
    hosts: manifest.hosts.map((h) => {
      const host: Record<string, unknown> = { ip: h.ip }
      if (h.hostname) host.hostname = h.hostname
      host.role = h.role
      if (h.os) host.os = h.os
      return host
    })
  }
  if (manifest.ipRanges.length > 0) doc.ip_ranges = manifest.ipRanges
  if (manifest.parts && Object.keys(manifest.parts).length > 0) doc.parts = manifest.parts
  if (manifest.scripts && Object.keys(manifest.scripts).length > 0) doc.scripts = manifest.scripts
  if (manifest.collectors && Object.keys(manifest.collectors).length > 0) {
    const cols: Record<string, unknown> = {}
    for (const [k, def] of Object.entries(manifest.collectors)) {
      const entry: Record<string, unknown> = { script: def.script }
      if (def.extraScripts && def.extraScripts.length > 0) entry.extraScripts = def.extraScripts
      entry.commands = def.commands
      cols[k] = entry
    }
    doc.collectors = cols
  }
  return yamlDump(doc)
}

/**
 * 应用内注册记录（后续片落地，本片先定结构）：导入是一次性拷贝进应用注册目录，
 * 注册记录保存来源出处与同步状态——index.yaml 是由注册记录+各包清单再生成的
 * 发现投影（可重建），出处与同步状态只存这里，投影重建不丢。
 */
export interface PackageRegistration {
  name: string
  /** 注册目录内相对路径（与索引条目 path 同值）。 */
  path: string
  source: {
    kind: 'svn' | 'folder'
    /** SVN 工作副本路径或来源文件夹路径（导出回存也以此为默认目标）。 */
    location: string
  }
  importedAt: number
  /** 启用状态：停用的包注册保留，但不入索引、不参与发现与系统列表。 */
  enabled: boolean
  /** 导入时登记的包版本；之后每次确认变更/同步后更新。 */
  registeredVersion: string
  /** 最近一次执行前同步校验的结论（供系统列表呈现版本状态）。 */
  lastSync?: { status: string; sourceVersion: string | null; checkedAt: number }
}

/** 包变更记录一条（与包内 changelog.md 对应，设计 12.1/12.2）：一次确认变更一条。 */
export interface PackageChangelogEntry {
  version: string
  date: string
  summary: string
  confirmedBy: string
  /** 变更来源（建议来源枚举；手工直接改包留痕时可缺省）。 */
  source?: PackageChangeProposal['source']
  /** 触发本条变更的建议 id（经确认流落地的变更才有）。 */
  proposalId?: string
}

/**
 * 变更建议的目标（确认流呈现与改包落盘的共同口径）：
 * - item-rule：某巡检项的判定规则/基线（误报修订、漂移记录的主落点）；
 * - item：巡检项本身的增/删/改；
 * - baseline：包级基线/档案（如主机登记）；
 * - script：包内脚本登记（固化入包）。
 */
export type ProposalTarget =
  | { kind: 'item-rule'; itemId: string; rulesRef?: string }
  | { kind: 'item'; itemId?: string }
  | { kind: 'baseline'; subject: string }
  | { kind: 'script'; scriptName: string }

/** 巡检项可改字段（手动建议「改项」与漂移调整共用；值形态与 items.yaml 条目对齐）。 */
export interface ProposalItemPatch {
  name?: string
  tier?: string
  slots?: string[]
  execMode?: string
  scriptRef?: string
  rulesRef?: string
  riskLevel?: string
  hosts?: string[]
  dependsOn?: string[]
  joinGroup?: string
}

/**
 * 建议被批准后对注册副本包文件的具体改动（改包落盘的唯一指令形态，服务层
 * 按 kind 分发到对应文件；任何一步失败整单回滚，建议保持 pending）：
 * - append-rule-note：向 02-判定规则.md 追加一段记录（误报修订/漂移调整的落点）；
 * - update-baseline：改写 01-巡检项.md 中某条的「基线与定级」文本；
 * - update-item / add-item / remove-item：改 items.yaml 对应条目；
 * - add-host：向 package.yaml 主机清单登记一台主机（角色由建议创建者明示，不代填）；
 * - register-script：脚本本体写入包内 scripts/ 并在 package.yaml 的 scripts 登记其 sha256。
 */
export type ProposalAction =
  | { kind: 'append-rule-note'; itemId?: string; note: string }
  | { kind: 'update-baseline'; itemId: string; baselineText: string }
  | { kind: 'update-item'; itemId: string; patch: ProposalItemPatch }
  | { kind: 'add-item'; item: Record<string, unknown> }
  | { kind: 'remove-item'; itemId: string }
  | { kind: 'add-host'; host: PackageHost }
  | { kind: 'register-script'; scriptName: string; scriptContent: string }

/**
 * 待确认的变更建议（变更建议片落地）：智能增删改的唯一入口——
 * 漂移检测、误报治理、/tmp 现编固化三条回流与手动创建都落成这种建议，
 * 用户在巡检功能里确认后才真正改包并递增版本，不许静默自改
 * （设计七/九/十/十二节的共同口径）。落盘形态：注册目录 proposals/<包名>.json。
 */
export interface PackageChangeProposal {
  id: string
  packageName: string
  source: 'drift' | 'false-alarm' | 'solidify' | 'manual'
  summary: string
  /** 建议所基于的包版本（确认时若包已升版，须提示口径可能已变）。 */
  baseVersion: string
  status: 'pending' | 'applied' | 'rejected'
  createdAt: number
  /** 建议目标（呈现用：来源/目标/摘要/基于版本四要素中的「目标」）。 */
  target?: ProposalTarget
  /** 批准后执行的改包动作；缺省 = 无文件动作的建议不许生成（生成侧校验）。 */
  action?: ProposalAction
  /** 结构化依据（原判定/漂移对照/审计出处等，随来源而定，进建议详情与 changelog 溯源）。 */
  detail?: Record<string, unknown>
  /** 去重键（漂移/固化生成侧用）：同包同键已有 pending 建议时不重复生成。 */
  dedupKey?: string
  /** 决定（批准/驳回）信息。 */
  decidedAt?: number
  decidedBy?: string
  rejectReason?: string
  /** 批准落地后的新包版本。 */
  appliedVersion?: string
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

export function isValidIpv4(ip: unknown): ip is string {
  if (typeof ip !== 'string') return false
  const m = IPV4_RE.exec(ip)
  if (!m) return false
  return m.slice(1).every((octet) => Number(octet) <= 255)
}

function ipv4ToInt(ip: string): number | null {
  if (!isValidIpv4(ip)) return null
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0)
}

/** CIDR 格式校验（如 10.2.10.180/28）；主机位可非零，按掩码归属判断即可。 */
export function isValidCidr(cidr: unknown): cidr is string {
  if (typeof cidr !== 'string') return false
  const parts = cidr.split('/')
  if (parts.length !== 2) return false
  if (!isValidIpv4(parts[0])) return false
  const bits = Number(parts[1])
  return Number.isInteger(bits) && bits >= 0 && bits <= 32
}

/** 判断 IP 是否落在 CIDR 网段内；任一入参不合格式返回 false。 */
export function ipInCidr(ip: string, cidr: string): boolean {
  const ipInt = ipv4ToInt(ip)
  if (ipInt === null || !isValidCidr(cidr)) return false
  const [base, bitsText] = cidr.split('/')
  const baseInt = ipv4ToInt(base)
  if (baseInt === null) return false
  const bits = Number(bitsText)
  if (bits === 0) return true
  const mask = (~0 << (32 - bits)) >>> 0
  return (ipInt & mask) === (baseInt & mask)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseYamlText(text: string, rootPath: string): { doc?: unknown; issue?: ValidationIssue } {
  try {
    return { doc: yamlLoad(text) }
  } catch (err) {
    return {
      issue: {
        path: rootPath,
        code: 'yaml-parse-error',
        message: `YAML 解析失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }
}

function readStringList(
  raw: Record<string, unknown>,
  field: string,
  basePath: string,
  issues: ValidationIssue[]
): string[] {
  const v = raw[field]
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) {
    issues.push({ path: `${basePath}.${field}`, code: 'invalid-type', message: `${field} 必须是字符串数组` })
    return []
  }
  const out: string[] = []
  v.forEach((item, i) => {
    if (typeof item === 'string' && item.trim()) out.push(item.trim())
    else
      issues.push({
        path: `${basePath}.${field}[${i}]`,
        code: 'invalid-type',
        message: `${field}[${i}] 必须是非空字符串`
      })
  })
  return out
}

function readHosts(raw: Record<string, unknown>, basePath: string, issues: ValidationIssue[]): PackageHost[] {
  const v = raw.hosts
  if (v === undefined || v === null) {
    issues.push({ path: `${basePath}.hosts`, code: 'missing-field', message: '缺少必填字段 hosts（主机清单）' })
    return []
  }
  if (!Array.isArray(v)) {
    issues.push({ path: `${basePath}.hosts`, code: 'invalid-type', message: 'hosts 必须是数组' })
    return []
  }
  if (v.length === 0) {
    issues.push({ path: `${basePath}.hosts`, code: 'empty-list', message: 'hosts 不能为空：一个包至少登记一台主机' })
    return []
  }
  const hosts: PackageHost[] = []
  v.forEach((item, i) => {
    const hp = `${basePath}.hosts[${i}]`
    if (!isRecord(item)) {
      issues.push({ path: hp, code: 'invalid-type', message: '主机条目必须是对象（ip/hostname/role/os）' })
      return
    }
    let ok = true
    if (!isValidIpv4(item.ip)) {
      issues.push({ path: `${hp}.ip`, code: 'invalid-ip', message: `主机 IP 缺失或格式不对：${String(item.ip)}` })
      ok = false
    }
    if (typeof item.role !== 'string' || !(PACKAGE_HOST_ROLES as readonly string[]).includes(item.role)) {
      issues.push({
        path: `${hp}.role`,
        code: 'invalid-role',
        message: `节点角色必须是 ${PACKAGE_HOST_ROLES.join('/')} 之一，实际：${String(item.role)}`
      })
      ok = false
    }
    if (item.hostname !== undefined && typeof item.hostname !== 'string') {
      issues.push({ path: `${hp}.hostname`, code: 'invalid-type', message: 'hostname 必须是字符串' })
      ok = false
    }
    if (item.os !== undefined && typeof item.os !== 'string') {
      issues.push({ path: `${hp}.os`, code: 'invalid-type', message: 'os 必须是字符串' })
      ok = false
    }
    if (ok) {
      const host: PackageHost = { ip: item.ip as string, role: item.role as PackageHostRole }
      if (typeof item.hostname === 'string' && item.hostname.trim()) host.hostname = item.hostname.trim()
      if (typeof item.os === 'string' && item.os.trim()) host.os = item.os.trim()
      hosts.push(host)
    }
  })
  return hosts
}

/** 校验一份已解析的清单对象（package.yaml 与 index 条目共用同一套字段口径）。 */
function validateManifestObject(
  raw: unknown,
  basePath: string,
  opts: { requirePath: boolean }
): { manifest?: PackageManifest; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  if (!isRecord(raw)) {
    return {
      issues: [{ path: basePath, code: 'invalid-type', message: '包清单必须是 YAML 对象' }]
    }
  }
  let name = ''
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    issues.push({ path: `${basePath}.name`, code: 'missing-field', message: '缺少必填字段 name（系统名）' })
  } else name = raw.name.trim()

  let group = ''
  if (typeof raw.group !== 'string' || !raw.group.trim()) {
    issues.push({ path: `${basePath}.group`, code: 'missing-field', message: '缺少必填字段 group（维护组）' })
  } else group = raw.group.trim()

  let version = ''
  if (raw.version === undefined || raw.version === null || raw.version === '') {
    issues.push({ path: `${basePath}.version`, code: 'missing-field', message: '缺少必填字段 version（包版本）' })
  } else if (!isValidPackageVersion(raw.version)) {
    issues.push({
      path: `${basePath}.version`,
      code: 'invalid-version-format',
      message: `包版本格式必须是 vYYYYMMDD.NN，实际：${String(raw.version)}`
    })
  } else version = raw.version

  const aliases = readStringList(raw, 'aliases', basePath, issues)
  const hosts = readHosts(raw, basePath, issues)

  const ipRanges = readStringList(raw, 'ip_ranges', basePath, issues).filter((cidr, i, arr) => {
    if (isValidCidr(cidr)) return true
    issues.push({
      path: `${basePath}.ip_ranges`,
      code: 'invalid-cidr',
      message: `网段格式必须是 IPv4/CIDR（如 10.2.10.180/28），实际：${arr[i]}`
    })
    return false
  })

  let parts: Record<string, string> | undefined
  if (raw.parts !== undefined && raw.parts !== null) {
    if (!isRecord(raw.parts)) {
      issues.push({ path: `${basePath}.parts`, code: 'invalid-type', message: 'parts（五部分版本）必须是对象' })
    } else {
      parts = {}
      for (const [k, v] of Object.entries(raw.parts)) {
        if (isValidPackageVersion(v)) parts[k] = v
        else
          issues.push({
            path: `${basePath}.parts.${k}`,
            code: 'invalid-version-format',
            message: `分部版本格式必须是 vYYYYMMDD.NN，实际：${String(v)}`
          })
      }
    }
  }

  let scripts: Record<string, string> | undefined
  if (raw.scripts !== undefined && raw.scripts !== null) {
    if (!isRecord(raw.scripts)) {
      issues.push({ path: `${basePath}.scripts`, code: 'invalid-type', message: 'scripts（脚本登记表）必须是对象（脚本名→sha256）' })
    } else {
      scripts = {}
      for (const [k, v] of Object.entries(raw.scripts)) {
        if (typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v)) scripts[k] = v.toLowerCase()
        else
          issues.push({
            path: `${basePath}.scripts.${k}`,
            code: 'invalid-script-hash',
            message: `脚本 ${k} 的登记哈希必须是 64 位十六进制 sha256，实际：${String(v)}`
          })
      }
    }
  }

  let collectors: Record<string, PackageCollectorDef> | undefined
  if (raw.collectors !== undefined && raw.collectors !== null) {
    if (!isRecord(raw.collectors)) {
      issues.push({ path: `${basePath}.collectors`, code: 'invalid-type', message: 'collectors（本地采集器登记表）必须是对象（采集器名→定义）' })
    } else {
      collectors = {}
      for (const [k, v] of Object.entries(raw.collectors)) {
        const cp = `${basePath}.collectors.${k}`
        if (!isRecord(v)) {
          issues.push({ path: cp, code: 'invalid-type', message: `采集器 ${k} 必须是对象（script/commands）` })
          continue
        }
        let ok = true
        let script = ''
        if (typeof v.script !== 'string' || !v.script.trim()) {
          issues.push({ path: `${cp}.script`, code: 'missing-field', message: `采集器 ${k} 缺少 script（入口脚本名）` })
          ok = false
        } else script = v.script.trim()
        const commands: string[] = []
        if (v.commands !== undefined && v.commands !== null) {
          if (!Array.isArray(v.commands)) {
            issues.push({ path: `${cp}.commands`, code: 'invalid-type', message: `采集器 ${k} 的 commands 必须是命令字符串数组` })
            ok = false
          } else {
            v.commands.forEach((c, i) => {
              if (typeof c === 'string' && c.trim()) commands.push(c.trim())
              else {
                issues.push({
                  path: `${cp}.commands[${i}]`,
                  code: 'invalid-type',
                  message: `采集器 ${k} 的 commands[${i}] 必须是非空字符串（下发到主机的命令串）`
                })
                ok = false
              }
            })
          }
        }
        let extraScripts: string[] | undefined
        if (v.extraScripts !== undefined && v.extraScripts !== null) {
          if (!Array.isArray(v.extraScripts)) {
            issues.push({ path: `${cp}.extraScripts`, code: 'invalid-type', message: `采集器 ${k} 的 extraScripts 必须是脚本名字符串数组` })
            ok = false
          } else {
            extraScripts = []
            v.extraScripts.forEach((s, i) => {
              if (typeof s === 'string' && s.trim()) extraScripts!.push(s.trim())
              else {
                issues.push({
                  path: `${cp}.extraScripts[${i}]`,
                  code: 'invalid-type',
                  message: `采集器 ${k} 的 extraScripts[${i}] 必须是非空字符串（配套脚本名）`
                })
                ok = false
              }
            })
          }
        }
        if (ok) {
          const def: PackageCollectorDef = { script, commands }
          if (extraScripts && extraScripts.length > 0) def.extraScripts = extraScripts
          collectors[k] = def
        }
      }
    }
  }

  let svnRevision: number | undefined
  if (raw.svnRevision !== undefined && raw.svnRevision !== null) {
    if (typeof raw.svnRevision === 'number' && Number.isInteger(raw.svnRevision) && raw.svnRevision >= 0)
      svnRevision = raw.svnRevision
    else
      issues.push({
        path: `${basePath}.svnRevision`,
        code: 'invalid-type',
        message: 'svnRevision（溯源用 SVN 修订号）必须是非负整数'
      })
  }

  let path: string | undefined
  if (opts.requirePath) {
    if (typeof raw.path !== 'string' || !raw.path.trim()) {
      issues.push({ path: `${basePath}.path`, code: 'missing-field', message: '索引条目缺少必填字段 path（包目录相对路径）' })
    } else path = raw.path.trim()
  }

  if (issues.length > 0) return { issues }
  const manifest: PackageManifest = { name, aliases, group, version, hosts, ipRanges }
  if (parts && Object.keys(parts).length > 0) manifest.parts = parts
  if (scripts && Object.keys(scripts).length > 0) manifest.scripts = scripts
  if (collectors && Object.keys(collectors).length > 0) manifest.collectors = collectors
  if (svnRevision !== undefined) manifest.svnRevision = svnRevision
  if (path !== undefined) manifest.path = path
  return { manifest, issues }
}

export type ManifestParseResult =
  | { ok: true; manifest: PackageManifest }
  | { ok: false; issues: ValidationIssue[] }

/** 解析并校验 package.yaml 文本。任何不合规 → ok:false + 全部结构化问题，不返回半成品清单。 */
export function parsePackageManifest(text: string): ManifestParseResult {
  const { doc, issue } = parseYamlText(text, 'package')
  if (issue) return { ok: false, issues: [issue] }
  const { manifest, issues } = validateManifestObject(doc, 'package', { requirePath: false })
  if (!manifest) return { ok: false, issues }
  return { ok: true, manifest }
}

/**
 * 索引生成器：由各包清单（须带 path）汇总出全局索引条目。
 * 这是 index.yaml 的唯一生成口——索引人不手改（设计 4.1），导入/启停/注销后
 * 由服务层调用本函数 + serializePackageIndex 重写索引文件。
 */
export function buildPackageIndex(manifests: PackageManifest[]): PackageIndex {
  const entries: PackageIndexEntry[] = []
  for (const m of manifests) {
    if (!m.path) continue
    entries.push({
      name: m.name,
      aliases: [...m.aliases],
      group: m.group,
      version: m.version,
      hosts: m.hosts.map((h) => ({ ...h })),
      ipRanges: [...m.ipRanges],
      path: m.path
    })
  }
  return { entries }
}

/**
 * 把索引序列化回 index.yaml 文本：与 parsePackageIndex 严格对齐（往返一致由单测钉死），
 * 字段顺序与设计 4.1 示例一致（name/aliases/group/version/hosts/ip_ranges/path），
 * 文件头注明自动生成、人不手改。
 */
export function serializePackageIndex(index: PackageIndex): string {
  const doc = {
    packages: index.entries.map((e) => {
      const entry: Record<string, unknown> = {
        name: e.name,
        aliases: e.aliases,
        group: e.group,
        version: e.version,
        hosts: e.hosts.map((h) => {
          const host: Record<string, unknown> = { ip: h.ip }
          if (h.hostname) host.hostname = h.hostname
          host.role = h.role
          if (h.os) host.os = h.os
          return host
        }),
        ip_ranges: e.ipRanges
      }
      entry.path = e.path
      return entry
    })
  }
  const header =
    '# 巡检包全局索引（自动发现用）——由各包 package.yaml 汇总生成，人不手改本文件。\n' +
    '# 匹配键四类：系统名 / 别名 / IP（逐台+可选网段） / 主机名。\n'
  return header + yamlDump(doc)
}

export interface IndexParseResult {
  /** 校验通过、可参与匹配的条目。 */
  entries: PackageIndexEntry[]
  /** 全部结构化问题（含被剔除条目的问题，path 带条目下标）。 */
  issues: ValidationIssue[]
}

/**
 * 解析 index.yaml。单条不合规只剔除该条并留问题记录，其余条目照常可用——
 * 一个包写错不能让全组发现机制瘫痪，但剔除必须显形（issues 里查得到）。
 */
export function parsePackageIndex(text: string): IndexParseResult {
  const { doc, issue } = parseYamlText(text, 'index')
  if (issue) return { entries: [], issues: [issue] }
  if (!isRecord(doc) || !Array.isArray(doc.packages)) {
    return {
      entries: [],
      issues: [{ path: 'index.packages', code: 'missing-field', message: 'index.yaml 必须含 packages 数组' }]
    }
  }
  const entries: PackageIndexEntry[] = []
  const issues: ValidationIssue[] = []
  doc.packages.forEach((rawEntry, i) => {
    const { manifest, issues: entryIssues } = validateManifestObject(rawEntry, `index.packages[${i}]`, {
      requirePath: true
    })
    issues.push(...entryIssues)
    if (manifest && manifest.path) {
      entries.push({
        name: manifest.name,
        aliases: manifest.aliases,
        group: manifest.group,
        version: manifest.version,
        hosts: manifest.hosts,
        ipRanges: manifest.ipRanges,
        path: manifest.path
      })
    }
  })
  return { entries, issues }
}

/** 发现查询：文本（会话/任务原文）+ 显式键（会话作用域/已开终端的主机 IP、主机名）。 */
export interface DiscoveryQuery {
  text?: string
  ips?: string[]
  hostnames?: string[]
  /** 显式系统名（用户点名或上层已解析出的名字）：与条目名/别名全等（不分大小写）才算命中。 */
  name?: string
}

export type DiscoveryMatchType = 'name' | 'alias' | 'ip' | 'hostname' | 'ip_range'

export interface DiscoveryMatch {
  type: DiscoveryMatchType
  /** 命中的键原值（IP/主机名/系统名/别名/网段）。 */
  value: string
}

export interface DiscoveryCandidate {
  entry: PackageIndexEntry
  matchedBy: DiscoveryMatch[]
}

/**
 * 发现结果三态：
 * - matched：唯一命中（多键命中同一个包也归此态，matchedBy 列全）；
 * - multiple：命中多个包，不猜，候选交上层让用户点选；
 * - none：无命中，上层提示「未找到对应巡检包」并给通用项/先建包两条路。
 */
export type DiscoveryResult =
  | { kind: 'matched'; entry: PackageIndexEntry; matchedBy: DiscoveryMatch[] }
  | { kind: 'multiple'; candidates: DiscoveryCandidate[] }
  | { kind: 'none' }

const IPV4_IN_TEXT_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g

function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * 在索引上执行自动发现（设计 4.2，程序匹配、不靠模型翻目录）。
 * 优先级：系统名/别名 → IP（逐台登记优先于网段）→ 主机名 → 文本中抽出的 IP。
 * 名字命中一个包、IP 却命中另一个包 = 冲突，按 multiple 交人选，绝不按优先级硬压。
 */
export function discoverInIndex(index: PackageIndex, query: DiscoveryQuery): DiscoveryResult {
  const byEntry = new Map<string, DiscoveryMatch[]>()
  const addMatch = (entry: PackageIndexEntry, match: DiscoveryMatch) => {
    const list = byEntry.get(entry.path) ?? []
    if (!list.some((m) => m.type === match.type && m.value === match.value)) list.push(match)
    byEntry.set(entry.path, list)
  }

  const text = query.text ?? ''

  // 1) 系统名/别名：显式 name 全等；文本里出现名/别名（子串）也算命中。
  for (const entry of index.entries) {
    if (query.name) {
      if (sameText(entry.name, query.name)) addMatch(entry, { type: 'name', value: entry.name })
      for (const alias of entry.aliases)
        if (sameText(alias, query.name)) addMatch(entry, { type: 'alias', value: alias })
    }
    if (text) {
      if (text.includes(entry.name)) addMatch(entry, { type: 'name', value: entry.name })
      for (const alias of entry.aliases)
        if (alias.length >= 2 && text.includes(alias)) addMatch(entry, { type: 'alias', value: alias })
    }
  }

  // 2) IP：显式 ips + 文本抽出的 IP；先逐台登记、未登记再看网段归属。
  const queryIps = new Set<string>()
  for (const ip of query.ips ?? []) if (isValidIpv4(ip)) queryIps.add(ip)
  if (text) for (const m of text.match(IPV4_IN_TEXT_RE) ?? []) if (isValidIpv4(m)) queryIps.add(m)
  for (const ip of queryIps) {
    let registered = false
    for (const entry of index.entries) {
      if (entry.hosts.some((h) => h.ip === ip)) {
        addMatch(entry, { type: 'ip', value: ip })
        registered = true
      }
    }
    if (!registered) {
      for (const entry of index.entries) {
        const range = entry.ipRanges.find((cidr) => ipInCidr(ip, cidr))
        if (range) addMatch(entry, { type: 'ip_range', value: range })
      }
    }
  }

  // 3) 主机名：显式 hostnames + 文本中出现已登记主机名。
  const queryHostnames = new Set<string>((query.hostnames ?? []).filter((h) => typeof h === 'string' && h.trim()))
  for (const entry of index.entries) {
    for (const host of entry.hosts) {
      if (!host.hostname) continue
      const hitExplicit = [...queryHostnames].some((h) => sameText(h, host.hostname as string))
      const hitText = text ? text.toLowerCase().includes(host.hostname.toLowerCase()) : false
      if (hitExplicit || hitText) addMatch(entry, { type: 'hostname', value: host.hostname })
    }
  }

  const candidates: DiscoveryCandidate[] = index.entries
    .filter((entry) => byEntry.has(entry.path))
    .map((entry) => ({ entry, matchedBy: byEntry.get(entry.path) as DiscoveryMatch[] }))

  if (candidates.length === 0) return { kind: 'none' }
  if (candidates.length === 1) return { kind: 'matched', entry: candidates[0].entry, matchedBy: candidates[0].matchedBy }
  return { kind: 'multiple', candidates }
}
