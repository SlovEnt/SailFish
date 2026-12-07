/**
 * 压缩四期（摘要质量极致化）配置开关测试：
 * 四个开关各自独立，默认开（旧数据缺字段也算开）；只有存入明确的 false 才关。
 */
import { describe, it, expect, vi } from 'vitest'
import * as os from 'os'
import * as path from 'path'

const mockUserData = path.join(os.tmpdir(), `sf-compact4-config-${process.pid}-${Date.now()}`)

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return mockUserData
      throw new Error(`unexpected getPath: ${name}`)
    },
    getName: () => 'SailFish',
    getVersion: () => '1.0.0',
    isPackaged: false
  }
}))

import { ConfigService } from '../config.service'

const SWITCHES = [
  { key: 'compactionChunking', getter: 'isCompactionChunkingEnabled' },
  { key: 'compactionStructuredSummary', getter: 'isCompactionStructuredSummaryEnabled' },
  { key: 'compactionVerifySummary', getter: 'isCompactionVerifySummaryEnabled' },
  { key: 'compactionRollingSummary', getter: 'isCompactionRollingSummaryEnabled' }
] as const

describe('压缩四期配置开关', () => {
  it('四个开关未存过值时全部默认开', () => {
    const config = new ConfigService()
    for (const { key, getter } of SWITCHES) {
      expect(config.get(key)).toBe(true)
      expect(config[getter]()).toBe(true)
    }
  })

  it('每个开关可独立关/开，不影响其他开关', () => {
    const config = new ConfigService()
    for (const { key, getter } of SWITCHES) {
      config.set(key, false)
      expect(config[getter]()).toBe(false)
      for (const other of SWITCHES) {
        if (other.key !== key) expect(config[other.getter]()).toBe(true)
      }
      config.set(key, true)
      expect(config[getter]()).toBe(true)
    }
  })
})
