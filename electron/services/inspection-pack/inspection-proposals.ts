/**
 * 变更建议（纯逻辑层）：四源建议生成（误报/漂移/固化/手动）、changelog
 * 条目格式化与追加、改包落盘的文本级原语（package.yaml 版本与脚本登记、
 * items.yaml 条目增删改、01 基线改写）。IO（落盘/回滚/索引同步）在服务层。
 *
 * 口径来源：《一键巡检功能最优设计_v20261213_01.md》7.3（漂移建议）、
 * 9.3（误报回流）、10.4（二次固化）、12.1/12.2（确认环节与版本机制）。
 * 用户定死口径：只出建议、确认后才改包，不许静默自改；每次确认变更
 * 版本递增 + changelog 留痕。本模块只构造建议与改动文本，不碰文件系统。
 */
import { createHash } from 'node:crypto'
import type {
  PackageChangeProposal,
  PackageChangelogEntry,
  PackageHost,
  PackageManifest,
  ProposalAction,
  ValidationIssue
} from './inspection-pack'
import type { CommandAuditRecord } from './inspection-audit'

/** 本地日期 YYYYMMDD 数值（nextPackageVersion 的 today 入参口径）。 */
export function todayNumber(at: Date): number {
  const pad = (n: number) => String(n).padStart(2, '0')
  return Number(`${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`)
}

/** 本地日期 YYYY-MM-DD（changelog 条目日期口径）。 */
export function dateLabel(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

// ==================== 误报（false-alarm） ====================

export interface FalseAlarmItemInfo {
  itemId: string
  name: string
  status: string
  severity?: string | null
  detail?: string
  summary?: string
}

/**
 * 误报建议：对某轮结果中某异常项标记误报 → 生成修订类建议，指向该项的
 * 判定规则/基线；内容含原判定与「建议调整说明」占位结构（确认时按复核
 * 结论认可本记录，真正的规则数值调整经后续手动建议落 items/规则文件）。
 * 落盘动作 = 向 02-判定规则.md 追加误报修订记录（改包落盘的规则文件落点）。
 */
export function buildFalseAlarmProposal(input: {
  id: string
  createdAt: number
  packageName: string
  baseVersion: string
  runId: string
  item: FalseAlarmItemInfo
  markedBy: string
  reason: string
  rulesRef?: string
}): PackageChangeProposal {
  const { item } = input
  const originalVerdict =
    item.detail ?? item.summary ?? `结论=${item.status}${item.severity ? `，定级=${item.severity}` : ''}`
  const note = [
    `### 误报修订记录 · ${item.itemId} ${item.name}（建议 ${input.id}）`,
    '',
    `- 来源轮次：${input.runId}（包版本 ${input.baseVersion}）`,
    `- 原判定：${originalVerdict}`,
    `- 误报标记：${input.markedBy}；原因：${input.reason}`,
    '- 建议调整说明（占位结构，确认即认可下列口径）：',
    '  - 判定规则/基线复核结论：<确认时按复核结果填写——基线不对 / 规则过宽 / 环境特殊>',
    '  - 调整动作：<修订基线数值 / 收紧或放宽三档规则 / 维持判定并备注豁免口径>',
    '  - 生效范围：本条目后续轮次；历史轮次结论不回改。'
  ].join('\n')
  return {
    id: input.id,
    packageName: input.packageName,
    source: 'false-alarm',
    summary: `误报修订：${item.itemId} ${item.name} 在 ${input.runId} 的异常判定被标记为误报（${input.reason}），建议复核其判定规则/基线并留痕`,
    baseVersion: input.baseVersion,
    status: 'pending',
    createdAt: input.createdAt,
    target: { kind: 'item-rule', itemId: item.itemId, ...(input.rulesRef ? { rulesRef: input.rulesRef } : {}) },
    action: { kind: 'append-rule-note', itemId: item.itemId, note },
    detail: {
      runId: input.runId,
      itemId: item.itemId,
      originalVerdict,
      markedBy: input.markedBy,
      reason: input.reason
    },
    dedupKey: `false-alarm:${input.runId}:${item.itemId}`
  }
}

// ==================== 漂移（drift） ====================

/** 漂移比对的输入条目（结构化结果的最小形态，与 StoredItemResult 结构兼容）。 */
export interface DriftResultItem {
  itemId: string
  name: string
  hosts: string[]
  payload?: Record<string, Record<string, string>>
}

export interface DriftFinding {
  itemId: string
  itemName: string
  /** host-not-registered：条目/载荷出现包档案未登记的主机；hostname-mismatch：主机名指纹不符；version-fingerprint：载荷版本指纹与包版本不符。 */
  kind: 'host-not-registered' | 'hostname-mismatch' | 'version-fingerprint'
  host: string
  expected: string
  actual: string
  dedupKey: string
}

/**
 * 漂移结构化比对（设计 7.3 的最小可跑形态）：只比现有结构化字段能比的——
 * 条目登记主机与载荷主机 vs 包档案主机清单、载荷 hostname 字段 vs 档案
 * 主机名、载荷 version 字段 vs 包版本。比不了的字段不硬造、不产出。
 */
export function detectDriftFindings(
  manifest: PackageManifest,
  items: DriftResultItem[]
): DriftFinding[] {
  const findings: DriftFinding[] = []
  const byIp = new Map(manifest.hosts.map(h => [h.ip, h]))
  const seen = new Set<string>()
  const push = (f: DriftFinding) => {
    if (seen.has(f.dedupKey)) return
    seen.add(f.dedupKey)
    findings.push(f)
  }
  for (const item of items) {
    for (const ip of item.hosts) {
      if (!byIp.has(ip))
        push({
          itemId: item.itemId,
          itemName: item.name,
          kind: 'host-not-registered',
          host: ip,
          expected: '包档案主机清单内',
          actual: `条目登记主机 ${ip} 不在包档案中`,
          dedupKey: `drift:host-not-registered:${item.itemId}:${ip}`
        })
    }
    for (const [ip, fields] of Object.entries(item.payload ?? {})) {
      if (!byIp.has(ip))
        push({
          itemId: item.itemId,
          itemName: item.name,
          kind: 'host-not-registered',
          host: ip,
          expected: '包档案主机清单内',
          actual: `采集载荷主机 ${ip} 不在包档案中`,
          dedupKey: `drift:host-not-registered:${item.itemId}:${ip}`
        })
      const registered = byIp.get(ip)
      if (registered?.hostname && fields.hostname && fields.hostname !== registered.hostname)
        push({
          itemId: item.itemId,
          itemName: item.name,
          kind: 'hostname-mismatch',
          host: ip,
          expected: registered.hostname,
          actual: fields.hostname,
          dedupKey: `drift:hostname-mismatch:${item.itemId}:${ip}`
        })
      if (fields.version && fields.version !== manifest.version)
        push({
          itemId: item.itemId,
          itemName: item.name,
          kind: 'version-fingerprint',
          host: ip,
          expected: manifest.version,
          actual: fields.version,
          dedupKey: `drift:version-fingerprint:${item.itemId}:${ip}`
        })
    }
  }
  return findings
}

/** 一条漂移发现 → 一条调整建议（落盘动作 = 02-判定规则.md 标准漂移节留痕；条目/档案的实质调整经确认后另以手动建议落）。 */
export function buildDriftProposal(input: {
  id: string
  createdAt: number
  packageName: string
  baseVersion: string
  runId: string
  finding: DriftFinding
}): PackageChangeProposal {
  const f = input.finding
  const kindLabel =
    f.kind === 'host-not-registered'
      ? '主机未登记'
      : f.kind === 'hostname-mismatch'
        ? '主机名指纹不符'
        : '版本指纹不符'
  const note = [
    `### 标准漂移记录 · ${f.itemId} ${f.itemName}（建议 ${input.id}）`,
    '',
    `- 来源轮次：${input.runId}（包版本 ${input.baseVersion}）`,
    `- 漂移类型：${kindLabel}（主机 ${f.host}）`,
    `- 期望（包内基线/档案）：${f.expected}`,
    `- 实测（本轮采集）：${f.actual}`,
    '- 建议动作：确认漂移属实后，更新包内档案/基线至实测口径（主机登记走手动建议 add-host、条目调整走 update-item）；属采集错误则驳回本建议并复核采集链路。'
  ].join('\n')
  return {
    id: input.id,
    packageName: input.packageName,
    source: 'drift',
    summary: `标准漂移：${f.itemId} ${f.itemName} 主机 ${f.host} ${kindLabel}（期望 ${f.expected} / 实测 ${f.actual}），建议按实测口径调整包内基线/档案`,
    baseVersion: input.baseVersion,
    status: 'pending',
    createdAt: input.createdAt,
    target: { kind: 'baseline', subject: `${f.itemId}@${f.host}` },
    action: { kind: 'append-rule-note', itemId: f.itemId, note },
    detail: { runId: input.runId, finding: { ...f } },
    dedupKey: f.dedupKey
  }
}

// ==================== 固化（solidify） ====================

/**
 * 现编命令骨架：把命令/脚本内容里的本轮沙箱目录与运行号归一，使「同类」
 * 跨轮可比（设计 10.4 的同目标、同命令骨架口径的最小实现）。
 */
export function commandSkeleton(text: string): string {
  return text
    .replace(/sailfish-insp-[A-Za-z0-9_-]+/g, 'sailfish-insp-*')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface SolidifyCandidate {
  dedupKey: string
  /** 归一后的命令骨架或脚本内容（固化入包的脚本本体来源）。 */
  body: string
  /** 脚本文件名（由骨架哈希派生，稳定可复现）。 */
  scriptName: string
  count: number
  runIds: string[]
  itemIds: string[]
}

/**
 * 从审计记录里找固化候选：needs-human 决定或沙箱现编脚本（script-content）
 * 的同类出现 ≥2 次（设计 10.4「二次固化」触发线）。
 */
export function findSolidifyCandidates(
  records: CommandAuditRecord[],
  packageName: string
): SolidifyCandidate[] {
  const groups = new Map<string, { body: string; runIds: Set<string>; itemIds: Set<string>; count: number }>()
  for (const record of records) {
    if (record.packageName && record.packageName !== packageName) continue
    const isSandboxScript = record.request.kind === 'script-content'
    if (record.decision !== 'needs-human' && !isSandboxScript) continue
    let body: string
    if (record.request.kind === 'command') body = commandSkeleton(record.request.command)
    else if (record.request.kind === 'script-content') body = commandSkeleton(record.request.content)
    else continue
    if (!body) continue
    const key = `solidify:${createHash('sha256').update(body).digest('hex').slice(0, 16)}`
    const group = groups.get(key) ?? { body, runIds: new Set(), itemIds: new Set(), count: 0 }
    group.count++
    group.runIds.add(record.runId)
    if (record.itemId) group.itemIds.add(record.itemId)
    groups.set(key, group)
  }
  const candidates: SolidifyCandidate[] = []
  for (const [dedupKey, group] of groups) {
    if (group.count < 2) continue
    candidates.push({
      dedupKey,
      body: group.body,
      scriptName: `solidified-${dedupKey.slice('solidify:'.length)}.sh`,
      count: group.count,
      runIds: [...group.runIds],
      itemIds: [...group.itemIds]
    })
  }
  return candidates
}

/** 固化候选 → 「固化入包」建议（落盘动作 = 脚本本体写入 scripts/ + package.yaml 登记 sha256）。 */
export function buildSolidifyProposal(input: {
  id: string
  createdAt: number
  packageName: string
  baseVersion: string
  candidate: SolidifyCandidate
}): PackageChangeProposal {
  const c = input.candidate
  const scriptContent = [
    '#!/bin/sh',
    `# 固化入包：审计日志同类现编命令/脚本（出现 ${c.count} 次，轮次 ${c.runIds.join('、')}）`,
    `# 固化来源建议 ${input.id}；入包后走包内脚本准入通道（哈希绑定），不再现编。`,
    c.body,
    ''
  ].join('\n')
  return {
    id: input.id,
    packageName: input.packageName,
    source: 'solidify',
    summary: `固化入包：同类现编命令/脚本已出现 ${c.count} 次（条目 ${c.itemIds.join('、') || '—'}），建议固化为包内脚本 ${c.scriptName} 并登记哈希`,
    baseVersion: input.baseVersion,
    status: 'pending',
    createdAt: input.createdAt,
    target: { kind: 'script', scriptName: c.scriptName },
    action: { kind: 'register-script', scriptName: c.scriptName, scriptContent },
    detail: { count: c.count, runIds: c.runIds, itemIds: c.itemIds, skeleton: c.body },
    dedupKey: c.dedupKey
  }
}

// ==================== 手动（manual）校验 ====================

/**
 * 手动建议的动作校验（服务层 createManualProposal 用）：四类目标
 * （增/删/改项、改基线、改规则、增删脚本引用）都必须带可落盘的 action，
 * 缺字段收进 issues 结构化返回，不许生成落不了盘的空建议。
 */
export function validateProposalAction(raw: unknown): { action?: ProposalAction; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  const bad = (path: string, message: string) => issues.push({ path, code: 'invalid-proposal-action', message })
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return { issues: [{ path: 'action', code: 'invalid-proposal-action', message: 'action 必须是对象' }] }
  const a = raw as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '')
  switch (a.kind) {
    case 'append-rule-note': {
      if (!str(a.note)) bad('action.note', '改规则类建议必须带 note（追加到 02-判定规则.md 的记录全文）')
      else
        return {
          action: { kind: 'append-rule-note', ...(str(a.itemId) ? { itemId: str(a.itemId) } : {}), note: a.note as string },
          issues
        }
      break
    }
    case 'update-baseline': {
      if (!str(a.itemId)) bad('action.itemId', '改基线必须指明 itemId')
      if (!str(a.baselineText)) bad('action.baselineText', '改基线必须带 baselineText（新的基线与定级文本）')
      if (issues.length === 0)
        return { action: { kind: 'update-baseline', itemId: str(a.itemId), baselineText: str(a.baselineText) }, issues }
      break
    }
    case 'update-item': {
      if (!str(a.itemId)) bad('action.itemId', '改项必须指明 itemId')
      if (typeof a.patch !== 'object' || a.patch === null || Object.keys(a.patch as object).length === 0)
        bad('action.patch', '改项必须带非空 patch')
      if (issues.length === 0)
        return { action: { kind: 'update-item', itemId: str(a.itemId), patch: a.patch as import('./inspection-pack').ProposalItemPatch }, issues }
      break
    }
    case 'add-item': {
      const item = a.item as Record<string, unknown> | undefined
      if (typeof item !== 'object' || item === null) bad('action.item', '增项必须带 item（items.yaml 条目对象）')
      else {
        if (!str(item.id)) bad('action.item.id', '增项条目必须带 id')
        if (!str(item.name)) bad('action.item.name', '增项条目必须带 name')
        if (!str(item.scriptRef)) bad('action.item.scriptRef', '增项条目必须带 scriptRef')
      }
      if (issues.length === 0) return { action: { kind: 'add-item', item: item as Record<string, unknown> }, issues }
      break
    }
    case 'remove-item': {
      if (!str(a.itemId)) bad('action.itemId', '删项必须指明 itemId')
      else return { action: { kind: 'remove-item', itemId: str(a.itemId) }, issues }
      break
    }
    case 'add-host': {
      const host = a.host as PackageHost | undefined
      if (typeof host !== 'object' || host === null) bad('action.host', '登记主机必须带 host（ip/hostname/role/os）')
      else return { action: { kind: 'add-host', host }, issues }
      break
    }
    case 'register-script': {
      if (!str(a.scriptName)) bad('action.scriptName', '脚本登记必须带 scriptName')
      if (!str(a.scriptContent)) bad('action.scriptContent', '脚本登记必须带 scriptContent（脚本本体）')
      if (issues.length === 0)
        return { action: { kind: 'register-script', scriptName: str(a.scriptName), scriptContent: a.scriptContent as string }, issues }
      break
    }
    default:
      bad('action.kind', `未知 action.kind：${String(a.kind)}（可用：append-rule-note/update-baseline/update-item/add-item/remove-item/add-host/register-script）`)
  }
  return { issues }
}

// ==================== changelog ====================

const SOURCE_LABELS: Record<PackageChangeProposal['source'], string> = {
  drift: '漂移检测',
  'false-alarm': '误报回流',
  solidify: '二次固化',
  manual: '手动建议'
}

/** changelog 条目格式化：与包内既有 changelog.md 的「## 版本 — 日期」+ 要点条目形态对齐。 */
export function formatChangelogEntry(entry: PackageChangelogEntry): string {
  const lines = [`## ${entry.version} — ${entry.date}`, '']
  lines.push(`- 变更摘要：${entry.summary}`)
  if (entry.source) lines.push(`- 来源：${SOURCE_LABELS[entry.source]}${entry.proposalId ? `（建议 ${entry.proposalId}）` : ''}`)
  lines.push(`- 确认人：${entry.confirmedBy}`)
  return lines.join('\n')
}

/**
 * 把一条变更记录追加到 changelog.md 文末；文件只有标题/说明头（尚无任何
 * 版本条目）时同样直接追加。原文为空（新包无 changelog）时补一个标题头。
 */
export function appendChangelogEntry(existing: string | null, entry: PackageChangelogEntry): string {
  const block = formatChangelogEntry(entry)
  if (!existing || !existing.trim()) return `# 巡检包变更记录\n\n${block}\n`
  return `${existing.replace(/\s+$/, '')}\n\n${block}\n`
}

// ==================== 改包落盘原语（文本级，服务层调用） ====================

/** package.yaml 文本改版本：只替换顶层 version 行，其余原文（含扩展字段与注释）不动。找不到 version 行返回 null。 */
export function setVersionInManifestText(text: string, version: string): string | null {
  const re = /^version:\s*\S+\s*$/m
  if (!re.test(text)) return null
  return text.replace(re, `version: ${version}`)
}

/** package.yaml 文本登记脚本哈希：已有 scripts: 块时插入其下；没有时在 version 行后新建块。脚本名已登记则替换其哈希。 */
export function registerScriptInManifestText(text: string, scriptName: string, sha256: string): string {
  const entryLine = `  ${scriptName}: ${sha256}`
  const existingEntry = new RegExp(`^  ${scriptName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*\\S+\\s*$`, 'm')
  if (existingEntry.test(text)) return text.replace(existingEntry, entryLine)
  const scriptsBlock = /^scripts:\s*$/m
  if (scriptsBlock.test(text)) return text.replace(scriptsBlock, `scripts:\n${entryLine}`)
  const versionLine = /^version:\s*\S+\s*$/m
  if (versionLine.test(text)) return text.replace(versionLine, m => `${m}\nscripts:\n${entryLine}`)
  return `${text.replace(/\s+$/, '')}\nscripts:\n${entryLine}\n`
}

/** package.yaml 文本登记一台主机：定位 hosts: 块的最后一条 `- ` 条目行，在其后插入同风格的流式条目行。找不到 hosts 块返回 null。 */
export function appendHostInManifestText(text: string, host: PackageHost): string | null {
  const lines = text.split('\n')
  const hostsIdx = lines.findIndex(l => /^hosts:\s*$/.test(l))
  if (hostsIdx < 0) return null
  let lastEntry = hostsIdx
  for (let i = hostsIdx + 1; i < lines.length; i++) {
    if (/^\s+-\s/.test(lines[i])) lastEntry = i
    else if (lines[i].trim() === '') continue
    else break
  }
  const parts = [`ip: ${host.ip}`]
  if (host.hostname) parts.push(`hostname: ${host.hostname}`)
  parts.push(`role: ${host.role}`)
  if (host.os) parts.push(`os: ${host.os}`)
  lines.splice(lastEntry + 1, 0, `  - { ${parts.join(', ')} }`)
  return lines.join('\n')
}

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 对已解析的 items.yaml 文档对象执行条目类动作（update/add/remove），
 * 返回新文档对象（不改入参）。条目不存在/已存在等结构问题抛 Error，
 * 服务层据此整单回滚。文档顶层 version 字段若存在，同步改到新版本。
 */
export function applyItemActionToItemsDoc(
  doc: unknown,
  action: ProposalAction,
  newVersion: string
): Record<string, unknown> {
  if (!isRecord(doc) || !Array.isArray(doc.items))
    throw new Error('items.yaml 顶层结构不合规（须含 items 数组），无法改包')
  const items = (doc.items as unknown[]).map(it => (isRecord(it) ? { ...it } : it))
  const findIdx = (itemId: string) =>
    items.findIndex(it => isRecord(it) && it.id === itemId)
  if (action.kind === 'update-item') {
    const idx = findIdx(action.itemId)
    if (idx < 0) throw new Error(`巡检项不存在，无法修改：${action.itemId}`)
    items[idx] = { ...(items[idx] as Record<string, unknown>), ...action.patch }
  } else if (action.kind === 'add-item') {
    const newId = String(action.item.id ?? '')
    if (!newId) throw new Error('增项条目缺少 id')
    if (findIdx(newId) >= 0) throw new Error(`巡检项已存在，无法新增：${newId}`)
    items.push({ ...action.item })
  } else if (action.kind === 'remove-item') {
    const idx = findIdx(action.itemId)
    if (idx < 0) throw new Error(`巡检项不存在，无法删除：${action.itemId}`)
    items.splice(idx, 1)
  } else {
    throw new Error(`条目类动作不适用于 items.yaml：${action.kind}`)
  }
  const next: Record<string, unknown> = { ...doc, items }
  if (typeof doc.version === 'string') next.version = newVersion
  return next
}

/**
 * 改写 01-巡检项.md 中某条的「基线与定级」行（与 parseItemsMarkdownBaselines
 * 同口径定位）。找不到条目或基线行返回 null（服务层据此整单回滚）。
 */
export function updateBaselineInItemsMd(mdText: string, itemId: string, baselineText: string): string | null {
  const lines = mdText.split(/\r?\n/)
  let inItem = false
  for (let i = 0; i < lines.length; i++) {
    const head = /^\*\*([A-Z]+-\d+)\s/.exec(lines[i])
    if (head) inItem = head[1] === itemId
    if (inItem && /^-\s*基线与定级：/.test(lines[i].trim())) {
      lines[i] = lines[i].replace(/基线与定级：.*$/, `基线与定级：${baselineText}`)
      return lines.join('\n')
    }
  }
  return null
}

/** items.yaml 顶层注释头（序列化时保留原文文件头注释，避免改包把包说明抹掉）。 */
export function extractYamlHeaderComments(text: string): string {
  const header: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#')) header.push(line)
    else if (line.trim() === '') continue
    else break
  }
  return header.length > 0 ? `${header.join('\n')}\n` : ''
}
