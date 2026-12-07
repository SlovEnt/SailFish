/**
 * 后台压缩（压缩三期）配置开关测试：
 * 默认开（旧数据缺字段也算开）；只有存入明确的 false 才关。
 */
import { describe, it, expect, vi } from 'vitest'
import * as os from 'os'
import * as path from 'path'

const mockUserData = path.join(os.tmpdir(), `sf-bgcompact-config-${process.pid}-${Date.now()}`)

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

describe('backgroundCompaction 配置开关', () => {
  it('未存过值时默认开', () => {
    const config = new ConfigService()
    expect(config.get('backgroundCompaction')).toBe(true)
    expect(config.isBackgroundCompactionEnabled()).toBe(true)
  })

  it('存入 false 后关，存回 true 后开', () => {
    const config = new ConfigService()
    config.set('backgroundCompaction', false)
    expect(config.isBackgroundCompactionEnabled()).toBe(false)
    config.set('backgroundCompaction', true)
    expect(config.isBackgroundCompactionEnabled()).toBe(true)
  })
})
