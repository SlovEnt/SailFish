import { describe, expect, it } from 'vitest'
import {
  AGGRESSIVE_COMPACTION_FLAGS,
  CACHE_FRIENDLY_COMPACTION_FLAGS,
  detectCompactionPreset,
  effectiveCompactionFlag,
  flagsForCompactionPreset,
  resolveCompactionSettings,
  shouldExpandCompactionSwitches,
  showSessionContextBar,
  withCompactionSwitch,
} from './compaction-preset'

describe('压缩预设', () => {
  it('没选过预设、开关也没存过：按激进瘦身显示，六项都开', () => {
    const view = resolveCompactionSettings({})
    expect(view.preset).toBe('aggressive')
    expect(view.flags).toEqual(AGGRESSIVE_COMPACTION_FLAGS)
  })

  it('旧配置只把某一项写成 false、没有预设字段：保留这项关闭，并显示为按项调整', () => {
    const view = resolveCompactionSettings({ flags: { toolOutputAging: false } })
    expect(view.preset).toBe('custom')
    expect(view.flags.toolOutputAging).toBe(false)
    expect(view.flags.backgroundCompaction).toBe(true)
  })

  it('选了保缓存就按保缓存的开关，即使磁盘上各项还是全开', () => {
    const view = resolveCompactionSettings({
      preset: 'cache-friendly',
      flags: AGGRESSIVE_COMPACTION_FLAGS,
    })
    expect(view.preset).toBe('cache-friendly')
    expect(view.flags).toEqual(CACHE_FRIENDLY_COMPACTION_FLAGS)
    expect(view.flags.toolOutputAging).toBe(false)
    expect(view.flags.compactionRollingSummary).toBe(false)
    expect(view.flags.compactionStructuredSummary).toBe(true)
    expect(view.flags.backgroundCompaction).toBe(true)
  })

  it('选了激进瘦身就六项全开', () => {
    expect(flagsForCompactionPreset('aggressive')).toEqual(AGGRESSIVE_COMPACTION_FLAGS)
    expect(resolveCompactionSettings({ preset: 'aggressive' }).flags.toolOutputAging).toBe(true)
  })

  it('改任意一项之后离开预设，变成按项调整', () => {
    const next = withCompactionSwitch(AGGRESSIVE_COMPACTION_FLAGS, 'toolOutputAging', false)
    expect(next.preset).toBe('custom')
    expect(detectCompactionPreset(next.flags)).toBe('custom')
    expect(next.flags.compactionChunking).toBe(true)
  })

  it('运行时：预设盖过单项；没选过预设才看单项，缺省为开', () => {
    expect(effectiveCompactionFlag('cache-friendly', 'toolOutputAging', true)).toBe(false)
    expect(effectiveCompactionFlag('cache-friendly', 'backgroundCompaction', false)).toBe(true)
    expect(effectiveCompactionFlag('aggressive', 'compactionRollingSummary', false)).toBe(true)
    expect(effectiveCompactionFlag('', 'toolOutputAging', false)).toBe(false)
    expect(effectiveCompactionFlag(undefined, 'toolOutputAging', undefined)).toBe(true)
    expect(effectiveCompactionFlag('custom', 'compactionVerifySummary', false)).toBe(false)
  })

  it('各项开关默认收着；已经按项调整过就展开；亲手收起后保持收起', () => {
    expect(shouldExpandCompactionSwitches('aggressive', null)).toBe(false)
    expect(shouldExpandCompactionSwitches('cache-friendly', null)).toBe(false)
    expect(shouldExpandCompactionSwitches('custom', null)).toBe(true)
    expect(shouldExpandCompactionSwitches('custom', false)).toBe(false)
    expect(shouldExpandCompactionSwitches('aggressive', true)).toBe(true)
  })
})

describe('会话栏是否出现', () => {
  it('当前对话、接得上接力时出现', () => {
    expect(showSessionContextBar({ canRelay: true })).toBe(true)
  })

  it('欢迎页、浮在文档上的输入条、接不上接力时不出现', () => {
    expect(showSessionContextBar({ embedded: true, canRelay: true })).toBe(false)
    expect(showSessionContextBar({ overlay: true, canRelay: true })).toBe(false)
    expect(showSessionContextBar({ canRelay: false })).toBe(false)
  })
})
