/**
 * 巡检包服务层（IO）：在纯逻辑（inspection-pack.ts）之上接文件系统。
 *
 * 职责只有三件（地基片范围）：
 * 1. 读运行副本根目录的 index.yaml 并做自动发现（四类键匹配、多命中交人选、无命中明示）；
 * 2. 读单个包的 package.yaml 并校验，校验失败抛结构化错误（带全部 issues），不返回半成品；
 * 3. 执行前版本同步校验：运行副本版本 vs 源索引版本，返回
 *    up-to-date / behind / ahead / source-unreachable / local-missing 五态，
 *    其中 source-unreachable 携带 unconfirmedLatest=true（设计 12.3「未能确认最新」），
 *    供报告层原样落字。源路径先抽象为可配置目录（将来可换 SVN 工作副本或同步通道）。
 *
 * 不做的事：执行巡检、生成报告、授权拦截、UI——均为后续片，本服务只供数据。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  comparePackageVersions,
  discoverInIndex,
  parsePackageIndex,
  parsePackageManifest,
  type DiscoveryQuery,
  type DiscoveryResult,
  type PackageIndex,
  type PackageManifest,
  type ValidationIssue
} from './inspection-pack'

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

export class InspectionPackService {
  private readonly packagesRoot: string
  private readonly sourceRoot?: string

  constructor(options: InspectionPackServiceOptions) {
    this.packagesRoot = options.packagesRoot
    this.sourceRoot = options.sourceRoot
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
