/**
* 后台压缩（压缩三期）测试：压缩搬到会话外面做——回合结束拍快照、回合外写小结、
* 下一回合边界校验换入。
*
* 覆盖：
* - 完整流程：触发规划 → 后台生成 → 快照后新增消息 → 边界换入 → 后续回合序列合法
* - 换入产物与回合内主动压缩同格式（小结消息标记、归档结构一致）
* - 前缀被改动 / 被截断 → 结果作废（stale），历史逐字不变、无归档产生
* - 摘要生成失败 → 既有模板兜底，流程不落空；Agent 侧生成抛错 → 任务清掉、零副作用
* - single-flight：一个任务在途/待换入时，后续触发合并忽略
* - 会话清理（cleanup）取消在途任务：迟到的摘要结果作废
* - 开关：关掉时不触发；配置缺失/子智能体按不开处理
*/
import { describe, it, expect, vi} from 'vitest'
import {
ContextWindowManager,
backgroundSnapshotMatches,
type ContextWindowDeps
} from '../context-window'
import { Conversation} from '../../conversation/conversation'
import { Agent} from '../agent'
import type { AiMessage} from '../../ai.service'
import type { AgentRun} from '../types'
import type { AiProfile} from '@shared/types'

const SUMMARY = '任务1、任务2的巡检结论与待办。'

function makeRun(messages: AiMessage[]): AgentRun {
return {
id: 'r-bg',
originalUserRequest: 'bg',
messages,
steps: [],
isRunning: false,
aborted: false,
pendingUserMessages: [],
config: {} as AgentRun['config'],
context: {} as AgentRun['context'],
realtimeOutputBuffer: [],
executionPhase: 'idle',
taskMessageLog: [],
compressedArchives: []
} as AgentRun
}

function makeManager(opts?: {
contextLength?: number
summarize?: ContextWindowDeps['summarizeMessages']
}) {
const conv = Conversation.create({ agentKey: 'tab-bgcompact', terminalType: 'assistant'})
const deps: ContextWindowDeps = {
config: {
getAiProfiles: () => [{ id: 'p1', contextLength: opts?.contextLength?? 20000} as AiProfile],
getActiveAiProfile: () => 'p1'
},
getProfileId: () => undefined,
getLastPromptTokens: () => conv.lastPromptTokens,
getLastCacheHitRate: () => undefined,
reportUsage: vi.fn(),
invalidateTokenAnchor: () => conv.setLastPromptTokens(undefined),
measureMessageRange: (from, to) => conv.measureMessageRange(from, to),
summarizeMessages: opts?.summarize?? vi.fn().mockResolvedValue(SUMMARY),
// 本文件验的是三期机制本身（快照/换入/作废）：四期质量管线全关，
// 摘要逐字透传；四期行为由 compaction-quality.test.ts 覆盖
getCompactionQualityFlags: () => ({ chunking: false, structured: false, verify: false, rolling: false }),
minProactiveRangeTokens: 500
}
return { manager: new ContextWindowManager(deps), conv}
}

/** 一段巡检型长历史：两个任务、每件 6 轮大块工具输出 */
function buildHistory(): AiMessage[] {
const msgs: AiMessage[] = [{ role: 'system', content: 'S'.repeat(4000)}]
for (const n of [1, 2]) {
msgs.push({ role: 'user', content: `任务${n}：巡检第 ${n} 批主机`})
for (let i = 0; i < 6; i++) {
msgs.push({
role: 'assistant',
content: '',
tool_calls: [{ id: `t${n}c${i}`, type: 'function', function: { name: 'exec', arguments: '{}'}}]
})
msgs.push({ role: 'tool', tool_call_id: `t${n}c${i}`, content: `主机输出 ${'X'.repeat(3000)}`})
}
msgs.push({ role: 'assistant', content: `任务${n}完成：结论若干`})
}
return msgs
}

function assertSequenceValid(messages: AiMessage[]) {
const declared = new Set(messages.flatMap(m => (m.tool_calls?? []).map(c => c.id)))
for (let i = 0; i < messages.length; i++) {
const msg = messages[i]
if (msg.role === 'tool') {
expect(declared.has(msg.tool_call_id!), `孤儿 tool ${msg.tool_call_id}`).toBe(true)
}
if (msg.role === 'system') expect(i, 'system 不在最前').toBe(0)
if (i > 0 && msg.role === 'user') {
expect(messages[i - 1].role, '连续两条 user').not.toBe('user')
}
}
}

describe('后台压缩 — 计划与换入（ContextWindowManager）', () => {
it('完整流程：快照后新增的消息在换入后完整保留，序列合法', async () => {
const { manager} = makeManager()
const history = buildHistory()
const run1 = makeRun(history)
const plan = manager.planBackgroundCompaction(run1)
expect(plan).not.toBeNull()
// 计划不改动原历史
expect(run1.messages).toBe(history)
expect(run1.messages.length).toBe(history.length)

const summary = await manager.generateBackgroundSummary(plan!)
expect(summary).toBe(SUMMARY)

// 下一回合：新 system + 快照历史（逐字）+ 快照后新增的最终回复与新 user 消息
const nextMessages: AiMessage[] = [
{ role: 'system', content: 'S'.repeat(4000)},
...JSON.parse(JSON.stringify(plan!.snapshotMessages.slice(1))),
{ role: 'assistant', content: '任务2最终回复（快照后补记）'},
{ role: 'user', content: '任务3：继续巡检'}
]
const run2 = makeRun(nextMessages)
run2.compressedArchives = run1.compressedArchives
const outcome = manager.applyBackgroundCompaction(run2, plan!, summary)
expect(outcome.status).toBe('applied')
if (outcome.status === 'applied') {
expect(outcome.result.freedTokens).toBeGreaterThan(0)
}
// 小结消息按既有格式出现
const summaryMsg = run2.messages.find(m => m.content?.includes('早期对话已压缩'))
expect(summaryMsg).toBeDefined()
expect(summaryMsg!.content).toContain(SUMMARY)
// 快照后新增的两条逐字保留
expect(run2.messages.some(m => m.content === '任务2最终回复（快照后补记）')).toBe(true)
expect(run2.messages.some(m => m.content === '任务3：继续巡检')).toBe(true)
// 归档已生成，原文可取回
expect(run2.compressedArchives?.length).toBe(1)
expect(run2.compressedArchives![0].summary).toBe(SUMMARY)
assertSequenceValid(run2.messages)
})

it('换入产物与回合内主动压缩同格式', async () => {
const { manager: mA} = makeManager()
const runA = makeRun(buildHistory())
const inTurn = await mA.proactiveCompress(runA)
expect(inTurn).not.toBeNull()

const { manager: mB} = makeManager()
const history = buildHistory()
const runB1 = makeRun(history)
const plan = mB.planBackgroundCompaction(runB1)!
const summary = await mB.generateBackgroundSummary(plan)
const runB2 = makeRun([
{ role: 'system', content: 'S'.repeat(4000)},
...JSON.parse(JSON.stringify(plan.snapshotMessages.slice(1)))
])
runB2.compressedArchives = runB1.compressedArchives
const outcome = mB.applyBackgroundCompaction(runB2, plan, summary)
expect(outcome.status).toBe('applied')

const summaryOf = (msgs: AiMessage[]) => msgs.find(m => m.content?.includes('早期对话已压缩'))!.content
expect(summaryOf(runB2.messages)).toBe(summaryOf(runA.messages))
expect(runB2.compressedArchives![0].summary).toBe(runA.compressedArchives![0].summary)
expect(runB2.compressedArchives![0].messages.length).toBe(runA.compressedArchives![0].messages.length)
expect(runB2.compressedArchives![0].id).toMatch(/^ca-\d+$/)
})

it('前缀被改动 → stale，历史逐字不变、无归档', async () => {
const { manager} = makeManager()
const run1 = makeRun(buildHistory())
const plan = manager.planBackgroundCompaction(run1)!
const summary = await manager.generateBackgroundSummary(plan)

const tampered: AiMessage[] = JSON.parse(JSON.stringify(plan.snapshotMessages))
tampered[3] = {...tampered[3], content: '被人改过的内容'}
const run2 = makeRun(tampered)
const before = JSON.stringify(run2.messages)
const outcome = manager.applyBackgroundCompaction(run2, plan, summary)
expect(outcome.status).toBe('stale')
expect(JSON.stringify(run2.messages)).toBe(before)
expect(run2.compressedArchives?.length?? 0).toBe(0)
})

it('前缀被截断（当前历史短于快照） → stale', async () => {
const { manager} = makeManager()
const run1 = makeRun(buildHistory())
const plan = manager.planBackgroundCompaction(run1)!
const summary = await manager.generateBackgroundSummary(plan)
const run2 = makeRun(plan.snapshotMessages.slice(0, 5))
expect(manager.applyBackgroundCompaction(run2, plan, summary).status).toBe('stale')
})

it('摘要生成失败 → 回退既有固定模板，流程不落空', async () => {
const { manager} = makeManager({
summarize: vi.fn().mockRejectedValue(new Error('model down'))
})
const run1 = makeRun(buildHistory())
const plan = manager.planBackgroundCompaction(run1)!
const summary = await manager.generateBackgroundSummary(plan)
expect(summary).toContain('系统主动压缩')
const run2 = makeRun(JSON.parse(JSON.stringify(plan.snapshotMessages)))
run2.compressedArchives = run1.compressedArchives
expect(manager.applyBackgroundCompaction(run2, plan, summary).status).toBe('applied')
})

it('可压缩范围太小 → 不出计划', () => {
const { manager} = makeManager()
const run = makeRun([
{ role: 'system', content: 'sys'},
{ role: 'user', content: '一句话任务'},
{ role: 'assistant', content: '答复'}
])
expect(manager.planBackgroundCompaction(run)).toBeNull()
})
})

describe('backgroundSnapshotMatches', () => {
it('缓存断点标记差异不算改动；正文改动算', () => {
const snapshot: AiMessage[] = [
{ role: 'system', content: 'old system'},
{ role: 'user', content: '你好'},
{ role: 'assistant', content: '答复', _cacheBreakpoint: true} as AiMessage
]
const current: AiMessage[] = [
{ role: 'system', content: 'new system prompt（重新生成）'},
{ role: 'user', content: '你好'},
{ role: 'assistant', content: '答复'},
{ role: 'user', content: '新消息'}
]
expect(backgroundSnapshotMatches(current, snapshot)).toBe(true)
const changed = current.map(m => ({...m}))
changed[1] = { role: 'user', content: '改过了'}
expect(backgroundSnapshotMatches(changed, snapshot)).toBe(false)
})
})

/** 把 Agent 当普通对象拼出来，只装后台压缩用到的字段（沿用 aging 测试的做法） */
function bareAgent(overrides: Record<string, unknown>): Record<string, any> {
const agent = Object.create(Agent.prototype) as Record<string, any>
agent.services = { configService: { isBackgroundCompactionEnabled: () => true}}
agent._isSubAgent = false
agent._sessionDiscarded = false
agent._agentId = 'agent-bg'
agent._backgroundWatches = new Set()
agent._userDismissedSkills = new Set()
agent._loadedUserSkillIds = new Set()
Object.assign(agent, overrides)
return agent
}

function deferred<T>() {
let resolve!: (v: T) => void
let reject!: (e: unknown) => void
const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej})
return { promise, resolve, reject}
}

const flush = () => new Promise(r => setTimeout(r, 0))

describe('后台压缩 — Agent 接线', () => {
it('开关三态：开才触发；关、配置缺失、子智能体都不触发', async () => {
const plan = { snapshotMessages: [], snapshotChars: 0}
const mkManager = () => ({
shouldProactiveCompress: vi.fn().mockReturnValue(true),
planBackgroundCompaction: vi.fn().mockReturnValue(plan),
generateBackgroundSummary: vi.fn().mockResolvedValue('小结')
})
const conversation = { getCachePrefix: () => [{ role: 'user', content: 'x'}]}
const run = makeRun([])

const on = bareAgent({ _contextWindow: mkManager(), _conversation: conversation})
on.maybeStartBackgroundCompaction(run)
expect(on._contextWindow.planBackgroundCompaction).toHaveBeenCalledTimes(1)
await flush()

const off = bareAgent({
_contextWindow: mkManager(),
_conversation: conversation,
services: { configService: { isBackgroundCompactionEnabled: () => false}}
})
off.maybeStartBackgroundCompaction(run)
expect(off._contextWindow.planBackgroundCompaction).not.toHaveBeenCalled()

const missing = bareAgent({
_contextWindow: mkManager(),
_conversation: conversation,
services: { configService: {}}
})
missing.maybeStartBackgroundCompaction(run)
expect(missing._contextWindow.planBackgroundCompaction).not.toHaveBeenCalled()

const sub = bareAgent({ _contextWindow: mkManager(), _conversation: conversation, _isSubAgent: true})
sub.maybeStartBackgroundCompaction(run)
expect(sub._contextWindow.planBackgroundCompaction).not.toHaveBeenCalled()
})

it('single-flight：在途或待换入时，后续触发合并忽略', async () => {
const d = deferred<string>()
const manager = {
shouldProactiveCompress: vi.fn().mockReturnValue(true),
planBackgroundCompaction: vi.fn().mockReturnValue({ snapshotMessages: [1], snapshotChars: 10}),
generateBackgroundSummary: vi.fn().mockReturnValue(d.promise)
}
const agent = bareAgent({
_contextWindow: manager,
_conversation: { getCachePrefix: () => [{ role: 'user', content: 'x'}]}
})
const run = makeRun([])
agent.maybeStartBackgroundCompaction(run)
agent.maybeStartBackgroundCompaction(run)
expect(manager.planBackgroundCompaction).toHaveBeenCalledTimes(1)
d.resolve('小结')
await flush()
// 已就绪待换入，仍算占用：再触发仍忽略
agent.maybeStartBackgroundCompaction(run)
expect(manager.planBackgroundCompaction).toHaveBeenCalledTimes(1)
expect(agent._bgCompactionJob?.state).toBe('ready')
})

it('生成抛错 → 任务清掉、无待换入结果', async () => {
const manager = {
shouldProactiveCompress: vi.fn().mockReturnValue(true),
planBackgroundCompaction: vi.fn().mockReturnValue({ snapshotMessages: [1], snapshotChars: 10}),
generateBackgroundSummary: vi.fn().mockRejectedValue(new Error('boom'))
}
const agent = bareAgent({
_contextWindow: manager,
_conversation: { getCachePrefix: () => [{ role: 'user', content: 'x'}]}
})
agent.maybeStartBackgroundCompaction(makeRun([]))
await flush()
expect(agent._bgCompactionJob).toBeUndefined()
})

it('cleanup 取消在途任务：迟到的摘要结果作废', async () => {
const d = deferred<string>()
const manager = {
shouldProactiveCompress: vi.fn().mockReturnValue(true),
planBackgroundCompaction: vi.fn().mockReturnValue({ snapshotMessages: [1], snapshotChars: 10}),
generateBackgroundSummary: vi.fn().mockReturnValue(d.promise)
}
const agent = bareAgent({
_contextWindow: manager,
_conversation: { getCachePrefix: () => [{ role: 'user', content: 'x'}]}
})
agent.maybeStartBackgroundCompaction(makeRun([]))
expect(agent._bgCompactionJob).toBeDefined()
agent.cleanup()
expect(agent._bgCompactionJob).toBeUndefined()
d.resolve('迟到的小结')
await flush()
expect(agent._bgCompactionJob).toBeUndefined()
})

it('端到端：回合结束触发 → 下一回合组装前换入并落盘', async () => {
const { manager, conv} = makeManager({ contextLength: 12000})
const history = buildHistory()
conv.recordPromptUsage(history.length, manager.estimateTotalTokens(history))
const conversation = {
getCachePrefix: () => history,
setWorkingContext: vi.fn(),
adoptCompressedArchives: vi.fn()
}
const agent = bareAgent({ _contextWindow: manager, _conversation: conversation})
agent.saveCheckpoint = vi.fn()

const run1 = makeRun(history)
agent.maybeStartBackgroundCompaction(run1)
await flush()
await flush()
expect(agent._bgCompactionJob?.state).toBe('ready')

const nextMessages: AiMessage[] = [
{ role: 'system', content: 'S'.repeat(4000)},
...JSON.parse(JSON.stringify(history.slice(1))),
{ role: 'assistant', content: '任务2最终回复（快照后补记）'},
{ role: 'user', content: '任务3：继续巡检'}
]
const run2 = makeRun(nextMessages)
run2.compressedArchives = run1.compressedArchives
agent.applyPendingBackgroundCompaction(run2)
expect(agent._bgCompactionJob).toBeUndefined()
expect(run2.messages.some(m => m.content?.includes('早期对话已压缩'))).toBe(true)
expect(run2.messages.some(m => m.content === '任务3：继续巡检')).toBe(true)
expect(conversation.setWorkingContext).toHaveBeenCalledTimes(1)
expect(conversation.adoptCompressedArchives).toHaveBeenCalledTimes(1)
expect(agent.saveCheckpoint).toHaveBeenCalledTimes(1)
assertSequenceValid(run2.messages)
// 再调一次无待换入结果，不重复换入
agent.applyPendingBackgroundCompaction(run2)
expect(conversation.setWorkingContext).toHaveBeenCalledTimes(1)
})
})
