/**
 * WebGL 画布「假死」探测（纯函数，无 DOM 依赖；DOM 量测在 Terminal.vue 侧）。
 *
 * 背景：终端的 WebGL 画布会进入「上下文没丢、但画不出」的状态——绘制缓冲尺寸
 * 退化、画布被清零等。此时 gl.isContextLost() 返回 false，现行恢复只 refresh，
 * 对坏画布无效，于是用户盯着标签时画面永久空白。本模块给恢复逻辑补一档
 * 「退化判定」，命中后与上下文丢失同路：整套重建渲染器。
 *
 * 健康不变量（由 @xterm/addon-webgl 的 WebglRenderer.handleResize 决定）：
 *   canvas.width  = 终端列数 × 设备像素单元格宽（绘制缓冲尺寸）
 *   canvas 的 CSS 宽（即 clientWidth）= round(canvas.width / devicePixelRatio)
 * 因此健康时 backing/css 的比值应 ≈ devicePixelRatio。
 *
 * 退化信号（只认严重偏离，避免误判）：
 * - 绘制缓冲任一维为 0（画布被清零/以 0 尺寸初始化后没恢复）；
 * - backing/css 比值 < 0.5×dpr 或 > 2×dpr（如画布停留在默认 300×150、
 *   或 DPR 切换后缓冲没跟上）。正常取整误差、resize 进行中、DPR 变化的
 *   瞬时状态都落在这个带宽内，不会误触发重建。
 *
 * 边界（已知测不到的部分）：纹理图集损坏但画布尺寸不变的假死，本探测无感，
 * 靠右键菜单「重画画面」手动重建兜底。容器不可见（CSS 尺寸为 0）时不下
 * 结论（返回 'unknown'），隐藏标签不会被误判、也不会被无谓重建。
 *
 * 本函数只读入参、不修改任何状态：正常画布经过自检零副作用——不触碰终端
 * 缓冲、画面内容与滚动位置。
 */
export type WebglCanvasHealth = 'ok' | 'degraded' | 'unknown'

export interface WebglCanvasMeasurement {
  /** 绘制缓冲宽（canvas.width，设备像素） */
  backingWidth: number
  /** 绘制缓冲高（canvas.height，设备像素） */
  backingHeight: number
  /** CSS 布局宽（canvas.clientWidth） */
  cssWidth: number
  /** CSS 布局高（canvas.clientHeight） */
  cssHeight: number
  devicePixelRatio: number
}

const MIN_RATIO_FACTOR = 0.5
const MAX_RATIO_FACTOR = 2

export function assessWebglCanvasHealth(m: WebglCanvasMeasurement): WebglCanvasHealth {
  // 容器没布局/不可见：量测无意义，不下结论，避免隐藏标签误报
  if (m.cssWidth <= 0 || m.cssHeight <= 0) return 'unknown'
  // 容器有尺寸而绘制缓冲为 0：画布已退化，refresh 救不回来
  if (m.backingWidth <= 0 || m.backingHeight <= 0) return 'degraded'
  const dpr = m.devicePixelRatio > 0 ? m.devicePixelRatio : 1
  const ratioX = m.backingWidth / m.cssWidth
  const ratioY = m.backingHeight / m.cssHeight
  if (ratioX < dpr * MIN_RATIO_FACTOR || ratioX > dpr * MAX_RATIO_FACTOR) return 'degraded'
  if (ratioY < dpr * MIN_RATIO_FACTOR || ratioY > dpr * MAX_RATIO_FACTOR) return 'degraded'
  return 'ok'
}

/** 恢复决策：上下文丢失或画布退化，任一成立都整套重建；'unknown' 不触发。 */
export function shouldRebuildWebglRenderer(input: {
  contextLost: boolean
  health: WebglCanvasHealth
}): boolean {
  return input.contextLost || input.health === 'degraded'
}
