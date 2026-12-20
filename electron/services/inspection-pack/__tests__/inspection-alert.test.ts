/**
* 通知片单测：alert 投递器（成功落文件+留痕、去重、失败入队、补发成功）
* 与服务层终态处理（结构化落盘与历史读取、报告落盘与读取、队列明示进
* 报告、日报投递）。投递目录不可达用「路径被普通文件占用」模拟。
*/
import { describe, it, expect, beforeEach, afterEach} from 'vitest'
import { existsSync} from 'node:fs'
import { mkdtemp, readFile, rm, writeFile, mkdir} from 'node:fs/promises'
import { tmpdir} from 'node:os'
import path from 'node:path'
import { AlertDispatcher} from '../inspection-alert'
import type { InspectionAlert} from '../inspection-report'
import { InspectionPackService} from '../inspection-pack.service'
import type { InspectionRun} from '../inspection-engine'

let root: string
let outbox: string
let stateDir: string

beforeEach(async () => {
root = await mkdtemp(path.join(tmpdir(), 'insp-alert-'))
outbox = path.join(root, 'outbox')
stateDir = path.join(root, 'alerts')
})

afterEach(async () => {
await rm(root, { recursive: true, force: true})
})

function redAlert(id: string, itemId = 'DB-02'): InspectionAlert {
return {
id,
kind: 'red-instant',
level: 'red',
system: '金证做市商系统',
packageVersion: 'v20261213.01',
runId: 'run-1',
createdAt: 1_700_000_000_000,
title: '测试',
channels: ['wecom', 'pushplus'],
items: [
{
itemId,
name: '主备角色',
conclusion: '新发异常：必查项异常，定红',
evidence: 'role=t',
fingerprint: `金证做市商系统::${itemId}::red`
}
],
reportPath: '/tmp/report.md'
}
}

describe('AlertDispatcher 投递与留痕', () => {
it('投递成功：alert 文件落投递目录、delivered.jsonl 留痕、去重状态登记', async () => {
const d = new AlertDispatcher({ outboxDir: outbox, stateDir})
const outcome = await d.deliver(redAlert('a1'))
expect(outcome.delivered).toBe(true)
const files = await readFile(path.join(stateDir, 'delivered.jsonl'), 'utf8')
expect(files).toContain('"alertId":"a1"')
expect(files).toContain('"ok":true')
// outbox 里有且仅有一份 alert 文件，内容含固定要素
const { readdirSync} = await import('node:fs')
const names = readdirSync(outbox)
expect(names).toHaveLength(1)
const content = JSON.parse(await readFile(path.join(outbox, names[0]), 'utf8'))
expect(content.system).toBe('金证做市商系统')
expect(content.items[0].conclusion).toContain('定性'.slice(0, 0) || '新发异常')
expect(content.reportPath).toBe('/tmp/report.md')
})

it('持续异常不重复投递：同指纹同定性第二次被去重跳过', async () => {
const d = new AlertDispatcher({ outboxDir: outbox, stateDir})
expect((await d.deliver(redAlert('a1'))).delivered).toBe(true)
const second = await d.deliver(redAlert('a2'))
expect(second.skippedDuplicate).toBe(true)
expect(second.delivered).toBe(false)
})

it('发送失败入队 → 队列可查 → 通道恢复后补发成功出队', async () => {
// 投递目录被普通文件占用 → mkdir/write 必失败
await writeFile(outbox, 'occupied')
const d = new AlertDispatcher({ outboxDir: outbox, stateDir})
const outcome = await d.deliver(redAlert('a1'))
expect(outcome.delivered).toBe(false)
expect(outcome.queued).toBe(true)
expect(d.pendingCount()).toBe(1)
expect(d.listQueue()[0].alert.id).toBe('a1')
expect(d.listQueue()[0].lastError).toBeTruthy()

await rm(outbox)
const flushed = await d.flushQueue()
expect(flushed).toEqual({ flushed: 1, remaining: 0})
expect(d.pendingCount()).toBe(0)
expect(existsSync(outbox)).toBe(true)
})

it('deliverAll 先补发队列再投新批', async () => {
await writeFile(outbox, 'occupied')
const d = new AlertDispatcher({ outboxDir: outbox, stateDir})
await d.deliver(redAlert('old'))
await rm(outbox)
const outcome = await d.deliverAll([redAlert('new', 'DB-03')])
expect(outcome.flushedFromQueue).toBe(1)
expect(outcome.delivered).toBe(1)
expect(outcome.pendingTotal).toBe(0)
})
})

// ---------- 服务层终态处理 ----------

function fixtureRun(id: string, abnormalDetail = '主备角色不符'): InspectionRun {
const items: InspectionRun['items'] = [
{
itemId: 'DB-01',
name: '集群状态',
component: 'DB',
tier: '必查',
execMode: 'parallel',
hosts: ['10.0.0.1'],
status: 'passed',
summary: 'Normal',
durationMs: 100
},
{
itemId: 'DB-02',
name: '主备角色',
component: 'DB',
tier: '必查',
execMode: 'parallel',
hosts: ['10.0.0.1'],
status: 'abnormal',
detail: abnormalDetail,
durationMs: 120
}
]
return {
id,
packageName: '金证做市商系统',
packageVersion: 'v20261213.01',
planId: 'premarket',
planLabel: '盘前套餐',
planRecommended: true,
executorName: 'stub',
status: 'finished',
startedAt: Date.now() - 60_000,
finishedAt: Date.now(),
items,
summary: { total: 2, planned: 2, passed: 1, abnormal: 1, notInspected: 0, pending: 0, running: 0}
}
}

describe('服务层终态处理（落盘/报告/投递/日报）', () => {
it('finalizeRun：结构化结果落盘可回读、历史按包可列、报告落盘可打开、红 alert 已投递', async () => {
const svc = new InspectionPackService({ packagesRoot: root})
const finalized = await svc.finalizeRun(fixtureRun('run-svc-1'))
expect(existsSync(path.join(root, 'runs', '金证做市商系统', 'run-svc-1.json'))).toBe(true)
expect(finalized.notify?.delivered).toBe(1)

const stored = await svc.getStoredRunResult('金证做市商系统', 'run-svc-1')
expect(stored?.items.find(i => i.itemId === 'DB-02')?.severity).toBe('red')
const history = await svc.listStoredRunResults('金证做市商系统')
expect(history.map(r => r.runId)).toEqual(['run-svc-1'])

const report = await svc.getRunReport('run-svc-1')
expect(report.markdown).toContain('巡检报告 · 金证做市商系统')
expect(report.markdown).toContain('DB-02')
expect(report.reportPath).toContain(path.join('reports', '金证做市商系统'))

// 第二轮同项仍异常 → 遗留：报告标注持续异常，且不重复投递即时 alert
const second = await svc.finalizeRun(fixtureRun('run-svc-2'))
expect(second.comparison.persistent.map(e => e.itemId)).toEqual(['DB-02'])
expect(second.notify?.delivered).toBe(0)
const report2 = await svc.getRunReport('run-svc-2')
expect(report2.markdown).toContain('持续异常、状态未变')
})

it('投递失败：alert 入队且报告明示「N 条通知待补发」；恢复后补发', async () => {
const blockedOutbox = path.join(root, 'blocked-outbox')
await writeFile(blockedOutbox, 'occupied')
const svc = new InspectionPackService({ packagesRoot: root, alertDir: blockedOutbox})
const finalized = await svc.finalizeRun(fixtureRun('run-svc-fail'))
expect(finalized.notify?.pendingTotal).toBe(1)
expect((await svc.listPendingAlerts()).count).toBe(1)
const report = await svc.getRunReport('run-svc-fail')
expect(report.markdown).toContain('通知待补发：1 条')

await rm(blockedOutbox)
await mkdir(blockedOutbox, { recursive: true})
expect(await svc.retryPendingAlerts()).toEqual({ flushed: 1, remaining: 0})
expect((await svc.listPendingAlerts()).count).toBe(0)
})

it('日报：当日轮次汇总投递一条；无轮次返回 null', async () => {
const svc = new InspectionPackService({ packagesRoot: root})
expect(await svc.dispatchDailyDigest()).toBeNull()
await svc.finalizeRun(fixtureRun('run-svc-daily'))
const digest = await svc.dispatchDailyDigest()
expect(digest?.kind).toBe('daily')
expect(digest?.title).toContain('1 轮')
const { readdirSync} = await import('node:fs')
const alertFiles = readdirSync(path.join(root, 'alerts', 'outbox')).filter(f =>
f.includes('-alert-daily-')
)
expect(alertFiles).toHaveLength(1)
})
})
