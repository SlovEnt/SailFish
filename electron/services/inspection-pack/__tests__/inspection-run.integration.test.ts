/**
 * 联调（真实包 + 桩执行器）：改写后的做市商真实包走完整链路——
 * importPackage 导入 → loadPackageItems 列表 → startInspectionRun 发起一轮
 * （桩执行器）→ 事件流状态流转 → 整轮汇总。样例目录不在时跳过（CI 无样例）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { InspectionPackService } from '../inspection-pack.service'
import type { InspectionRunEvent } from '../inspection-engine'

const REAL_PACK_DIR = path.resolve(
  __dirname,
  '../../../../../SailFish-web-audit/巡检包/金证做市商系统'
)
const hasRealPack = existsSync(path.join(REAL_PACK_DIR, 'package.yaml'))

let registryRoot: string
let sourceDir: string

beforeEach(async () => {
  registryRoot = await mkdtemp(path.join(tmpdir(), 'insp-run-registry-'))
  sourceDir = await mkdtemp(path.join(tmpdir(), 'insp-run-source-'))
})

afterEach(async () => {
  await rm(registryRoot, { recursive: true, force: true })
  await rm(sourceDir, { recursive: true, force: true })
})

describe.skipIf(!hasRealPack)('联调 · 做市商真实包（扁平 package.yaml 改写后）', () => {
  it('导入 → 列表 → 发起一轮（桩）→ 状态流转与汇总', async () => {
    // 摆一份真实包副本作导入源（不直接导入样例目录，避免注册表来源指着样例目录写）
    const srcPack = path.join(sourceDir, '金证做市商系统')
    await cp(REAL_PACK_DIR, srcPack, { recursive: true })

    const svc = new InspectionPackService({ packagesRoot: registryRoot, useStubExecutor: true })
    const registration = await svc.importPackage(srcPack)
    expect(registration.name).toBe('金证做市商系统')
    expect(registration.registeredVersion).toBe('v20261213.01')

    const registrations = await svc.listRegistrations()
    expect(registrations.map(r => r.name)).toEqual(['金证做市商系统'])

    // 版本门：未配源 → source-unreachable + unconfirmedLatest（「未能确认最新」仍可继续）
    const sync = await svc.checkVersionSync('金证做市商系统')
    expect(sync.status).toBe('source-unreachable')
    expect(sync.unconfirmedLatest).toBe(true)

    const loaded = await svc.loadPackageItems('金证做市商系统')
    expect(loaded.items).toHaveLength(72)
    expect(loaded.plans.map(p => [p.id, p.itemCount])).toEqual([
      ['premarket', 64],
      ['intraday', 33],
      ['aftermarket', 55]
    ])

    const events: InspectionRunEvent[] = []
    svc.onRunEvent(e => events.push(e))
    const run0 = await svc.startInspectionRun({ name: '金证做市商系统', planId: 'premarket' })
    expect(run0.executorName).toBe('stub')
    const engine = (
      svc as unknown as { runEngine: import('../inspection-engine').InspectionEngine }
    ).runEngine
    const run = await engine.whenFinished(run0.id)

    expect(run.status).toBe('finished')
    expect(run.summary.total).toBe(72)
    expect(run.summary.planned).toBe(64)
    // 新口径（脚本准入整改）：真实包尚无 scripts 清单（脚本待收编），
    // 68 条脚本项一律守卫拦截、不凭条目引用放行；勾连项成员同为脚本项，
    // 在拼合前已被拦截，不再走到「待人工拼合」；无脚本面的项照常走完。
    const blocked = run.items.filter(i => i.reason === 'guard-blocked')
    const depBlocked = run.items.filter(i => i.reason === 'dependency-not-inspected')
    expect(blocked.length).toBeGreaterThan(0)
    expect(run.summary.passed).toBe(
      run.summary.planned - blocked.length - depBlocked.length
    )
    expect(run.summary.abnormal).toBe(0)
    // 停用项 CAL-06 建轮即未巡·停用
    expect(run.items.find(i => i.itemId === 'CAL-06')!.reason).toBe('disabled')
    // 事件流：run-started 开头、run-finished 收尾、中间有 item-updated
    expect(events[0].type).toBe('run-started')
    expect(events[events.length - 1].type).toBe('run-finished')
    expect(events.some(e => e.type === 'item-updated')).toBe(true)
    // getRun 快照与事件流终态一致（报告棒消费口）
    expect(svc.getInspectionRun(run.id)?.summary).toEqual(run.summary)
  })
})
