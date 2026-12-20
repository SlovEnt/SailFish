/**
 * 巡检项级解析测试：合成样本验校验口径；做市商真实包（仓库外 web-audit 样例目录）
 * 验实测计数——文件不在时跳过真实包用例（CI 无样例），本机联调必须跑到。
 */
import { beforeAll, describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  parsePackageItems,
  parseItemsMarkdownBaselines,
  recommendPlanId,
  selectPlanItems
} from '../inspection-items'

const REAL_PACK_DIR = path.resolve(
  __dirname,
  '../../../../../SailFish-web-audit/巡检包/金证做市商系统'
)
const hasRealPack = existsSync(path.join(REAL_PACK_DIR, 'items.yaml'))

const SAMPLE = `
package: 样例系统
version: v20261213.01
items:
  - id: A-01
    name: 闸门
    component: JOB
    hosts: []
    tier: 必查
    slots: [盘前]
    execMode: depends
    dependsOn: []
    scriptRef: 无（执行端判定）
    riskLevel: 纯只读
  - id: A-02
    name: 依赖项
    component: SVC
    hosts: ["10.0.0.1"]
    tier: 必查
    slots: [盘前, 盘后]
    execMode: depends
    dependsOn: [A-01]
    scriptRef: collect.py
    riskLevel: 纯只读
  - id: B-01
    name: 勾连甲
    component: DB
    hosts: ["10.0.0.1", "10.0.0.2"]
    tier: 必查
    slots: [盘前]
    execMode: join
    joinGroup: JG-01
    joinRule: { kind: exactly-one, field: vip, value: "1", expectHost: "10.0.0.1" }
    scriptRef: collect.py
    riskLevel: 提权只读
  - id: B-02
    name: 选查项
    component: DB
    hosts: ["10.0.0.1"]
    tier: 选查
    slots: [盘后]
    execMode: parallel
    scriptRef: collect.py
    riskLevel: 纯只读
  - id: B-03
    name: 停用项
    component: DB
    hosts: ["10.0.0.1"]
    tier: 停用
    slots: [盘前, 盘后]
    execMode: parallel
    scriptRef: 无
    riskLevel: 纯只读
`

describe('parsePackageItems · 合成样本', () => {
  it('解析出全部字段：组件/档位/套餐时点/执行模式/勾连组/结构化拼合口径', () => {
    const { items, issues } = parsePackageItems(SAMPLE)
    expect(issues).toEqual([])
    expect(items).toHaveLength(5)
    const join = items.find(i => i.id === 'B-01')!
    expect(join.joinGroup).toBe('JG-01')
    expect(join.joinRule).toEqual({
      kind: 'exactly-one',
      field: 'vip',
      value: '1',
      expectHost: '10.0.0.1'
    })
    expect(items.find(i => i.id === 'A-02')!.dependsOn).toEqual(['A-01'])
  })

  it('坏条剔除并结构化报错，其余条目照常', () => {
    const bad = SAMPLE.replace(
      'tier: 必查\n    slots: [盘前]\n    execMode: depends',
      'tier: 乱填\n    slots: [盘前]\n    execMode: depends'
    )
    const { items, issues } = parsePackageItems(bad)
    expect(items.map(i => i.id)).not.toContain('A-01')
    expect(issues.some(i => i.code === 'invalid-tier')).toBe(true)
    // A-02 依赖 A-01 变成悬空依赖：保留条目 + dangling issue 显形
    expect(items.map(i => i.id)).toContain('A-02')
    expect(issues.some(i => i.code === 'dangling-dependency')).toBe(true)
  })

  it('join 条目缺 joinGroup 报错剔除；YAML 语法错整体显形', () => {
    const noGroup = SAMPLE.replace('    joinGroup: JG-01\n', '')
    const r1 = parsePackageItems(noGroup)
    expect(r1.items.map(i => i.id)).not.toContain('B-01')
    expect(r1.issues.some(i => i.code === 'missing-field')).toBe(true)
    const r2 = parsePackageItems('items: [未闭合')
    expect(r2.items).toEqual([])
    expect(r2.issues[0].code).toBe('yaml-parse-error')
  })

  it('01 md 基线抽取：按条目号取「基线与定级」行', () => {
    const md = [
      '**A-01 闸门**〔必查 · 盘前 · 依赖〕',
      '- 基线与定级：当日为交易日才放行',
      '',
      '**A-02 依赖项**〔必查〕',
      '- 命令：`echo ok`'
    ].join('\n')
    const baselines = parseItemsMarkdownBaselines(md)
    expect(baselines.get('A-01')).toBe('当日为交易日才放行')
    expect(baselines.has('A-02')).toBe(false)
    const { items } = parsePackageItems(SAMPLE, md)
    expect(items.find(i => i.id === 'A-01')!.baseline).toBe('当日为交易日才放行')
  })
})

describe('套餐选择与时点推荐', () => {
  const { items } = parsePackageItems(SAMPLE)
  it('盘前套餐：必查+盘前时点，停用永不入选', () => {
    const { selected, excluded } = selectPlanItems(items, 'premarket')
    expect(selected.map(i => i.id).sort()).toEqual(['A-01', 'A-02', 'B-01'])
    expect(excluded.find(e => e.item.id === 'B-03')!.reason).toBe('disabled')
    expect(excluded.find(e => e.item.id === 'B-02')!.reason).toBe('not-in-plan')
  })
  it('盘后深检：选查纳入', () => {
    const { selected } = selectPlanItems(items, 'aftermarket')
    expect(selected.map(i => i.id).sort()).toEqual(['A-02', 'B-02'])
  })
  it('时点推荐：09:30 前盘前、交易时段盘中、15:00 后盘后', () => {
    expect(recommendPlanId(new Date(2026, 11, 14, 8, 0))).toBe('premarket')
    expect(recommendPlanId(new Date(2026, 11, 14, 10, 30))).toBe('intraday')
    expect(recommendPlanId(new Date(2026, 11, 14, 16, 0))).toBe('aftermarket')
  })
})

describe.skipIf(!hasRealPack)('做市商真实包 · items.yaml 实测计数', () => {
  // 读文件放在 beforeAll：样例目录不在时套件被跳过，收集阶段不能先去打开文件。
  let items: ReturnType<typeof parsePackageItems>['items'] = []
  let issues: ReturnType<typeof parsePackageItems>['issues'] = []
  beforeAll(() => {
    const itemsText = readFileSync(path.join(REAL_PACK_DIR, 'items.yaml'), 'utf8')
    const mdText = readFileSync(path.join(REAL_PACK_DIR, '01-巡检项.md'), 'utf8')
    const parsed = parsePackageItems(itemsText, mdText)
    items = parsed.items
    issues = parsed.issues
  })

  it('解析出 72 条、零结构化问题', () => {
    expect(issues).toEqual([])
    expect(items).toHaveLength(72)
  })
  it('档位计数：必查 67 / 选查 4 / 停用 1', () => {
    expect(items.filter(i => i.tier === '必查')).toHaveLength(67)
    expect(
      items
        .filter(i => i.tier === '选查')
        .map(i => i.id)
        .sort()
    ).toEqual(['DB-11', 'DB-12', 'WEB-09', 'WIN-06'])
    expect(items.filter(i => i.tier === '停用').map(i => i.id)).toEqual(['CAL-06'])
  })
  it('执行模式计数：parallel 53 / depends 7 / join 12，勾连组 9 组（JG-01~09）', () => {
    expect(items.filter(i => i.execMode === 'parallel')).toHaveLength(53)
    expect(items.filter(i => i.execMode === 'depends')).toHaveLength(7)
    expect(items.filter(i => i.execMode === 'join')).toHaveLength(12)
    const groups = [...new Set(items.filter(i => i.joinGroup).map(i => i.joinGroup))].sort()
    expect(groups).toEqual([
      'JG-01',
      'JG-02',
      'JG-03',
      'JG-04',
      'JG-05',
      'JG-06',
      'JG-07',
      'JG-08',
      'JG-09'
    ])
  })
  it('组件计数与 01 总览一致：SVC 31 / DB 10 / TBL 6，其余合计 25', () => {
    const byComp = new Map<string, number>()
    for (const i of items) byComp.set(i.component, (byComp.get(i.component) ?? 0) + 1)
    expect(byComp.get('SVC')).toBe(31)
    expect(byComp.get('DB')).toBe(10)
    expect(byComp.get('TBL')).toBe(6)
    expect(byComp.size).toBe(12)
  })
  it('套餐条数实测：盘前 64 / 盘中 33 / 盘后深检 55', () => {
    expect(selectPlanItems(items, 'premarket').selected).toHaveLength(64)
    expect(selectPlanItems(items, 'intraday').selected).toHaveLength(33)
    expect(selectPlanItems(items, 'aftermarket').selected).toHaveLength(55)
  })
  it('判定引用 9 条带 rulesRef；基线自 01 抽取（如 DB-01 有基线文本）', () => {
    expect(items.filter(i => i.rulesRef)).toHaveLength(9)
    expect(items.filter(i => i.baseline).length).toBeGreaterThan(50)
  })
})
