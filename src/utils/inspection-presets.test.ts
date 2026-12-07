import { describe, it, expect } from 'vitest'
import { INSPECTION_PRESETS } from './inspection-presets'

/** 只读口径守卫：预置命令里不许出现写操作 / 危险动作的关键字 */
const FORBIDDEN = ['rm ', 'rm -', 'reboot', 'shutdown', 'poweroff', 'mkfs', 'dd if=', 'systemctl restart', 'systemctl stop', 'systemctl disable', 'kill ', 'chmod ', 'chown ', '> /dev/sd']

describe('INSPECTION_PRESETS', () => {
  it('有 5 套预置，key 全局唯一', () => {
    expect(INSPECTION_PRESETS).toHaveLength(5)
    expect(new Set(INSPECTION_PRESETS.map(p => p.key)).size).toBe(INSPECTION_PRESETS.length)
  })

  it('每套至少 2 项检查，检查 key 套内唯一', () => {
    for (const preset of INSPECTION_PRESETS) {
      expect(preset.checks.length).toBeGreaterThanOrEqual(2)
      expect(new Set(preset.checks.map(c => c.key)).size).toBe(preset.checks.length)
    }
  })

  it('每项命令非空、单行，且判定字段结构合法', () => {
    for (const preset of INSPECTION_PRESETS) {
      for (const check of preset.checks) {
        expect(check.key.length).toBeGreaterThan(0)
        expect(check.command.trim().length).toBeGreaterThan(0)
        expect(check.command).not.toMatch(/[\r\n]/)
        if (check.expectContains !== undefined) expect(typeof check.expectContains).toBe('string')
        if (check.expectNotContains !== undefined) expect(typeof check.expectNotContains).toBe('string')
        if (check.expectNonEmpty !== undefined) expect(typeof check.expectNonEmpty).toBe('boolean')
      }
    }
  })

  it('每套至少有一项带关键字判定（不是全靠人工看输出）', () => {
    for (const preset of INSPECTION_PRESETS) {
      const judged = preset.checks.filter(c => c.expectContains || c.expectNotContains)
      expect(judged.length).toBeGreaterThanOrEqual(1)
    }
  })

  it('命令全部只读：不含写操作 / 危险关键字', () => {
    for (const preset of INSPECTION_PRESETS) {
      for (const check of preset.checks) {
        for (const token of FORBIDDEN) {
          expect(check.command, `${preset.key}/${check.key} 不应含 ${token}`).not.toContain(token)
        }
      }
    }
  })
})
