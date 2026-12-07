/**
 * 压缩四期管线测试（ContextWindowManager + Agent 接线）：
 * 分块并行触发/占位/回退、结构化与校验的开关行为、滚动预摘要的计划与
 * 锚点采用、Agent 侧滚动任务的存取与取消，外加一个保真样本实测——
 * 植入已知关键事实的长会话跑完整管线，逐项核对终版摘要。
 *
 * 模型一律用确定性 fake：按 purpose 分发、按段落标记返回预设摘要，
 * 缺陷（数值写错、漏项、假事实）是故意植入的，验的是管线能不能
 * 把它们纠回来/补回来/剔出去。
 */
import { describe, it, expect, vi } from 'vitest'
import { ContextWindowManager, type ContextWindowDeps } from '../context-window'
import { parseStructuredSummary, renderStructuredSummary, type CompactionQualityFlags } from '../compaction-quality'
import { Conversation } from '../../conversation/conversation'
import { Agent } from '../agent'
import type { AiMessage } from '../../ai.service'
import type { AgentRun } from '../types'
import type { AiProfile } from '@shared/types'

const ALL_ON: CompactionQualityFlags = { chunking: true, structured: true, verify: true, rolling: true }
const ALL_OFF: CompactionQualityFlags = { chunking: false, structured: false, verify: false, rolling: false }

function makeRun(messages: AiMessage[]): AgentRun {
  return {
    id: 'r-cq',
    originalUserRequest: 'cq',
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
  summarize?: ContextWindowDeps['summarizeMessages']
  summarizeSegment?: ContextWindowDeps['summarizeSegment']
  flags?: CompactionQualityFlags
  tunables?: ContextWindowDeps['compactionQualityTunables']
  rollingAnchor?: ContextWindowDeps['getRollingSummaryAnchor']
  onRefreshMemory?: () => void
}) {
  const conv = Conversation.create({ agentKey: 'tab-compact4', terminalType: 'assistant' })
  const deps: ContextWindowDeps = {
    config: {
      getAiProfiles: () => [{ id: 'p1', contextLength: 200000 } as AiProfile],
      getActiveAiProfile: () => 'p1'
    },
    getProfileId: () => undefined,
    getLastPromptTokens: () => conv.lastPromptTokens,
    getLastCacheHitRate: () => undefined,
    reportUsage: vi.fn(),
    invalidateTokenAnchor: () => conv.setLastPromptTokens(undefined),
    measureMessageRange: (from, to) => conv.measureMessageRange(from, to),
    summarizeMessages: opts?.summarize ?? vi.fn().mockResolvedValue('单遍小结'),
    summarizeSegment: opts?.summarizeSegment,
    refreshMemoryBeforeHandoff: opts?.onRefreshMemory,
    getRollingSummaryAnchor: opts?.rollingAnchor,
    getCompactionQualityFlags: () => opts?.flags ?? ALL_ON,
    compactionQualityTunables: opts?.tunables,
    minProactiveRangeTokens: 100
  }
  return { manager: new ContextWindowManager(deps), conv }
}

const pad = (head: string, n: number) => head + 'x'.repeat(Math.max(0, n - head.length))

/** 一组执行步骤：assistant 工具调用 + 大块工具输出（事实句在开头，瘦身摘录留得住） */
function stepGroup(id: string, facts: string, size: number): AiMessage[] {
  return [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'exec', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: pad(`${facts}\n`, size) }
  ]
}

/** 当前任务里放 groups 组待摘步骤 + 2 组保留步骤的历史 */
function buildHistory(groups: AiMessage[][]): AiMessage[] {
  return [
    { role: 'system', content: 'S'.repeat(200) },
    { role: 'user', content: '当前任务：做一轮详细巡检' },
    ...groups.flat(),
    ...stepGroup('keep1', '保留轮一', 100),
    ...stepGroup('keep2', '保留轮二', 100),
    { role: 'assistant', content: '巡检结论' }
  ]
}

describe('分块并行管线', () => {
  const tunables = { chunkThresholdChars: 3000, chunkMaxChars: 2000, chunkConcurrency: 2 }

  function chunkingSegmentFake(calls: string[]) {
    return vi.fn(async (opts: { conversation: AiMessage[]; instruction: string; purpose: string }) => {
      calls.push(opts.purpose)
      if (opts.purpose.startsWith('Compaction chunk summary')) return '块摘要内容'
      if (opts.purpose === 'Compaction chunk merge') {
        return '## 已定事项\n无\n\n## 关键事实\n合并后的事实\n\n## 未完成事项\n无\n\n## 关键原文\n无'
      }
      return null
    })
  }

  it('段超阈值时切块并行：块调用多次、合并一次、记忆刷新补调、单遍不走', async () => {
    const calls: string[] = []
    const refresh = vi.fn()
    const summarize = vi.fn().mockResolvedValue('单遍小结')
    const { manager } = makeManager({
      summarize,
      summarizeSegment: chunkingSegmentFake(calls),
      tunables,
      onRefreshMemory: refresh
    })
    const groups = [1, 2, 3, 4].map(i => stepGroup(`g${i}`, `段${i}事实`, 1800))
    const run = makeRun(buildHistory(groups))
    const result = await manager.proactiveCompress(run)
    expect(result).not.toBeNull()
    expect(calls.filter(p => p.startsWith('Compaction chunk summary')).length).toBeGreaterThanOrEqual(2)
    expect(calls.filter(p => p === 'Compaction chunk merge')).toHaveLength(1)
    expect(summarize).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(run.compressedArchives![0].summary).toContain('合并后的事实')
  })

  it('某块失败降级为原文摘录占位，合并材料里明示', async () => {
    const mergeMaterials: string[] = []
    let chunkCalls = 0
    const summarizeSegment = vi.fn(async (opts: { conversation: AiMessage[]; instruction: string; purpose: string }) => {
      if (opts.purpose.startsWith('Compaction chunk summary')) {
        chunkCalls++
        return chunkCalls === 2 ? null : '块摘要内容'
      }
      if (opts.purpose === 'Compaction chunk merge') {
        mergeMaterials.push(opts.conversation.map(m => m.content ?? '').join('\n'))
        return '合并小结'
      }
      return null
    })
    const { manager } = makeManager({ summarizeSegment, tunables, flags: { ...ALL_ON, verify: false } })
    const groups = [1, 2, 3].map(i => stepGroup(`f${i}`, `段${i}事实`, 1800))
    const run = makeRun(buildHistory(groups))
    const result = await manager.proactiveCompress(run)
    expect(result).not.toBeNull()
    expect(mergeMaterials[0]).toContain('摘要失败')
    expect(run.compressedArchives![0].summary).toContain('合并小结')
  })

  it('合并失败回退单遍', async () => {
    const summarizeSegment = vi.fn(async (opts: { purpose: string }) => {
      if (opts.purpose.startsWith('Compaction chunk summary')) return '块摘要内容'
      return null // 合并与校验都拿不到
    })
    const summarize = vi.fn().mockResolvedValue('单遍兜底小结')
    const { manager } = makeManager({ summarize, summarizeSegment, tunables, flags: { ...ALL_ON, verify: false } })
    const groups = [1, 2, 3].map(i => stepGroup(`m${i}`, `段${i}事实`, 1800))
    const run = makeRun(buildHistory(groups))
    const result = await manager.proactiveCompress(run)
    expect(result).not.toBeNull()
    expect(summarize).toHaveBeenCalled()
    expect(run.compressedArchives![0].summary).toContain('单遍兜底小结')
  })

  it('小历史不切块：走单遍，块调用零次', async () => {
    const summarizeSegment = vi.fn().mockResolvedValue(null)
    const summarize = vi.fn().mockResolvedValue('单遍小结正文')
    const { manager } = makeManager({ summarize, summarizeSegment, tunables, flags: { ...ALL_ON, verify: false } })
    const groups = [stepGroup('s1', '一小段事实', 300)]
    const run = makeRun(buildHistory(groups))
    const result = await manager.proactiveCompress(run)
    expect(result).not.toBeNull()
    expect(summarizeSegment).not.toHaveBeenCalled()
    expect(summarize).toHaveBeenCalled()
  })
})

describe('结构化与校验的开关行为', () => {
  it('结构化开：summarizeMessages 收到 format=structured，散文产物被规范化四段', async () => {
    let seenFormat: string | undefined = 'unset'
    const summarize = vi.fn(async (opts: { format?: string }) => {
      seenFormat = opts.format
      return '散文小结一句。'
    })
    const { manager } = makeManager({ summarize, flags: { ...ALL_ON, chunking: false, verify: false } })
    const run = makeRun(buildHistory([stepGroup('a1', '事实', 300)]))
    await manager.proactiveCompress(run)
    expect(seenFormat).toBe('structured')
    const summary = run.compressedArchives![0].summary
    expect(summary).toContain('## 已定事项')
    expect(summary).toContain('散文小结一句')
  })

  it('全关：与三期逐字一致（无 format、无规范化、无核对补入）', async () => {
    const summarize = vi.fn().mockResolvedValue('三期小结原文')
    const summarizeSegment = vi.fn().mockResolvedValue(null)
    const { manager } = makeManager({ summarize, summarizeSegment, flags: ALL_OFF })
    // 源里有 IP，草稿里没有：全关时程序核对也不许补
    const run = makeRun(buildHistory([stepGroup('a1', '主机 10.9.9.9 在线', 300)]))
    await manager.proactiveCompress(run)
    expect(run.compressedArchives![0].summary).toBe('三期小结原文')
    expect(summarizeSegment).not.toHaveBeenCalled()
  })

  it('校验关：模型校验不调、程序核对也不做', async () => {
    const summarize = vi.fn().mockResolvedValue('草稿里没有那个 IP')
    const summarizeSegment = vi.fn().mockResolvedValue(null)
    const { manager } = makeManager({
      summarize,
      summarizeSegment,
      flags: { ...ALL_ON, chunking: false, verify: false }
    })
    const run = makeRun(buildHistory([stepGroup('a1', '主机 10.9.9.9 在线', 300)]))
    await manager.proactiveCompress(run)
    expect(summarizeSegment).not.toHaveBeenCalled()
    expect(run.compressedArchives![0].summary).not.toContain('10.9.9.9')
  })

  it('校验调用抛错：用未校验版，程序核对仍兜底补入', async () => {
    const summarize = vi.fn().mockResolvedValue('## 已定事项\n无\n\n## 关键事实\n主机在线。\n\n## 未完成事项\n无\n\n## 关键原文\n无')
    const summarizeSegment = vi.fn().mockRejectedValue(new Error('verify boom'))
    const { manager } = makeManager({ summarize, summarizeSegment, flags: { ...ALL_ON, chunking: false } })
    const run = makeRun(buildHistory([stepGroup('a1', '主机 10.9.9.9 在线', 300)]))
    const result = await manager.proactiveCompress(run)
    expect(result).not.toBeNull()
    expect(run.compressedArchives![0].summary).toContain('10.9.9.9')
  })
})

describe('滚动预摘要（manager 层）', () => {
  const tunables = { rollingGrowthChars: 1000 }

  it('增长不足不滚；够了出计划且覆盖点落在范围终点', () => {
    const { manager } = makeManager({ tunables })
    const small = makeRun(buildHistory([stepGroup('r1', '一小段', 200)]))
    expect(manager.planRollingSummary(small)).toBeNull()

    const big = makeRun(buildHistory([1, 2, 3].map(i => stepGroup(`r${i}`, `段${i}`, 1500))))
    const plan = manager.planRollingSummary(big)
    expect(plan).not.toBeNull()
    expect(plan!.rollingCoverToIndex).toBe(plan!.archiveRange.toIndex)
  })

  it('二次滚动：prev 前缀一致时只算覆盖点之后的新增量', () => {
    const { manager } = makeManager({ tunables })
    const history = buildHistory([1, 2, 3].map(i => stepGroup(`p${i}`, `段${i}`, 1500)))
    const first = manager.planRollingSummary(makeRun(history))!
    // 历史没再长：新增为零，不再滚
    const second = manager.planRollingSummary(makeRun(history), {
      coverToIndex: first.rollingCoverToIndex!,
      snapshotMessages: first.snapshotMessages
    })
    expect(second).toBeNull()
    // 历史被改过（前缀对不上）：prev 作废，按全段重算，仍能出计划
    const mutated = buildHistory([1, 2, 3].map(i => stepGroup(`p${i}`, `段${i}`, 1500)))
    mutated[3] = { role: 'tool', tool_call_id: 'p1', content: '被改过的内容' }
    const third = manager.planRollingSummary(makeRun(mutated), {
      coverToIndex: first.rollingCoverToIndex!,
      snapshotMessages: first.snapshotMessages
    })
    expect(third).not.toBeNull()
  })

  it('正式计划采用滚动锚点：incremental 标记为 rolling，只摘尾段', async () => {
    const seen: Array<{ source?: string }> = []
    const summarize = vi.fn(async (opts: { incremental?: { source?: string } }) => {
      seen.push({ source: opts.incremental?.source })
      return '合并小结'
    })
    const anchor = { summary: '预摘要正文', coverToIndex: 4 }
    const { manager } = makeManager({
      summarize,
      rollingAnchor: () => anchor,
      flags: { ...ALL_OFF, rolling: true }
    })
    const history = buildHistory([1, 2, 3, 4, 5].map(i => stepGroup(`t${i}`, `段${i}事实`, 400)))
    const run = makeRun(history)
    const plan = manager.planBackgroundCompaction(run)
    expect(plan).not.toBeNull()
    expect(plan!.incremental?.source).toBe('rolling')
    expect(plan!.incremental?.segmentStart).toBe(4)
    await manager.generateBackgroundSummary(plan!)
    expect(seen[0].source).toBe('rolling')
  })
})

describe('滚动预摘要（Agent 接线）', () => {
  function bareAgent(overrides: Record<string, unknown>): Record<string, any> {
    const agent = Object.create(Agent.prototype) as Record<string, any>
    agent.services = {
      configService: {
        isBackgroundCompactionEnabled: () => true,
        isCompactionRollingSummaryEnabled: () => true
      }
    }
    agent._isSubAgent = false
    agent._sessionDiscarded = false
    agent._agentId = 'agent-cq'
    agent._backgroundWatches = new Set()
    agent._userDismissedSkills = new Set()
    agent._loadedUserSkillIds = new Set()
    Object.assign(agent, overrides)
    return agent
  }
  const flush = () => new Promise(r => setTimeout(r, 0))
  function deferred<T>() {
    let resolve!: (v: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }
  const rollingPlan = {
    snapshotMessages: [{ role: 'user', content: 'x' }],
    snapshotChars: 10,
    archiveRange: { fromIndex: 2, toIndex: 9 },
    rollingCoverToIndex: 9
  }

  it('未过正式阈值时滚动：生成完存下预摘要（含覆盖起止）', async () => {
    const manager = {
      shouldProactiveCompress: vi.fn().mockReturnValue(false),
      planRollingSummary: vi.fn().mockReturnValue(rollingPlan),
      generateBackgroundSummary: vi.fn().mockResolvedValue('预摘要正文'),
      planBackgroundCompaction: vi.fn()
    }
    const agent = bareAgent({
      _contextWindow: manager,
      _conversation: { getCachePrefix: () => [{ role: 'user', content: 'x' }] }
    })
    agent.maybeStartBackgroundCompaction(makeRun([]))
    await flush()
    await flush()
    expect(manager.planBackgroundCompaction).not.toHaveBeenCalled()
    expect(agent._bgRollingSummary?.summary).toBe('预摘要正文')
    expect(agent._bgRollingSummary?.coverFromIndex).toBe(2)
    expect(agent._bgRollingSummary?.coverToIndex).toBe(9)
  })

  it('滚动开关关：不规划滚动', async () => {
    const manager = {
      shouldProactiveCompress: vi.fn().mockReturnValue(false),
      planRollingSummary: vi.fn().mockReturnValue(rollingPlan),
      generateBackgroundSummary: vi.fn().mockResolvedValue('预摘要正文')
    }
    const agent = bareAgent({
      _contextWindow: manager,
      _conversation: { getCachePrefix: () => [{ role: 'user', content: 'x' }] },
      services: {
        configService: {
          isBackgroundCompactionEnabled: () => true,
          isCompactionRollingSummaryEnabled: () => false
        }
      }
    })
    agent.maybeStartBackgroundCompaction(makeRun([]))
    await flush()
    expect(manager.planRollingSummary).not.toHaveBeenCalled()
    expect(agent._bgRollingSummary).toBeUndefined()
  })

  it('正式压缩优先：在途滚动被取消，迟到的滚动结果不落存', async () => {
    const d = deferred<string>()
    const manager = {
      shouldProactiveCompress: vi.fn().mockReturnValue(false),
      planRollingSummary: vi.fn().mockReturnValue(rollingPlan),
      generateBackgroundSummary: vi.fn().mockReturnValue(d.promise),
      planBackgroundCompaction: vi.fn().mockReturnValue({
        snapshotMessages: [{ role: 'user', content: 'x' }],
        snapshotChars: 5
      })
    }
    const agent = bareAgent({
      _contextWindow: manager,
      _conversation: { getCachePrefix: () => [{ role: 'user', content: 'x' }] }
    })
    agent.maybeStartBackgroundCompaction(makeRun([]))
    expect(agent._bgRollingJob).toBeDefined()
    // 用量涨过正式阈值：正式任务接管
    manager.shouldProactiveCompress.mockReturnValue(true)
    manager.generateBackgroundSummary = vi.fn().mockResolvedValue('正式小结')
    agent.maybeStartBackgroundCompaction(makeRun([]))
    expect(agent._bgRollingJob).toBeUndefined()
    expect(agent._bgCompactionJob).toBeDefined()
    d.resolve('迟到的预摘要')
    await flush()
    await flush()
    expect(agent._bgRollingSummary).toBeUndefined()
  })

  it('锚点采用校验：前缀一致且范围对齐才给；前缀被改即作废存量', () => {
    const agent = bareAgent({})
    const snapshot: AiMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '任务' },
      { role: 'assistant', content: '过程一' },
      { role: 'tool', tool_call_id: 'x', content: '结果一' },
      { role: 'assistant', content: '过程二' }
    ]
    agent._bgRollingSummary = {
      coverFromIndex: 2,
      coverToIndex: 4,
      snapshotMessages: snapshot,
      summary: '预摘要正文'
    }
    const current: AiMessage[] = [...snapshot, { role: 'user', content: '新任务' }]
    expect(agent.getRollingSummaryAnchor(current, 2, 6)).toEqual({ summary: '预摘要正文', coverToIndex: 4 })
    // 起点对不上 → 不给（但不作废，历史可能只是还没长到那）
    expect(agent.getRollingSummaryAnchor(current, 3, 6)).toBeNull()
    expect(agent._bgRollingSummary).toBeDefined()
    // 前缀被改 → 不给且清存量
    const mutated = [...current]
    mutated[2] = { role: 'assistant', content: '被改过的过程' }
    expect(agent.getRollingSummaryAnchor(mutated, 2, 6)).toBeNull()
    expect(agent._bgRollingSummary).toBeUndefined()
  })
})

describe('保真样本实测：植入事实跑完整四期管线', () => {
  // 植入的已知事实（逐字核对清单）
  const VERBATIM_FACTS = [
    '10.2.10.180', // 主库 IP（SEG1）
    '10.2.10.196', // VIP（SEG2，块摘要故意漏掉，靠程序核对补回）
    '98.3%', // 膨胀率（SEG1）
    '176 字节', // 同步差（SEG1，块摘要故意写成 167，靠校验纠正）
    '2026-12-31', // license 到期（SEG4）
    '619,658.15 元', // 金额（SEG3）
    'port=3306', // 端口配置（SEG3）
    '/data/backup', // 备份路径（SEG3）
    '2026-12-08', // 巡检日期（SEG5）
    '2027-03-04', // 续费提醒日期（SEG5）
    'v11.16.0', // 版本（SEG4）
    '12 个' // KCXP 进程数（SEG2）
  ]
  const DECISION = 'OBProxy 端口定为 3306' // SEG3 的决定原文
  const OPEN_ITEMS = [
    '游离 maBizServer 进程待查', // SEG5，块摘要如实携带
    'license 续期还没办', // SEG4，块摘要故意漏掉，靠模型校验补丁补回
    '映射盘凭据待核对' // SEG6，块摘要如实携带
  ]

  const SEG_TEXT: Record<string, string> = {
    SEG1: '主库 10.2.10.180 同步差 176 字节，表膨胀 98.3%',
    SEG2: 'VIP 10.2.10.196 已漂移到位，KCXP 进程 12 个齐全',
    SEG3: '备份目录 /data/backup，二期转固金额 619,658.15 元，port=3306，会议决定：OBProxy 端口定为 3306',
    SEG4: 'license 2026-12-31 到期，系统版本 v11.16.0，未完成：license 续期还没办',
    SEG5: '2026-12-08 巡检完成，续费提醒日 2027-03-04，未完成：游离 maBizServer 进程待查',
    SEG6: '未完成：映射盘凭据待核对，其余例行输出'
  }
  // 每块的预设摘要（缺陷故意植入：SEG1 数值写错+假 IP；SEG2 漏 VIP；SEG4 漏未完成事项）
  const SEG_SUMMARY: Record<string, Record<string, string>> = {
    SEG1: {
      decided: '无',
      facts: '主库同步差 167 字节，表膨胀 98.3%',
      open: '无',
      verbatim: '- 主库 10.2.10.180\n- 备库 10.2.10.199'
    },
    SEG2: {
      decided: '无',
      facts: 'KCXP 进程 12 个齐全',
      open: '无',
      verbatim: '无'
    },
    SEG3: {
      decided: '- OBProxy 端口定为 3306',
      facts: '二期转固已入账',
      open: '无',
      verbatim: '- /data/backup\n- 619,658.15 元\n- port=3306'
    },
    SEG4: {
      decided: '无',
      facts: 'license 2026-12-31 到期，版本 v11.16.0',
      open: '无',
      verbatim: '- 2026-12-31\n- v11.16.0'
    },
    SEG5: {
      decided: '无',
      facts: '本轮巡检已完成',
      open: '- 游离 maBizServer 进程待查',
      verbatim: '- 2026-12-08\n- 2027-03-04'
    },
    SEG6: {
      decided: '无',
      facts: '无',
      open: '- 映射盘凭据待核对',
      verbatim: '无'
    }
  }

  function fidelitySegmentFake() {
    return vi.fn(async (opts: { conversation: AiMessage[]; instruction: string; purpose: string }) => {
      const text = opts.conversation.map(m => m.content ?? '').join('\n')
      if (opts.purpose.startsWith('Compaction chunk summary')) {
        const hit = Object.keys(SEG_TEXT).filter(seg => text.includes(seg))
        const merged: Record<string, string> = { decided: '', facts: '', open: '', verbatim: '' }
        for (const seg of hit) {
          for (const key of Object.keys(merged)) {
            const part = SEG_SUMMARY[seg][key]
            if (part && part !== '无') merged[key] = merged[key] ? `${merged[key]}\n${part}` : part
          }
        }
        return renderStructuredSummary(merged as never)
      }
      if (opts.purpose === 'Compaction chunk merge') {
        // 机械合并：把材料里各块的四段同段拼接（缺陷原样保留，模拟模型合并）
        const merged: Record<string, string> = { decided: '', facts: '', open: '', verbatim: '' }
        for (const seg of Object.keys(SEG_SUMMARY)) {
          void seg
        }
        const parts = text.split(/\[第 \d+ 块\]/).slice(1)
        for (const part of parts) {
          const sections = parseStructuredSummary(part)
          for (const key of Object.keys(merged)) {
            const value = (sections as Record<string, string>)[key]
            if (value && value !== '无') merged[key] = merged[key] ? `${merged[key]}\n${value}` : value
          }
        }
        return renderStructuredSummary(merged as never)
      }
      if (opts.purpose === 'Compaction summary verification') {
        // 校验补丁：补回漏掉的未完成事项，纠正写错的同步差
        return [
          '## 补漏项',
          '### 未完成事项',
          '- license 续期还没办',
          '## 纠正',
          '- 「176 字节」→「167 字节」'
        ].join('\n')
      }
      return null
    })
  }

  it('16 项植入事实逐项命中：逐字 12 + 决定 1 + 未完成 3，走样与假事实被清掉', async () => {
    const summarize = vi.fn().mockResolvedValue('不应走单遍')
    const { manager } = makeManager({
      summarize,
      summarizeSegment: fidelitySegmentFake(),
      tunables: { chunkThresholdChars: 5000, chunkMaxChars: 2000, chunkConcurrency: 3 }
    })
    const groups = Object.keys(SEG_TEXT).map((seg, i) => stepGroup(`fid${i}`, `${seg} ${SEG_TEXT[seg]}`, 1700))
    const run = makeRun(buildHistory(groups))
    const result = await manager.proactiveCompress(run)
    expect(result).not.toBeNull()
    expect(summarize).not.toHaveBeenCalled()

    const finalSummary = run.compressedArchives![0].summary
    const checklist = [...VERBATIM_FACTS, DECISION, ...OPEN_ITEMS]
    const hits = checklist.filter(item => finalSummary.includes(item))
    // 逐项核对结果打出来，回报时引用
    console.info(`保真样本核对：植入 ${checklist.length} 项，命中 ${hits.length} 项；未命中：${checklist.filter(i => !finalSummary.includes(i)).join('、') || '无'}`)
    for (const item of checklist) {
      expect(finalSummary, `终版摘要应逐字含：${item}`).toContain(item)
    }
    expect(hits.length).toBe(checklist.length)
    // 负向：写错的数值与假 IP 必须已被清掉
    expect(finalSummary).not.toContain('167 字节')
    expect(finalSummary).not.toContain('10.2.10.199')
  })
})
