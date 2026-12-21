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
 * 定点补巡（resumeInspectionRun）；报告片+通知片：终态落结构化结果、
 * 生成 Markdown 报告、遗留比对与 alert 投递（见文末报告片一节）。
 */
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { dump as yamlDump, load as yamlLoad } from 'js-yaml'
import {
  buildPackageIndex,
  comparePackageVersions,
  discoverInIndex,
  nextPackageVersion,
  parsePackageIndex,
  parsePackageManifest,
  serializePackageIndex,
  type DiscoveryQuery,
  type DiscoveryResult,
  type PackageChangeProposal,
  type PackageCollectorDef,
  type PackageIndex,
  type PackageManifest,
  type PackageRegistration,
  type ProposalTarget,
  type ValidationIssue
} from './inspection-pack'
import {
  appendChangelogEntry,
  appendHostInManifestText,
  applyItemActionToItemsDoc,
  buildDriftProposal,
  buildFalseAlarmProposal,
  buildSolidifyProposal,
  dateLabel,
  detectDriftFindings,
  extractYamlHeaderComments,
  findSolidifyCandidates,
  registerScriptInManifestText,
  setVersionInManifestText,
  sha256Hex,
  todayNumber,
  updateBaselineInItemsMd,
  validateProposalAction
} from './inspection-proposals'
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
import { StubExecutor, type StubBehavior, type InspectionExecutor } from './inspection-executor'
import { GuardedExecutor } from './inspection-guarded-executor'
import type { GuardContext } from './inspection-guard'
import { SshInspectionExecutor, type InspectionHostExec } from './ssh-inspection-executor'
import {
  CollectorAwareExecutor,
  CollectorExecutor,
  LocalCollectorRunner,
  type CollectorRunner,
  type ResolvedCollector
} from './inspection-collector-executor'
import type { AlertTransport, InspectionAlertChannelConfig } from './inspection-alert-transport'
import { parseAuditLog, type CommandAuditRecord } from './inspection-audit'
import {
  buildDailyDigestAlert,
  buildRunAlerts,
  compareRunResults,
  generateReportMarkdown,
  toStoredRunResult,
  type InspectionAlert,
  type RunComparison,
  type StoredRunResult
} from './inspection-report'
import { AlertDispatcher, type DeliverAllOutcome } from './inspection-alert'
import type { SshControlledExecResult } from '../ssh-remote-exec'

const disconnectedHostExec: InspectionHostExec = {
  async execOnHost(host: string): Promise<SshControlledExecResult> {
    return {
      status: 'not-connected',
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: 0,
      error: `主机 ${host} 没有已连接的 SSH 会话`
    }
  }
}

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
  /**
   * alert 文件投递目录（py 巡检任务台框架的扫描落点，可配置）：
   * 缺省 <注册目录>/alerts/outbox/（框架扫描目录就位后改指即可，见
   * inspection-alert.ts 的协议假设说明）。
   */
  alertDir?: string
  /** 通知投递开关：缺省开。关时只落结构化结果与报告，不投 alert。 */
  notificationsEnabled?: boolean
  /**
   * 桩执行器行为表（联调/单测注入点）：按条目 id 编程采集结果。
   * 传入本字段，或 useStubExecutor: true 时，内层仍用 StubExecutor。
   * 两者都不传时，生产默认用真实 SSH 执行器。
   */
  stubBehaviors?: Record<string, StubBehavior>
  /** 显式留在桩执行器（真实包联调、既有单测）。 */
  useStubExecutor?: boolean
  /**
   * 已连接主机上的非交互执行口。生产环境注入 SshService.execOnHost。
   * 不传时 SSH 执行器对每台主机返回未连接，巡检项落待授权，不挂死。
   */
  sshRunner?: InspectionHostExec
  /** 单条远程命令超时（毫秒），交给 SSH 执行器。 */
  sshCommandTimeoutMs?: number
  /**
   * 本地采集器进程口（路线 B）：缺省 LocalCollectorRunner 真跑包内
   * 采集器；单测注入替身。采集器定义取 package.yaml 的 collectors
   * 登记，随守卫上下文在每轮发起前按目标包刷新。
   */
  collectorRunner?: CollectorRunner
  /** 本地采集器整轮预算（毫秒），缺省 10 分钟。 */
  collectorTimeoutMs?: number
  /**
   * 真实告警通道。不传则只落本地 outbox。通道开关在 alerts/channel.json，
   * 默认 local，即使注入了也不外发，直到设置页改成 im / webhook。
   */
  alertTransport?: AlertTransport
}

let proposalSeq = 0

/** 一轮终态处理（落盘+报告+投递）的结果汇总，供 IPC 与单测消费。 */
export interface FinalizedRun {
  result: StoredRunResult
  /** 报告落盘路径（reports/<包名>/<运行号>.md）。 */
  reportPath: string
  comparison: RunComparison
  /** 本轮通知投递结果；通知关时为 null。 */
  notify: DeliverAllOutcome | null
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
  /** 当前轮次的包目录，供 SSH 执行器读取包内脚本正文。 */
  private packageScriptDir: string | null = null
  /**
   * 当前包的采集器登记面（路线 B）：与 guardPackageContext 在同一
   * 刷新点（refreshGuardContext）按目标包更新，CollectorExecutor
   * 经 resolveCollector 按名取用。并发多包轮次的限制同守卫上下文。
   */
  private collectorPackageContext: {
    packageDir: string
    collectors: Record<string, PackageCollectorDef>
  } | null = null
  /** 终态落盘（含真实通道）完成后，报告和待发队列才稳定可读。 */
  private finalizeChain: Promise<void> = Promise.resolve()

  /**
   * 执行引擎装配点：守卫包住内层执行器。每条项采集前先过命令守卫并落审计，
   * block → 未巡·守卫拦截、needs-human → 未巡·待授权、admit 才采集。
   * 生产默认内层是 SshInspectionExecutor；单测和联调用 useStubExecutor
   * 或 stubBehaviors 留在 StubExecutor。
   */
  private readonly runEngine: InspectionEngine

  /** alert 投递器（报告+通知片）：投递目录可配，队列/状态/日志落注册目录 alerts/。 */
  private readonly alertDispatcher: AlertDispatcher
  private readonly notificationsEnabled: boolean
  /** 每轮发起时点的版本同步结论（报告头用），按 runId 存。 */
  private readonly versionSyncByRun = new Map<string, VersionSyncResult>()
  /** 已终态处理的轮次（runId → 落盘结果），供 getRunReport 直查。 */
  private readonly finalizedByRun = new Map<string, FinalizedRun>()

  constructor(options: InspectionPackServiceOptions) {
    this.packagesRoot = options.packagesRoot
    this.sourceRoot = options.sourceRoot
    const useStub = options.useStubExecutor === true || options.stubBehaviors !== undefined
    const baseInner: InspectionExecutor = useStub
      ? new StubExecutor({ behaviors: options.stubBehaviors ?? {} })
      : new SshInspectionExecutor({
          runner: options.sshRunner ?? disconnectedHostExec,
          readScript: name => this.readPackageScriptSync(name),
          commandTimeoutMs: options.sshCommandTimeoutMs
        })
    // 路线 B：collector 条目由本地采集器执行器整轮跑，其余条目走
    // 逐项执行器，分发包在守卫之内（预告/超时申报都经守卫透传）。
    const collectorExecutor = new CollectorExecutor({
      runner:
        options.collectorRunner ??
        new LocalCollectorRunner({ timeoutMs: options.collectorTimeoutMs }),
      timeoutMs: options.collectorTimeoutMs,
      resolveCollector: name => this.resolveCollector(name)
    })
    const inner: InspectionExecutor = new CollectorAwareExecutor(baseInner, collectorExecutor)
    this.runEngine = new InspectionEngine(
      new GuardedExecutor(inner, {
        contextFor: () => this.guardPackageContext,
        audit: record => {
          this.appendAuditRecord(record)
        },
        // 生产（真实 SSH）装配：守卫与执行器读同一份包内脚本正文，
        // 脚本下发前先全文逐行过检。桩装配不注入（联调不读真实包文件）。
        ...(useStub
          ? {}
          : { readScript: (name: string) => this.readPackageScriptSync(name) })
      })
    )
    this.notificationsEnabled = options.notificationsEnabled ?? true
    this.alertDispatcher = new AlertDispatcher({
      outboxDir: options.alertDir ?? path.join(this.packagesRoot, 'alerts', 'outbox'),
      stateDir: path.join(this.packagesRoot, 'alerts'),
      transport: options.alertTransport
    })
    // 终态处理挂点：每轮（含补巡并回后的再次终态）run-finished 即落结构化
    // 结果、比对遗留、生成报告、投递 alert。真实通道是异步的，排进
    // finalizeChain，getRunReport / 待发队列会等它写完再读。
    this.runEngine.onEvent(event => {
      if (event.type !== 'run-finished') return
      const run = event.run
      this.finalizeChain = this.finalizeChain
        .then(() => this.finalizeRun(run))
        .then(() => undefined)
        .catch(() => undefined)
    })
  }

  /**
   * 按名解析当前包的采集器（CollectorExecutor 注入点）：登记面未刷新
   * 或包内无此采集器返回 null，执行器据此转待授权显形。
   */
  private resolveCollector(name: string): ResolvedCollector | null {
    const ctx = this.collectorPackageContext
    if (!ctx) return null
    const def = ctx.collectors[name]
    if (!def) return null
    return {
      name,
      script: def.script,
      extraScripts: def.extraScripts ?? [],
      commands: def.commands,
      scriptPath: path.join(ctx.packageDir, 'scripts', def.script),
      packageDir: ctx.packageDir
    }
  }

  private readPackageScriptSync(scriptName: string): string | null {
    if (!this.packageScriptDir) return null
    const base = path.basename(scriptName)
    if (!base || base !== scriptName || base === '.' || base === '..') return null
    try {
      return readFileSync(path.join(this.packageScriptDir, 'scripts', base), 'utf8')
    } catch {
      return null
    }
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
    const pkgDir = path.join(this.packagesRoot, manifest.path ?? packageName)
    this.packageScriptDir = pkgDir
    // 采集器登记面与守卫上下文同一刷新点更新（路线 B）。
    this.collectorPackageContext = {
      packageDir: pkgDir,
      collectors: manifest.collectors ?? {}
    }
    if (manifest.scripts) {
      next.packageScripts = { ...manifest.scripts }
      const actual: Record<string, string> = {}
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
    // 报告头要落本轮的版本同步结论：发起时点先取一份快照（与版本门同口径），
    // 按 runId 存，终态生成报告时消费——source-unreachable 时报告原样落
    // 「未能确认最新」（设计 12.3）。
    const sync = await this.checkVersionSync(input.name)
    const run = this.runEngine.startRun({
      packageName: loaded.packageName,
      packageVersion: loaded.packageVersion,
      items: loaded.items,
      planId: input.planId
    })
    this.versionSyncByRun.set(run.id, sync)
    return run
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

  // ==================== 报告片 + 通知片（终态落盘/报告/遗留比对/alert 投递） ====================
  //
  // 落点（注册目录下，与 audit/ 同级）：
  // - 结构化结果 runs/<包名>/<运行号>.json（设计 9.1，遗留比对与二期趋势的数据基础）；
  // - Markdown 报告 reports/<包名>/<运行号>.md（报告是最终留底，设计 11.3）；
  // - alert 投递 alerts/outbox/（可配）+ 队列/状态/日志 alerts/{queue,state}.json、delivered.jsonl。

  private storedResultPath(packageName: string, runId: string): string {
    return path.join(this.packagesRoot, 'runs', packageName, `${runId}.json`)
  }

  private reportPathFor(packageName: string, runId: string): string {
    return path.join(this.packagesRoot, 'reports', packageName, `${runId}.md`)
  }

  private readStoredResult(packageName: string, runId: string): StoredRunResult | null {
    const file = this.storedResultPath(packageName, runId)
    if (!existsSync(file)) return null
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as StoredRunResult
    } catch {
      return null
    }
  }

  /** 按包列出已落盘的历史轮次（新→旧），供报告中心与遗留比对消费。 */
  async listStoredRunResults(packageName: string): Promise<StoredRunResult[]> {
    await this.finalizeChain
    const dir = path.join(this.packagesRoot, 'runs', packageName)
    if (!existsSync(dir)) return []
    const results: StoredRunResult[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const parsed = this.readStoredResult(packageName, name.slice(0, -'.json'.length))
      if (parsed) results.push(parsed)
    }
    return results.sort((a, b) => b.finishedAt - a.finishedAt)
  }

  /** 按包+运行号读一轮结构化结果；不存在返回 null（不抛，历史查询口径）。 */
  async getStoredRunResult(packageName: string, runId: string): Promise<StoredRunResult | null> {
    await this.finalizeChain
    return this.readStoredResult(packageName, runId)
  }

  /** 同包同套餐、早于本轮的最近一轮结构化结果（遗留比对基准）。 */
  private previousStoredResult(current: StoredRunResult): StoredRunResult | null {
    const dir = path.join(this.packagesRoot, 'runs', current.packageName)
    if (!existsSync(dir)) return null
    let best: StoredRunResult | null = null
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const candidate = this.readStoredResult(current.packageName, name.slice(0, -'.json'.length))
      if (!candidate || candidate.runId === current.runId) continue
      if (candidate.planId !== current.planId) continue
      if (candidate.finishedAt > current.finishedAt) continue
      if (!best || candidate.finishedAt > best.finishedAt) best = candidate
    }
    return best
  }

  /**
   * 终态处理（一轮结束及补巡并回后各走一次，运行号不变、文件覆盖更新）：
   * 落结构化结果 → 取上轮比对遗留 → 投递 alert（先补发队列）→ 生成报告
   * （报告里明示待补发数，故报告在投递之后写）。同步 IO：与审计落盘同
   * 口径，保证 run-finished 事件返回时报告已可查。
   */
  async finalizeRun(run: InspectionRun): Promise<FinalizedRun> {
    const result = toStoredRunResult(run, this.versionSyncByRun.get(run.id) ?? null, Date.now())
    const resultFile = this.storedResultPath(run.packageName, run.id)
    mkdirSync(path.dirname(resultFile), { recursive: true })
    writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

    const previous = this.previousStoredResult(result)
    const comparison = compareRunResults(result, previous)
    const reportPath = this.reportPathFor(run.packageName, run.id)

    let notify: DeliverAllOutcome | null = null
    if (this.notificationsEnabled) {
      const alerts = buildRunAlerts(result, previous, reportPath, Date.now())
      notify = await this.alertDispatcher.deliverAll(alerts)
    }

    const markdown = generateReportMarkdown({
      result,
      comparison,
      auditLogRef: `audit/${run.id}.jsonl`,
      reportPath,
      notifications: {
        delivered: notify?.delivered ?? 0,
        pending: notify?.pendingTotal ?? this.alertDispatcher.pendingCount(),
        yellowBatched: notify?.batched ?? 0
      }
    })
    mkdirSync(path.dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, markdown, 'utf8')

    const finalized: FinalizedRun = { result, reportPath, comparison, notify }
    this.finalizedByRun.set(run.id, finalized)
    return finalized
  }

  /**
   * 读一轮的报告全文（渲染层「打开报告」挂点）：优先内存终态记录，其次
   * 按运行号在 reports/ 各包目录下找文件；都没有抛 run-report-not-found。
   */
  async getRunReport(runId: string): Promise<{ reportPath: string; markdown: string }> {
    await this.finalizeChain
    const known = this.finalizedByRun.get(runId)
    if (known && existsSync(known.reportPath))
      return { reportPath: known.reportPath, markdown: readFileSync(known.reportPath, 'utf8') }
    const reportsRoot = path.join(this.packagesRoot, 'reports')
    if (existsSync(reportsRoot)) {
      for (const pkg of readdirSync(reportsRoot)) {
        const file = path.join(reportsRoot, pkg, `${runId}.md`)
        if (existsSync(file)) return { reportPath: file, markdown: readFileSync(file, 'utf8') }
      }
    }
    throw new InspectionPackError('run-report-not-found', `巡检报告不存在（轮次未终态或未落盘）：${runId}`)
  }

  /** 待发队列 + 黄项攒批（落盘可查）。 */
  async listPendingAlerts(): Promise<{
    count: number
    queue: ReturnType<AlertDispatcher['listQueue']>
    yellowBatch: { count: number; alerts: InspectionAlert[] }
  }> {
    await this.finalizeChain
    const queue = this.alertDispatcher.listQueue()
    const alerts = this.alertDispatcher.listYellowBatch()
    return { count: queue.length, queue, yellowBatch: { count: alerts.length, alerts } }
  }

  /**
   * 手动补发：先重试待发队列（outbox 写失败与通道失败），再把攒批黄项推出去。
   */
  async retryPendingAlerts(): Promise<{ flushed: number; remaining: number }> {
    await this.finalizeChain
    const queued = await this.alertDispatcher.flushQueue()
    const yellow = await this.alertDispatcher.flushYellowBatch()
    return {
      flushed: queued.flushed + yellow.flushed,
      remaining: queued.remaining + yellow.remaining
    }
  }

  getAlertChannel(): InspectionAlertChannelConfig {
    return this.alertDispatcher.getChannel()
  }

  setAlertChannel(config: InspectionAlertChannelConfig): InspectionAlertChannelConfig {
    try {
      return this.alertDispatcher.setChannel(config)
    } catch (err) {
      throw new InspectionPackError(
        'alert-channel-invalid',
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  /**
   * 发一条测试通知，不进待发队列、不占去重。只验证当前通道配置能不能发出去。
   */
  async testAlertChannel(): Promise<{ ok: boolean; detail: string }> {
    const channel = this.alertDispatcher.getChannel()
    if (channel.mode === 'local' && !(channel.pushplusToken ?? '')) {
      return {
        ok: false,
        detail: '当前只落本地 outbox。要测试推送，先把通道改成 IM 或 Webhook，或填 PushPlus token。'
      }
    }
    const alert: InspectionAlert = {
      id: `alert-test-${Date.now()}`,
      kind: 'daily',
      level: 'info',
      system: '巡检通道测试',
      packageVersion: '-',
      runId: 'channel-test',
      createdAt: Date.now(),
      title: '巡检告警通道测试',
      channels: channel.mode === 'im' ? ['wecom'] : ['pushplus'],
      items: [],
      reportPath: ''
    }
    try {
      const outcome = await this.alertDispatcher.deliver(alert)
      if (outcome.queued || outcome.error) {
        return { ok: false, detail: outcome.error ?? '测试消息没有发出' }
      }
      if (outcome.delivered) return { ok: true, detail: '测试消息已按当前通道发出' }
      return { ok: false, detail: '测试消息未发出' }
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * 日报投递（设计 11.2）：汇总当日（缺省今天，本地日期）各包各轮结构化
   * 结果生成一条日报 alert 并投递。**定时触发不在本棒**：挂点即本方法，
   * 后续由 py 任务台定时任务或应用内定时器按日调用即可。当日无轮次返回
   * null（不投空日报）。
   */
  async dispatchDailyDigest(date?: Date): Promise<InspectionAlert | null> {
    const at = date ?? new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const dateLabel = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    const dayStart = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()
    const dayEnd = dayStart + 24 * 60 * 60 * 1000
    const runsRoot = path.join(this.packagesRoot, 'runs')
    if (this.notificationsEnabled) await this.alertDispatcher.flushYellowBatch()
    if (!existsSync(runsRoot)) return null
    const todays: StoredRunResult[] = []
    for (const pkg of readdirSync(runsRoot)) {
      for (const stored of await this.listStoredRunResults(pkg)) {
        if (stored.finishedAt >= dayStart && stored.finishedAt < dayEnd) todays.push(stored)
      }
    }
    if (todays.length === 0) return null
    const alert = buildDailyDigestAlert(todays, dateLabel, Date.now())
    if (this.notificationsEnabled) await this.alertDispatcher.deliver(alert)
    return alert
  }

  /** 订阅执行事件流（接线层转发到渲染进程）；返回退订函数。 */
  onRunEvent(listener: (event: InspectionRunEvent) => void): () => void {
    return this.runEngine.onEvent(listener)
  }

  // ==================== 变更建议（最小闭环：生成 → 确认 → 改包升版） ====================
  //
  // 落盘：注册目录 proposals/<包名>.json（数组）。口径（用户定死）：只出
  // 建议、确认后才改包，不许静默自改；批准 → 按 action 改注册副本包文件 →
  // nextPackageVersion 递增 → changelog 追加 → 注册记录与索引同步版本；
  // 改后 loadPackage/loadPackageItems 校验不过 → 整单回滚（包文件、注册表、
  // 索引全部还原），建议保持 pending 并抛结构化错误。驳回只改状态不改包。

  private proposalsPath(packageName: string): string {
    return path.join(this.packagesRoot, 'proposals', `${packageName}.json`)
  }

  private async readProposals(packageName: string): Promise<PackageChangeProposal[]> {
    try {
      const text = await readFile(this.proposalsPath(packageName), 'utf8')
      const doc = JSON.parse(text) as unknown
      return Array.isArray(doc) ? (doc as PackageChangeProposal[]) : []
    } catch (err) {
      if (isEnoent(err)) return []
      throw new InspectionPackError('proposals-read-failed', `建议列表读取失败：${(err as Error).message}`)
    }
  }

  private async saveProposals(packageName: string, proposals: PackageChangeProposal[]): Promise<void> {
    const file = this.proposalsPath(packageName)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(proposals, null, 2)}\n`, 'utf8')
  }

  private nextProposalId(): string {
    return `prop-${Date.now()}-${++proposalSeq}`
  }

  /** 列建议：给包名按包列；不给则汇总全部包。status 给定时只列该状态。 */
  async listProposals(packageName?: string, status?: PackageChangeProposal['status']): Promise<PackageChangeProposal[]> {
    let all: PackageChangeProposal[] = []
    if (packageName) {
      all = await this.readProposals(packageName)
    } else {
      const dir = path.join(this.packagesRoot, 'proposals')
      if (existsSync(dir)) {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.json')) continue
          all.push(...(await this.readProposals(name.slice(0, -'.json'.length))))
        }
      }
    }
    const filtered = status ? all.filter(p => p.status === status) : all
    return filtered.sort((a, b) => b.createdAt - a.createdAt)
  }

  private async appendProposal(proposal: PackageChangeProposal): Promise<PackageChangeProposal> {
    const proposals = await this.readProposals(proposal.packageName)
    proposals.push(proposal)
    await this.saveProposals(proposal.packageName, proposals)
    return proposal
  }

  /** 同包同 dedupKey 已有 pending 建议时返回它（生成侧去重，不重复打扰确认人）。 */
  private async findPendingByDedupKey(packageName: string, dedupKey: string): Promise<PackageChangeProposal | undefined> {
    const proposals = await this.readProposals(packageName)
    return proposals.find(p => p.status === 'pending' && p.dedupKey === dedupKey)
  }

  /**
   * 误报标记（设计 9.3）：对某轮结构化结果中某异常项标记误报（标记人/原因
   * 必填）→ 回写结果文件留痕 + 生成修订类建议（指向该项判定规则/基线）。
   * 同轮同项重复标记返回既有 pending 建议，不重复生成。
   */
  async markFalseAlarm(input: {
    packageName: string
    runId: string
    itemId: string
    markedBy: string
    reason: string
  }): Promise<PackageChangeProposal> {
    await this.finalizeChain
    if (!input.markedBy?.trim() || !input.reason?.trim())
      throw new InspectionPackError('proposal-invalid', '标记误报必须带标记人与原因')
    const stored = this.readStoredResult(input.packageName, input.runId)
    if (!stored)
      throw new InspectionPackError('run-result-not-found', `结构化结果不存在：${input.packageName}/${input.runId}`)
    const item = stored.items.find(i => i.itemId === input.itemId)
    if (!item)
      throw new InspectionPackError('proposal-item-not-found', `本轮结果中没有条目：${input.itemId}`)
    if (item.status !== 'abnormal')
      throw new InspectionPackError(
        'proposal-target-not-abnormal',
        `条目 ${input.itemId} 本轮结论为 ${item.status}，只有异常项可标记误报`
      )
    const dedupKey = `false-alarm:${input.runId}:${input.itemId}`
    const existing = await this.findPendingByDedupKey(input.packageName, dedupKey)
    if (existing) return existing

    const manifest = await this.loadPackage(input.packageName)
    let rulesRef: string | undefined
    try {
      const loaded = await this.loadPackageItems(input.packageName)
      rulesRef = loaded.items.find(i => i.id === input.itemId)?.rulesRef
    } catch {
      // items 解析问题不拦误报回流：建议照常生成，rulesRef 缺省。
    }
    const proposal = buildFalseAlarmProposal({
      id: this.nextProposalId(),
      createdAt: Date.now(),
      packageName: input.packageName,
      baseVersion: manifest.version,
      runId: input.runId,
      item: {
        itemId: item.itemId,
        name: item.name,
        status: item.status,
        severity: item.severity,
        detail: item.detail,
        summary: item.summary
      },
      markedBy: input.markedBy.trim(),
      reason: input.reason.trim(),
      rulesRef
    })
    // 结果文件回写误报留痕（报告/历史读取据此可见该项已被标记）。
    item.falseAlarm = { markedBy: input.markedBy.trim(), reason: input.reason.trim(), at: Date.now(), proposalId: proposal.id }
    const resultFile = this.storedResultPath(input.packageName, input.runId)
    writeFileSync(resultFile, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
    return this.appendProposal(proposal)
  }

  /**
   * 漂移检测（设计 7.3）：拿一轮结构化结果与包内基线/档案做结构化比对，
   * 不一致逐条生成调整建议（与 pending 同键去重）。runId 缺省取最近一轮。
   */
  async detectDriftProposals(input: {
    packageName: string
    runId?: string
  }): Promise<{ created: PackageChangeProposal[]; skippedDuplicates: number; findings: number }> {
    const manifest = await this.loadPackage(input.packageName)
    const stored = input.runId
      ? this.readStoredResult(input.packageName, input.runId)
      : ((await this.listStoredRunResults(input.packageName))[0] ?? null)
    if (!stored)
      throw new InspectionPackError('run-result-not-found', `没有可供漂移比对的结构化结果：${input.packageName}`)
    const findings = detectDriftFindings(manifest, stored.items)
    const created: PackageChangeProposal[] = []
    let skippedDuplicates = 0
    for (const finding of findings) {
      if (await this.findPendingByDedupKey(input.packageName, finding.dedupKey)) {
        skippedDuplicates++
        continue
      }
      created.push(
        await this.appendProposal(
          buildDriftProposal({
            id: this.nextProposalId(),
            createdAt: Date.now(),
            packageName: input.packageName,
            baseVersion: manifest.version,
            runId: stored.runId,
            finding
          })
        )
      )
    }
    return { created, skippedDuplicates, findings: findings.length }
  }

  /**
   * 固化扫描（设计 10.4）：扫审计日志中本包的 needs-human / 沙箱现编脚本
   * 记录，同类 ≥2 次逐个生成「固化入包」建议（与 pending 同键去重）。
   */
  async detectSolidifyProposals(input: {
    packageName: string
  }): Promise<{ created: PackageChangeProposal[]; skippedDuplicates: number; candidates: number }> {
    const manifest = await this.loadPackage(input.packageName)
    const auditDir = path.join(this.packagesRoot, 'audit')
    const records: CommandAuditRecord[] = []
    if (existsSync(auditDir)) {
      for (const name of readdirSync(auditDir)) {
        if (!name.endsWith('.jsonl')) continue
        records.push(...(await this.getRunAuditLog(name.slice(0, -'.jsonl'.length))))
      }
    }
    const candidates = findSolidifyCandidates(records, input.packageName)
    const created: PackageChangeProposal[] = []
    let skippedDuplicates = 0
    for (const candidate of candidates) {
      if (await this.findPendingByDedupKey(input.packageName, candidate.dedupKey)) {
        skippedDuplicates++
        continue
      }
      created.push(
        await this.appendProposal(
          buildSolidifyProposal({
            id: this.nextProposalId(),
            createdAt: Date.now(),
            packageName: input.packageName,
            baseVersion: manifest.version,
            candidate
          })
        )
      )
    }
    return { created, skippedDuplicates, candidates: candidates.length }
  }

  /**
   * 手动创建建议：增/删/改项、改基线、改规则、增删脚本引用四类目标都经
   * action 结构落（validateProposalAction 校验），无可落盘动作不许生成。
   */
  async createManualProposal(input: {
    packageName: string
    summary: string
    target?: ProposalTarget
    action: unknown
    createdBy?: string
  }): Promise<PackageChangeProposal> {
    if (!input.summary?.trim())
      throw new InspectionPackError('proposal-invalid', '手动建议必须带摘要')
    const { action, issues } = validateProposalAction(input.action)
    if (!action)
      throw new InspectionPackError('proposal-invalid', `建议动作不合规（${issues.length} 项问题），未生成`, issues)
    const manifest = await this.loadPackage(input.packageName)
    const proposal: PackageChangeProposal = {
      id: this.nextProposalId(),
      packageName: input.packageName,
      source: 'manual',
      summary: input.summary.trim(),
      baseVersion: manifest.version,
      status: 'pending',
      createdAt: Date.now(),
      action,
      ...(input.target ? { target: input.target } : {}),
      ...(input.createdBy ? { detail: { createdBy: input.createdBy } } : {})
    }
    return this.appendProposal(proposal)
  }

  /** 驳回：只改建议状态，不动包文件、不升版。 */
  async rejectProposal(input: {
    packageName: string
    proposalId: string
    decidedBy: string
    reason?: string
  }): Promise<PackageChangeProposal> {
    const proposals = await this.readProposals(input.packageName)
    const proposal = proposals.find(p => p.id === input.proposalId)
    if (!proposal)
      throw new InspectionPackError('proposal-not-found', `变更建议不存在：${input.proposalId}`)
    if (proposal.status !== 'pending')
      throw new InspectionPackError('proposal-not-pending', `建议已是 ${proposal.status} 状态，不能再驳回`)
    proposal.status = 'rejected'
    proposal.decidedAt = Date.now()
    proposal.decidedBy = input.decidedBy
    if (input.reason) proposal.rejectReason = input.reason
    await this.saveProposals(input.packageName, proposals)
    return proposal
  }

  /**
   * 批准并改包落盘（确认流的落地半边）：按 action 改注册副本包文件 →
   * 版本递增（nextPackageVersion，同日 +1/跨天归 .01/不许倒退）→
   * changelog 追加 → loadPackage + loadPackageItems 校验 → 注册记录登记
   * 新版本 + regenerateIndex 同步索引。任一步失败：全部文件快照回滚、
   * 建议保持 pending、抛 proposal-apply-failed 结构化错误（包不被改坏）。
   * baseVersionStale=true 表示建议生成后包已升过版，口径可能已变（提示用）。
   */
  async applyProposal(input: {
    packageName: string
    proposalId: string
    confirmedBy: string
  }): Promise<{ proposal: PackageChangeProposal; newVersion: string; baseVersionStale: boolean }> {
    const proposals = await this.readProposals(input.packageName)
    const proposal = proposals.find(p => p.id === input.proposalId)
    if (!proposal)
      throw new InspectionPackError('proposal-not-found', `变更建议不存在：${input.proposalId}`)
    if (proposal.status !== 'pending')
      throw new InspectionPackError('proposal-not-pending', `建议已是 ${proposal.status} 状态，不能重复批准`)
    if (!proposal.action)
      throw new InspectionPackError('proposal-invalid', '建议缺少可落盘的改包动作（action），不能批准')

    const manifest = await this.loadPackage(input.packageName)
    const baseVersionStale = proposal.baseVersion !== manifest.version
    const now = new Date()
    const newVersion = nextPackageVersion(manifest.version, todayNumber(now))
    if (!newVersion)
      throw new InspectionPackError(
        'proposal-version-exhausted',
        `无法从 ${manifest.version} 递增版本（格式不合/同日序号已满/日期倒退），未改包`
      )

    const packagePath = manifest.path ?? `${input.packageName}/`
    const pkgDir = path.join(this.packagesRoot, packagePath)
    const action = proposal.action

    // ---- 快照（回滚凭据）：所有可能被触碰的文件 + 注册表 + 索引 ----
    const touched = new Set<string>([
      path.join(pkgDir, 'package.yaml'),
      path.join(pkgDir, 'items.yaml'),
      path.join(pkgDir, '01-巡检项.md'),
      path.join(pkgDir, '02-判定规则.md'),
      path.join(pkgDir, 'changelog.md'),
      this.registryPath,
      path.join(this.packagesRoot, 'index.yaml')
    ])
    if (action.kind === 'register-script')
      touched.add(path.join(pkgDir, 'scripts', action.scriptName))
    const snapshot = new Map<string, string | null>()
    for (const file of touched)
      snapshot.set(file, existsSync(file) ? readFileSync(file, 'utf8') : null)
    const rollback = () => {
      for (const [file, content] of snapshot) {
        try {
          if (content === null) rmSync(file, { force: true })
          else {
            mkdirSync(path.dirname(file), { recursive: true })
            writeFileSync(file, content, 'utf8')
          }
        } catch {
          // 回滚尽力而为：单文件还原失败不掩盖原始错误（原始错误照常抛出）。
        }
      }
    }

    const readText = (file: string): string | null =>
      existsSync(file) ? readFileSync(file, 'utf8') : null
    const writeText = (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, text, 'utf8')
    }

    try {
      // ---- 按 action 改包文件 ----
      let manifestText = readText(path.join(pkgDir, 'package.yaml'))
      if (!manifestText) throw new Error('注册副本缺少 package.yaml')
      if (action.kind === 'append-rule-note') {
        const rulesFile = path.join(pkgDir, '02-判定规则.md')
        const existing = readText(rulesFile) ?? '# 判定规则\n'
        writeText(rulesFile, `${existing.replace(/\s+$/, '')}\n\n${action.note}\n`)
      } else if (action.kind === 'update-baseline') {
        const mdFile = path.join(pkgDir, '01-巡检项.md')
        const md = readText(mdFile)
        if (!md) throw new Error('包内缺少 01-巡检项.md，无法改基线')
        const updated = updateBaselineInItemsMd(md, action.itemId, action.baselineText)
        if (!updated) throw new Error(`01-巡检项.md 中找不到条目 ${action.itemId} 的基线行，无法改基线`)
        writeText(mdFile, updated)
      } else if (action.kind === 'update-item' || action.kind === 'add-item' || action.kind === 'remove-item') {
        const itemsFile = path.join(pkgDir, 'items.yaml')
        const itemsText = readText(itemsFile)
        if (!itemsText) throw new Error('包内缺少 items.yaml，无法改巡检项')
        const doc = yamlLoad(itemsText)
        const nextDoc = applyItemActionToItemsDoc(doc, action, newVersion)
        writeText(itemsFile, extractYamlHeaderComments(itemsText) + yamlDump(nextDoc))
      } else if (action.kind === 'add-host') {
        const withHost = appendHostInManifestText(manifestText, action.host)
        if (!withHost) throw new Error('package.yaml 中找不到 hosts 块，无法登记主机')
        manifestText = withHost
      } else if (action.kind === 'register-script') {
        writeText(path.join(pkgDir, 'scripts', action.scriptName), action.scriptContent)
        manifestText = registerScriptInManifestText(manifestText, action.scriptName, sha256Hex(action.scriptContent))
      }
      // ---- 版本递增登记（所有改包动作的共同收尾） ----
      const versioned = setVersionInManifestText(manifestText, newVersion)
      if (!versioned) throw new Error('package.yaml 中找不到 version 行，无法登记新版本')
      writeText(path.join(pkgDir, 'package.yaml'), versioned)
      // ---- changelog 留痕 ----
      const changelogFile = path.join(pkgDir, 'changelog.md')
      writeText(
        changelogFile,
        appendChangelogEntry(readText(changelogFile), {
          version: newVersion,
          date: dateLabel(now),
          summary: proposal.summary,
          confirmedBy: input.confirmedBy,
          source: proposal.source,
          proposalId: proposal.id
        })
      )
      // ---- 改后校验：清单与巡检项必须仍可装载，且版本已是新版本 ----
      const reloaded = await this.loadPackageByPath(packagePath)
      if (reloaded.version !== newVersion)
        throw new Error(`改包后清单版本为 ${reloaded.version}，与目标新版本 ${newVersion} 不一致`)
      await this.loadPackageItems(input.packageName)
      // ---- 注册记录登记新版本 + 索引同步 ----
      const registrations = await this.listRegistrations()
      const registration = registrations.find(r => r.name === input.packageName)
      if (!registration) throw new Error(`注册记录缺失：${input.packageName}`)
      registration.registeredVersion = newVersion
      await this.saveRegistrations(registrations)
      await this.regenerateIndex()
    } catch (err) {
      rollback()
      throw new InspectionPackError(
        'proposal-apply-failed',
        `批准落地失败，已整单回滚（包未改动）：${err instanceof Error ? err.message : String(err)}`,
        err instanceof InspectionPackError ? err.issues : undefined
      )
    }

    proposal.status = 'applied'
    proposal.decidedAt = Date.now()
    proposal.decidedBy = input.confirmedBy
    proposal.appliedVersion = newVersion
    await this.saveProposals(input.packageName, proposals)
    return { proposal, newVersion, baseVersionStale }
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
