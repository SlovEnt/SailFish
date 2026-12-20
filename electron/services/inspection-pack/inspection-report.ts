/**
* 巡检报告与通知构建（纯逻辑层）：消费引擎的 InspectionRun 快照，产出
* 结构化结果（落盘形态）、Markdown 报告与 alert 消息（投递侧在
* inspection-alert.ts）。口径来源：《一键巡检功能最优设计_v20261213_01.md》
* 第九节（结果结构化/告警分级/遗留项）、第十一节（通知路由）、12.3（版本
* 同步失败口径）。
*
* 红黄分级口径（本层定版，设计 9.2/11.2 的结构化落法）：异常项按结构
* 事实定级，不猜数值——必查项异常 = 红（核心口径失守，需立即介入）；
* 勾连组拼合异常 = 红（多端数据不一致）；选查项异常 = 黄（需观察）。
* 包内基线文本（01-巡检项.md「基线与定级」）本就按绿/黄/红三档定义，
* 执行器将来给出档位时以执行器档位为准（见 classifyItemSeverity 的
* severityOverride 预留），本层结构口径只作现行缺省。
*
* 遗留比对口径（设计 9.2「只报状态变化」）：以 itemId 为键（勾连组成员
* 另带 joinGroup 标注）比对同包同套餐上一轮结构化结果——新发异常 /
* 持续异常（同级，遗留项）/ 异常恢复 / 加重（黄→红）/ 减轻（红→黄）
* 五类逐条显形；首轮无历史明示「无上轮可比」。
*/
import type {
InspectionItemRun,
InspectionNotInspectedReason,
InspectionRun
} from './inspection-engine'
import type { VersionSyncResult} from './inspection-pack.service'

export type AlertSeverity = 'red' | 'yellow'

/** 未巡子状态的人话标签（报告逐条明示用，设计 9.4）。 */
export const NOT_INSPECTED_REASON_LABELS: Record<InspectionNotInspectedReason, string> = {
'pending-authorization': '未巡·待授权（包外项/包缺项，批准后可定点补巡）',
'guard-blocked': '未巡·守卫拦截（只读守卫硬拦截，须先改包/修脚本，批准也不能本轮放行）',
timeout: '未巡·超时跳过（单项硬超时熔断）',
'dependency-not-inspected': '未巡·依赖未巡（前置条目未巡，本项未跑）',
'join-manual-review': '未巡·待人工拼合（勾连组采集已齐或未齐，拼合口径未结构化，降级人工判定）',
'executor-error': '未巡·执行失败（执行器抛错/脚本失败）',
disabled: '未巡·停用项（不进任何套餐）',
'not-in-plan': '未巡·不在本套餐'
}

/**
* 异常项红黄定级：返回 null = 非异常项不参与分级。
* 结构口径：必查异常 → 红；勾连拼合异常 → 红；其余（选查）异常 → 黄。
*/
export function classifyItemSeverity(item: InspectionItemRun): AlertSeverity | null {
if (item.status!== 'abnormal') return null
if (item.tier === '必查' || item.joinGroup) return 'red'
return 'yellow'
}

/** 分级依据（报告红黄节逐条列明，不只给结论）。 */
export function severityBasis(item: InspectionItemRun): string {
const severity = classifyItemSeverity(item)
if (!severity) return ''
if (item.joinGroup) return `勾连组 ${item.joinGroup} 拼合异常（多端数据不一致），定红`
if (severity === 'red') return '必查项异常（核心口径失守），定红'
return '选查项异常（需观察），定黄'
}

// ==================== 结构化结果（落盘形态，设计 9.1） ====================

/** 落盘的结构化条目结果：引擎条目快照 + 本层定级（趋势/比对的稳定输入）。 */
export interface StoredItemResult extends InspectionItemRun {
/** 异常定级（red/yellow）；非异常为 null。 */
severity: AlertSeverity | null
/** 误报标记（变更建议片）：被标记为误报时由服务层回写，带标记人/原因与生成的建议 id。 */
falseAlarm?: { markedBy: string; reason: string; at: number; proposalId: string }
}

/**
* 一轮的结构化结果文件（runs/<包名>/<运行号>.json）：引擎快照之外补
* 版本同步结论（报告头与事后追溯用）与逐项定级，是遗留比对与二期趋势
* 的数据基础。补巡并回后同文件覆盖更新（运行号不变）。
*/
export interface StoredRunResult {
runId: string
packageName: string
packageVersion: string
planId: string
planLabel: string
planRecommended: boolean
executorName: string
startedAt: number
finishedAt: number
/** 发起时点的版本同步结论快照；未能取得时为 null（报告头如实标注）。 */
versionSync: Pick<
VersionSyncResult,
'status' | 'localVersion' | 'sourceVersion' | 'unconfirmedLatest' | 'detail'
> | null
summary: InspectionRun['summary']
items: StoredItemResult[]
supplements: Array<{ at: number; itemIds: string[]}>
/** 本文件落盘时间（补巡覆盖时更新）。 */
savedAt: number
}

export function toStoredRunResult(
run: InspectionRun,
versionSync: VersionSyncResult | null,
savedAt: number
): StoredRunResult {
return {
runId: run.id,
packageName: run.packageName,
packageVersion: run.packageVersion,
planId: run.planId,
planLabel: run.planLabel,
planRecommended: run.planRecommended,
executorName: run.executorName,
startedAt: run.startedAt,
finishedAt: run.finishedAt?? savedAt,
versionSync: versionSync
? {
status: versionSync.status,
localVersion: versionSync.localVersion,
sourceVersion: versionSync.sourceVersion,
unconfirmedLatest: versionSync.unconfirmedLatest,
detail: versionSync.detail
}
: null,
summary: {...run.summary},
items: run.items.map(item => ({...item, severity: classifyItemSeverity(item)})),
supplements: (run.supplements?? []).map(s => ({ at: s.at, itemIds: [...s.itemIds]})),
savedAt
}
}

// ==================== 遗留项比对（只报状态变化，设计 9.2） ====================

export interface ItemChangeEntry {
itemId: string
name: string
joinGroup?: string
/** 本轮定级（恢复项为 null）。 */
severity: AlertSeverity | null
/** 上轮定级（新发项为 null）。 */
previousSeverity: AlertSeverity | null
}

export interface RunComparison {
/** 是否有上轮可比（同包同套餐、不同运行号的最近一轮）。 */
hasPrevious: boolean
previousRunId: string | null
/** 新发异常：上轮未异常（通过/未巡/不存在）、本轮异常。 */
newAbnormal: ItemChangeEntry[]
/** 持续异常（遗留项）：两轮均异常且同级——状态未变，不重复即时报警。 */
persistent: ItemChangeEntry[]
/** 异常恢复：上轮异常、本轮通过。 */
recovered: ItemChangeEntry[]
/** 异常加重：两轮均异常，黄 → 红。 */
aggravated: ItemChangeEntry[]
/** 异常减轻：两轮均异常，红 → 黄。 */
relieved: ItemChangeEntry[]
}

function changeEntry(
current: StoredItemResult | undefined,
previous: StoredItemResult | undefined
): ItemChangeEntry {
const src = current?? previous!
return {
itemId: src.itemId,
name: src.name,
...(src.joinGroup? { joinGroup: src.joinGroup}: {}),
severity: current?.severity?? null,
previousSeverity: previous?.severity?? null
}
}

/** 以 itemId 为键比对两轮结构化结果（勾连组成员在条目里带 joinGroup 标注）。 */
export function compareRunResults(
current: StoredRunResult,
previous: StoredRunResult | null
): RunComparison {
const empty: RunComparison = {
hasPrevious: false,
previousRunId: null,
newAbnormal: [],
persistent: [],
recovered: [],
aggravated: [],
relieved: []
}
if (!previous) {
  // 首轮无可比：本轮全部异常都是「新发」（通知照常即时投递），其余桶为空。
  return {
    ...empty,
    newAbnormal: current.items
      .filter(i => i.status === 'abnormal')
      .map(i => changeEntry(i, undefined))
  }
}
const comparison: RunComparison = {...empty, hasPrevious: true, previousRunId: previous.runId}
const prevById = new Map(previous.items.map(i => [i.itemId, i]))
const curIds = new Set(current.items.map(i => i.itemId))
for (const item of current.items) {
const prev = prevById.get(item.itemId)
const wasAbnormal = prev?.status === 'abnormal'
const isAbnormal = item.status === 'abnormal'
if (isAbnormal &&!wasAbnormal) comparison.newAbnormal.push(changeEntry(item, prev))
else if (isAbnormal && wasAbnormal) {
if (item.severity === prev!.severity) comparison.persistent.push(changeEntry(item, prev))
else if (prev!.severity === 'yellow' && item.severity === 'red')
comparison.aggravated.push(changeEntry(item, prev))
else comparison.relieved.push(changeEntry(item, prev))
} else if (!isAbnormal && wasAbnormal && item.status === 'passed')
comparison.recovered.push(changeEntry(item, prev))
}
// 上轮异常、本轮已不在清单（包升版删项）：不算恢复（没巡到），不显形为变化，
// 避免把「项没了」误报成「异常好了」。
void curIds
return comparison
}

// ==================== alert 消息构建（设计第十一节） ====================

/**
* 一条 alert（投递给 py 巡检任务台框架的告警文件内容）：产生方落文件、
* 框架定时扫描发送，产生与发送解耦（设计 11.1）。内容要素固定结构
* （设计 11.2）：系统名 / 包版本 / 条目编号与名称 / 定性结论 / 证据摘录 /
* 报告位置。channels 是路由建议（框架侧决定实际发送）：红双通道
* （wecom+pushplus）、黄 pushplus 攒批、日报 wecom、恢复双通道。
*/
export interface InspectionAlertItem {
itemId: string
name: string
/** 定性结论（判定/拼合结论，不是原始信号）。 */
conclusion: string
/** 证据摘录（关键数值或原文片段）。 */
evidence: string
/** 去重指纹：系统 + 条目 + 定性（设计 11.2）；日报类无指纹（不去重）。 */
fingerprint: string | null
}

export type InspectionAlertKind = 'red-instant' | 'yellow-batch' | 'recovery' | 'daily'

export interface InspectionAlert {
/** alert 唯一号（投递文件名与队列/日志都以它回溯）。 */
id: string
kind: InspectionAlertKind
level: 'red' | 'yellow' | 'info'
system: string
packageVersion: string
runId: string
createdAt: number
title: string
channels: Array<'wecom' | 'pushplus'>
items: InspectionAlertItem[]
/** 报告落盘路径（报告是最终留底，通知只是推送视图，设计 11.3）。 */
reportPath: string
}

/** 去重键（设计 11.2）：系统 + 条目 + 定性指纹。 */
export function alertFingerprint(system: string, itemId: string, qualifier: string): string {
return `${system}::${itemId}::${qualifier}`
}

let alertSeq = 0
function nextAlertId(kind: InspectionAlertKind, runId: string): string {
return `alert-${kind}-${runId}-${++alertSeq}`
}

function evidenceOf(item: StoredItemResult): string {
const payloadText = item.payload
? Object.entries(item.payload)
.map(
([ip, fields]) =>
`${ip}: ${Object.entries(fields)
.map(([k, v]) => `${k}=${v}`)
.join(', ')}`
)
.join('；')
: ''
return [item.summary, payloadText].filter(Boolean).join(' | ') || item.detail || '（无证据摘录）'
}

function alertItemOf(
system: string,
item: StoredItemResult,
qualifier: string,
conclusion: string
): InspectionAlertItem {
return {
itemId: item.itemId,
name: item.name,
conclusion,
evidence: evidenceOf(item),
fingerprint: alertFingerprint(system, item.itemId, qualifier)
}
}

/**
* 按本轮与上轮比对构建要投递的 alert（只报状态变化）：
* - 红即时：新发红项 + 加重到红项，合并一条多行（设计 11.2 同轮多红合并）；
* 本轮新出现的待授权项另并一条红即时（待授权汇总，设计 11.2 红内容）；
* - 黄攒批：新发黄项 + 减轻到黄项，汇总一条；
* - 恢复：上轮红项本轮恢复 → 双通道恢复通知（黄项恢复并入黄攒批注明）；
* - 持续异常（遗留）不在任何一条里——不重复投递。
*/
export function buildRunAlerts(
current: StoredRunResult,
previous: StoredRunResult | null,
reportPath: string,
now: number
): InspectionAlert[] {
const comparison = compareRunResults(current, previous)
const curById = new Map(current.items.map(i => [i.itemId, i]))
const alerts: InspectionAlert[] = []
const base = {
system: current.packageName,
packageVersion: current.packageVersion,
runId: current.runId,
createdAt: now,
reportPath
}

const redEntries = [
...comparison.newAbnormal.filter(e => e.severity === 'red'),
...comparison.aggravated
]
if (redEntries.length > 0) {
alerts.push({
...base,
id: nextAlertId('red-instant', current.runId),
kind: 'red-instant',
level: 'red',
title: `红·即时｜${current.packageName} 新增红项 ${redEntries.length} 条（${current.planLabel}）`,
channels: ['wecom', 'pushplus'],
items: redEntries.map(e => {
const item = curById.get(e.itemId)!
const aggravated = comparison.aggravated.some(a => a.itemId === e.itemId)
return alertItemOf(
current.packageName,
item,
'red',
aggravated
? `异常加重（黄→红）：${severityBasis(item)}`
: `新发异常：${severityBasis(item)}`
)
})
})
}

// 待授权汇总（红·即时）：只报本轮新出现的待授权项（上轮已待授权的不重复催）。
const prevPending = new Set(
(previous?.items?? [])
.filter(i => i.status === 'not-inspected' && i.reason === 'pending-authorization')
.map(i => i.itemId)
)
const newPending = current.items.filter(
i =>
i.status === 'not-inspected' &&
i.reason === 'pending-authorization' &&
!prevPending.has(i.itemId)
)
if (newPending.length > 0) {
alerts.push({
...base,
id: nextAlertId('red-instant', current.runId),
kind: 'red-instant',
level: 'red',
title: `红·待授权｜${current.packageName} 待授权项 ${newPending.length} 条，批准后可定点补巡`,
channels: ['wecom', 'pushplus'],
items: newPending.map(item =>
alertItemOf(
current.packageName,
item,
'pending-authorization',
`未巡·待授权：${item.detail?? '包外项/包缺项，缺授权或缺入包内容'}`
)
)
})
}

const yellowEntries = [
...comparison.newAbnormal.filter(e => e.severity === 'yellow'),
...comparison.relieved
]
const recoveredYellow = comparison.recovered.filter(e => e.previousSeverity === 'yellow')
if (yellowEntries.length > 0 || recoveredYellow.length > 0) {
alerts.push({
...base,
id: nextAlertId('yellow-batch', current.runId),
kind: 'yellow-batch',
level: 'yellow',
title: `黄·汇总｜${current.packageName} 黄项 ${yellowEntries.length} 条${recoveredYellow.length? `、恢复 ${recoveredYellow.length} 条`: ''}（${current.planLabel}）`,
channels: ['pushplus'],
items: [
...yellowEntries.map(e => {
const item = curById.get(e.itemId)!
const relieved = comparison.relieved.some(r => r.itemId === e.itemId)
return alertItemOf(
current.packageName,
item,
'yellow',
relieved? `异常减轻（红→黄）：${severityBasis(item)}`: `新发异常：${severityBasis(item)}`
)
}),
...recoveredYellow.map(e => ({
itemId: e.itemId,
name: e.name,
conclusion: '异常已恢复（上轮黄项，本轮通过）',
evidence: curById.get(e.itemId)?.summary?? '本轮通过',
fingerprint: null
}))
]
})
}

const recoveredRed = comparison.recovered.filter(e => e.previousSeverity === 'red')
if (recoveredRed.length > 0) {
alerts.push({
...base,
id: nextAlertId('recovery', current.runId),
kind: 'recovery',
level: 'red',
title: `恢复｜${current.packageName} 红项恢复 ${recoveredRed.length} 条`,
channels: ['wecom', 'pushplus'],
items: recoveredRed.map(e => ({
itemId: e.itemId,
name: e.name,
conclusion: '异常已恢复（上轮红项，本轮通过）',
evidence: curById.get(e.itemId)?.summary?? '本轮通过',
// 恢复通知不占去重指纹：投递侧据它解除该项的已通知状态（见投递器）。
fingerprint: null
}))
})
}
return alerts
}

/**
* 日报 alert（设计 11.2 日报/轮次汇总）：当日各轮（可跨包）汇总一条。
* 定时触发不在报告片内（挂点见服务层 dispatchDailyDigest），本函数只
* 负责生成 + 供投递。
*/
export function buildDailyDigestAlert(
results: StoredRunResult[],
dateLabel: string,
now: number
): InspectionAlert {
const totalAbnormal = results.reduce((n, r) => n + r.summary.abnormal, 0)
const totalNotInspected = results.reduce(
(n, r) => n + r.items.filter(i => i.status === 'not-inspected' && i.reason!== 'disabled' && i.reason!== 'not-in-plan').length,
0
)
const systems = [...new Set(results.map(r => r.packageName))]
return {
id: `alert-daily-${dateLabel}-${now}`,
kind: 'daily',
level: totalAbnormal > 0? 'yellow': 'info',
system: systems.join('、') || '（无）',
packageVersion: results.map(r => `${r.packageName} ${r.packageVersion}`).join('；'),
runId: results.map(r => r.runId).join(','),
createdAt: now,
title: `巡检日报 ${dateLabel}｜${results.length} 轮 · 异常 ${totalAbnormal} · 未巡 ${totalNotInspected}`,
channels: ['wecom'],
items: results.flatMap(r =>
r.items
.filter(i => i.status === 'abnormal')
.map(i => ({
itemId: i.itemId,
name: `[${r.packageName}] ${i.name}`,
conclusion: severityBasis(i),
evidence: evidenceOf(i),
fingerprint: null
}))
),
reportPath: ''
}
}

// ==================== Markdown 报告（设计第九/十一/十二节） ====================

export function formatTimestamp(ts: number): string {
const d = new Date(ts)
const pad = (n: number) => String(n).padStart(2, '0')
return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export interface ReportInput {
result: StoredRunResult
comparison: RunComparison
/** 审计日志引用（如 audit/<运行号>.jsonl，相对注册目录）。 */
auditLogRef: string
/** 本报告落盘路径（报告头自引用，归档后可回溯）。 */
reportPath: string
/** 通知状态：已投递 alert 数与待补发数（设计 11.3：发不出要在报告明示）。 */
notifications: { delivered: number; pending: number; yellowBatched?: number }
}

function itemLine(item: StoredItemResult): string {
const hosts = item.hosts.length? item.hosts.join(', '): '执行端'
const duration = item.durationMs!== undefined? `${item.durationMs}ms`: '—'
return `| ${item.itemId} | ${item.name} | ${item.component} | ${hosts} | ${duration} |`
}

export function generateReportMarkdown(input: ReportInput): string {
const { result, comparison} = input
const s = result.summary
const lines: string[] = []
const inspectedNotCounted = result.items.filter(
i => i.status === 'not-inspected' && i.reason!== 'disabled' && i.reason!== 'not-in-plan'
)
const notInspectedAll = result.items.filter(i => i.status === 'not-inspected')
const abnormal = result.items.filter(i => i.status === 'abnormal')
const reds = abnormal.filter(i => i.severity === 'red')
const yellows = abnormal.filter(i => i.severity === 'yellow')
const passed = result.items.filter(i => i.status === 'passed')
const pendingAuth = result.items.filter(
i => i.status === 'not-inspected' && i.reason === 'pending-authorization'
)

// ---- 报告头 ----
lines.push(`# 巡检报告 · ${result.packageName}`)
lines.push('')
lines.push(`- 系统：${result.packageName}`)
lines.push(`- 包版本：${result.packageVersion}`)
if (result.versionSync) {
const vs = result.versionSync
lines.push(
`- 版本同步状态：${vs.status}${vs.unconfirmedLatest? '（未能确认最新）': ''}——${vs.detail}`
)
if (vs.unconfirmedLatest) lines.push('- 同步标记：**未能确认最新**（源不可达，本轮结论带此限定）')
} else {
lines.push('- 版本同步状态：未取得同步结论（未能确认最新）')
}
lines.push(
`- 套餐：${result.planLabel}${result.planRecommended? '（时点推荐自动选定）': '（手动指定）'}`
)
lines.push(
`- 执行时段：${formatTimestamp(result.startedAt)} ～ ${formatTimestamp(result.finishedAt)}`
)
lines.push(
`- 执行器：${result.executorName}${result.executorName === 'stub'? '（桩执行器，联调合成数据，未连真实主机）': ''}`
)
lines.push(`- 运行号：${result.runId}`)
lines.push(`- 审计日志：${input.auditLogRef}（运行号同名，命令审计回放凭据）`)
lines.push(`- 报告位置：${input.reportPath}`)
if (result.supplements.length > 0) {
lines.push(
`- 补巡留痕：${result.supplements
.map(sup => `${formatTimestamp(sup.at)} 补巡 ${sup.itemIds.join(', ')}`)
.join('；')}（补巡结果已并入本报告）`
)
}
lines.push('')

// ---- 结论与完整性标记（设计 9.4：缺项时不许下「整体正常」） ----
lines.push('## 结论与完整性')
lines.push('')
const complete = inspectedNotCounted.length === 0
if (complete && abnormal.length === 0)
lines.push('本轮完整执行，全部应巡项通过。')
else if (complete)
lines.push(`本轮完整执行：异常 ${abnormal.length} 项（红 ${reds.length} / 黄 ${yellows.length}）。`)
else
lines.push(
`**完整性不足**：应巡 ${s.planned} 项中 ${inspectedNotCounted.length} 项未巡，本轮结论降级——未巡项处置前不下「整体正常」结论。`
)
if (result.versionSync?.unconfirmedLatest)
lines.push('本轮包版本**未能确认最新**，结论带此限定。')
lines.push('')
lines.push(
`完整性标记：包内条目共 ${s.total} 项 / 本轮应巡 ${s.planned} 项 / 通过 ${s.passed} / 异常 ${s.abnormal} / 未巡 ${s.notInspected}（其中套餐外与停用 ${s.notInspected - inspectedNotCounted.length} 项另计）`
)
lines.push('')
if (input.notifications.pending > 0)
lines.push(`**通知待补发：${input.notifications.pending} 条**（投递失败已入待发队列，下一轮或下次投递时补发）`)
else lines.push(`通知：本轮已投递 ${input.notifications.delivered} 条，无待补发。`)
if ((input.notifications.yellowBatched ?? 0) > 0)
lines.push(`黄项已攒批 ${input.notifications.yellowBatched} 条，尚未推送（可在巡检页一键发出，或随日报一起发）。`)
lines.push('')

// ---- 未巡逐条（不许只给汇总数字） ----
lines.push('## 未巡项（逐条）')
lines.push('')
if (notInspectedAll.length === 0) lines.push('无未巡项。')
else {
lines.push('| 编号 | 名称 | 组件 | 子状态 | 说明 |')
lines.push('|---|---|---|---|---|')
for (const item of notInspectedAll) {
const label = item.reason? NOT_INSPECTED_REASON_LABELS[item.reason]: '未巡'
lines.push(
`| ${item.itemId} | ${item.name} | ${item.component} | ${label} | ${(item.detail?? '').replace(/\n/g, ' ')} |`
)
}
}
lines.push('')

// ---- 红黄分级 ----
lines.push('## 异常分级（红 / 黄）')
lines.push('')
if (abnormal.length === 0) lines.push('本轮无异常项。')
else {
if (reds.length > 0) {
lines.push('### 红（需立即介入）')
lines.push('')
for (const item of reds)
lines.push(`- **${item.itemId} ${item.name}**：${severityBasis(item)}；结论：${item.detail?? item.summary?? '异常'}；证据：${evidenceOf(item)}`)
lines.push('')
}
if (yellows.length > 0) {
lines.push('### 黄（需观察）')
lines.push('')
for (const item of yellows)
lines.push(`- **${item.itemId} ${item.name}**：${severityBasis(item)}；结论：${item.detail?? item.summary?? '异常'}；证据：${evidenceOf(item)}`)
lines.push('')
}
}

// ---- 勾连组拼合结论 ----
const joinItems = result.items.filter(i => i.joinGroup)
if (joinItems.length > 0) {
lines.push('## 勾连组拼合结论')
lines.push('')
const groups = new Map<string, StoredItemResult[]>()
for (const item of joinItems) {
const list = groups.get(item.joinGroup!)?? []
list.push(item)
groups.set(item.joinGroup!, list)
}
for (const [group, members] of groups) {
const degraded = members.some(i => i.reason === 'join-manual-review')
const groupAbnormal = members.some(i => i.status === 'abnormal')
const verdict = degraded
? '降级：拼合口径未结构化，采集汇总待人工判定（不冒充通过）'
: groupAbnormal
? '拼合异常（见红黄分级）'
: '拼合通过'
lines.push(`- **${group}**（${members.map(m => m.itemId).join(', ')}）：${verdict}`)
for (const m of members)
if (m.detail) lines.push(` - ${m.itemId}：${m.detail.replace(/\n/g, ' ')}`)
}
lines.push('')
}

// ---- 遗留项联动（只报状态变化） ----
lines.push('## 遗留项与状态变化（与上一轮比对）')
lines.push('')
if (!comparison.hasPrevious) {
lines.push('无上轮可比（本包本套餐首轮结构化结果），遗留比对自下一轮起生效。')
} else {
lines.push(`比对基准：上一轮 ${comparison.previousRunId}（同包同套餐，按条目编号比对，勾连组成员带组号）。`)
lines.push('')
const section = (title: string, entries: ItemChangeEntry[], render: (e: ItemChangeEntry) => string) => {
lines.push(`### ${title}（${entries.length}）`)
lines.push('')
if (entries.length === 0) lines.push('无。')
else for (const e of entries) lines.push(`- ${render(e)}`)
lines.push('')
}
const tag = (e: ItemChangeEntry) =>
`${e.itemId} ${e.name}${e.joinGroup? `（勾连组 ${e.joinGroup}）`: ''}`
section('遗留项（持续异常、状态未变）', comparison.persistent, e =>
`${tag(e)}：持续异常、状态未变（${e.severity === 'red'? '红': '黄'}），已转遗留，不再重复即时报警`
)
section('新发异常', comparison.newAbnormal, e =>
`${tag(e)}：本轮新发（${e.severity === 'red'? '红': '黄'}）`
)
section('异常恢复', comparison.recovered, e =>
`${tag(e)}：上轮${e.previousSeverity === 'red'? '红': '黄'}项，本轮通过，已恢复`
)
section('异常加重', comparison.aggravated, e => `${tag(e)}：黄 → 红，异常加重`)
section('异常减轻', comparison.relieved, e => `${tag(e)}：红 → 黄，异常减轻（仍异常）`)
}

// ---- 待授权清单 ----
lines.push('## 待授权项清单（批准后定点补巡）')
lines.push('')
if (pendingAuth.length === 0) lines.push('无待授权项。')
else {
for (const item of pendingAuth)
lines.push(`- ${item.itemId} ${item.name}：缺授权/入包内容——${item.detail?? '见条目说明'}（批准后只补跑此项，不重跑整轮）`)
}
lines.push('')

// ---- 逐项结果表 ----
lines.push('## 逐项结果')
lines.push('')
const focus = result.items.filter(i => i.status!== 'passed')
if (focus.length > 0) {
lines.push('| 编号 | 名称 | 组件 | 主机 | 耗时 |')
lines.push('|---|---|---|---|---|')
for (const item of focus) lines.push(itemLine(item))
lines.push('')
for (const item of focus) {
const statusText =
item.status === 'abnormal'
? `异常（${item.severity === 'red'? '红': '黄'}）`
: item.reason
? NOT_INSPECTED_REASON_LABELS[item.reason]
: item.status
lines.push(`- ${item.itemId} ${item.name}：${statusText}${item.detail? `——${item.detail.replace(/\n/g, ' ')}`: ''}${item.summary? `；证据：${item.summary}`: ''}`)
}
lines.push('')
}
if (passed.length > 0) {
lines.push('<details>')
lines.push(`<summary>通过项 ${passed.length} 条（点击展开）</summary>`)
lines.push('')
lines.push('| 编号 | 名称 | 组件 | 主机 | 耗时 |')
lines.push('|---|---|---|---|---|')
for (const item of passed) lines.push(itemLine(item))
lines.push('')
lines.push('</details>')
lines.push('')
}
if (focus.length === 0 && passed.length === 0) lines.push('本轮无条目记录。')

return `${lines.join('\n')}\n`
}
