/**
 * 上下文压缩的两档预设，以及「按项微调」时怎么从开关还原出当前档。
 *
 * 六个开关以前默认全开，设置页又关不掉。全开里有几项会改写已经发出去的前缀
 * （工具输出提前老化、未到阈值就滚动预摘要），云端模型的 Prompt Cache 就对不上。
 *
 * 保缓存：关掉会改前缀或额外再打一轮的项，结构化小结和后台压缩留着
 * （后台压缩只在真该压的时候换入一次，不在每一轮改前缀）。
 * 激进瘦身：六项全开，和改设置页之前的行为一致。
 * 未选过预设、或磁盘上没有这个字段：按各项开关现算。缺省的开关仍算开，
 * 所以老配置不选预设时仍是激进瘦身，不会被一次升级改掉。
 */

export const COMPACTION_SWITCH_KEYS = [
  'toolOutputAging',
  'backgroundCompaction',
  'compactionChunking',
  'compactionStructuredSummary',
  'compactionVerifySummary',
  'compactionRollingSummary',
] as const

export type CompactionSwitchKey = (typeof COMPACTION_SWITCH_KEYS)[number]

export type CompactionFlags = Record<CompactionSwitchKey, boolean>

/** 空字符串 = 还没选过预设，按各项开关现算 */
export type StoredCompactionPreset = '' | 'cache-friendly' | 'aggressive' | 'custom'

export type CompactionPreset = 'cache-friendly' | 'aggressive' | 'custom'

export const AGGRESSIVE_COMPACTION_FLAGS: CompactionFlags = {
  toolOutputAging: true,
  backgroundCompaction: true,
  compactionChunking: true,
  compactionStructuredSummary: true,
  compactionVerifySummary: true,
  compactionRollingSummary: true,
}

/**
 * 保缓存：不在每一轮改写旧工具输出，也不在窗口还没满时先滚动预摘要；
 * 分块和校验是额外请求，默认关掉。结构化小结只影响压完后的那份文字。
 * 后台压缩留着：它不改「还没压」的前缀，只避免回合里干等。
 */
export const CACHE_FRIENDLY_COMPACTION_FLAGS: CompactionFlags = {
  toolOutputAging: false,
  backgroundCompaction: true,
  compactionChunking: false,
  compactionStructuredSummary: true,
  compactionVerifySummary: false,
  compactionRollingSummary: false,
}

export function flagsForCompactionPreset(preset: 'cache-friendly' | 'aggressive'): CompactionFlags {
  const source = preset === 'cache-friendly' ? CACHE_FRIENDLY_COMPACTION_FLAGS : AGGRESSIVE_COMPACTION_FLAGS
  return { ...source }
}

/** 只有明确的 false 算关。缺字段、别的类型都算开，和旧配置的读取口径一致。 */
export function normalizeCompactionFlags(
  raw?: Partial<Record<CompactionSwitchKey, unknown>> | null
): CompactionFlags {
  const flags = {} as CompactionFlags
  for (const key of COMPACTION_SWITCH_KEYS) {
    flags[key] = raw?.[key] !== false
  }
  return flags
}

export function compactionFlagsEqual(a: CompactionFlags, b: CompactionFlags): boolean {
  return COMPACTION_SWITCH_KEYS.every(key => a[key] === b[key])
}

/** 开关组合落在哪一档。对不上两档预设就是「已按项调整」。 */
export function detectCompactionPreset(flags: CompactionFlags): CompactionPreset {
  if (compactionFlagsEqual(flags, CACHE_FRIENDLY_COMPACTION_FLAGS)) return 'cache-friendly'
  if (compactionFlagsEqual(flags, AGGRESSIVE_COMPACTION_FLAGS)) return 'aggressive'
  return 'custom'
}

/**
 * 设置页看到的档位和六项开关。
 * 选了保缓存 / 激进瘦身时，以该档为准（即使各项还是上次留下的旧值）。
 * 选了按项调整、或还没选过：以各项为准，缺省仍算开。
 */
export function resolveCompactionSettings(input: {
  preset?: unknown
  flags?: Partial<Record<CompactionSwitchKey, unknown>> | null
}): { preset: CompactionPreset; flags: CompactionFlags } {
  if (input.preset === 'cache-friendly') {
    return { preset: 'cache-friendly', flags: flagsForCompactionPreset('cache-friendly') }
  }
  if (input.preset === 'aggressive') {
    return { preset: 'aggressive', flags: flagsForCompactionPreset('aggressive') }
  }
  const flags = normalizeCompactionFlags(input.flags)
  if (input.preset === 'custom') return { preset: 'custom', flags }
  return { preset: detectCompactionPreset(flags), flags }
}

/** 运行时读某一项：预设档盖过单项；没选过预设才看单项（缺省为开）。 */
export function effectiveCompactionFlag(
  preset: unknown,
  key: CompactionSwitchKey,
  stored: unknown
): boolean {
  if (preset === 'cache-friendly') return CACHE_FRIENDLY_COMPACTION_FLAGS[key]
  if (preset === 'aggressive') return AGGRESSIVE_COMPACTION_FLAGS[key]
  return stored !== false
}

export function withCompactionSwitch(
  flags: CompactionFlags,
  key: CompactionSwitchKey,
  enabled: boolean
): { preset: 'custom'; flags: CompactionFlags } {
  return { preset: 'custom', flags: { ...flags, [key]: enabled } }
}

/**
 * 各项开关默认收着。已经按项调整过、又还没亲手收起时，打开设置就展开，
 * 免得自定义的那几项藏在折叠后面。
 * userChoice 为 null 表示这页还没点过展开/收起。
 */
export function shouldExpandCompactionSwitches(
  preset: CompactionPreset,
  userChoice: boolean | null
): boolean {
  if (userChoice !== null) return userChoice
  return preset === 'custom'
}

/** 会话栏：欢迎页浮层和还接不上接力的输入框不放这排按钮。 */
export function showSessionContextBar(input: {
  embedded?: boolean
  overlay?: boolean
  canRelay: boolean
}): boolean {
  return !input.embedded && !input.overlay && input.canRelay
}
