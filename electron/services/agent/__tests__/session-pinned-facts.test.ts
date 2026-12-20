/**
 * 会话栏改钉死事实：写回这场对话，不另开一场空会话。
 */
import { describe, expect, it, vi } from 'vitest'
import { Agent } from '../agent'
import { Conversation } from '../../conversation/conversation'

function agentWithConversation() {
  const conv = Conversation.create(
    { agentKey: 'tab-pins', terminalType: 'assistant' },
    { id: 'sess-pins' }
  )
  const agent = Object.create(Agent.prototype) as Agent
  const self = agent as unknown as Record<string, unknown>
  self._conversation = conv
  self.persistConversation = vi.fn()
  return { agent, conv, persist: self.persistConversation as ReturnType<typeof vi.fn> }
}

const opts = { sessionId: 'sess-pins', terminalType: 'assistant' as const }

describe('会话栏钉死事实', () => {
  it('钉上、改一句、解除，都落在这场对话上', () => {
    const { agent, conv, persist } = agentWithConversation()
    const pinned = agent.pinSessionFact('上线日 2026-12-20', opts)
    expect(pinned.ok).toBe(true)
    expect(pinned.facts).toHaveLength(1)
    expect(conv.getPinnedFacts()[0].text).toBe('上线日 2026-12-20')
    expect(conv.getPinnedFacts()[0].source).toBe('user')

    const id = pinned.facts[0].id
    const revised = agent.reviseSessionPinnedFact(id, '上线日改到 2026-12-21', opts)
    expect(revised.ok).toBe(true)
    expect(conv.getPinnedFacts()[0]).toMatchObject({ id, text: '上线日改到 2026-12-21', source: 'user' })

    const removed = agent.unpinSessionFact(id, opts)
    expect(removed.ok).toBe(true)
    expect(removed.facts).toEqual([])
    expect(conv.getPinnedFacts()).toEqual([])
    expect(persist).toHaveBeenCalledTimes(3)
    expect(agent.listSessionPinnedFacts(opts)).toEqual([])
  })

  it('没有这场对话、也没有 sessionId 时不新建会话', () => {
    const agent = Object.create(Agent.prototype) as Agent
    const self = agent as unknown as Record<string, unknown>
    self.persistConversation = vi.fn()
    const result = agent.pinSessionFact('一条事实', { terminalType: 'assistant' })
    expect(result).toEqual({ ok: false, reason: 'no_session', facts: [] })
    expect(agent.listSessionPinnedFacts({ terminalType: 'assistant' })).toEqual([])
    expect(self.persistConversation).not.toHaveBeenCalled()
  })
})
