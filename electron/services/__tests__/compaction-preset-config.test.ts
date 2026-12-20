/**
 * 压缩预设盖过单项开关；没选过预设时，单项缺省仍算开。
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import * as os from 'os'
import * as path from 'path'

const mockUserData = path.join(os.tmpdir(), `sf-compact-preset-${process.pid}-${Date.now()}`)

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return mockUserData
      throw new Error(`unexpected getPath: ${name}`)
    },
    getName: () => 'SailFish',
    getVersion: () => '1.0.0',
    isPackaged: false,
  },
  // electron-store 只有同时看到 ipcMain 和 app 才会用 userData，否则会写到用户目录
  ipcMain: { on() {} },
  safeStorage: { isEncryptionAvailable: () => false },
}))

import { ConfigService } from '../config.service'
import { COMPACTION_SWITCH_KEYS } from '@shared/types'

describe('压缩预设配置', () => {
  const config = new ConfigService()

  function resetFlags(): void {
    config.set('compactionPreset', '')
    for (const key of COMPACTION_SWITCH_KEYS) config.set(key, true)
  }

  // 这些配置测试共用一份 electron-store。跑完把预设和开关收回默认，避免盖住别的文件。
  afterAll(() => {
    resetFlags()
  })

  it('没存过预设时六项默认开，和升级前一致', () => {
    resetFlags()
    expect(config.get('compactionPreset')).toBe('')
    expect(config.isToolOutputAgingEnabled()).toBe(true)
    expect(config.isBackgroundCompactionEnabled()).toBe(true)
    expect(config.isCompactionChunkingEnabled()).toBe(true)
    expect(config.isCompactionStructuredSummaryEnabled()).toBe(true)
    expect(config.isCompactionVerifySummaryEnabled()).toBe(true)
    expect(config.isCompactionRollingSummaryEnabled()).toBe(true)
  })

  it('保缓存盖过仍为 true 的单项：会改前缀或额外再打一轮的项关掉', () => {
    resetFlags()
    config.set('compactionPreset', 'cache-friendly')
    expect(config.isToolOutputAgingEnabled()).toBe(false)
    expect(config.isCompactionChunkingEnabled()).toBe(false)
    expect(config.isCompactionVerifySummaryEnabled()).toBe(false)
    expect(config.isCompactionRollingSummaryEnabled()).toBe(false)
    expect(config.isCompactionStructuredSummaryEnabled()).toBe(true)
    expect(config.isBackgroundCompactionEnabled()).toBe(true)
  })

  it('激进瘦身即使单项写成 false 也全开；按项调整才尊重单项', () => {
    resetFlags()
    config.set('toolOutputAging', false)
    config.set('compactionPreset', 'aggressive')
    expect(config.isToolOutputAgingEnabled()).toBe(true)
    config.set('compactionPreset', 'custom')
    expect(config.isToolOutputAgingEnabled()).toBe(false)
    expect(config.isCompactionChunkingEnabled()).toBe(true)
  })
})
