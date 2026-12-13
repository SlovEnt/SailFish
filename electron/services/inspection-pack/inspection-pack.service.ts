/**
 * 巡检包服务层（IO）：在纯逻辑（inspection-pack.ts）之上接文件系统。
 *
 * 职责（地基片 + 接线/导入导出片）：
 * 1. 读运行副本根目录的 index.yaml 并做自动发现（四类键匹配、多命中交人选、无命中明示）；
 * 2. 读单个包的 package.yaml 并校验，校验失败抛结构化错误（带全部 issues），不返回半成品；
 * 3. 执行前版本同步校验：运行副本版本 vs 源索引版本，返回
 *    up-to-date / behind / ahead / source-unreachable / local-missing 五态，
 *    其中 source-unreachable 携带 unconfirmedLatest=true（设计 12.3「未能确认最新」），
 *    供报告层原样落字。源路径先抽象为可配置目录（将来可换 SVN 工作副本或同步通道）；
 * 4. 包的导入/注销/启停/导出与注册表维护：导入先校验后拷贝，注册记录落注册目录根
 *    registry.json，每次注册变更后由各包清单重生成 index.yaml（停用包不入索引）。
 *
 * 后续片已陆续并入本服务：项级解析与执行引擎（startInspectionRun）、命令
 * 守卫与审计落盘（GuardedExecutor 装配 + audit/<运行号>.jsonl）、待授权
 * 定点补巡（resumeInspectionRun）。仍不做：生成报告、UI。
 */
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { appendFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import AdmZip from 'adm-zip'
import {
  buildPackageIndex,
  comparePackageVersions,
  discoverInIndex,
  parsePackageIndex,
  parsePackageManifest,
  serializePackageIndex,
  type DiscoveryQuery,
  type DiscoveryResult,
  type PackageIndex,
  type PackageManifest,
  type PackageRegistration,
  type ValidationIssue
} from './inspection-pack'
import {
  INSPECTION_PLANS,
  parsePackageItems,
  recommendPlanId,
  selectPlanItems,
  type InspectionItem,
  type InspectionPlan,
  type InspectionPlanId
} from './inspection-items'
import {
  InspectionEngine,
  type InspectionRun,
  type InspectionRunEvent,
  type ResumeRunResult
} from './inspection-engine'
import { StubExecutor } from './inspection-executor'
import { GuardedExecutor } from './inspection-guarded-executor'
import type { GuardContext } from './inspection-guard'
import { parseAuditLog, type CommandAuditRecord } from './inspection-audit'

/** loadPackageItems 的返回：条目 + 解析问题 + 各套餐条数 + 当前时点推荐套餐。 */
export interface PackageItemsResult {
  packageName: string
  packageVersion: string
  items: InspectionItem[]
  issues: ValidationIssue[]
  plans: Array<InspectionPlan & { itemCount: number }>
  recommendedPlanId: InspectionPlanId
}

/** 结构化错误：code 供程序分支，issues 携带全部校验问题（校验失败时）。 */
export class InspectionPackError extends Error {
  readonly code: string
  readonly issues?: ValidationIssue[]

  constructor(code: string, message: string, issues?: ValidationIssue[]) {
    super(message)
    this.name = 'InspectionPackError'
    this.code = code
    this.issues = issues
  }
}

export interface InspectionPackServiceOptions {
  /** 运行副本根目录：含 index.yaml 与各包目录（小旗工作区 packages/ 或桌面镜像）。 */
  packagesRoot: string
  /** 源根目录（同构：含 index.yaml）；不配则版本校验恒为 source-unreachable。 */
  sourceRoot?: string
}

export type VersionSyncStatus = 'up-to-date' | 'behind' | 'ahead' | 'source-unreachable' | 'local-missing'

export interface VersionSyncResult {
  packageName: string
  status: VersionSyncStatus
  /** 运行副本的包版本（本地缺失时为 null）。 */
  localVersion: string | null
  /** 源索引登记的包版本（源不可达/源里无此包时为 null）。 */
  sourceVersion: string | null
  /** 是否已确认本地就是最新版：只有 up-to-date 为 true，其余一律 false。 */
  confirmedLatest: boolean
  /** 「未能确认最新」标记（设计 12.3）：源不可达时为 true，报告层须原样呈现。 */
  unconfirmedLatest: boolean
  /** 状态成因说明（给报告与日志看，不参与程序分支）。 */
  detail: string
  checkedAt: number
}

export interface DiscoverOutcome {
  result: DiscoveryResult
  /** 索引里被剔除条目的校验问题（发现照常进行，但问题必须显形）。 */
  indexIssues: ValidationIssue[]
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
}

/** 注册表文件名：放注册目录根，与 index.yaml 和各包副本同居（见 listRegistrations 说明）。 */
export const REGISTRY_FILE_NAME = 'registry.json'

export interface ImportPackageOptions {
  /** 来源类型：文件夹导入为 folder；将来 SVN 工作副本导入传 svn。缺省按 folder。 */
  sourceKind?: PackageRegistration['source']['kind']
}

export interface ExportPackageResult {
  /** 实际导出落点：目录导出为目录路径，zip 导出为 .zip 文件路径。 */
  targetPath: string
  format: 'directory' | 'zip'
}

export class InspectionPackService {
  private readonly packagesRoot: string
  private readonly sourceRoot?: string
  /**
   * 当前包的守卫上下文补充（脚本登记表/实际哈希）：startInspectionRun /
   * resumeInspectionRun 在发起前按目标包刷新，GuardedExecutor 每次采集时
   * 读取。单机单用户、轮次串行发起的现状下够用；并发多包轮次时须改按
   * runId 分桶（真实 SSH 执行器接入时一并处理）。
   */
  private guardPackageContext: Partial<GuardContext> = {}

  /**
   * 执行引擎装配点：【守卫 + 桩执行器】——引擎与执行器之间接
   * GuardedExecutor（授权棒）：每条项采集前先过命令守卫并落审计，
   * block → 未巡·守卫拦截、needs-human → 未巡·待授权、admit 才交执行器。
   * 包内 scripts 本体待小旗收编，内层仍是 StubExecutor 联调；真实 SSH
   * 执行器就位后只换 GuardedExecutor 的内层构造入参（见
   * inspection-executor.ts 的接点说明），守卫/审计/服务与 IPC 不动。
   */
  private readonly runEngine = new InspectionEngine(
    new GuardedExecutor(new StubExecutor(), {
      contextFor: () => this.guardPackageContext,
      audit: record => {
        this.appendAuditRecord(record)
      }
    })
  )

  constructor(options: InspectionPackServiceOptions) {
    this.packagesRoot = options.packagesRoot
    this.sourceRoot = options.sourceRoot
  }

  /** 注册目录根（接线层展示/排障用）。 */
  get root(): string {
    return this.packagesRoot
  }

  // ==================== 注册表（导入/导出片） ====================
  //
  // 持久化方案：注册记录落注册目录根的 registry.json，不进 ConfigService。
  // 理由：注册记录是「随注册目录走的数据」（含来源出处与同步结论，见纯逻辑层
  // PackageRegistration 注释），与副本和 index.yaml 同居才能整体搬移/备份/重建；
  // ConfigService 只存用户偏好型配置（根路径本身经它配置），不承载业务数据。

  private get registryPath(): string {
    return path.join(this.packagesRoot, REGISTRY_FILE_NAME)
  }

  /** 读全部注册记录；注册表文件不存在视为空（尚未导入任何包），内容损坏抛结构化错误。 */
  async listRegistrations(): Promise<PackageRegistration[]> {
    let text: string
    try {
      text = await readFile(this.registryPath, 'utf8')
    } catch (err) {
      if (isEnoent(err)) return []
      throw new InspectionPackError('registry-read-failed', `注册表读取失败：${(err as Error).message}`)
    }
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      throw new InspectionPackError('registry-invalid', `注册表不是合法 JSON：${this.registryPath}`)
    }
    if (!Array.isArray(doc))
      throw new InspectionPackError('registry-invalid', '注册表必须是注册记录数组')
    return doc as PackageRegistration[]
  }

  private async saveRegistrations(registrations: PackageRegistration[]): Promise<void> {
    await mkdir(this.packagesRoot, { recursive: true })
    await writeFile(this.registryPath, `${JSON.stringify(registrations, null, 2)}\n`, 'utf8')
  }

  /**
   * 由注册表 + 各启用包的清单重生成 index.yaml（索引生成器的落盘口）。
   * 停用包不入索引——discover 与系统列表都以索引为准，停用即不可见但注册保留。
   * 启用包清单读不出来时抛错显形，不静默从索引里丢包。
   */
  async regenerateIndex(): Promise<PackageIndex> {
    const registrations = await this.listRegistrations()
    const manifests: PackageManifest[] = []
    for (const reg of registrations) {
      if (!reg.enabled) continue
      manifests.push(await this.loadPackageByPath(reg.path))
    }
    const index = buildPackageIndex(manifests)
    await mkdir(this.packagesRoot, { recursive: true })
    await writeFile(path.join(this.packagesRoot, 'index.yaml'), serializePackageIndex(index), 'utf8')
    return index
  }

  /**
   * 导入一个包：先按规约校验源目录的 package.yaml（不过不许进注册表，issues 全量挂错），
   * 再整包拷贝进注册目录（目录名 = 系统名，设计 3.1），写注册记录并重生成索引。
   * 同名包已注册 → package-already-registered，不覆盖（升版走后续同步片，不在此偷换）。
   */
  async importPackage(sourceDir: string, options: ImportPackageOptions = {}): Promise<PackageRegistration> {
    const manifestPath = path.join(sourceDir, 'package.yaml')
    let text: string
    try {
      text = await readFile(manifestPath, 'utf8')
    } catch (err) {
      if (isEnoent(err))
        throw new InspectionPackError('manifest-not-found', `源目录里没有 package.yaml：${manifestPath}`)
      throw new InspectionPackError('manifest-read-failed', `包清单读取失败：${(err as Error).message}`)
    }
    const parsed = parsePackageManifest(text)
    if (!parsed.ok)
      throw new InspectionPackError(
        'manifest-invalid',
        `包清单校验未通过（${parsed.issues.length} 项问题），未导入`,
        parsed.issues
      )
    const manifest = parsed.manifest

    const registrations = await this.listRegistrations()
    if (registrations.some((r) => r.name === manifest.name))
      throw new InspectionPackError('package-already-registered', `这个巡检包已注册：${manifest.name}`)

    const packagePath = `${manifest.name}/`
    const destDir = path.join(this.packagesRoot, manifest.name)
    try {
      await stat(destDir)
      throw new InspectionPackError('package-copy-conflict', `注册目录里已存在同名目录：${destDir}`)
    } catch (err) {
      if (err instanceof InspectionPackError) throw err
      if (!isEnoent(err))
        throw new InspectionPackError('package-copy-failed', `检查注册目录失败：${(err as Error).message}`)
    }
    await mkdir(this.packagesRoot, { recursive: true })
    try {
      await cp(sourceDir, destDir, { recursive: true })
    } catch (err) {
      throw new InspectionPackError('package-copy-failed', `整包拷贝失败：${(err as Error).message}`)
    }

    const registration: PackageRegistration = {
      name: manifest.name,
      path: packagePath,
      source: { kind: options.sourceKind ?? 'folder', location: path.resolve(sourceDir) },
      importedAt: Date.now(),
      enabled: true,
      registeredVersion: manifest.version
    }
    registrations.push(registration)
    await this.saveRegistrations(registrations)
    await this.regenerateIndex()
    return registration
  }

  /** 注销：删注册记录与注册副本并重生成索引；来源目录不动。未注册 → package-not-registered。 */
  async unregister(name: string): Promise<void> {
    const registrations = await this.listRegistrations()
    const target = registrations.find((r) => r.name === name)
    if (!target) throw new InspectionPackError('package-not-registered', `这个巡检包未注册：${name}`)
    await rm(path.join(this.packagesRoot, target.path), { recursive: true, force: true })
    await this.saveRegistrations(registrations.filter((r) => r.name !== name))
    await this.regenerateIndex()
  }

  /** 启停：停用包不入索引（不出现在 discover 命中与系统列表），注册与副本保留。 */
  async setRegistrationEnabled(name: string, enabled: boolean): Promise<PackageRegistration> {
    const registrations = await this.listRegistrations()
    const target = registrations.find((r) => r.name === name)
    if (!target) throw new InspectionPackError('package-not-registered', `这个巡检包未注册：${name}`)
    target.enabled = enabled
    await this.saveRegistrations(registrations)
    await this.regenerateIndex()
    return target
  }

  /**
   * 整包导出：把注册副本整目录导出到目标目录下（目录导出 <destDir>/<系统名>/，
   * 或 zip 导出 <destDir>/<系统名>.zip，复用仓库既有 adm-zip）。
   * 导出物与源格式一致（原样整目录），可被 importPackage 再导入。
   */
  async exportPackage(
    name: string,
    destDir: string,
    options: { format?: 'directory' | 'zip' } = {}
  ): Promise<ExportPackageResult> {
    const registrations = await this.listRegistrations()
    const target = registrations.find((r) => r.name === name)
    if (!target) throw new InspectionPackError('package-not-registered', `这个巡检包未注册：${name}`)
    const copyDir = path.join(this.packagesRoot, target.path)
    try {
      await stat(copyDir)
    } catch {
      throw new InspectionPackError('package-copy-missing', `注册副本不存在：${copyDir}`)
    }
    await mkdir(destDir, { recursive: true })
    const format = options.format ?? 'directory'
    if (format === 'zip') {
      const zipPath = path.join(destDir, `${name}.zip`)
      const zip = new AdmZip()
      zip.addLocalFolder(copyDir, name)
      zip.writeZip(zipPath)
      return { targetPath: zipPath, format }
    }
    const targetPath = path.join(destDir, name)
    await cp(copyDir, targetPath, { recursive: true })
    return { targetPath, format }
  }

  /** 读运行副本根的 index.yaml 并解析；文件缺失/内容不合规抛 InspectionPackError（不静默返回空索引）。 */
  async loadIndex(): Promise<{ index: PackageIndex; issues: ValidationIssue[] }> {
    const indexPath = path.join(this.packagesRoot, 'index.yaml')
    let text: string
    try {
      text = await readFile(indexPath, 'utf8')
    } catch (err) {
      if (isEnoent(err))
        throw new InspectionPackError('index-not-found', `巡检包索引不存在：${indexPath}`)
      throw new InspectionPackError('index-read-failed', `巡检包索引读取失败：${(err as Error).message}`)
    }
    const { entries, issues } = parsePackageIndex(text)
    // 索引整体不可用（一条都没解析出来且有问题）属于结构化失败，抛给上层明示；
    // 只有个别条目被剔除时照常返回，问题随 issues 显形。
    if (entries.length === 0 && issues.length > 0)
      throw new InspectionPackError('index-invalid', '巡检包索引无任何可用条目', issues)
    return { index: { entries }, issues }
  }

  /** 自动发现：四类键（系统名/别名/IP/主机名，含网段与文本抽取）在运行副本索引上匹配。 */
  async discover(query: DiscoveryQuery): Promise<DiscoverOutcome> {
    const { index, issues } = await this.loadIndex()
    return { result: discoverInIndex(index, query), indexIssues: issues }
  }

  /**
   * 装载一个包的清单：先经索引按名字定位目录，再读其 package.yaml 校验。
   * 包不存在、索引无此包、校验不通过都抛结构化错误（校验问题全量挂在 err.issues）。
   */
  async loadPackage(name: string): Promise<PackageManifest> {
    const { index } = await this.loadIndex()
    const entry = index.entries.find((e) => e.name === name)
    if (!entry) throw new InspectionPackError('package-not-found', `索引中没有这个巡检包：${name}`)
    return this.loadPackageByPath(entry.path)
  }

  /** 按包目录（相对运行副本根）直接装载清单；loadPackage 的下层，也供装订工具绕过索引使用。 */
  async loadPackageByPath(packagePath: string): Promise<PackageManifest> {
    const manifestPath = path.join(this.packagesRoot, packagePath, 'package.yaml')
    let text: string
    try {
      text = await readFile(manifestPath, 'utf8')
    } catch (err) {
      if (isEnoent(err)) throw new InspectionPackError('manifest-not-found', `包清单不存在：${manifestPath}`)
      throw new InspectionPackError('manifest-read-failed', `包清单读取失败：${(err as Error).message}`)
    }
    const parsed = parsePackageManifest(text)
    if (!parsed.ok)
      throw new InspectionPackError(
        'manifest-invalid',
        `包清单校验未通过（${parsed.issues.length} 项问题）`,
        parsed.issues
      )
    return { ...parsed.manifest, path: packagePath }
  }

  // ==================== 项级解析与执行（项级解析片 + 执行片） ====================

  /**
   * 装载一个包的巡检项：读包目录内 items.yaml（机器可读索引，必备）与
   * 01-巡检项.md（口径源，补每条基线文本；缺失只记 issue 不拦）。
   * items.yaml 缺失/整体不合规抛结构化错误；单条问题随 issues 显形。
   */
  async loadPackageItems(name: string): Promise<PackageItemsResult> {
    const { index } = await this.loadIndex()
    const entry = index.entries.find((e) => e.name === name)
    if (!entry) throw new InspectionPackError('package-not-found', `索引中没有这个巡检包：${name}`)
    const dir = path.join(this.packagesRoot, entry.path)
    let itemsText: string
    try {
      itemsText = await readFile(path.join(dir, 'items.yaml'), 'utf8')
    } catch (err) {
      if (isEnoent(err))
        throw new InspectionPackError('items-not-found', `包内没有 items.yaml（巡检项索引）：${dir}`)
      throw new InspectionPackError('items-read-failed', `items.yaml 读取失败：${(err as Error).message}`)
    }
    let mdText: string | undefined
    const issues: ValidationIssue[] = []
    try {
      mdText = await readFile(path.join(dir, '01-巡检项.md'), 'utf8')
    } catch {
      issues.push({
        path: 'items',
        code: 'items-md-missing',
        message: '包内没有 01-巡检项.md，条目基线文本缺失（不影响执行）'
      })
    }
    const parsed = parsePackageItems(itemsText, mdText)
    if (parsed.items.length === 0 && parsed.issues.length > 0)
      throw new InspectionPackError(
        'items-invalid',
        `巡检项解析未通过（${parsed.issues.length} 项问题）`,
        parsed.issues
      )
    return {
      packageName: entry.name,
      packageVersion: entry.version,
      items: parsed.items,
      issues: [...issues, ...parsed.issues],
      plans: INSPECTION_PLANS.map((plan) => ({
        ...plan,
        itemCount: selectPlanItems(parsed.items, plan.id).selected.length
      })),
      recommendedPlanId: recommendPlanId(new Date())
    }
  }

  // ---- 执行片：引擎在本服务内装配，事件流经 onRunEvent 供接线层广播给渲染层 ----

  /**
   * 按包刷新守卫上下文：脚本登记表取 package.yaml 的 scripts 清单，
   * 实际哈希逐个读包内 scripts/<脚本名> 文件算 sha256（文件缺失不填，
   * 守卫按「仅登记校验」放行并在审计 detail 里显形）。
   */
  private async refreshGuardContext(packageName: string): Promise<void> {
    const manifest = await this.loadPackage(packageName)
    const next: Partial<GuardContext> = { packageName }
    if (manifest.scripts) {
      next.packageScripts = { ...manifest.scripts }
      const actual: Record<string, string> = {}
      const pkgDir = path.join(this.packagesRoot, manifest.path ?? `${packageName}/`)
      for (const scriptName of Object.keys(manifest.scripts)) {
        try {
          const content = await readFile(path.join(pkgDir, 'scripts', scriptName))
          actual[scriptName] = createHash('sha256').update(content).digest('hex')
        } catch {
          // 脚本文件不在包内（待收编）：不填实际哈希，守卫 detail 会显形。
        }
      }
      if (Object.keys(actual).length > 0) next.actualScriptHashes = actual
    }
    this.guardPackageContext = next
  }

  /**
   * 审计落盘：注册目录 audit/<运行号>.jsonl 一行一条。同步写：审计回调
   * 发生在采集热路径上，异步写会出现「轮次已结束、审计还没落盘」的竞态
   * （回放与归档都以轮次结束为界），小行 JSON 同步追加的代价可忽略且
   * 顺序天然有序。落盘失败不拖垮巡检（检测层定位，设计 5.2），错误吞掉
   * 但不静默造假——回放时缺记录即缺证据。
   */
  private appendAuditRecord(record: CommandAuditRecord): void {
    try {
      const dir = path.join(this.packagesRoot, 'audit')
      mkdirSync(dir, { recursive: true })
      appendFileSync(path.join(dir, `${record.runId}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // 审计落盘失败不中断巡检执行；本轮审计不完整会体现在日志条数上。
    }
  }

  /** 读一轮的命令审计日志（回放校验的输入）；日志不存在视为空。 */
  async getRunAuditLog(runId: string): Promise<CommandAuditRecord[]> {
    let text: string
    try {
      text = await readFile(path.join(this.packagesRoot, 'audit', `${runId}.jsonl`), 'utf8')
    } catch (err) {
      if (isEnoent(err)) return []
      throw new InspectionPackError('audit-read-failed', `审计日志读取失败：${(err as Error).message}`)
    }
    return parseAuditLog(text).records
  }

  /** 发起一轮巡检（未指定套餐按时点推荐）；版本门由调用方先行 checkVersionSync 把关。 */
  async startInspectionRun(input: {
    name: string
    planId?: InspectionPlanId
  }): Promise<InspectionRun> {
    const loaded = await this.loadPackageItems(input.name)
    await this.refreshGuardContext(input.name)
    return this.runEngine.startRun({
      packageName: loaded.packageName,
      packageVersion: loaded.packageVersion,
      items: loaded.items,
      planId: input.planId
    })
  }

  /**
   * 定点补巡（设计 5.3）：用户批准后只补跑指定待授权项，结果并回原 run
   * 记录（引擎 resumeRun）；轮次不存在/仍在执行抛结构化错误，逐条跳过
   * 原因在返回的 skipped 里显形。
   */
  async resumeInspectionRun(runId: string, itemIds: string[]): Promise<ResumeRunResult> {
    const run = this.runEngine.getRun(runId)
    if (!run) throw new InspectionPackError('run-not-found', `巡检轮次不存在：${runId}`)
    await this.refreshGuardContext(run.packageName)
    try {
      return await this.runEngine.resumeRun(runId, itemIds)
    } catch (err) {
      throw new InspectionPackError(
        'run-resume-failed',
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  getInspectionRun(runId: string): InspectionRun | undefined {
    return this.runEngine.getRun(runId)
  }

  /** 订阅执行事件流（接线层转发到渲染进程）；返回退订函数。 */
  onRunEvent(listener: (event: InspectionRunEvent) => void): () => void {
    return this.runEngine.onEvent(listener)
  }

  /**
   * 执行前版本同步校验（设计 12.2/12.3）：运行副本 package.yaml 的版本 vs 源 index.yaml 登记版本。
   * 本地清单校验不通过按 local-missing 处理并在 detail 里写明（校验问题不吞，原文进 detail 首行）。
   */
  async checkVersionSync(packageName: string): Promise<VersionSyncResult> {
    const base = { packageName, checkedAt: Date.now() }

    let localVersion: string | null = null
    try {
      const { index } = await this.loadIndex()
      const entry = index.entries.find((e) => e.name === packageName)
      if (!entry)
        return {
          ...base,
          status: 'local-missing',
          localVersion: null,
          sourceVersion: null,
          confirmedLatest: false,
          unconfirmedLatest: false,
          detail: '运行副本索引中没有这个包'
        }
      const manifest = await this.loadPackageByPath(entry.path)
      localVersion = manifest.version
    } catch (err) {
      return {
        ...base,
        status: 'local-missing',
        localVersion: null,
        sourceVersion: null,
        confirmedLatest: false,
        unconfirmedLatest: false,
        detail: err instanceof InspectionPackError ? err.message : `运行副本读取失败：${(err as Error).message}`
      }
    }

    if (!this.sourceRoot)
      return {
        ...base,
        status: 'source-unreachable',
        localVersion,
        sourceVersion: null,
        confirmedLatest: false,
        unconfirmedLatest: true,
        detail: '未配置源路径，无法确认是否为最新版'
      }

    let sourceVersion: string | null = null
    try {
      const text = await readFile(path.join(this.sourceRoot, 'index.yaml'), 'utf8')
      const { entries } = parsePackageIndex(text)
      const sourceEntry = entries.find((e) => e.name === packageName)
      if (!sourceEntry)
        return {
          ...base,
          status: 'source-unreachable',
          localVersion,
          sourceVersion: null,
          confirmedLatest: false,
          unconfirmedLatest: true,
          detail: '源索引里没有这个包，无法确认最新'
        }
      sourceVersion = sourceEntry.version
    } catch (err) {
      return {
        ...base,
        status: 'source-unreachable',
        localVersion,
        sourceVersion: null,
        confirmedLatest: false,
        unconfirmedLatest: true,
        detail: isEnoent(err) ? '源索引不存在（源不可达）' : `源索引读取失败：${(err as Error).message}`
      }
    }

    const cmp = comparePackageVersions(localVersion, sourceVersion)
    if (cmp === 0)
      return {
        ...base,
        status: 'up-to-date',
        localVersion,
        sourceVersion,
        confirmedLatest: true,
        unconfirmedLatest: false,
        detail: '运行副本与源版本一致'
      }
    if (cmp === -1)
      return {
        ...base,
        status: 'behind',
        localVersion,
        sourceVersion,
        confirmedLatest: false,
        unconfirmedLatest: false,
        detail: `运行副本落后：本地 ${localVersion}，源 ${sourceVersion}，执行前应先同步`
      }
    if (cmp === 1)
      return {
        ...base,
        status: 'ahead',
        localVersion,
        sourceVersion,
        confirmedLatest: false,
        unconfirmedLatest: false,
        detail: `运行副本比源还新：本地 ${localVersion}，源 ${sourceVersion}——副本被改过或源未入库，须核对`
      }
    // cmp === null 只会在版本格式不合时发生；本地与源版本都经校验，此处仅作兜底显形。
    return {
      ...base,
      status: 'source-unreachable',
      localVersion,
      sourceVersion,
      confirmedLatest: false,
      unconfirmedLatest: true,
      detail: '版本格式异常，无法比较，视为未能确认最新'
    }
  }
}
