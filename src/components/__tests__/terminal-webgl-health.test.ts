/**
 * WebGL 画布「假死」自检的单元级模拟夹具。
 *
 * 真机假死（GPU 画布静默失效）不可控复现，这里用合成量测模拟三类现场：
 * 1. 假死现场：绘制缓冲清零 / 停留在默认 300×150 / DPR 切换后缓冲没跟上
 *    → 自检必须判定退化、决策必须走整套重建（等价于「切回标签被识别并恢复」）；
 * 2. 健康现场：backing ≈ css × dpr（含取整误差）→ 判定健康、只 refresh，
 *    且自检纯读不改量测对象（内容与滚动位置不变的单元级等价证明）；
 * 3. 隐藏现场：CSS 尺寸为 0 → 不下结论，不误触发重建。
 * 另以源码核对保证 Terminal.vue 的三处接线（右键「重画画面」直达强制重建、
 * 激活 watcher 与恢复路径都带退化判定）没有脱落。
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  assessWebglCanvasHealth,
  shouldRebuildWebglRenderer,
  type WebglCanvasMeasurement
} from '../terminal-webgl-health'

function measurement(partial: Partial<WebglCanvasMeasurement>): WebglCanvasMeasurement {
  return {
    backingWidth: 1600,
    backingHeight: 1200,
    cssWidth: 800,
    cssHeight: 600,
    devicePixelRatio: 2,
    ...partial
  }
}

describe('assessWebglCanvasHealth — 假死模拟', () => {
  it('绘制缓冲被清零（backing 为 0）→ 退化', () => {
    expect(assessWebglCanvasHealth(measurement({ backingWidth: 0, backingHeight: 0 }))).toBe('degraded')
    expect(assessWebglCanvasHealth(measurement({ backingWidth: 0 }))).toBe('degraded')
    expect(assessWebglCanvasHealth(measurement({ backingHeight: 0 }))).toBe('degraded')
  })

  it('画布停留在默认 300×150（从未按终端尺寸 resize 过）→ 退化', () => {
    const health = assessWebglCanvasHealth(
      measurement({ backingWidth: 300, backingHeight: 150, cssWidth: 1200, cssHeight: 800, devicePixelRatio: 1 })
    )
    expect(health).toBe('degraded')
  })

  it('DPR 切换后缓冲没跟上（比值远低于应有值）→ 退化', () => {
    // 容器已按 dpr=3 布局，缓冲还停在 dpr=1 的尺寸：比值 1 < 3×0.5
    const health = assessWebglCanvasHealth(
      measurement({ backingWidth: 800, backingHeight: 600, cssWidth: 800, cssHeight: 600, devicePixelRatio: 3 })
    )
    expect(health).toBe('degraded')
  })

  it('比值恰在容忍带边界（应有值的一半）→ 不判退化：画面会糊但还活着，refresh 即可', () => {
    // dpr=2 而缓冲停在 dpr=1 尺寸：比值 1 = 2×0.5，恰在下限，按设计不重建
    const health = assessWebglCanvasHealth(
      measurement({ backingWidth: 800, backingHeight: 600, cssWidth: 800, cssHeight: 600, devicePixelRatio: 2 })
    )
    expect(health).toBe('ok')
  })

  it('单维退化（只有高度塌掉）→ 退化', () => {
    expect(assessWebglCanvasHealth(measurement({ backingHeight: 150 }))).toBe('degraded')
  })
})

describe('assessWebglCanvasHealth — 健康画布', () => {
  it('dpr=1 与 dpr=2 的标准尺寸 → 健康', () => {
    expect(
      assessWebglCanvasHealth(measurement({ backingWidth: 800, backingHeight: 600, devicePixelRatio: 1 }))
    ).toBe('ok')
    expect(assessWebglCanvasHealth(measurement({}))).toBe('ok')
  })

  it('取整误差（±1 设备像素）→ 仍健康', () => {
    expect(assessWebglCanvasHealth(measurement({ backingWidth: 1601, backingHeight: 1199 }))).toBe('ok')
    expect(assessWebglCanvasHealth(measurement({ backingWidth: 1599, backingHeight: 1201 }))).toBe('ok')
  })

  it('自检纯读：冻结量测对象不抛错、重复判定结果一致', () => {
    const frozen = Object.freeze(measurement({}))
    expect(assessWebglCanvasHealth(frozen)).toBe('ok')
    expect(assessWebglCanvasHealth(frozen)).toBe('ok')
    const frozenDead = Object.freeze(measurement({ backingWidth: 0, backingHeight: 0 }))
    expect(assessWebglCanvasHealth(frozenDead)).toBe('degraded')
  })
})

describe('assessWebglCanvasHealth — 隐藏/未布局', () => {
  it('CSS 尺寸为 0 → unknown，不误判退化', () => {
    expect(assessWebglCanvasHealth(measurement({ cssWidth: 0, cssHeight: 0 }))).toBe('unknown')
    expect(assessWebglCanvasHealth(measurement({ cssWidth: 0, backingWidth: 0 }))).toBe('unknown')
  })
})

describe('shouldRebuildWebglRenderer — 恢复决策', () => {
  it('假死后切回标签：退化判定 → 走重建（恢复显示）', () => {
    const health = assessWebglCanvasHealth(measurement({ backingWidth: 0, backingHeight: 0 }))
    expect(shouldRebuildWebglRenderer({ contextLost: false, health })).toBe(true)
  })

  it('健康画布：不重建，只 refresh（内容与滚动位置不动）', () => {
    const health = assessWebglCanvasHealth(measurement({}))
    expect(shouldRebuildWebglRenderer({ contextLost: false, health })).toBe(false)
  })

  it('上下文正式丢失：照旧重建；unknown 不触发', () => {
    expect(shouldRebuildWebglRenderer({ contextLost: true, health: 'ok' })).toBe(true)
    expect(shouldRebuildWebglRenderer({ contextLost: false, health: 'unknown' })).toBe(false)
  })
})

describe('Terminal.vue 接线核对', () => {
  const vueSource = readFileSync(new URL('../Terminal.vue', import.meta.url), 'utf8')

  it('右键菜单有「重画画面」项，走 redraw 文案键', () => {
    expect(vueSource).toContain("t('terminal.contextMenu.redraw')")
    expect(vueSource).toContain('@click="menuRedraw()"')
  })

  it('「重画画面」直达强制重建路径 restoreTerminalPaint(true)', () => {
    const handler = vueSource.match(/const menuRedraw = \(\) => \{([\s\S]*?)\n\}/)
    expect(handler).not.toBeNull()
    expect(handler![1]).toContain('restoreTerminalPaint(true)')
  })

  it('激活 watcher 与恢复路径都带画布退化判定', () => {
    expect(vueSource).toContain('isWebglContextLost() || isWebglCanvasDegraded()')
    expect(vueSource).toContain('canvas-degraded-on-restore')
  })

  it('中英文案键成对存在', () => {
    const zh = readFileSync(new URL('../../i18n/locales/zh-CN/terminal.ts', import.meta.url), 'utf8')
    const en = readFileSync(new URL('../../i18n/locales/en-US/terminal.ts', import.meta.url), 'utf8')
    expect(zh).toContain("redraw: '重画画面'")
    expect(en).toContain("redraw: 'Redraw Screen'")
  })
})
