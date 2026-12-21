/**
 * 巡检项级解析（纯逻辑层）：把包内 items.yaml（机器可读索引）与 01-巡检项.md
 * （口径源文档）解析为结构化巡检项，并按设计第八节给套餐（时点 + 档位）与
 * 时点推荐。设计依据：《一键巡检功能最优设计_v20261213_01.md》6.3（九字段+扩展）、
 * 8.1（执行模式）、8.2（套餐与档位）。
 *
 * 口径分工：items.yaml 是机器可读权威（id/组件/主机/档位/时点/执行模式/勾连组/
 * 脚本引用/判定引用），01-巡检项.md 只补每条的「基线与定级」文本（baseline）。
 * 解析纪律与地基一致：不合规收进 issues 结构化返回，不静默吞、不编造默认值；
 * 单条坏不拖垮整包——坏条剔除并在 issues 里显形，其余条目照常可用。
 */
import { load as yamlLoad } from 'js-yaml'
import type { ValidationIssue } from './inspection-pack'

/** 启用档位受控词表（设计 6.3）：必查进全部对应套餐、选查只进深检类套餐、停用不进任何套餐。 */
export const ITEM_TIERS = ['必查', '选查', '停用'] as const
export type ItemTier = (typeof ITEM_TIERS)[number]

/** 执行时点受控词表（设计二/6.3）。 */
export const ITEM_SLOTS = ['盘前', '盘中', '盘后', '日终', '周', '月'] as const
export type ItemSlot = (typeof ITEM_SLOTS)[number]

/** 执行模式（设计 8.1）：parallel=独立并发 / depends=顺序依赖 / join=勾连判定。 */
export const ITEM_EXEC_MODES = ['parallel', 'depends', 'join'] as const
export type ItemExecMode = (typeof ITEM_EXEC_MODES)[number]

/**
 * 勾连拼合的结构化口径（可选）：包内判定规则若以结构化字段给出（将来判定表
 * verdict-table.yaml 收编后由 items.yaml 承载），引擎按此自动拼合判定；
 * 缺此字段的勾连组引擎降级为「采集齐全 + 人工可读汇总」（见引擎 join 判定）。
 * - fields-equal：各端同一字段值全等才算通过（如集群状态/角色口径拼合）；
 * - exactly-one：恰一台在指定字段上取值为 value（可选 expectHost 限定应为哪台，如 VIP 归属）；
 * - per-host-equals：逐台字段值须等于期望表（键为 IP，如主备互斥计数）。
 */
export type JoinRule =
  | { kind: 'fields-equal'; field: string }
  | { kind: 'exactly-one'; field: string; value: string; expectHost?: string }
  | { kind: 'per-host-equals'; field: string; expect: Record<string, string> }

export interface InspectionItem {
  id: string
  name: string
  /** 组件代码（如 DB/SVC/TBL/MW……），分组呈现与折叠的维度。 */
  component: string
  hosts: string[]
  tier: ItemTier
  slots: ItemSlot[]
  execMode: ItemExecMode
  /** 顺序依赖的前置条目 id（execMode=depends 时有意义，其余模式也可携带闸门依赖）。 */
  dependsOn: string[]
  /** 勾连组号（execMode=join 必填，如 JG-01）。 */
  joinGroup?: string
  /** 勾连拼合的结构化口径（缺省 = 该组走人工汇总降级）。 */
  joinRule?: JoinRule
  /** 判定引用（如 TC-01 / LR-DB09，指向 02-判定规则.md）。 */
  rulesRef?: string
  /** 脚本引用（包内脚本名或采集说明文本）。 */
  scriptRef: string
  /**
   * 本地采集器名（package.yaml collectors 登记键，路线 B）：本项不逐台
   * 下发命令/脚本，由整轮在本机跑一次的采集器流水线采集、产物按条目
   * 回填。缺省 = 命令/包内脚本形态（按 scriptRef 判定）。
   */
  collector?: string
  /** 风险定级（纯只读/提权只读，设计 5.4）。 */
  riskLevel?: string
  /** 基线与定级文本（自 01-巡检项.md 对应条目抽取，md 缺失/未命中时不填）。 */
  baseline?: string
}

export interface ItemsParseResult {
  items: InspectionItem[]
  issues: ValidationIssue[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseJoinRule(
  raw: unknown,
  basePath: string,
  issues: ValidationIssue[]
): JoinRule | undefined {
  if (raw === undefined || raw === null) return undefined
  if (
    !isRecord(raw) ||
    typeof raw.kind !== 'string' ||
    typeof raw.field !== 'string' ||
    !raw.field
  ) {
    issues.push({
      path: `${basePath}.joinRule`,
      code: 'invalid-join-rule',
      message: 'joinRule 必须是 {kind, field, ...} 对象'
    })
    return undefined
  }
  if (raw.kind === 'fields-equal') return { kind: 'fields-equal', field: raw.field }
  if (raw.kind === 'exactly-one') {
    if (typeof raw.value !== 'string') {
      issues.push({
        path: `${basePath}.joinRule.value`,
        code: 'invalid-join-rule',
        message: 'exactly-one 规则必须带 value（字符串）'
      })
      return undefined
    }
    const rule: JoinRule = { kind: 'exactly-one', field: raw.field, value: raw.value }
    if (typeof raw.expectHost === 'string' && raw.expectHost) rule.expectHost = raw.expectHost
    return rule
  }
  if (raw.kind === 'per-host-equals') {
    if (!isRecord(raw.expect)) {
      issues.push({
        path: `${basePath}.joinRule.expect`,
        code: 'invalid-join-rule',
        message: 'per-host-equals 规则必须带 expect（IP→期望值）对象'
      })
      return undefined
    }
    const expect: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.expect)) expect[k] = String(v)
    return { kind: 'per-host-equals', field: raw.field, expect }
  }
  issues.push({
    path: `${basePath}.joinRule.kind`,
    code: 'invalid-join-rule',
    message: `未知 joinRule.kind：${String(raw.kind)}`
  })
  return undefined
}

/**
 * 从 01-巡检项.md 抽取每条的「基线与定级」文本：条目以 `**ID 名称**〔…〕` 起头，
 * 其下 `- 基线与定级：…` 行即基线。抽不到的条目不入表（调用方不填 baseline，不编造）。
 */
export function parseItemsMarkdownBaselines(mdText: string): Map<string, string> {
  const baselines = new Map<string, string>()
  const lines = mdText.split(/\r?\n/)
  let currentId: string | null = null
  for (const line of lines) {
    const head = /^\*\*([A-Z]+-\d+)\s/.exec(line)
    if (head) {
      currentId = head[1]
      continue
    }
    if (currentId) {
      const m = /^-\s*基线与定级：(.+)$/.exec(line.trim())
      if (m && !baselines.has(currentId)) baselines.set(currentId, m[1].trim())
    }
  }
  return baselines
}

/**
 * 解析 items.yaml（+ 可选 01-巡检项.md 补 baseline）。
 * 顶层结构不合（非对象/无 items 数组/YAML 语法错）→ items 为空 + issues 说明；
 * 单条不合规 → 该条剔除 + issues 记录，其余照常。dependsOn 指向不存在的条目
 * 记 issue 但保留条目（引擎会把缺失依赖按「依赖未巡」处理，不静默忽略）。
 */
export function parsePackageItems(itemsYamlText: string, itemsMdText?: string): ItemsParseResult {
  const issues: ValidationIssue[] = []
  let doc: unknown
  try {
    doc = yamlLoad(itemsYamlText)
  } catch (err) {
    return {
      items: [],
      issues: [
        {
          path: 'items',
          code: 'yaml-parse-error',
          message: `items.yaml 解析失败：${err instanceof Error ? err.message : String(err)}`
        }
      ]
    }
  }
  if (!isRecord(doc) || !Array.isArray(doc.items)) {
    return {
      items: [],
      issues: [{ path: 'items', code: 'missing-field', message: 'items.yaml 必须含 items 数组' }]
    }
  }

  const baselines = itemsMdText
    ? parseItemsMarkdownBaselines(itemsMdText)
    : new Map<string, string>()
  const items: InspectionItem[] = []
  const seenIds = new Set<string>()

  doc.items.forEach((raw, i) => {
    const base = `items[${i}]`
    if (!isRecord(raw)) {
      issues.push({ path: base, code: 'invalid-type', message: '巡检项条目必须是对象' })
      return
    }
    let ok = true
    const fail = (path: string, code: string, message: string) => {
      issues.push({ path, code, message })
      ok = false
    }

    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!id) fail(`${base}.id`, 'missing-field', '巡检项缺少 id')
    else if (seenIds.has(id)) fail(`${base}.id`, 'duplicate-id', `巡检项 id 重复：${id}`)
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!name) fail(`${base}.name`, 'missing-field', `巡检项 ${id || base} 缺少 name`)
    const component = typeof raw.component === 'string' ? raw.component.trim() : ''
    if (!component)
      fail(`${base}.component`, 'missing-field', `巡检项 ${id || base} 缺少 component`)

    let tier: ItemTier = '必查'
    if (typeof raw.tier !== 'string' || !(ITEM_TIERS as readonly string[]).includes(raw.tier))
      fail(
        `${base}.tier`,
        'invalid-tier',
        `档位必须是 ${ITEM_TIERS.join('/')} 之一，实际：${String(raw.tier)}`
      )
    else tier = raw.tier as ItemTier

    let execMode: ItemExecMode = 'parallel'
    if (
      typeof raw.execMode !== 'string' ||
      !(ITEM_EXEC_MODES as readonly string[]).includes(raw.execMode)
    )
      fail(
        `${base}.execMode`,
        'invalid-exec-mode',
        `执行模式必须是 ${ITEM_EXEC_MODES.join('/')} 之一，实际：${String(raw.execMode)}`
      )
    else execMode = raw.execMode as ItemExecMode

    const slots: ItemSlot[] = []
    if (!Array.isArray(raw.slots) || raw.slots.length === 0) {
      fail(`${base}.slots`, 'missing-field', `巡检项 ${id || base} 缺少 slots（执行时点集合）`)
    } else {
      for (const s of raw.slots) {
        if (typeof s === 'string' && (ITEM_SLOTS as readonly string[]).includes(s))
          slots.push(s as ItemSlot)
        else
          fail(
            `${base}.slots`,
            'invalid-slot',
            `执行时点必须是 ${ITEM_SLOTS.join('/')} 之一，实际：${String(s)}`
          )
      }
    }

    const hosts: string[] = []
    if (raw.hosts !== undefined && raw.hosts !== null) {
      if (!Array.isArray(raw.hosts))
        fail(`${base}.hosts`, 'invalid-type', 'hosts 必须是 IP 字符串数组')
      else
        for (const h of raw.hosts)
          if (typeof h === 'string' && h.trim()) hosts.push(h.trim())
          else fail(`${base}.hosts`, 'invalid-type', 'hosts 条目必须是非空字符串（IP）')
    }

    const dependsOn: string[] = []
    if (raw.dependsOn !== undefined && raw.dependsOn !== null) {
      if (!Array.isArray(raw.dependsOn))
        fail(`${base}.dependsOn`, 'invalid-type', 'dependsOn 必须是条目 id 数组')
      else
        for (const d of raw.dependsOn)
          if (typeof d === 'string' && d.trim()) dependsOn.push(d.trim())
          else
            fail(`${base}.dependsOn`, 'invalid-type', 'dependsOn 条目必须是非空字符串（条目 id）')
    }

    let joinGroup: string | undefined
    if (typeof raw.joinGroup === 'string' && raw.joinGroup.trim()) joinGroup = raw.joinGroup.trim()
    if (execMode === 'join' && !joinGroup)
      fail(
        `${base}.joinGroup`,
        'missing-field',
        `勾连判定条目 ${id || base} 必须带 joinGroup（勾连组号）`
      )

    const scriptRef = typeof raw.scriptRef === 'string' ? raw.scriptRef.trim() : ''
    if (!scriptRef)
      fail(`${base}.scriptRef`, 'missing-field', `巡检项 ${id || base} 缺少 scriptRef（脚本引用）`)

    let collector: string | undefined
    if (raw.collector !== undefined && raw.collector !== null) {
      if (typeof raw.collector === 'string' && raw.collector.trim()) collector = raw.collector.trim()
      else
        fail(
          `${base}.collector`,
          'invalid-type',
          `巡检项 ${id || base} 的 collector 必须是采集器名字符串（package.yaml collectors 的登记键）`
        )
    }

    if (!ok) return
    seenIds.add(id)
    const item: InspectionItem = {
      id,
      name,
      component,
      hosts,
      tier,
      slots,
      execMode,
      dependsOn,
      scriptRef
    }
    if (joinGroup) item.joinGroup = joinGroup
    if (collector) item.collector = collector
    const joinRule = parseJoinRule(raw.joinRule, base, issues)
    if (joinRule) item.joinRule = joinRule
    if (typeof raw.rulesRef === 'string' && raw.rulesRef.trim()) item.rulesRef = raw.rulesRef.trim()
    if (typeof raw.riskLevel === 'string' && raw.riskLevel.trim())
      item.riskLevel = raw.riskLevel.trim()
    const baseline = baselines.get(id)
    if (baseline) item.baseline = baseline
    items.push(item)
  })

  // 依赖引用完整性：指向不存在条目只记 issue 不剔除（引擎按依赖未巡处理，显形优先于静默）。
  const ids = new Set(items.map(it => it.id))
  for (const item of items) {
    for (const dep of item.dependsOn) {
      if (!ids.has(dep))
        issues.push({
          path: `items.${item.id}.dependsOn`,
          code: 'dangling-dependency',
          message: `条目 ${item.id} 依赖的 ${dep} 不在巡检项清单中`
        })
    }
  }

  return { items, issues }
}

// ==================== 套餐（设计 8.2） ====================

export type InspectionPlanId = 'premarket' | 'intraday' | 'aftermarket'

export interface InspectionPlan {
  id: InspectionPlanId
  /** 套餐名（界面明示当前套餐用）。 */
  label: string
  /** 套餐的时点属性：条目 slots 含此时点才进套餐。 */
  slot: ItemSlot
  /** 是否纳入选查项：只有深检类套餐（盘后）纳入（设计 8.2 档位口径）。 */
  includeOptional: boolean
}

/** 预置套餐：盘前全量 / 盘中轻量 / 盘后深检（01-巡检项.md 首部口径同此）。 */
export const INSPECTION_PLANS: InspectionPlan[] = [
  { id: 'premarket', label: '盘前套餐', slot: '盘前', includeOptional: false },
  { id: 'intraday', label: '盘中轻量', slot: '盘中', includeOptional: false },
  { id: 'aftermarket', label: '盘后深检', slot: '盘后', includeOptional: true }
]

export function getInspectionPlan(planId: InspectionPlanId): InspectionPlan {
  const plan = INSPECTION_PLANS.find(p => p.id === planId)
  if (!plan) throw new Error(`未知巡检套餐：${planId}`)
  return plan
}

/**
 * 时点推荐（设计 8.2：未指定套餐时按当前时点自动选并明示）：
 * 09:30 前 → 盘前套餐；09:30–15:00 交易时段 → 盘中轻量；15:00 后 → 盘后深检。
 * 入参用本地时间（交易时段按 A 股连续竞价口径，含集合竞价起点的近似处理）。
 */
export function recommendPlanId(at: Date): InspectionPlanId {
  const minutes = at.getHours() * 60 + at.getMinutes()
  if (minutes < 9 * 60 + 30) return 'premarket'
  if (minutes < 15 * 60) return 'intraday'
  return 'aftermarket'
}

/** 条目未被选入套餐的原因：停用（不进任何套餐）/ 时点不符或选查未纳入（不在本套餐）。 */
export type ItemExclusionReason = 'disabled' | 'not-in-plan'

/**
 * 按套餐选条：停用永不选；slots 须含套餐时点；必查恒选、选查仅深检类套餐选。
 * 返回选中条目与被排除条目（带原因）——排除也要显形，整轮记录里留痕（设计 9.4 完整性）。
 */
export function selectPlanItems(
  items: InspectionItem[],
  planId: InspectionPlanId
): {
  selected: InspectionItem[]
  excluded: Array<{ item: InspectionItem; reason: ItemExclusionReason }>
} {
  const plan = getInspectionPlan(planId)
  const selected: InspectionItem[] = []
  const excluded: Array<{ item: InspectionItem; reason: ItemExclusionReason }> = []
  for (const item of items) {
    if (item.tier === '停用') {
      excluded.push({ item, reason: 'disabled' })
      continue
    }
    const inSlot = item.slots.includes(plan.slot)
    const tierOk = item.tier === '必查' || (item.tier === '选查' && plan.includeOptional)
    if (inSlot && tierOk) selected.push(item)
    else excluded.push({ item, reason: 'not-in-plan' })
  }
  return { selected, excluded }
}
