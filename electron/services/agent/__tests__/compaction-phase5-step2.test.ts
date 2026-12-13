/**
 * 压缩五期·第二步验收（段级降精 + 原地接力）。
 *
 * A 段级降精：
 * - 格式契约四处同步：解析 / 规范化 / 补丁 / 程序核对都认第五段「历史大意」；
 *   存量四段旧摘要往返逐字不变（增量格式：大意段为空不渲染）。
 * - 降精确定性：只搬逐字沿用旧小结的细段条目、份额与封顶按常量；
 *   未完成 / 关键原文永不动；程序核对对大意段豁免逐字补入。
 * - 存量兼容夹具：旧四段摘要作归档种子，增量压缩照常跑通、内容不丢、
 *   不凭空长出大意段；归档攒到 2 份后降精在管线里真实触发。
 *
 * B 原地接力（用户定的硬指标）：任务推到接近极限、留有明确未完成步骤清单，
 * 接力后新上下文第一回合就能按交接单逐项接上——断言步骤清单与关键现场值
 * 在接力包里逐字可达，钉死事实接力后仍逐字在场，归档编号续走、原文可取回。
 */
import { describe, it, expect, vi } from 'vitest'
import {
  parseStructuredSummary,
  renderStructuredSummary,
  normalizeStructuredSummary,
  hasStructuredSections,
  programmaticVerifySummary,
  parseSummaryPatch,
  applySummaryPatch,
  shouldDegradeSummary,
  degradeStructuredSummary,
  gistOneSentence
} from '../compaction-quality'
import {
  parseHandoverNote,
  renderHandoverNote,
  normalizeHandoverNote,
  hasHandoverSections,
  buildRelayMarker,
  parseRelayArchiveId,
  buildFallbackHandoverNote
} from '../context-relay'
import { ContextWindowManager, type ContextWindowDeps } from '../context-window'
import { dispatchContext } from '../tools/context'
import type { ToolExecutorConfig } from '../tools/types'
import type { AgentStep, AiProfile } from '@shared/types'
import type { AiMessage } from '../../ai.service'
import type { AgentRun } from '../types'

const user = (content: string): AiMessage => ({ role: 'user', content })
const asst = (content: string): AiMessage => ({ role: 'assistant', content })
const sys = (content: string): AiMessage => ({ role: 'system', content })
const asstTool = (id: string, body = ''): AiMessage => ({
  role: 'assistant',
  content: body,
  tool_calls: [{ id, type: 'function', function: { name: 'exec', arguments: '{}' } }]
})
const toolMsg = (id: string, content: string): AiMessage => ({ role: 'tool', tool_call_id: id, content })

function makeRun(messages: AiMessage[]): AgentRun {
  return {
    id: 'r-step2',
    originalUserRequest: 'phase5-step2',
    messages,
    steps: [],
    isRunning: false,
    aborted: false,
    pendingUserMessages: [],
    config: {} as AgentRun['config'],
    context: {} as AgentRun['context'],
    realtimeOutputBuffer: [],
    executionPhase: 'idle',
    taskMessageLog: []
  } as AgentRun
}

function makeManager(summarizeMessages?: ContextWindowDeps['summarizeMessages']) {
  const deps: ContextWindowDeps = {
    config: {
      getAiProfiles: () => [{ id: 'p1', contextLength: 40000 } as AiProfile],
      getActiveAiProfile: () => 'p1'
    },
    getProfileId: () => undefined,
    getLastPromptTokens: () => undefined,
    getLastCacheHitRate: () => undefined,
    reportUsage: vi.fn(),
    ...(summarizeMessages ? { summarizeMessages } : {}),
    minProactiveRangeTokens: 10
  }
  return new ContextWindowManager(deps)
}

// ==================== A1：大意段格式契约 ====================

const OLD_SUMMARY = [
  '## 已定事项',
  '- 付款双证齐全才算已付',
  '',
  '## 关键事实',
  '- 旧事实甲：服务器地址 10.94.10.21',
  '- 旧事实乙：机柜 C19/C20/C21 已交付',
  '',
  '## 未完成事项',
  '- 深圳 4 台 RFID 待补',
  '',
  '## 关键原文',
  '- 项目编号 IT2025164'
].join('\n')

const FIVE_SECTION_SUMMARY = [
  '## 已定事项',
  '- 付款双证齐全才算已付',
  '',
  '## 关键事实',
  '- 近期事实：VIP 端口已改回 2883',
  '',
  '## 未完成事项',
  '- 深圳 4 台 RFID 待补',
  '',
  '## 关键原文',
  '- 项目编号 IT2025164',
  '',
  '## 历史大意',
  '- 早期完成过五台闲置服务器的盘点与角色划分'
].join('\n')

describe('段级降精 — 格式契约四处同步', () => {
  it('存量四段旧摘要：解析出空大意段，渲染往返逐字不变', () => {
    const sections = parseStructuredSummary(OLD_SUMMARY)
    expect(sections.gist).toBe('')
    expect(sections.facts).toContain('10.94.10.21')
    expect(renderStructuredSummary(sections)).toBe(OLD_SUMMARY)
    expect(normalizeStructuredSummary(OLD_SUMMARY)).toBe(OLD_SUMMARY)
  })

  it('五段摘要：大意段可解析、往返逐字不变，normalize 不丢', () => {
    const sections = parseStructuredSummary(FIVE_SECTION_SUMMARY)
    expect(sections.gist).toBe('- 早期完成过五台闲置服务器的盘点与角色划分')
    expect(renderStructuredSummary(sections)).toBe(FIVE_SECTION_SUMMARY)
    expect(normalizeStructuredSummary(FIVE_SECTION_SUMMARY)).toBe(FIVE_SECTION_SUMMARY)
  })

  it('英文段标题同样认：Earlier history 解析为大意段', () => {
    const en = [
      '## Decided', '- D1', '',
      '## Key facts', '- F1', '',
      '## Open items', '- O1', '',
      '## Verbatim facts', '- V1', '',
      '## Earlier history', '- G1'
    ].join('\n')
    expect(parseStructuredSummary(en).gist).toBe('- G1')
    expect(hasStructuredSections(en)).toBe(true)
  })

  it('补丁可路由到大意段：补漏项按「历史大意」分组能落进去', () => {
    const patch = parseSummaryPatch([
      '## 补漏项',
      '### 历史大意',
      '- 早期还做过一次机房勘察',
      '',
      '## 纠正',
      '无'
    ].join('\n'))
    expect(patch.additions.gist).toEqual(['早期还做过一次机房勘察'])
    const applied = applySummaryPatch(OLD_SUMMARY, patch)
    expect(parseStructuredSummary(applied.summary).gist).toContain('早期还做过一次机房勘察')
  })

  it('程序核对豁免：只在大意段出现过的 token 不被补回关键原文', () => {
    const source = '巡检记录：节点地址 10.94.10.21，端口 2883，状态正常。'
    const summary = [
      '## 已定事项', '无', '',
      '## 关键事实', '无', '',
      '## 未完成事项', '无', '',
      '## 关键原文', '无', '',
      '## 历史大意', '- 早期巡检确认过节点 10.94.10.21 可达'
    ].join('\n')
    const result = programmaticVerifySummary(summary, source)
    expect(result.addedCount).toBe(0)
    expect(parseStructuredSummary(result.summary).verbatim).not.toContain('10.94.10.21')
    expect(parseStructuredSummary(result.summary).gist).toContain('10.94.10.21')
  })
})

// ==================== A2：降精纯逻辑 ====================

describe('段级降精 — 触发与搬移的确定性规则', () => {
  it('触发判定：归档 ≥2 份启用；覆盖率 <2% 启用；都不沾不启用', () => {
    expect(shouldDegradeSummary({ priorArchiveCount: 2, priorArchivedTokens: 100, summaryBudgetTokens: 2048 })).toBe(true)
    expect(shouldDegradeSummary({ priorArchiveCount: 1, priorArchivedTokens: 200_000, summaryBudgetTokens: 2048 })).toBe(true)
    expect(shouldDegradeSummary({ priorArchiveCount: 1, priorArchivedTokens: 50_000, summaryBudgetTokens: 2048 })).toBe(false)
    expect(shouldDegradeSummary({ priorArchiveCount: 0, priorArchivedTokens: 0, summaryBudgetTokens: 2048 })).toBe(false)
  })

  it('一句话化：短句原样、长句在句末标点断句、无标点硬截断', () => {
    expect(gistOneSentence('短句一条')).toBe('短句一条')
    const long = `这件事发生在很早之前，当时的处理过程包括先盘点再划分角色，最后形成了一份长长的清单和说明文档，细节很多。后面还有更多内容继续补充说明情况，包括第二次复核的记录、第三次确认的结论以及最终归档的编号与时间。`
    const gist = gistOneSentence(long)
    expect(gist.length).toBeLessThanOrEqual(81)
    expect(gist.endsWith('。') || gist.endsWith('…')).toBe(true)
    const noPunct = gistOneSentence('长'.repeat(200))
    expect(noPunct.endsWith('…')).toBe(true)
    expect(noPunct.length).toBeLessThanOrEqual(81)
  })

  it('未启用降精且无大意段：原样返回入参（存量零往返）', () => {
    const result = degradeStructuredSummary(OLD_SUMMARY, {
      previousSummary: OLD_SUMMARY,
      budgetChars: 1000,
      active: false
    })
    expect(result.summary).toBe(OLD_SUMMARY)
    expect(result.movedCount).toBe(0)
    expect(result.droppedCount).toBe(0)
  })

  it('启用但细段未超份额：不搬', () => {
    const result = degradeStructuredSummary(OLD_SUMMARY, {
      previousSummary: OLD_SUMMARY,
      budgetChars: 100_000,
      active: true
    })
    expect(result.summary).toBe(OLD_SUMMARY)
    expect(result.movedCount).toBe(0)
  })

  it('超份额才搬：只搬逐字沿用条目（最老先搬），新写条目与未完成/关键原文不动', () => {
    const oldLine = (n: number) => `- 旧事实第${n}条：这是从上次小结逐字沿用下来的一条事实记录，包含当时的地址与口径细节说明`
    const prevFacts = Array.from({ length: 14 }, (_, i) => oldLine(i + 1))
    const prev = [
      '## 已定事项', '- 旧决定：口径不再变', '',
      '## 关键事实', ...prevFacts, '',
      '## 未完成事项', '- 还差最后一步', '',
      '## 关键原文', '- 编号 IT2025164'
    ].join('\n')
    const current = [
      '## 已定事项', '- 旧决定：口径不再变', '',
      '## 关键事实', ...prevFacts, '- 本轮新写的事实：刚刚确认的新结论', '',
      '## 未完成事项', '- 还差最后一步', '',
      '## 关键原文', '- 编号 IT2025164'
    ].join('\n')
    // 预算 1000 字：细段份额 500；细段现状约 670 字 → 搬到份额内为止
    const result = degradeStructuredSummary(current, {
      previousSummary: prev,
      budgetChars: 1000,
      active: true
    })
    expect(result.movedCount).toBeGreaterThan(0)
    const sections = parseStructuredSummary(result.summary)
    // 被搬的进大意段（仍可读到内容），顺序从最老开始
    expect(sections.gist).toContain('旧事实第1条')
    // 本轮新写的不是逐字沿用，留在细段
    expect(sections.facts).toContain('本轮新写的事实')
    // 未完成与关键原文逐字不动
    expect(sections.open).toBe('- 还差最后一步')
    expect(sections.verbatim).toBe('- 编号 IT2025164')
    // 搬移后细段回到份额内（按段内容字数粗算）
    expect(sections.decided.length + sections.facts.length).toBeLessThanOrEqual(500 + 70)
  })

  it('大意段封顶：超限先一句话化、仍超限丢最老并计数，新行保留', () => {
    const gistLines = Array.from({ length: 10 }, (_, i) => `- 大意第${i + 1}条：这是一条比较长的早期大意记录内容`)
    const summary = [
      '## 已定事项', '无', '',
      '## 关键事实', '无', '',
      '## 未完成事项', '无', '',
      '## 关键原文', '无', '',
      '## 历史大意', ...gistLines
    ].join('\n')
    // 预算 600 字：大意段封顶 180；现状约 260 字 → 必须收敛
    const result = degradeStructuredSummary(summary, {
      previousSummary: null,
      budgetChars: 600,
      active: false
    })
    const sections = parseStructuredSummary(result.summary)
    expect(sections.gist.length).toBeLessThanOrEqual(180)
    expect(sections.gist).toContain('大意第10条')
    expect(sections.gist).not.toContain('大意第1条')
    expect(result.droppedCount).toBeGreaterThan(0)
  })
})

// ==================== A3：存量兼容 + 降精管线夹具 ====================

/** 生产形态的小结消息：标记头 + 摘要正文（钉死/目录块与本夹具无关，略） */
function summaryMessage(archiveId: string, summary: string): AiMessage {
  return asst(
    `[早期对话已压缩，归档 ID: "${archiveId}"。如需查看原始内容，请调用 recall(archive_id: "${archiveId}")。]\n\n${summary}`
  )
}

/** 一段带旧小结锚点的历史：任务甲已收尾，任务乙进行中、旧小结挂在乙的请求之后 */
function historyWithAnchor(archiveId: string, summary: string): AiMessage[] {
  return [
    sys('system'),
    user('任务甲：盘点五台闲置服务器'),
    asst('任务甲已完成，结论见小结。'),
    user('任务乙：接着做 OB 三节点部署'),
    summaryMessage(archiveId, summary),
    asstTool('t1', '开始部署'),
    toolMsg('t1', 'X'.repeat(3000)),
    asstTool('t2', ''),
    toolMsg('t2', 'Y'.repeat(3000)),
    asstTool('t3', ''),
    toolMsg('t3', 'Z'.repeat(3000)),
    asst('部署进行到一半')
  ]
}

describe('段级降精 — 存量兼容夹具：旧四段摘要继续可解析、可继续压缩', () => {
  it('一份旧归档时增量压缩照常跑通：旧内容不丢、不凭空长出大意段', async () => {
    const seen: Array<{ previousSummary?: string }> = []
    const summarize = vi.fn(async (opts: { incremental?: { previousSummary: string } }) => {
      seen.push({ previousSummary: opts.incremental?.previousSummary })
      return [
        '## 已定事项', '- 付款双证齐全才算已付', '',
        '## 关键事实',
        '- 旧事实甲：服务器地址 10.94.10.21',
        '- 旧事实乙：机柜 C19/C20/C21 已交付',
        '- 新事实：observer 已装完并验证通过', '',
        '## 未完成事项', '- 深圳 4 台 RFID 待补', '',
        '## 关键原文', '- 项目编号 IT2025164'
      ].join('\n')
    })
    const m = makeManager(summarize)
    const run = makeRun(historyWithAnchor('ca-1', OLD_SUMMARY))
    run.compressedArchives = [
      { id: 'ca-1', messages: [user('任务甲：盘点五台闲置服务器')], summary: OLD_SUMMARY, timestamp: 1 }
    ]

    const result = await m.userCompress(run)
    expect(result).not.toBeNull()
    // 增量锚点确实吃到了旧摘要原文
    expect(seen[0]?.previousSummary).toBe(OLD_SUMMARY)
    const newSummary = run.compressedArchives![run.compressedArchives!.length - 1].summary
    expect(hasStructuredSections(newSummary)).toBe(true)
    // 旧内容逐字还在
    expect(newSummary).toContain('旧事实甲：服务器地址 10.94.10.21')
    expect(newSummary).toContain('深圳 4 台 RFID 待补')
    // 降精未触发（只有 1 份旧归档、覆盖率不低）：不凭空多出第五段
    expect(newSummary).not.toContain('历史大意')
    expect(parseStructuredSummary(newSummary).gist).toBe('')
  })

  it('两份旧归档后降精在管线里真实触发：逐字沿用条目降入大意段，未完成/关键原文不动', async () => {
    const carried = (n: number) =>
      `- 沿用事实第${n}条：这是从上次小结逐字沿用下来的一条事实记录，包含当时的地址与口径细节说明文字`
    const prevFacts = Array.from({ length: 30 }, (_, i) => carried(i + 1))
    const prevSummary = [
      '## 已定事项', '- 旧决定：口径不再变', '',
      '## 关键事实', ...prevFacts, '',
      '## 未完成事项', '- 还差最后一步', '',
      '## 关键原文', '- 编号 IT2025164'
    ].join('\n')
    const summarize = vi.fn(async () =>
      [
        '## 已定事项', '- 旧决定：口径不再变', '',
        '## 关键事实', ...prevFacts, '- 本轮新事实：刚确认的结论', '',
        '## 未完成事项', '- 还差最后一步', '',
        '## 关键原文', '- 编号 IT2025164'
      ].join('\n')
    )
    const m = makeManager(summarize)
    const run = makeRun(historyWithAnchor('ca-2', prevSummary))
    run.compressedArchives = [
      { id: 'ca-1', messages: [user('更早的任务')], summary: '更早的小结', timestamp: 1 },
      { id: 'ca-2', messages: [user('任务甲：盘点五台闲置服务器')], summary: prevSummary, timestamp: 2 }
    ]

    const result = await m.userCompress(run)
    expect(result).not.toBeNull()
    const newSummary = run.compressedArchives![run.compressedArchives!.length - 1].summary
    const sections = parseStructuredSummary(newSummary)
    // 降精已触发：大意段出现且装着被降的老条目
    expect(sections.gist).toContain('沿用事实第1条')
    // 细段被收敛：关键事实段比模型原稿短
    expect(sections.facts.split('\n').length).toBeLessThan(prevFacts.length + 1)
    // 本轮新写的事实不被降精
    expect(sections.facts).toContain('本轮新事实：刚确认的结论')
    // 未完成 / 关键原文逐字不动
    expect(sections.open).toBe('- 还差最后一步')
    expect(sections.verbatim).toBe('- 编号 IT2025164')
  })
})

// ==================== B1：交接单与接力标记纯逻辑 ====================

describe('原地接力 — 交接单格式与标记', () => {
  const NOTE = [
    '## 当前任务目标', '给 OCP 配置备份策略，表单已打开', '',
    '## 已完成', '- 已进入备份策略页', '',
    '## 未完成步骤', '1. 选择策略类型为「全量备份」', '2. 填写保留天数后提交', '',
    '## 关键现场值', '- 策略名 OCP-BKP-DAILY'
  ].join('\n')

  it('四段解析/渲染往返逐字不变；英文标题同样认', () => {
    const sections = parseHandoverNote(NOTE)
    expect(sections.pending).toContain('填写保留天数后提交')
    expect(renderHandoverNote(sections)).toBe(NOTE)
    expect(normalizeHandoverNote(NOTE)).toBe(NOTE)
    const en = [
      '## Current goal', 'Set up backup', '',
      '## Done', 'None', '',
      '## Pending steps', '- Submit the form', '',
      '## Key values', 'None'
    ].join('\n')
    expect(parseHandoverNote(en).pending).toBe('- Submit the form')
  })

  it('认不出段的散文交接单原样保留，不强套结构', () => {
    const prose = '事情做到一半，剩下的看归档原文继续。'
    expect(hasHandoverSections(prose)).toBe(false)
    expect(normalizeHandoverNote(prose)).toBe(prose)
  })

  it('接力标记：构造与解析对得上，且不被小结锚点误认', () => {
    const marker = buildRelayMarker('ca-7')
    expect(parseRelayArchiveId(`${marker}\n\n正文`)).toBe('ca-7')
    expect(parseRelayArchiveId('[早期对话已压缩，归档 ID: "ca-7"。]')).toBeNull()
    expect(marker).toContain('recall')
  })

  it('模板兜底交接单：只陈述事实——目标取用户原话、未完成给出 recall 路径', () => {
    const note = buildFallbackHandoverNote({
      firstUserText: '给 OCP 配置备份策略',
      archivedMessageCount: 42,
      archiveId: 'ca-3'
    })
    const sections = parseHandoverNote(note)
    expect(sections.goal).toContain('给 OCP 配置备份策略')
    expect(sections.pending).toContain('recall(archive_id: "ca-3")')
    expect(sections.done).toContain('42 条对话已整体归档为 ca-3')
  })
})

// ==================== B2：接力夹具（用户硬指标） ====================

const PENDING_STEP_1 = '1. 在新建表单里选择策略类型为「全量备份」'
const PENDING_STEP_2 = '2. 填写保留天数 30 天后点「新建」提交'
const PROGRESS_MESSAGE = [
  '当前进度：已完成第 1 步（进入备份策略页）、第 2 步（选全量备份）。',
  '待办步骤：',
  PENDING_STEP_1,
  PENDING_STEP_2,
  '现场值：策略名 OCP-BKP-DAILY，目标库 obcluster，保留天数 30'
].join('\n')

/** 模拟模型读完对话后写交接单：待办与现场值从进度消息里逐字摘出来 */
function relaySummarize(opts: { conversation: AiMessage[]; format?: string }) {
  if (opts.format !== 'relay') return Promise.resolve('阶段小结：部署进行中。')
  const progress = opts.conversation
    .map(msg => (typeof msg.content === 'string' ? msg.content : ''))
    .find(c => c.includes('待办步骤：')) ?? ''
  const pending = progress.split('待办步骤：')[1]?.split('现场值：')[0]?.trim() ?? ''
  const values = progress.split('现场值：')[1]?.trim() ?? ''
  const goal = opts.conversation.find(msg => msg.role === 'user')?.content ?? ''
  return Promise.resolve([
    '## 当前任务目标', String(goal), '',
    '## 已完成', '- 已进入备份策略页', '- 已选全量备份', '',
    '## 未完成步骤', pending, '',
    '## 关键现场值', `- ${values}`
  ].join('\n'))
}

describe('原地接力 — 夹具：接近极限的任务接力后能逐项接上', () => {
  it('接力包逐字可达：未完成步骤、关键现场值、钉死事实全在场；归档编号续走、原文可取回', async () => {
    const m = makeManager(vi.fn(relaySummarize))
    const run = makeRun([
      sys('system'),
      user('给 OCP 配置备份策略，表单已经打开'),
      asstTool('a1', '打开备份策略页'),
      toolMsg('a1', 'P'.repeat(4000)),
      asstTool('a2', ''),
      toolMsg('a2', 'Q'.repeat(4000))
    ])
    // 钉死两条硬事实
    expect(m.pinFact(run, '备份策略口径：保留天数按 30 天执行', 'user').ok).toBe(true)
    expect(m.pinFact(run, '目标库编号：obcluster（MetaDB 所在集群）', 'model').ok).toBe(true)

    // 先正常压一次（生成 ca-1），证明接力编号是续走而不是从头
    run.messages.push(asstTool('a3', ''), toolMsg('a3', 'R'.repeat(4000)), asst('页面已就绪'))
    const compressed = await m.userCompress(run)
    expect(compressed?.archiveId).toBe('ca-1')

    // 任务继续推进到接近极限，留下明确的未完成步骤清单
    run.messages.push(
      asstTool('b1', '填写表单中'),
      toolMsg('b1', 'S'.repeat(5000)),
      asst(PROGRESS_MESSAGE)
    )

    const result = await m.relayContext(run)
    expect(result).not.toBeNull()
    expect(result!.archiveId).toBe('ca-2')
    expect(result!.freedTokens).toBeGreaterThan(0)

    // 新上下文只剩 system + 接力消息
    expect(run.messages.length).toBe(2)
    expect(run.messages[0].role).toBe('system')
    const relayMessage = run.messages[1]
    expect(relayMessage.role).toBe('assistant')
    const content = String(relayMessage.content)
    expect(parseRelayArchiveId(content)).toBe('ca-2')

    // 硬指标一：未完成步骤在接力包里逐字可达（接力后第一回合只看得到这条消息）
    expect(content).toContain(PENDING_STEP_1)
    expect(content).toContain(PENDING_STEP_2)
    // 硬指标二：关键现场值逐字可达
    expect(content).toContain('策略名 OCP-BKP-DAILY，目标库 obcluster，保留天数 30')
    // 硬指标三：钉死事实接力后仍逐字在场
    expect(content).toContain('备份策略口径：保留天数按 30 天执行')
    expect(content).toContain('目标库编号：obcluster（MetaDB 所在集群）')
    // 交接单本身可解析、未完成段与原文逐字一致
    const handover = parseHandoverNote(result!.handover)
    expect(handover.pending).toContain(PENDING_STEP_1)
    expect(handover.pending).toContain(PENDING_STEP_2)
    expect(handover.values).toContain('OCP-BKP-DAILY')

    // 归档：编号续走、交接单即归档摘要、接力前原文整段在归档里可取回
    const archive = run.compressedArchives!.find(a => a.id === 'ca-2')!
    expect(archive.summary).toBe(result!.handover)
    const archivedText = archive.messages.map(msg => String(msg.content ?? '')).join('\n')
    expect(archivedText).toContain('给 OCP 配置备份策略，表单已经打开')
    expect(archivedText).toContain('待办步骤：')
    // 归档目录随接力消息附带，两份归档都列得到
    expect(content).toContain('ca-1')
    expect(content).toContain('ca-2')
  })

  it('coverToIndex 之后的新消息原样保留（排队接力的换入形态）', async () => {
    const m = makeManager(vi.fn(relaySummarize))
    const run = makeRun([
      sys('system'),
      user('给 OCP 配置备份策略，表单已经打开'),
      asst(PROGRESS_MESSAGE)
    ])
    const coverToIndex = run.messages.length
    run.messages.push(user('继续'))
    const result = await m.relayContext(run, { coverToIndex })
    expect(result).not.toBeNull()
    expect(run.messages.length).toBe(3)
    expect(parseRelayArchiveId(String(run.messages[1].content))).toBe(result!.archiveId)
    expect(run.messages[2]).toEqual({ role: 'user', content: '继续' })
  })

  it('摘要服务不可用时走模板兜底：接力照样成立、原文归档可取回', async () => {
    const m = makeManager(vi.fn(async () => null))
    const run = makeRun([
      sys('system'),
      user('给 OCP 配置备份策略，表单已经打开'),
      asst(PROGRESS_MESSAGE)
    ])
    const result = await m.relayContext(run)
    expect(result).not.toBeNull()
    expect(result!.handover).toContain('recall(archive_id: "ca-1")')
    expect(parseHandoverNote(result!.handover).goal).toContain('给 OCP 配置备份策略')
    expect(run.compressedArchives).toHaveLength(1)
  })

  it('没有真实用户消息时不接力（返回 null、历史不动）', async () => {
    const m = makeManager(vi.fn(relaySummarize))
    const run = makeRun([sys('system'), asst('只有系统与助手')])
    expect(await m.relayContext(run)).toBeNull()
    expect(run.messages).toHaveLength(2)
    expect(run.compressedArchives ?? []).toHaveLength(0)
  })
})

// ==================== B3：context 工具 relay 动作 ====================

function makeExecutor(overrides?: Partial<ToolExecutorConfig>): ToolExecutorConfig & { steps: AgentStep[] } {
  const steps: AgentStep[] = []
  return {
    steps,
    addStep: (step: Partial<AgentStep>) => {
      const created = { id: `s${steps.length}`, timestamp: Date.now(), ...step } as AgentStep
      steps.push(created)
      return created
    },
    updateStep: vi.fn(),
    removeStep: vi.fn(),
    ...overrides
  } as ToolExecutorConfig & { steps: AgentStep[] }
}

describe('原地接力 — context 工具 relay 动作只排队', () => {
  it('排上队：返回写明本回合收口后执行、不要再开长操作', async () => {
    const requestContextRelay = vi.fn().mockReturnValue(true)
    const executor = makeExecutor({ requestContextRelay })
    const result = await dispatchContext({ action: 'relay', summary: '交接时带上表单现状' }, executor)
    expect(result.success).toBe(true)
    expect(requestContextRelay).toHaveBeenCalledWith('交接时带上表单现状')
    expect(result.output).toContain('已排队')
    expect(result.output).toContain('不要再开启新的长操作')
  })

  it('没接通入口：如实失败，不假装排上队', async () => {
    const executor = makeExecutor()
    const result = await dispatchContext({ action: 'relay' }, executor)
    expect(result.success).toBe(false)
    expect(result.error).toContain('没有接通原地接力入口')
  })
})
