/**
 * 压缩五期·第一步的长跑验收（钉死区 / 归档目录 / 停手警告）。
 *
 * 用户侧评审定的硬指标：把会话推过 5 次以上压缩，钉死的事实保留率 100%
 * 且逐字不变。未钉事实的衰减不作要求——那是摘要合并的固有行为，不是本期承诺。
 * 另覆盖：目录编号与 recall 实际对得上段、停手警告同一任务只提示一次。
 */
import { describe, it, expect, vi } from 'vitest'
import { ContextWindowManager, type ContextWindowDeps } from '../context-window'
import { Conversation } from '../../conversation/conversation'
import { dispatchContext, recallCompressed } from '../tools/context'
import type { ToolExecutorConfig } from '../tools/types'
import type { AgentStep, AiProfile } from '@shared/types'
import type { AiMessage } from '../../ai.service'
import type { AgentRun } from '../types'

const CONTEXT_LENGTH = 40000

const PINNED_TEXTS = [
  '口径红线：付款必须发票与报销截图双证齐全才算已付',
  '当前任务目标：2026-12-19 完成华锐自营极速交易系统上线',
  '关键编号：项目 IT2025164，未决事项编号 P-77'
]

function makeRun(messages: AiMessage[]): AgentRun {
  return {
    id: 'r1',
    originalUserRequest: 'phase5-longrun',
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

function makeManager(
  conv: Conversation,
  onCompressStalled?: (info: { freedTokens: number }) => void
) {
  const deps: ContextWindowDeps = {
    config: {
      getAiProfiles: () => [{ id: 'p1', contextLength: CONTEXT_LENGTH } as AiProfile],
      getActiveAiProfile: () => 'p1'
    },
    getProfileId: () => undefined,
    getLastPromptTokens: () => conv.lastPromptTokens,
    getLastCacheHitRate: () => undefined,
    reportUsage: vi.fn(),
    invalidateTokenAnchor: () => conv.setLastPromptTokens(undefined),
    measureMessageRange: (from, to) => conv.measureMessageRange(from, to),
    summarizeMessages: vi.fn().mockResolvedValue('当前进度与关键结论。'),
    minProactiveRangeTokens: 500,
    ...(onCompressStalled ? { onCompressStalled } : {})
  }
  return new ContextWindowManager(deps)
}

/** 当前活着的那条小结消息（历次小结会被后来的压缩归档掉，眼前只留一条） */
function liveSummaryMessage(run: AgentRun): AiMessage | undefined {
  const matches = run.messages.filter(
    m =>
      m.role === 'assistant' &&
      typeof m.content === 'string' &&
      m.content.includes('早期对话已压缩')
  )
  return matches[matches.length - 1]
}

describe('压缩五期 — 长跑：钉死事实穿过 5 次以上压缩逐字不变', () => {
  it('钉 3 条 → 连压 ≥6 次：每次压后钉死区逐字在册、目录编号与归档对齐、摘要正文不含钉死块', async () => {
    const conv = Conversation.create({ agentKey: 'tab-phase5', terminalType: 'assistant' })
    const m = makeManager(conv)
    const run = makeRun([{ role: 'system', content: 'S'.repeat(8000) }])

    // 开跑前钉死（1 条用户口径 + 2 条模型自钉），并按生产接线同步回会话
    const sources = ['user', 'model', 'model'] as const
    PINNED_TEXTS.forEach((text, i) => {
      const r = m.pinFact(run, text, sources[i])
      expect(r.ok).toBe(true)
    })
    conv.setPinnedFacts(run.pinnedFacts ?? [])
    expect(conv.getPinnedFacts().map(f => f.text)).toEqual(PINNED_TEXTS)
    // 落盘形态：检查点记录里带着钉死区（重开恢复的依据）
    const checkpoint = conv.toCheckpointRecord({
      steps: [
        {
          id: 's1',
          type: 'user_task',
          content: '任务1：开始长跑',
          timestamp: Date.now()
        } as AgentStep
      ],
      taskMessageLog: run.messages
    })
    expect(checkpoint?.pinnedFacts?.map(f => f.text)).toEqual(PINNED_TEXTS)

    run.messages.push({ role: 'user', content: '任务1：开始长跑' })

    let compressions = 0
    const TOTAL_ROUNDS = 400
    for (let round = 1; round <= TOTAL_ROUNDS && compressions < 8; round++) {
      run.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: `c${round}`, type: 'function', function: { name: 'exec', arguments: '{}' } }
        ]
      })
      run.messages.push({
        role: 'tool',
        tool_call_id: `c${round}`,
        content: `输出 ${'D'.repeat(6000)}`
      })
      if (round % 8 === 0) {
        run.messages.push({ role: 'assistant', content: `阶段${round} 完成` })
        run.messages.push({ role: 'user', content: `任务${round / 8 + 1}：继续` })
      }
      conv.recordPromptUsage(run.messages.length, m.estimateTotalTokens(run.messages))

      if (m.shouldProactiveCompress(run)) {
        const result = await m.proactiveCompress(run)
        if (result) {
          compressions++
          const summaryMsg = liveSummaryMessage(run)
          expect(summaryMsg, `第 ${compressions} 次压缩后应有小结消息`).toBeTruthy()
          // 硬指标：钉死事实逐字在册（保留率 100%）
          for (const text of PINNED_TEXTS) {
            expect(
              summaryMsg!.content,
              `第 ${compressions} 次压缩后钉死事实丢失：${text}`
            ).toContain(text)
          }
          // 目录：每份归档都在目录里有一行，编号可寻址
          for (const a of run.compressedArchives ?? []) {
            expect(summaryMsg!.content).toContain(`- ${a.id} |`)
          }
          // 格式契约不动：钉死块只拼在消息尾部，不进归档存的摘要正文
          for (const a of run.compressedArchives ?? []) {
            for (const text of PINNED_TEXTS) {
              expect(a.summary).not.toContain(text)
            }
          }
          m.resetForNewRun()
        }
      }
    }

    expect(compressions, '长跑必须真正压过 5 次以上').toBeGreaterThanOrEqual(6)

    // 终局再验一次：三条全在、逐字不变
    const finalSummary = liveSummaryMessage(run)
    for (const text of PINNED_TEXTS) {
      expect(finalSummary!.content).toContain(text)
    }
    expect(m.pinnedFacts(run).map(f => f.text)).toEqual(PINNED_TEXTS)
  })

  it('目录与 recall 对得上段：按目录给的编号与条数能取回对应原文', async () => {
    const conv = Conversation.create({ agentKey: 'tab-phase5-recall', terminalType: 'assistant' })
    const m = makeManager(conv)
    const run = makeRun([{ role: 'system', content: 'S'.repeat(8000) }])
    run.messages.push({ role: 'user', content: '任务1：查一段输出' })

    // 推到至少 2 份归档
    for (let round = 1; round <= 200 && (run.compressedArchives?.length ?? 0) < 2; round++) {
      run.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: `c${round}`, type: 'function', function: { name: 'exec', arguments: '{}' } }
        ]
      })
      run.messages.push({
        role: 'tool',
        tool_call_id: `c${round}`,
        content: round === 1 ? `MARKER-ALPHA ${'D'.repeat(6000)}` : `输出 ${'D'.repeat(6000)}`
      })
      if (round % 8 === 0) {
        run.messages.push({ role: 'assistant', content: `阶段${round} 完成` })
        run.messages.push({ role: 'user', content: `任务${round / 8 + 1}：继续` })
      }
      conv.recordPromptUsage(run.messages.length, m.estimateTotalTokens(run.messages))
      if (m.shouldProactiveCompress(run)) {
        await m.proactiveCompress(run)
        m.resetForNewRun()
      }
    }

    const archives = run.compressedArchives ?? []
    expect(archives.length).toBeGreaterThanOrEqual(2)

    // 目录行给的条数 == 归档实际条数（寻址空间对得上）
    const summaryMsg = liveSummaryMessage(run)!
    for (const a of archives) {
      const line = summaryMsg.content.split('\n').find(l => l.startsWith(`- ${a.id} |`))
      expect(line, `目录里应有 ${a.id} 一行`).toBeTruthy()
      expect(line).toContain(`${a.messages.length}`)
    }

    // 按编号 + 目录条数范围内的下标实际取回：带标记的那条原文所在归档
    const holder = archives.find(a =>
      a.messages.some(
        msg => typeof msg.content === 'string' && msg.content.includes('MARKER-ALPHA')
      )
    )
    if (!holder) {
      console.log(
        'LIVE:',
        run.messages.map(mm => `${mm.role}:${String(mm.content).slice(0, 30)}`).join(' || ')
      )
      console.log(
        'ARCHIVES:',
        archives
          .map(
            a =>
              `${a.id}[${a.messages.length}]: ` +
              a.messages.map(mm => `${mm.role}:${String(mm.content).slice(0, 30)}`).join(' || ')
          )
          .join('\n')
      )
    }
    expect(holder, '带标记的原文应已进某份归档').toBeTruthy()
    const markerIdx = holder!.messages.findIndex(
      msg => typeof msg.content === 'string' && msg.content.includes('MARKER-ALPHA')
    )
    expect(markerIdx).toBeGreaterThanOrEqual(0)
    expect(markerIdx).toBeLessThan(holder!.messages.length)

    const steps: AgentStep[] = []
    const executor = {
      steps,
      addStep: (step: Partial<AgentStep>) => {
        const created = { id: `s${steps.length}`, timestamp: Date.now(), ...step } as AgentStep
        steps.push(created)
        return created
      },
      updateStep: vi.fn(),
      removeStep: vi.fn(),
      getCompressedArchive: (id: string) =>
        run.compressedArchives?.find(a => a.id === id)?.messages ?? null
    } as unknown as ToolExecutorConfig

    const recalled = recallCompressed(
      { archive_id: holder!.id, message_index: markerIdx },
      executor
    )
    expect(recalled.success).toBe(true)
    expect(recalled.output).toContain('MARKER-ALPHA')
  })
})

describe('压缩五期 — 停手警告', () => {
  it('压不动停手时只提示一次；新任务重新计', async () => {
    const onCompressStalled = vi.fn()
    const deps: ContextWindowDeps = {
      config: {
        getAiProfiles: () => [{ id: 'p1', contextLength: 128000 } as AiProfile],
        getActiveAiProfile: () => 'p1'
      },
      getProfileId: () => undefined,
      getLastPromptTokens: () => 125000,
      getLastCacheHitRate: () => undefined,
      reportUsage: vi.fn(),
      summarizeMessages: vi.fn().mockResolvedValue('短小结'),
      minProactiveRangeTokens: 0,
      onCompressStalled
    }
    const m = new ContextWindowManager(deps)
    const toolRound = (n: number): AiMessage[] => [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'exec', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: `c${n}`, content: '短输出' }
    ]
    const run = makeRun([
      { role: 'user', content: '一个任务' },
      ...toolRound(1),
      ...toolRound(2),
      ...toolRound(3),
      ...toolRound(4)
    ])

    // 消息都很短：压完释放不到 500 tokens → 停手 + 提示一次
    const r1 = await m.proactiveCompress(run)
    expect(r1).not.toBeNull()
    expect(r1!.freedTokens).toBeLessThan(ContextWindowManager.MIN_EFFECTIVE_FREED_TOKENS)
    expect(onCompressStalled).toHaveBeenCalledTimes(1)
    expect(onCompressStalled.mock.calls[0][0].freedTokens).toBe(r1!.freedTokens)

    // 停手后不再尝试，自然也不会重复提示
    expect(await m.proactiveCompress(run)).toBeNull()
    expect(onCompressStalled).toHaveBeenCalledTimes(1)

    // 新任务：重新计——再压不动可以再提示一次
    m.resetForNewRun()
    run.messages.push(...toolRound(5), ...toolRound(6), ...toolRound(7), ...toolRound(8))
    const r2 = await m.proactiveCompress(run)
    expect(r2).not.toBeNull()
    expect(onCompressStalled).toHaveBeenCalledTimes(2)
  })

  it('回调抛错不影响压缩主流程', async () => {
    const deps: ContextWindowDeps = {
      config: {
        getAiProfiles: () => [{ id: 'p1', contextLength: 128000 } as AiProfile],
        getActiveAiProfile: () => 'p1'
      },
      getProfileId: () => undefined,
      getLastPromptTokens: () => 125000,
      getLastCacheHitRate: () => undefined,
      reportUsage: vi.fn(),
      summarizeMessages: vi.fn().mockResolvedValue('短小结'),
      minProactiveRangeTokens: 0,
      onCompressStalled: () => {
        throw new Error('notice channel down')
      }
    }
    const m = new ContextWindowManager(deps)
    const run = makeRun([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '任务' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'exec', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'c1', content: '短输出' },
      { role: 'assistant', content: '答复' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c2', type: 'function', function: { name: 'exec', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'c2', content: '短输出2' }
    ])
    await expect(m.proactiveCompress(run)).resolves.not.toBeNull()
    expect(m.shouldProactiveCompress(run)).toBe(false) // 停手标志照样立住
  })
})

describe('压缩五期 — context 工具的 pin / unpin / pins', () => {
  function makeToolExecutor(run: AgentRun, m: ContextWindowManager) {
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
      pinContextFact: (text: string, source: 'user' | 'model') => m.pinFact(run, text, source),
      unpinContextFact: (match: string) => m.unpinFact(run, match),
      listPinnedFacts: () => m.pinnedFacts(run),
      pinnedFactsTokens: () => m.pinnedFactsSize(run)
    } as unknown as ToolExecutorConfig & { steps: AgentStep[] }
  }

  it('pin → pins → unpin 全链路；超限与未找到如实报错', async () => {
    const conv = Conversation.create({ agentKey: 'tab-phase5-tool', terminalType: 'assistant' })
    const m = makeManager(conv)
    const run = makeRun([{ role: 'system', content: 'sys' }])
    const executor = makeToolExecutor(run, m)

    const pinned = await dispatchContext(
      { action: 'pin', fact: '口径：双证齐全才算已付', source: 'user' },
      executor
    )
    expect(pinned.success).toBe(true)
    expect(pinned.output).toContain('口径：双证齐全才算已付')

    const listed = await dispatchContext({ action: 'pins' }, executor)
    expect(listed.success).toBe(true)
    expect(listed.output).toContain('[pin-1]')
    expect(listed.output).toContain('口径：双证齐全才算已付')

    const unpinned = await dispatchContext({ action: 'unpin', fact: 'pin-1' }, executor)
    expect(unpinned.success).toBe(true)

    const empty = await dispatchContext({ action: 'pins' }, executor)
    expect(empty.output).not.toContain('pin-1')

    const miss = await dispatchContext({ action: 'unpin', fact: 'pin-99' }, executor)
    expect(miss.success).toBe(false)

    const tooLarge = await dispatchContext({ action: 'pin', fact: 'x'.repeat(9000) }, executor)
    expect(tooLarge.success).toBe(false)
    expect(tooLarge.error).toContain('2048')
  })
})
