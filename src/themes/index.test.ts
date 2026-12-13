/**
 * 浅色终端主题：ANSI white / brightWhite 必须和背景拉开对比。
 * 端口号等数字常被 shell 高亮成这两档色，对比不够就会淡到看不见。
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { getIntegratedTheme } from './index'
import { uiThemes, type UiThemeName } from './ui-themes'

function hexToRgb(hex: string): [number, number, number] {
  const n = hex.replace('#', '')
  return [
    parseInt(n.slice(0, 2), 16),
    parseInt(n.slice(2, 4), 16),
    parseInt(n.slice(4, 6), 16),
  ]
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(c => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

const LIGHT_THEMES = (Object.keys(uiThemes) as UiThemeName[]).filter(
  name => uiThemes[name].colorScheme === 'light'
)

describe('getIntegratedTheme light contrast', () => {
  it('ANSI white / brightWhite stay readable on light backgrounds', () => {
    for (const name of LIGHT_THEMES) {
      const theme = getIntegratedTheme(name)
      expect(theme.white, `${name} white`).toBeTruthy()
      expect(theme.brightWhite, `${name} brightWhite`).toBeTruthy()
      expect(theme.background, `${name} background`).toBeTruthy()
      expect(contrastRatio(theme.white!, theme.background!), `${name} white`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(theme.brightWhite!, theme.background!), `${name} brightWhite`).toBeGreaterThanOrEqual(4.5)
    }
  })
})

/**
 * 主题完整性：每套 UI 主题必须四处齐全——
 * ui-themes.ts 预览值字段填满、集成终端色存在且背景与 bgPrimary 对齐、
 * main.css 有同名主题块且结构色/主副强调/边框与预览值一致。
 * （语义 accent 不在此列：dark 主题在 main.css 里刻意用去饱和版，与预览值不同。）
 */
const UI_THEME_FIELDS = [
  'bgPrimary', 'bgSecondary', 'bgTertiary', 'bgSurface', 'bgHover',
  'textPrimary', 'textSecondary', 'textMuted',
  'accentPrimary', 'accentSecondary', 'accentSuccess', 'accentWarning', 'accentError',
  'borderColor',
] as const

const CSS_VAR_BY_FIELD: Record<string, string> = {
  bgPrimary: '--bg-primary',
  bgSecondary: '--bg-secondary',
  bgTertiary: '--bg-tertiary',
  bgSurface: '--bg-surface',
  bgHover: '--bg-hover',
  textPrimary: '--text-primary',
  textSecondary: '--text-secondary',
  textMuted: '--text-muted',
  accentPrimary: '--accent-primary',
  accentSecondary: '--accent-secondary',
  borderColor: '--border-color',
}

const TERMINAL_FIELDS = [
  'background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue',
  'brightMagenta', 'brightCyan', 'brightWhite',
] as const

describe('ui theme completeness', () => {
  const mainCss = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8')

  it('every ui theme has full preview vars and an integrated terminal theme', () => {
    for (const name of Object.keys(uiThemes) as UiThemeName[]) {
      const vars = uiThemes[name]
      for (const field of UI_THEME_FIELDS) {
        expect(vars[field], `${name}.${field}`).toMatch(/^#[0-9a-fA-F]{6}$/)
      }
      const terminal = getIntegratedTheme(name)
      for (const field of TERMINAL_FIELDS) {
        expect(terminal[field], `${name} terminal.${field}`).toBeTruthy()
      }
      expect(terminal.background, `${name} terminal background`).toBe(vars.bgPrimary)
    }
  })

  it('main.css theme blocks match ui-themes structural colors', () => {
    for (const name of Object.keys(uiThemes) as UiThemeName[]) {
      const block = mainCss.match(
        new RegExp(`\\[data-ui-theme="${name}"\\][^{]*\\{([\\s\\S]*?)\\n\\}`)
      )?.[1]
      expect(block, `${name} css block`).toBeTruthy()
      for (const [field, cssVar] of Object.entries(CSS_VAR_BY_FIELD)) {
        const value = block!.match(new RegExp(`${cssVar}:\\s*(#[0-9a-fA-F]{6})`))?.[1]
        expect(value?.toLowerCase(), `${name} ${cssVar}`).toBe(
          uiThemes[name][field as keyof typeof CSS_VAR_BY_FIELD].toLowerCase()
        )
      }
    }
  })
})
