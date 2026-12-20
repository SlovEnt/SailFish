/**
 * 独立压缩模型写小结时不带工具清单；回退到会话模型时带上，前缀缓存才对得上。
 */
import { describe, expect, it, vi } from 'vitest'
import { Agent } from '../agent'
import type { AiMessage, ToolDefinition } from '../../ai.service'

const TOOL: ToolDefinition = {
  type: 'function',
  function: { name: 'context', description: '看用量', parameters: { type: 'object', properties: {} } },
}

function agentForSummary(opts: {
  profileId?: string
  estimate?: number
  /** 专用模型的输入上限；不传则和会话模型一样宽 */
  dedicatedInputLimit?: number
  sessionInputLimit?: number
}) {
  const chatWithTools = vi.fn().mockResolvedValue({ content: '交接小结', finish_reason: 'stop' })
  const agent = Object.create(Agent.prototype) as unknown as {
    askCompactionText: (conversation: AiMessage[], instruction: string, purpose: string) => Promise<string | null>
  }
  const self = agent as unknown as Record<string, unknown>
  self.services = {
    aiService: { chatWithTools },
    configService: {
      get: (key: string) => (key === 'compactionProfileId' ? (opts.profileId ?? '') : ''),
      getAiProfiles: () => (opts.profileId ? [{ id: opts.profileId, contextLength: 128_000 }] : []),
    },
  }
  self.getAvailableTools = () => [TOOL]
  self.resolveContextBudgetProfileId = () => 'session'
  self._contextWindow = {
    getSummaryBudget: () => ({ chars: 800, outputTokens: 400 }),
    estimateTotalTokens: () => opts.estimate ?? 20,
    getInputLimit: (_outputTokens?: number, profileId?: string) =>
      profileId ? (opts.dedicatedInputLimit ?? opts.sessionInputLimit ?? 10_000) : (opts.sessionInputLimit ?? 10_000),
  }
  return { agent, chatWithTools }
}

const conversation: AiMessage[] = [{ role: 'user', content: '把部署步骤留下' }]

describe('压缩模型是否带 tools', () => {
  it('打到独立压缩模型时，请求里的 tools 是空的', async () => {
    const { agent, chatWithTools } = agentForSummary({ profileId: 'fast' })
    const text = await agent.askCompactionText(conversation, '写交接', 'Compaction summary')
    expect(text).toBe('交接小结')
    expect(chatWithTools).toHaveBeenCalledTimes(1)
    expect(chatWithTools.mock.calls[0][1]).toEqual([])
    expect(chatWithTools.mock.calls[0][2]).toBe('fast')
  })

  it('材料装不进专用模型、回退会话模型时，工具清单照常带上', async () => {
    const { agent, chatWithTools } = agentForSummary({
      profileId: 'fast',
      estimate: 50_000,
      dedicatedInputLimit: 1_000,
      sessionInputLimit: 200_000,
    })
    await agent.askCompactionText(conversation, '写交接', 'Compaction summary')
    expect(chatWithTools.mock.calls[0][1]).toEqual([TOOL])
    expect(chatWithTools.mock.calls[0][2]).toBe('session')
  })

  it('没配专用模型时带上工具清单', async () => {
    const { agent, chatWithTools } = agentForSummary({})
    await agent.askCompactionText(conversation, '写交接', 'Compaction summary')
    expect(chatWithTools.mock.calls[0][1]).toEqual([TOOL])
    expect(chatWithTools.mock.calls[0][2]).toBe('session')
  })
})
