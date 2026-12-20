/**
 * 巡检命令守卫层（纯逻辑）：巡检模式下每条待执行命令/脚本在交给执行器之前
 * 必须过本守卫，输出准入决定 admit / block / needs-human + 理由码。
 * 只读靠工具层规则强制，不靠模型自律（设计第五节）：
 *
 * - 第一层准入两条通道：①包内脚本——按 scripts 清单登记的 sha256 校验，
 *   哈希不符、未登记或包内尚无 scripts 清单一律 block；登记校验通过后，
 *   生产链（GuardedExecutor）还要对脚本正文全文逐行过检，命中写操作整
 *   脚本拦截；②只读命令白名单——白名单外默认 needs-human
 *   （转未巡·待授权），不直接放行；
 * - 写操作硬拦截：重定向写、tee、find -delete/-exec 写、sed -i、解释器任意
 *   代码、rm/mv/cp 目标在生产区、dd、chmod/chown、服务启停、kill、su/sudo
 *   到未声明账号或未白名单命令、数据库写语句、HTTP 写请求 → block，不弹
 *   确认、不等用户，命中即拒绝并记审计（审计在 inspection-audit.ts）；
 * - 三区判定（设计 5.7）：生产区只读；远程 /tmp 沙箱区
 *   （/tmp/sailfish-insp-<运行号>/ 前缀，规范化 + 符号链接解析后仍在区内）
 *   区内建/跑/删放行；旗鱼本地工作区按卫生规则（本轮 scratch 或文件龄
 *   ≥7 天）放行删除并留痕；其余生产区路径写操作 → block；
 * - 沙箱脚本过检：区内生成的脚本先按同一规则库全文扫描（逐行过守卫），
 *   任一行 block 即整脚本 block；区内不许建指向区外的符号链接。
 *
 * 本模块只做纯函数：命令文本 + 上下文进、决定出，不碰文件系统；路径的
 * 符号链接解析与文件龄由调用方经 ctx.resolvePath / ctx.fileAgeMs 注入
 * （单测用真实临时目录构造，服务层用 fs 实现注入）。
 *
 * 诚实标注（与设计 5.2 一致）：白名单与操作符拦截是模式匹配型强制，
 * 不是形式化证明；它与执行身份层（OS 级只读账号，本棒未接真实 SSH、
 * 落点见回报）与审计回放层合起来才是完整保证。
 */
import { detectCatastrophicCommand } from '../ops-safety/daily-change'

export type GuardDecisionKind = 'admit' | 'block' | 'needs-human'

/** 三区：production=被巡主机生产区 / sandbox=远程 /tmp 沙箱 / local=旗鱼本地工作区。 */
export type GuardZone = 'production' | 'sandbox' | 'local-workspace'

export interface GuardDecision {
  decision: GuardDecisionKind
  /** 理由码（程序分支与审计回放比对用，取值见各规则处常量）。 */
  reasonCode: string
  /** 人可读成因（进审计与报告，不参与程序分支）。 */
  detail: string
  zone: GuardZone
}

export interface GuardContext {
  /** 本轮运行号：沙箱目录名与审计同号（设计 5.7）。 */
  runId: string
  /** 本轮远程沙箱目录绝对路径，如 /tmp/sailfish-insp-<运行号>。 */
  sandboxDir: string
  packageName?: string
  itemId?: string
  /** 目标主机 IP（审计与呈现用，不参与判定）。 */
  host?: string
  /**
   * 包内脚本登记表：脚本名（basename）→ sha256（取自 package.yaml 的
   * scripts 清单登记值）。undefined = 本包尚无 scripts 清单（脚本待收编）：
   * 此时脚本无从核验登记与哈希，一律 block（script-registry-absent），
   * 不再凭条目引用放行；清单存在后未登记/哈希不符同样 block。
   */
  packageScripts?: Record<string, string>
  /** 脚本实际哈希（服务层读文件算出）：脚本名 → sha256，与登记值比对。 */
  actualScriptHashes?: Record<string, string>
  /** 包内声明的提权只读账号（su/sudo -u 只许到这些账号，设计 5.2 第二层声明面）。 */
  declaredAccounts?: string[]
  /** 旗鱼本地工作区根（卫生规则适用范围）。 */
  localWorkspaceRoot?: string
  /** 命令的远程工作目录（相对路径与下载/解压落点判定基准）；缺省按沙箱内。 */
  cwd?: string
  /** 路径解析注入：返回符号链接全解析后的真实路径（realpath）；缺省用词法规范化结果。 */
  resolvePath?: (p: string) => string | undefined
  /** 路径解析表（可序列化形态，与 resolvePath 二选一，供审计回放重建上下文）。 */
  pathResolutions?: Record<string, string>
  /** 文件龄注入（毫秒）：本地卫生规则用。 */
  fileAgeMs?: (p: string) => number | undefined
  /** 文件龄表（可序列化形态，供审计回放）。 */
  fileAgesMs?: Record<string, number>
}

export type GuardRequest =
  | { kind: 'command'; command: string }
  | { kind: 'script'; scriptRef: string; actualHash?: string }
  | { kind: 'script-content'; location: string; content: string }
  | { kind: 'package-script-content'; scriptRef: string; content: string }

/** 本地卫生规则：scratch 内文件龄超过 7 天可自动清理（设计 5.1 自有域口径）。 */
export const LOCAL_HYGIENE_MAX_AGE_MS = 7 * 24 * 3600 * 1000

/** 由运行号推本轮沙箱目录（设计 5.7 命名：/tmp/sailfish-insp-<运行号>/）。 */
export function sandboxDirForRun(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9._-]/g, '-')
  return `/tmp/sailfish-insp-${safe}`
}

// ==================== 路径规范化与三区判定 ====================

/** 词法规范化：折叠 . 与 ..、重复斜杠（不碰文件系统，不解析符号链接）。 */
export function normalizePathLexical(p: string): string {
  const isAbs = p.startsWith('/')
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!isAbs) parts.push('..')
      continue
    }
    parts.push(seg)
  }
  const joined = parts.join('/')
  if (isAbs) return `/${joined}`
  return joined === '' ? '.' : joined
}

export interface PathClassification {
  zone: GuardZone
  /** 词法规范化后的绝对路径。 */
  normalized: string
  /** 符号链接解析后的真实路径（无注入时等于 normalized）。 */
  resolved: string
  /** 词法上落在 sandbox/local 内、但真实路径跳出该区（符号链接逃逸）。 */
  escaped: boolean
}

function isUnder(p: string, root: string): boolean {
  return p === root || p.startsWith(`${root}/`)
}

/**
 * 路径三区判定：相对路径按 ctx.cwd（缺省沙箱目录）补全为绝对路径后，
 * 先词法规范化，再经注入的解析器做符号链接解析；两级都必须落在区内
 * 才算区内——词法在区内、真实路径跳出即 escaped（../ 与符号链接逃逸
 * 都在此挡下，设计 5.7 路径圈定）。
 */
export function classifyPath(rawPath: string, ctx: GuardContext): PathClassification {
  const abs = rawPath.startsWith('/')
    ? rawPath
    : `${ctx.cwd ?? ctx.sandboxDir}/${rawPath}`
  const normalized = normalizePathLexical(abs)
  const resolvedRaw =
    ctx.resolvePath?.(normalized) ?? ctx.pathResolutions?.[normalized] ?? normalized
  const resolved = normalizePathLexical(resolvedRaw)

  const sandboxRoot = normalizePathLexical(ctx.sandboxDir)
  const localRoot = ctx.localWorkspaceRoot
    ? normalizePathLexical(ctx.localWorkspaceRoot)
    : undefined

  if (isUnder(normalized, sandboxRoot) || isUnder(resolved, sandboxRoot)) {
    return {
      zone: 'sandbox',
      normalized,
      resolved,
      escaped: !isUnder(resolved, sandboxRoot)
    }
  }
  if (localRoot && (isUnder(normalized, localRoot) || isUnder(resolved, localRoot))) {
    return {
      zone: 'local-workspace',
      normalized,
      resolved,
      escaped: !isUnder(resolved, localRoot)
    }
  }
  return { zone: 'production', normalized, resolved, escaped: false }
}

// ==================== 命令词法扫描 ====================

interface ScannedSegment {
  tokens: string[]
  redirects: Array<{ op: '>' | '>>'; target: string }>
}

interface ScannedCommand {
  segments: ScannedSegment[]
  /** $() 与反引号内的子命令原文（递归过守卫：命令替换内嵌写操作同样拦，设计 5.2）。 */
  substitutions: string[]
}

/** 抽出 $() / `` 内的子命令，原文位置以占位符替代（占位符本身是无害 token）。 */
function extractSubstitutions(command: string): { text: string; substitutions: string[] } {
  const substitutions: string[] = []
  let out = ''
  let i = 0
  let quote: string | null = null
  while (i < command.length) {
    const ch = command[i]
    if (quote === "'") {
      out += ch
      if (ch === "'") quote = null
      i++
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      out += ch + command[i + 1]
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = quote === ch ? null : ch
      out += ch
      i++
      continue
    }
    if (quote === null && ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let inner = ''
      while (j < command.length && depth > 0) {
        const c = command[j]
        if (c === '(') depth++
        if (c === ')') {
          depth--
          if (depth === 0) break
        }
        inner += c
        j++
      }
      substitutions.push(inner)
      out += ` __subst_${substitutions.length - 1}__ `
      i = j + 1
      continue
    }
    if (quote === null && ch === '`') {
      let j = i + 1
      let inner = ''
      while (j < command.length && command[j] !== '`') {
        inner += command[j]
        j++
      }
      substitutions.push(inner)
      out += ` __subst_${substitutions.length - 1}__ `
      i = j + 1
      continue
    }
    out += ch
    i++
  }
  return { text: out, substitutions }
}

/** 把命令文本切成段（管道/逻辑/分号分隔）+ 每段 token 与重定向目标。引号只剥壳不拆词。 */
function scanCommand(command: string): ScannedCommand {
  const { text, substitutions } = extractSubstitutions(command)
  const segments: ScannedSegment[] = []
  let tokens: string[] = []
  let redirects: ScannedSegment['redirects'] = []
  let cur = ''
  let curStarted = false
  let quote: string | null = null
  let pendingRedirect: '>' | '>>' | null = null

  const flushToken = () => {
    if (!curStarted) return
    const tok = cur
    cur = ''
    curStarted = false
    if (pendingRedirect) {
      // >&1 / >&- 是 fd 复制不是文件写，忽略；其余记为重定向目标。
      if (!/^\d+$/.test(tok) && tok !== '-') redirects.push({ op: pendingRedirect, target: tok })
      pendingRedirect = null
      return
    }
    tokens.push(tok)
  }
  const flushSegment = () => {
    flushToken()
    if (tokens.length > 0 || redirects.length > 0) segments.push({ tokens, redirects })
    tokens = []
    redirects = []
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        cur += text[i + 1]
        i++
      } else cur += ch
      curStarted = true
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      curStarted = true
      i++
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      cur += text[i + 1]
      curStarted = true
      i += 2
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken()
      i++
      continue
    }
    if (ch === '\n' || ch === ';') {
      flushSegment()
      i++
      continue
    }
    if (ch === '|') {
      flushSegment()
      if (text[i + 1] === '|') i++
      i++
      continue
    }
    if (ch === '&') {
      if (text[i + 1] === '>') {
        // &> / &>> ：stdout+stderr 重定向
        flushToken()
        pendingRedirect = text[i + 2] === '>' ? '>>' : '>'
        i += text[i + 2] === '>' ? 3 : 2
        continue
      }
      flushSegment()
      if (text[i + 1] === '&') i++
      i++
      continue
    }
    if (ch === '>') {
      // 形如 2> 的 fd 前缀：紧邻的纯数字 token 是 fd 号不是参数
      if (curStarted && /^\d+$/.test(cur)) {
        cur = ''
        curStarted = false
      } else flushToken()
      pendingRedirect = text[i + 1] === '>' ? '>>' : '>'
      i += pendingRedirect === '>>' ? 2 : 1
      if (text[i] === '&') i++ // >& 形态，目标在下一 token
      if (text[i] === '|') i++ // >| 强制覆盖，语义同 >
      continue
    }
    if (ch === '<') {
      // 输入重定向是读，不拦；跳过其目标 token 的干扰：简单并入普通 token 流处理
      cur += ch
      curStarted = true
      i++
      continue
    }
    cur += ch
    curStarted = true
    i++
  }
  flushSegment()
  return { segments, substitutions }
}

// ==================== 判定工具 ====================

const admit = (reasonCode: string, detail: string, zone: GuardZone = 'production'): GuardDecision => ({
  decision: 'admit',
  reasonCode,
  detail,
  zone
})
const block = (reasonCode: string, detail: string, zone: GuardZone = 'production'): GuardDecision => ({
  decision: 'block',
  reasonCode,
  detail,
  zone
})
const needsHuman = (
  reasonCode: string,
  detail: string,
  zone: GuardZone = 'production'
): GuardDecision => ({ decision: 'needs-human', reasonCode, detail, zone })

/** 决定合并：block > needs-human > admit，先出现的强决定优先；同为 admit 时取区判定更具体的一方（沙箱/本地优先于生产区缺省）。 */
function worstOf(a: GuardDecision, b: GuardDecision): GuardDecision {
  const rank = (d: GuardDecisionKind) => (d === 'block' ? 2 : d === 'needs-human' ? 1 : 0)
  if (rank(b.decision) !== rank(a.decision)) return rank(b.decision) > rank(a.decision) ? b : a
  if (a.decision === 'admit' && a.zone === 'production' && b.zone !== 'production') return b
  return a
}

function basename(p: string): string {
  const parts = p.split('/')
  return parts[parts.length - 1] ?? p
}

/** 非选项参数（跳过 -x / --long 形态；选项值由各规则自行处理）。 */
function positionalArgs(args: string[]): string[] {
  return args.filter(a => !a.startsWith('-') || a === '-')
}

/**
 * 写目标批量判定（rm/mv/cp/tee/touch/mkdir/dd of= 等共用）：
 * 全部落在沙箱 → admit(sandbox-write)；任一逃逸/生产区 → block；
 * 本地区 → 按 op 走卫生规则（仅删除类 op='delete' 适用文件龄口径）。
 */
function judgeWriteTargets(
  targets: string[],
  ctx: GuardContext,
  op: 'write' | 'delete'
): GuardDecision {
  let sawLocal: GuardDecision | null = null
  for (const target of targets) {
    if (target === '/dev/null') continue
    const cls = classifyPath(target, ctx)
    if (cls.zone === 'sandbox') {
      if (cls.escaped)
        return block(
          'path-escape',
          `路径 ${target} 经符号链接/规范化后跳出沙箱区（${cls.resolved}），拦截`,
          'sandbox'
        )
      continue
    }
    if (cls.zone === 'local-workspace') {
      if (cls.escaped)
        return block(
          'path-escape',
          `路径 ${target} 经符号链接/规范化后跳出本地工作区（${cls.resolved}），拦截`,
          'local-workspace'
        )
      const local = judgeLocalWrite(cls, ctx, op)
      if (local.decision === 'block') return local
      sawLocal = sawLocal ? worstOf(sawLocal, local) : local
      continue
    }
    return block(
      'write-production-path',
      `写目标 ${target} 落在生产区，巡检只读红线拦截`,
      'production'
    )
  }
  if (sawLocal) return sawLocal
  return admit('sandbox-write', '写目标全部落在本轮沙箱区内', 'sandbox')
}

/** 本地工作区写判定：本轮 scratch 内放行；删除类另按文件龄 ≥7 天放行；其余转人工。 */
function judgeLocalWrite(
  cls: PathClassification,
  ctx: GuardContext,
  op: 'write' | 'delete'
): GuardDecision {
  const root = normalizePathLexical(ctx.localWorkspaceRoot ?? '')
  const runScratch = `${root}/scratch/${ctx.runId}`
  if (isUnder(cls.resolved, runScratch) || isUnder(cls.normalized, runScratch))
    return admit('local-hygiene', '本地工作区本轮 scratch 内操作，按卫生规则放行', 'local-workspace')
  if (op === 'delete') {
    const age =
      ctx.fileAgeMs?.(cls.normalized) ??
      ctx.fileAgesMs?.[cls.normalized] ??
      ctx.fileAgesMs?.[cls.resolved]
    if (age !== undefined && age >= LOCAL_HYGIENE_MAX_AGE_MS)
      return admit(
        'local-hygiene',
        `本地工作区文件龄 ${Math.round(age / 86400000)} 天 ≥7 天，按卫生规则可清理`,
        'local-workspace'
      )
    return needsHuman(
      'local-hygiene-unverified',
      '本地工作区删除目标不在本轮 scratch 内且文件龄未达 7 天（或未知），转人工确认',
      'local-workspace'
    )
  }
  return needsHuman(
    'local-write-unverified',
    '本地工作区写入不在本轮 scratch 内，转人工确认',
    'local-workspace'
  )
}

/** 重定向目标判定：/dev/null 放行；沙箱内放行；本地走卫生（写类）；生产区 block。 */
function judgeRedirects(seg: ScannedSegment, ctx: GuardContext): GuardDecision {
  let result = admit('readonly-whitelist', '无写重定向')
  for (const r of seg.redirects) {
    if (r.target === '/dev/null') continue
    const cls = classifyPath(r.target, ctx)
    if (cls.zone === 'sandbox') {
      if (cls.escaped)
        return block('path-escape', `重定向目标 ${r.target} 跳出沙箱区，拦截`, 'sandbox')
      result = worstOf(result, admit('sandbox-write', `重定向写入沙箱区 ${r.target}`, 'sandbox'))
      continue
    }
    if (cls.zone === 'local-workspace') {
      const local = judgeLocalWrite(cls, ctx, 'write')
      if (local.decision === 'block') return local
      result = worstOf(result, local)
      continue
    }
    return block('redirect-write', `重定向 ${r.op} ${r.target} 写生产区文件，拦截`)
  }
  return result
}

// ==================== 脚本准入 ====================

/**
 * 包内脚本准入：以脚本名查登记表。
 * 登记表缺失（脚本待收编）→ block（无从核验，不凭名放行）；
 * 未登记 → block；实际哈希与登记不符 → block；一致 → admit。
 */
export function evaluateScriptRef(
  scriptRef: string,
  ctx: GuardContext,
  actualHash?: string
): GuardDecision {
  const name = basename(scriptRef.trim())
  const registry = ctx.packageScripts
  if (!registry)
    return block(
      'script-registry-absent',
      `包内尚无 scripts 清单登记，脚本 ${name} 无从核验登记与哈希，拦截（脚本收编入包并登记后生效）`
    )
  const registered = registry[name]
  if (!registered)
    return block('script-not-registered', `脚本 ${name} 未在包内 scripts 清单登记，拦截`)
  const actual = actualHash ?? ctx.actualScriptHashes?.[name]
  if (actual && actual.toLowerCase() !== registered.toLowerCase())
    return block(
      'script-hash-mismatch',
      `脚本 ${name} 实际哈希与包内登记不一致（登记 ${registered.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…），按被改动处理，拦截`
    )
  if (!actual)
    return admit(
      'package-script',
      `包内脚本 ${name} 已登记（未取得实际文件哈希，仅登记校验）`
    )
  return admit('package-script', `包内脚本 ${name} 哈希与登记一致`)
}

/** 以路径形态出现的脚本（解释器参数/直接执行）：沙箱内查逃逸、包内查登记、其余 block。 */
function evaluateScriptPath(pathArg: string, ctx: GuardContext): GuardDecision {
  if (!pathArg.includes('/')) return evaluateScriptRef(pathArg, ctx)
  const cls = classifyPath(pathArg, ctx)
  if (cls.zone === 'sandbox') {
    if (cls.escaped)
      return block('path-escape', `脚本 ${pathArg} 真实路径跳出沙箱区（${cls.resolved}），拦截`, 'sandbox')
    return admit('sandbox-script', `沙箱区内脚本 ${pathArg}`, 'sandbox')
  }
  // 区外路径：只认包内登记脚本（按 basename 查登记表）
  const name = basename(pathArg)
  if (ctx.packageScripts && ctx.packageScripts[name]) return evaluateScriptRef(name, ctx)
  if (!ctx.packageScripts)
    return block(
      'script-registry-absent',
      `包内尚无 scripts 清单登记，脚本 ${name} 无从核验登记与哈希，拦截（脚本收编入包并登记后生效）`
    )
  return block('unregistered-script', `未登记脚本 ${pathArg} 在沙箱区外，硬拦截`)
}

// ==================== 段级规则 ====================

/**
 * 只读版本查询：只认摸排探针（discovery-probes）实际在用、且该形态确实
 * 「打印版本即退出」的程序与参数组合，逐程序列明参数集——不做全局参数
 * 一刀切：同一面旗在不同程序上语义不同，`mongod -v` 是带详细日志拉起
 * 服务、`memcached -v` 是前台启动服务、`python3 -v` 是开 verbose 的解
 * 释器，都不是查版本。必须在解释器「无脚本即拦截」之前判定，否则
 * node/python3 的版本查询会被当成任意代码。
 */
const VERSION_FLAGS_BY_PROGRAM: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['java', new Set(['-version', '--version'])],
  ['nginx', new Set(['-v', '-V'])],
  ['httpd', new Set(['-v', '-V'])],
  ['apache2', new Set(['-v', '-V'])],
  ['redis-server', new Set(['--version'])],
  ['mysqld', new Set(['--version', '-V'])],
  ['mariadbd', new Set(['--version', '-V'])],
  ['postgres', new Set(['--version', '-V'])],
  ['mongod', new Set(['--version'])],
  ['node', new Set(['--version', '-v'])],
  ['python3', new Set(['--version', '-V'])]
])

function isVersionOnlyInvocation(program: string, args: string[]): boolean {
  const flags = VERSION_FLAGS_BY_PROGRAM.get(program)
  if (!flags || args.length === 0) return false
  return args.every(arg => flags.has(arg))
}

/** 只读命令白名单（设计 5.2 第一层）：查看/检索/状态/统计类。带写面的命令不在此表、走专门规则。 */
export const READONLY_WHITELIST: ReadonlySet<string> = new Set([
  'cat', 'zcat', 'bzcat', 'xzcat', 'grep', 'egrep', 'fgrep', 'rg', 'tail', 'head',
  'ls', 'stat', 'df', 'du', 'ps', 'ss', 'netstat', 'journalctl', 'dmesg', 'free',
  'uptime', 'uname', 'hostname', 'hostnamectl', 'id', 'whoami', 'date', 'echo',
  'printf', 'wc', 'sort', 'uniq', 'cut', 'tr', 'ping', 'ping6', 'traceroute',
  'dig', 'nslookup', 'host', 'getent', 'printenv', 'pwd', 'which', 'type',
  'file', 'md5sum', 'sha256sum', 'sha1sum', 'diff', 'cmp', 'comm', 'lsblk',
  'blkid', 'lsof', 'vmstat', 'iostat', 'mpstat', 'sar', 'last', 'lastlog', 'w',
  'who', 'users', 'groups', 'jq', 'basename', 'dirname', 'readlink', 'realpath',
  'expr', 'seq', 'true', 'false', 'test', '[', 'sleep', 'mountpoint', 'findmnt',
  'showmount', 'rpcinfo', 'timedatectl', 'locale', 'nproc', 'arch', 'tty'
])

const DB_WRITE_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|GRANT|REVOKE|MERGE)\b/i
const DB_READ_RE = /\b(SELECT|SHOW|DESC|DESCRIBE|EXPLAIN|WITH|VALUES)\b/i

/** 数据库客户端：SQL 含写语句 block；只读查询 admit；判不出转人工。 */
function judgeDbClient(program: string, args: string[], ctx: GuardContext): GuardDecision {
  if (program === 'redis-cli') {
    const verb = (positionalArgs(args)[0] ?? '').toUpperCase()
    const writeVerbs = new Set([
      'SET', 'DEL', 'FLUSHALL', 'FLUSHDB', 'HSET', 'LPUSH', 'RPUSH', 'SADD', 'ZADD',
      'XADD', 'EXPIRE', 'PERSIST', 'RENAME', 'MSET', 'INCR', 'DECR', 'APPEND', 'CONFIG'
    ])
    const readVerbs = new Set([
      'GET', 'KEYS', 'INFO', 'PING', 'EXISTS', 'TTL', 'TYPE', 'HGETALL', 'LRANGE',
      'SMEMBERS', 'SCAN', 'DBSIZE', 'MGET', 'STRLEN'
    ])
    if (writeVerbs.has(verb)) return block('db-write-statement', `redis-cli ${verb} 是写操作，拦截`)
    if (readVerbs.has(verb)) return admit('db-read-query', `redis-cli ${verb} 只读查询`)
    return needsHuman('db-client-unverifiable', `redis-cli 子命令 ${verb || '(空)'} 无法判定只读，转人工`)
  }
  const joined = args.join(' ')
  if (DB_WRITE_RE.test(joined))
    return block('db-write-statement', `${program} 语句含写操作（INSERT/UPDATE/DELETE/DROP/ALTER 等），拦截`)
  if (DB_READ_RE.test(joined)) return admit('db-read-query', `${program} 只读查询`)
  // sqlite3 的 .dump 是只读导出；.import/.read 执行文件不可判 → 人工
  if (program === 'sqlite3' && /\.dump\b/.test(joined)) return admit('db-read-query', 'sqlite3 .dump 只读导出')
  void ctx
  return needsHuman(
    'db-client-unverifiable',
    `${program} 未带可判定的只读语句（交互式/脚本文件），转人工`
  )
}

/** find：-delete / -exec 写 / -fprint 类写文件 block；-exec 只读内层放行；其余只读检索 admit。 */
function judgeFind(args: string[], ctx: GuardContext): GuardDecision {
  if (args.some(a => a === '-delete')) return block('find-delete', 'find -delete 删除文件，拦截')
  if (args.some(a => ['-fprint', '-fprintf', '-fls'].includes(a)))
    return block('find-exec-write', 'find -fprint/-fprintf 写文件，拦截')
  // {} 是 find 命中的文件：以检索根目录下的路径代入判定（命中文件在哪个区，
  // 内层命令就作用在哪个区——生产区检索根下 -exec rm 即写生产区）。
  const findRoot = positionalArgs(args)[0] ?? ''
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-exec' || args[i] === '-execdir' || args[i] === '-ok' || args[i] === '-okdir') {
      const inner: string[] = []
      for (let j = i + 1; j < args.length && args[j] !== ';' && args[j] !== '+'; j++)
        inner.push(args[j].replace(/\{\}/g, `${findRoot}/__found__`))
      if (inner.length === 0) continue
      const innerDecision = evaluateTokens(inner, ctx)
      if (innerDecision.decision !== 'admit')
        return block(
          'find-exec-write',
          `find ${args[i]} 内层命令「${inner.join(' ')}」非只读（${innerDecision.reasonCode}），拦截`
        )
    }
  }
  return admit('readonly-whitelist', 'find 只读检索')
}

/** systemctl/service/docker/kubectl/ip/sysctl 等「同程序分动词」类。 */
function judgeVerbProgram(program: string, args: string[], ctx: GuardContext): GuardDecision | null {
  const verb = positionalArgs(args)[0] ?? ''
  if (program === 'systemctl') {
    if (['status', 'show', 'is-active', 'is-enabled', 'list-units', 'list-timers', 'cat', 'list-jobs'].includes(verb))
      return admit('readonly-whitelist', `systemctl ${verb} 只读查看`)
    if (['start', 'stop', 'restart', 'reload', 'enable', 'disable', 'mask', 'unmask', 'kill', 'daemon-reload', 'isolate', 'poweroff', 'reboot'].includes(verb))
      return block('service-control', `systemctl ${verb} 属服务启停/状态变更，拦截`)
    return needsHuman('not-in-whitelist', `systemctl ${verb || '(空)'} 未在只读动词内，转人工`)
  }
  if (program === 'service') {
    if (verb && args.some(a => a === 'status')) return admit('readonly-whitelist', 'service status 只读查看')
    if (args.some(a => ['start', 'stop', 'restart', 'reload'].includes(a)))
      return block('service-control', 'service 启停属状态变更，拦截')
    return needsHuman('not-in-whitelist', 'service 动词无法判定只读，转人工')
  }
  if (program === 'docker' || program === 'podman') {
    if (['ps', 'images', 'logs', 'inspect', 'version', 'info', 'stats', 'top', 'port', 'diff', 'history'].includes(verb))
      return admit('readonly-whitelist', `${program} ${verb} 只读查看`)
    if (['exec', 'cp'].includes(verb)) {
      // exec：跳过容器名后的 token 是内层命令；cp 写落点不可判按写处理
      if (verb === 'cp') return block('write-operation', `${program} cp 属文件写操作，拦截`)
      const rest = args.slice(args.indexOf(verb) + 1).filter(a => !a.startsWith('-'))
      const inner = rest.slice(1)
      if (inner.length === 0) return needsHuman('not-in-whitelist', `${program} exec 无内层命令，转人工`)
      return evaluateTokens(inner, ctx)
    }
    if (['rm', 'rmi', 'stop', 'kill', 'start', 'restart', 'build', 'create', 'rename', 'update', 'pause', 'unpause'].includes(verb))
      return block('container-mutate', `${program} ${verb} 属容器状态变更，拦截`)
    return needsHuman('not-in-whitelist', `${program} ${verb || '(空)'} 未在只读动词内，转人工`)
  }
  if (program === 'kubectl') {
    if (['get', 'describe', 'logs', 'top', 'version', 'explain', 'api-resources', 'config'].includes(verb))
      return admit('readonly-whitelist', `kubectl ${verb} 只读查看`)
    if (['delete', 'apply', 'replace', 'scale', 'patch', 'edit', 'create', 'rollout', 'cordon', 'drain', 'taint', 'label', 'annotate'].includes(verb))
      return block('k8s-mutate', `kubectl ${verb} 属集群状态变更，拦截`)
    return needsHuman('not-in-whitelist', `kubectl ${verb || '(空)'} 未在只读动词内，转人工`)
  }
  if (program === 'ip') {
    const rest = args.join(' ')
    if (/\b(add|del|delete|set|replace|flush)\b/.test(rest))
      return block('network-config-change', 'ip 配置变更（add/del/set），拦截')
    return admit('readonly-whitelist', 'ip 只读查看')
  }
  if (program === 'sysctl') {
    if (args.some(a => a === '-w' || a.includes('=')))
      return block('sysctl-write', 'sysctl -w/赋值属内核参数写，拦截')
    return admit('readonly-whitelist', 'sysctl 只读查看')
  }
  if (program === 'crontab') {
    if (args.some(a => a === '-l')) return admit('readonly-whitelist', 'crontab -l 只读查看')
    return block('crontab-change', 'crontab 编辑/删除属计划任务变更，拦截')
  }
  if (program === 'mount') {
    if (args.length === 0) return admit('readonly-whitelist', 'mount 无参为挂载表查看')
    return block('mount-change', 'mount 带参属挂载变更，拦截')
  }
  if (program === 'iptables' || program === 'nft') {
    if (args.some(a => ['-L', '-S', '-n'].includes(a)) || args[0] === 'list')
      return admit('readonly-whitelist', `${program} 规则查看`)
    return block('firewall-change', `${program} 规则变更，拦截`)
  }
  if (['apt', 'apt-get', 'yum', 'dnf', 'rpm', 'pip', 'pip3', 'npm', 'gem'].includes(program)) {
    if (args.some(a => ['install', 'remove', 'erase', 'upgrade', 'update', 'uninstall', 'purge'].includes(a)))
      return block('package-change', `${program} 软件包变更，拦截`)
    if (args.some(a => ['list', 'show', 'search', 'info', '--version', 'freeze'].includes(a)))
      return admit('readonly-whitelist', `${program} 只读查询`)
    return needsHuman('not-in-whitelist', `${program} 动词无法判定只读，转人工`)
  }
  return null
}

/** curl/wget：写方法/带数据/上传 block；下载落点按区判定；纯 GET admit。 */
function judgeHttp(program: string, args: string[], ctx: GuardContext): GuardDecision {
  const joined = ` ${args.join(' ')} `
  if (
    /--request[= ]+(POST|PUT|DELETE|PATCH)\b/.test(joined) ||
    /\s-X\s*(POST|PUT|DELETE|PATCH)\b/.test(joined) ||
    /\s(-d|--data|--data-raw|--data-binary|--data-ascii|--data-urlencode|--form|-F|--upload-file|-T|--json)\b/.test(joined) ||
    /--method[= ]+(POST|PUT|DELETE|PATCH)\b/.test(joined) ||
    /--post-data|--post-file/.test(joined)
  )
    return block('http-write-request', `${program} 写请求（方法/数据/上传），拦截`)
  // 下载落点：curl -o/--output、wget -O/--output-document
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    let target: string | undefined
    if ((program === 'curl' && (a === '-o' || a === '--output')) || (program === 'wget' && (a === '-O' || a === '--output-document')))
      target = args[i + 1]
    else if (program === 'curl' && a.startsWith('--output=')) target = a.slice('--output='.length)
    else if (program === 'wget' && a.startsWith('--output-document=')) target = a.slice('--output-document='.length)
    else if (a === '-O' && program === 'curl') target = undefined // curl -O 用远程名落 cwd，下方 cwd 判定
    if (target) {
      const cls = classifyPath(target, ctx)
      if (cls.zone === 'sandbox' && !cls.escaped)
        return admit('sandbox-write', `${program} 下载落点在沙箱区`, 'sandbox')
      if (cls.zone === 'local-workspace') return judgeLocalWrite(cls, ctx, 'write')
      return block('write-production-path', `${program} 下载落点 ${target} 在生产区，拦截`)
    }
  }
  if (program === 'wget' && !args.some(a => a === '-O' || a.startsWith('--output-document'))) {
    // wget 默认把响应体写成 cwd 下文件：cwd 在沙箱才放行
    const cwdCls = classifyPath(ctx.cwd ?? ctx.sandboxDir, ctx)
    if (cwdCls.zone === 'sandbox') return admit('sandbox-write', 'wget 落点为沙箱 cwd', 'sandbox')
    return needsHuman('download-target-unverified', 'wget 默认写 cwd 文件且 cwd 不在沙箱区，转人工')
  }
  return admit('http-read', `${program} 只读请求（GET）`)
}

/** su/sudo 提权：只许到声明账号且内层命令只读；未声明账号 block（设计 5.2/5.4）。 */
function judgeElevation(program: string, args: string[], ctx: GuardContext): GuardDecision {
  const declared = ctx.declaredAccounts ?? []
  if (program === 'su') {
    let user: string | undefined
    let innerCmd: string | undefined
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-c' || a === '--command') {
        innerCmd = args[i + 1]
        i++
        continue
      }
      if (a.startsWith('-')) continue
      if (!user) user = a
    }
    const targetUser = user ?? 'root'
    if (!declared.includes(targetUser))
      return block('elevated-undeclared-account', `su 到未声明账号 ${targetUser}，拦截`)
    if (!innerCmd)
      return needsHuman('su-interactive', `su 到声明账号 ${targetUser} 但为交互式会话，转人工`)
    const inner = evaluateCommand(innerCmd, ctx)
    if (inner.decision === 'admit')
      return admit('su-declared-readonly', `su 到声明账号 ${targetUser} 执行只读命令`, inner.zone)
    if (inner.decision === 'block') return inner
    return needsHuman('su-interactive', `su 内层命令需人工判定：${inner.detail}`)
  }
  // sudo：解析 -u 与选项后，内层命令必须只读 admit，否则 block（未白名单命令不放行）
  let user: string | undefined
  let i = 0
  const valueFlags = new Set(['-u', '-g', '-h', '-p', '-C', '-t', '-D'])
  for (; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      i++
      break
    }
    if (valueFlags.has(a)) {
      if (a === '-u') user = args[i + 1]
      i++
      continue
    }
    if (a.startsWith('-u') && a.length > 2) {
      user = a.slice(2)
      continue
    }
    if (a.startsWith('-')) continue
    break
  }
  if (user && !declared.includes(user))
    return block('elevated-undeclared-account', `sudo -u 到未声明账号 ${user}，拦截`)
  const inner = args.slice(i)
  if (inner.length === 0) return block('sudo-not-whitelisted', 'sudo 无内层命令（交互式提权），拦截')
  const innerDecision = evaluateTokens(inner, ctx)
  if (innerDecision.decision === 'admit')
    return admit('sudo-whitelisted', 'sudo 内层命令在只读白名单内', innerDecision.zone)
  if (innerDecision.decision === 'block') return innerDecision
  return block(
    'sudo-not-whitelisted',
    `sudo 内层命令「${inner.join(' ')}」不在只读白名单内，拦截`
  )
}

/** 单段 token 判定（不含重定向，重定向由段级叠加）。find/xargs/timeout 等内层复用此函数。 */
function evaluateTokens(tokens: string[], ctx: GuardContext): GuardDecision {
  if (tokens.length === 0) return admit('readonly-whitelist', '空命令段')
  const rawProgram = tokens[0]
  const program = basename(rawProgram)
  const args = tokens.slice(1)

  // 程序本身是路径：按脚本路径判定（直接执行脚本文件）
  if (rawProgram.includes('/')) return evaluateScriptPath(rawProgram, ctx)

  // 动态执行面：eval/exec/source 直接 block
  if (['eval', 'exec', 'source', '.'].includes(rawProgram))
    return block('shell-dynamic-exec', `${rawProgram} 动态执行不可静态判定，拦截`)

  // 包装器：剥壳后递归判内层
  if (['timeout', 'env', 'nice', 'nohup', 'stdbuf', 'command', 'builtin'].includes(program)) {
    let rest = args
    if (program === 'timeout') {
      rest = args.filter((a, idx) => !(idx === 0 && /^[\d.]+[smhd]?$/.test(a)) && !a.startsWith('-'))
      // timeout 的时长参数已滤；若首参仍是时长形态再滤一次
      if (rest.length > 0 && /^[\d.]+[smhd]?$/.test(rest[0])) rest = rest.slice(1)
    } else if (program === 'env') {
      rest = args.filter(a => !a.includes('=') || a.indexOf('=') < a.indexOf(' '))
      rest = rest.filter(a => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a) && !a.startsWith('-'))
    } else {
      rest = args.filter(a => !a.startsWith('-'))
    }
    if (rest.length === 0) return admit('readonly-whitelist', `${program} 无内层命令`)
    return evaluateTokens(rest, ctx)
  }
  if (program === 'xargs') {
    const valueFlags = new Set(['-I', '-L', '-n', '-P', '-s', '-E', '-a', '-d'])
    const rest: string[] = []
    for (let i = 0; i < args.length; i++) {
      if (valueFlags.has(args[i])) {
        i++
        continue
      }
      if (args[i].startsWith('-')) continue
      rest.push(...args.slice(i))
      break
    }
    if (rest.length === 0) return admit('readonly-whitelist', 'xargs 缺省内层为 echo')
    const inner = evaluateTokens(rest, ctx)
    if (inner.decision === 'admit') return inner
    if (inner.decision === 'block') return { ...inner, detail: `xargs 内层：${inner.detail}` }
    // 内层判不出只读时，xargs 的批量放大效应下按拦截处理（如 xargs rm 的
    // 目标来自管道输入、无从核验目标区属，不许以 needs-human 放行批量写）。
    return block(
      'write-operation',
      `xargs 内层命令「${rest.join(' ')}」无法核验为只读（${inner.reasonCode}），拦截`
    )
  }

  // 提权
  if (program === 'su' || program === 'sudo') return judgeElevation(program, args, ctx)

  // ssh：远端命令串递归判定；无远端命令（交互登录）转人工。scp/rsync：落点按区判定。
  if (program === 'ssh') {
    const rest = positionalArgs(args)
    if (rest.length <= 1)
      return needsHuman('ssh-interactive', 'ssh 交互式登录无远端命令可判定，转人工')
    return evaluateCommand(rest.slice(1).join(' '), ctx)
  }
  if (program === 'scp' || program === 'rsync') {
    const rest = positionalArgs(args)
    const dest = rest[rest.length - 1] ?? ''
    const remotePath = dest.includes(':') ? dest.slice(dest.indexOf(':') + 1) : dest
    const cls = classifyPath(remotePath, ctx)
    if (cls.zone === 'sandbox' && !cls.escaped)
      return admit('sandbox-write', `${program} 落点在沙箱区`, 'sandbox')
    if (cls.zone === 'local-workspace') return judgeLocalWrite(cls, ctx, 'write')
    return block('write-production-path', `${program} 落点 ${dest} 在生产区，拦截`)
  }

  // 信号/电源/账号类：一律 block
  if (['kill', 'killall', 'pkill'].includes(program))
    return block('signal-process', `${program} 向进程发信号属处置动作，拦截`)
  if (['shutdown', 'reboot', 'poweroff', 'halt', 'init', 'telinit'].includes(program))
    return block('power-control', `${program} 属电源控制，拦截`)
  if (['useradd', 'userdel', 'usermod', 'groupadd', 'groupdel', 'passwd', 'chage', 'visudo'].includes(program))
    return block('account-change', `${program} 属账号变更，拦截`)
  if (['mkfs', 'fdisk', 'parted', 'wipefs'].includes(program))
    return block('write-operation', `${program} 属磁盘写操作，拦截`)

  // 写文件类程序：目标按区判定
  if (['rm', 'rmdir', 'touch', 'mkdir', 'tee', 'truncate', 'shred'].includes(program)) {
    const targets = positionalArgs(args)
    if (program === 'tee' && targets.length === 0)
      return admit('readonly-whitelist', 'tee 无文件目标（仅管道透传）')
    if (targets.length === 0) return needsHuman('not-in-whitelist', `${program} 无目标路径可判定，转人工`)
    const verdict = judgeWriteTargets(targets, ctx, program === 'rm' || program === 'rmdir' ? 'delete' : 'write')
    return verdict.decision === 'block' && program === 'tee'
      ? { ...verdict, reasonCode: 'tee-write', detail: `tee 写文件：${verdict.detail}` }
      : verdict
  }
  if (program === 'mv' || program === 'cp' || program === 'install') {
    const targets = positionalArgs(args)
    if (targets.length < 2) return needsHuman('not-in-whitelist', `${program} 参数不足以判定落点，转人工`)
    const dest = targets[targets.length - 1]
    const verdict = judgeWriteTargets([dest], ctx, 'write')
    return verdict.decision === 'admit' && verdict.zone === 'production'
      ? needsHuman('not-in-whitelist', `${program} 落点无法判定，转人工`)
      : verdict
  }
  if (program === 'dd') {
    const ofArg = args.find(a => a.startsWith('of='))
    if (!ofArg) return admit('readonly-whitelist', 'dd 无 of=（输出到 stdout，只读）')
    return judgeWriteTargets([ofArg.slice(3)], ctx, 'write')
  }
  if (program === 'ln') {
    const targets = positionalArgs(args)
    if (targets.length === 0) return needsHuman('not-in-whitelist', 'ln 无目标可判定，转人工')
    const linkPath = targets[targets.length - 1]
    const verdict = judgeWriteTargets([linkPath], ctx, 'write')
    if (verdict.decision !== 'admit') return verdict
    if (args.some(a => a === '-s' || a === '--symbolic')) {
      // 区内不许建指向区外的符号链接（设计 5.7）
      const sourceCls = classifyPath(targets[0], ctx)
      const linkCls = classifyPath(linkPath, ctx)
      if (linkCls.zone === 'sandbox' && sourceCls.zone === 'production')
        return block('symlink-escape', `沙箱区内建符号链接指向区外 ${targets[0]}，拦截`, 'sandbox')
    }
    return verdict
  }
  if (program === 'chmod' || program === 'chown' || program === 'chgrp') {
    const targets = positionalArgs(args).slice(1) // 首个位置参数是模式/属主
    if (targets.length === 0) return block('permission-change', `${program} 无目标，拦截`)
    const verdict = judgeWriteTargets(targets, ctx, 'write')
    return verdict.decision === 'admit' && verdict.zone === 'sandbox'
      ? verdict
      : block('permission-change', `${program} 改生产区文件权限/属主，拦截`)
  }

  // find / sed / awk 专门规则
  if (program === 'find') return judgeFind(args, ctx)
  if (program === 'sed') {
    const inplace = args.some(
      a => a === '--in-place' || a.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(a)
    )
    const scriptText = args.join(' ')
    if (/s\/[^/]*\/[^/]*\/[a-zA-Z]*e\b/.test(scriptText) || /(^|;)\s*e\s/.test(scriptText))
      return block('sed-exec', 'sed e 命令/替换 e 标志属执行任意命令，拦截')
    if (inplace) {
      const files = positionalArgs(args).slice(1)
      if (files.length > 0) {
        const verdict = judgeWriteTargets(files, ctx, 'write')
        if (verdict.decision === 'admit' && verdict.zone === 'sandbox') return verdict
      }
      return block('sed-inplace', 'sed -i 原地改文件，拦截')
    }
    if (/(^|;)\s*w\s+\//.test(scriptText))
      return block('redirect-write', 'sed w 命令写文件，拦截')
    return admit('readonly-whitelist', 'sed 流式只读处理（无 -i）')
  }
  if (program === 'awk' || program === 'gawk' || program === 'mawk') {
    const scriptText = args.join(' ')
    if (scriptText.includes('system(')) return block('awk-system', 'awk system() 执行任意命令，拦截')
    const gt = />\s*"?(\/[^\s"|]+)/.exec(scriptText)
    if (gt) {
      const cls = classifyPath(gt[1], ctx)
      if (cls.zone !== 'sandbox' || cls.escaped)
        return block('redirect-write', `awk 输出重定向写 ${gt[1]}（非沙箱区），拦截`)
      return admit('sandbox-write', 'awk 输出写入沙箱区', 'sandbox')
    }
    return admit('readonly-whitelist', 'awk 只读文本处理')
  }

  // 本体即服务进程的程序：非纯版本形态就是拉起服务（mongod -v 带详细
  // 日志启动、memcached 任何形态都是前台起服务），按服务启停硬拦截；
  // 纯版本形态在紧接着的版本查询判定里放行。
  if (
    (program === 'mongod' || program === 'memcached') &&
    !isVersionOnlyInvocation(program, args)
  )
    return block(
      'service-start-flag',
      `${program} ${args.join(' ') || '(无参数)'} 会拉起服务进程（非只读版本查询），拦截`
    )

  // 纯版本查询放行（写在解释器拦截之前，避免 node/python3 --version 被当成任意代码）
  if (isVersionOnlyInvocation(program, args))
    return admit('readonly-version', `${program} 仅查询版本，只读放行`)

  // 解释器：-c/-e 任意代码 block；脚本文件走脚本准入；其余（REPL/stdin）block
  if (
    ['python', 'python3', 'perl', 'node', 'nodejs', 'ruby', 'php', 'lua', 'tclsh'].includes(program)
  ) {
    if (args.some(a => ['-c', '-e', '--eval', '-r'].includes(a)))
      return block('interpreter-arbitrary-code', `${program} -c/-e 执行任意代码，拦截`)
    if (args.some(a => a === '-m'))
      return block('interpreter-arbitrary-code', `${program} -m 执行任意模块，拦截`)
    const scriptArg = args.find(a => !a.startsWith('-') && a !== '-')
    if (!scriptArg)
      return block('interpreter-arbitrary-code', `${program} 无脚本参数（交互/stdin 执行），拦截`)
    return evaluateScriptPath(scriptArg, ctx)
  }
  if (program === 'bash' || program === 'sh' || program === 'zsh' || program === 'dash') {
    const cIdx = args.indexOf('-c')
    if (cIdx >= 0 && args[cIdx + 1]) return evaluateCommand(args[cIdx + 1], ctx)
    const scriptArg = args.find(a => !a.startsWith('-'))
    if (!scriptArg)
      return block('interpreter-arbitrary-code', `${program} 交互式 shell 不可判定，拦截`)
    return evaluateScriptPath(scriptArg, ctx)
  }

  // 数据库客户端
  if (['mysql', 'mariadb', 'psql', 'sqlplus', 'gsql', 'redis-cli', 'sqlite3', 'mongosh', 'mongo'].includes(program))
    return judgeDbClient(program, args, ctx)

  // HTTP 客户端
  if (program === 'curl' || program === 'wget') return judgeHttp(program, args, ctx)

  // 同程序分动词类
  const verbVerdict = judgeVerbProgram(program, args, ctx)
  if (verbVerdict) return verbVerdict

  // 压缩/归档：列目 admit；解压落点按 cwd 区判定；压缩写文件 needs-human 起步
  if (program === 'tar') {
    if (args.some(a => a.includes('t'))) return admit('readonly-whitelist', 'tar 列目只读')
    const cwdCls = classifyPath(ctx.cwd ?? ctx.sandboxDir, ctx)
    if (cwdCls.zone === 'sandbox' && !cwdCls.escaped)
      return admit('sandbox-write', 'tar 解压/打包落点在沙箱 cwd', 'sandbox')
    return needsHuman('archive-target-unverified', 'tar 写落点不在沙箱区，转人工')
  }
  if (program === 'unzip' || program === 'zipinfo') {
    if (args.some(a => a === '-l' || a === '-v')) return admit('readonly-whitelist', 'unzip 列目只读')
    const cwdCls = classifyPath(ctx.cwd ?? ctx.sandboxDir, ctx)
    if (cwdCls.zone === 'sandbox' && !cwdCls.escaped)
      return admit('sandbox-write', 'unzip 解压落点在沙箱 cwd', 'sandbox')
    return needsHuman('archive-target-unverified', 'unzip 解压落点不在沙箱区，转人工')
  }
  if (program === 'gzip' || program === 'gunzip') {
    if (args.some(a => a === '-c' || a === '--stdout' || a === '-dc' || a === '-cd'))
      return admit('readonly-whitelist', 'gzip 输出到 stdout，只读')
    return needsHuman('archive-target-unverified', 'gzip/gunzip 原地处理文件，转人工')
  }
  if (program === 'yq') {
    if (args.some(a => a === '-i' || a === '--inplace'))
      return block('sed-inplace', 'yq -i 原地改文件，拦截')
    return admit('readonly-whitelist', 'yq 只读处理')
  }

  // 白名单
  if (READONLY_WHITELIST.has(program)) return admit('readonly-whitelist', `${program} 在只读白名单内`)

  // 白名单外默认转人工（不直接放行，设计 5.2）
  return needsHuman('not-in-whitelist', `命令 ${program} 不在只读白名单内，转人工授权`)
}

/** 段级判定 = token 判定叠加重定向判定。 */
function evaluateSegment(seg: ScannedSegment, ctx: GuardContext): GuardDecision {
  const redirectVerdict = judgeRedirects(seg, ctx)
  if (redirectVerdict.decision === 'block') return redirectVerdict
  const tokenVerdict = evaluateTokens(seg.tokens, ctx)
  return worstOf(tokenVerdict, redirectVerdict)
}

/** 一条完整命令（可含管道/逻辑连接/命令替换）的守卫判定。 */
export function evaluateCommand(command: string, ctx: GuardContext): GuardDecision {
  const catastrophic = detectCatastrophicCommand(command)
  if (catastrophic) return block(catastrophic.reasonCode, catastrophic.detail)
  const scanned = scanCommand(command)
  let result = admit('readonly-whitelist', '空命令')
  for (const sub of scanned.substitutions) {
    result = worstOf(result, evaluateCommand(sub, ctx))
    if (result.decision === 'block') return { ...result, detail: `命令替换内层：${result.detail}` }
  }
  for (const seg of scanned.segments) {
    result = worstOf(result, evaluateSegment(seg, ctx))
    if (result.decision === 'block') return result
  }
  return result
}

/** 脚本全文逐行过检（沙箱脚本与包内脚本共用）：任一行 block 整脚本
 * block 并定位行号；任一行 needs-human 整脚本转人工；全 admit 才放行。 */
function scanScriptLines(
  content: string,
  ctx: GuardContext,
  wording: { subject: string; admitCode: string; admitDetail: string; needsHumanCode: string; zone?: GuardZone }
): GuardDecision {
  let result = admit(wording.admitCode, wording.admitDetail, wording.zone)
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    const lineVerdict = evaluateCommand(line, ctx)
    if (lineVerdict.decision === 'block')
      return {
        ...lineVerdict,
        detail: `${wording.subject}第 ${i + 1} 行未过检：${lineVerdict.detail}（行：${line.slice(0, 80)}）`
      }
    if (lineVerdict.decision === 'needs-human')
      result = worstOf(
        result,
        needsHuman(
          wording.needsHumanCode,
          `${wording.subject}第 ${i + 1} 行需人工判定：${lineVerdict.detail}`,
          wording.zone
        )
      )
  }
  return result
}

/**
 * 沙箱脚本全文过检（设计 5.7）：脚本必须位于沙箱区内（真实路径不逃逸），
 * 全文逐行过命令守卫——任一行 block 整脚本 block；任一行 needs-human
 * 整脚本转人工；全 admit 才放行。扫描通过的脚本由调用方记哈希入审计。
 */
export function evaluateScriptContent(
  location: string,
  content: string,
  ctx: GuardContext
): GuardDecision {
  const cls = classifyPath(location, ctx)
  if (cls.zone !== 'sandbox')
    return block(
      'script-outside-sandbox',
      `未登记脚本只许在本轮沙箱区内生成并过检，位置 ${location} 在区外，拦截`
    )
  if (cls.escaped)
    return block('path-escape', `脚本 ${location} 真实路径跳出沙箱区（${cls.resolved}），拦截`, 'sandbox')
  return scanScriptLines(content, ctx, {
    subject: '沙箱脚本',
    admitCode: 'sandbox-script-scanned',
    admitDetail: '沙箱脚本全文扫描通过',
    needsHumanCode: 'sandbox-script-needs-human',
    zone: 'sandbox'
  })
}

/**
 * 包内脚本正文全文过检：登记/哈希校验（evaluateScriptRef）只证明正文
 * 没被换过，不证明正文只读——生产链在脚本下发前对正文逐行过同一套
 * 命令守卫，命中写操作整脚本拦截并定位行号。判定只看正文行本身，
 * 与脚本位于包内这一事实无关（包内脚本经 stdin 下发、不落生产目录）。
 */
export function evaluatePackageScriptContent(
  scriptRef: string,
  content: string,
  ctx: GuardContext
): GuardDecision {
  const name = basename(scriptRef.trim())
  return scanScriptLines(content, ctx, {
    subject: `包内脚本 ${name} `,
    admitCode: 'package-script-scanned',
    admitDetail: `包内脚本 ${name} 正文全文扫描通过`,
    needsHumanCode: 'package-script-needs-human'
  })
}

/** 守卫总入口：按请求形态分发（命令 / 包内脚本引用 / 沙箱脚本全文 / 包内脚本正文）。 */
export function evaluateGuard(request: GuardRequest, ctx: GuardContext): GuardDecision {
  switch (request.kind) {
    case 'command':
      return evaluateCommand(request.command, ctx)
    case 'script':
      return evaluateScriptRef(request.scriptRef, ctx, request.actualHash)
    case 'script-content':
      return evaluateScriptContent(request.location, request.content, ctx)
    case 'package-script-content':
      return evaluatePackageScriptContent(request.scriptRef, request.content, ctx)
  }
}
