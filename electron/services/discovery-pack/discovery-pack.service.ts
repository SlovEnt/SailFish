/**
 * 摸排轮次的落盘与查询。采集本身在 discovery-runner。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { serializeAuditRecords } from '../inspection-pack/inspection-audit'
import type { InspectionHostExec } from '../inspection-pack/ssh-inspection-executor'
import type { SshControlledExecResult } from '../ssh-remote-exec'
import { collectDiscovery } from './discovery-runner'
import { isAssessmentKind, renderAssessmentReport } from './discovery-report'
import type {
  AssessmentKind,
  DiscoveryHostRef,
  DiscoveryProgress,
  DiscoveryRun,
  DiscoveryRunSummary
} from './discovery-types'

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

export class DiscoveryPackError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'DiscoveryPackError'
    this.code = code
  }
}

export interface DiscoveryPackServiceOptions {
  dataDir: string
  sshRunner?: InspectionHostExec
  timeoutMs?: number
  now?: () => number
}

export class DiscoveryPackService {
  private readonly dataDir: string
  private readonly sshRunner: InspectionHostExec
  private readonly timeoutMs?: number
  private readonly now: () => number

  constructor(options: DiscoveryPackServiceOptions) {
    this.dataDir = options.dataDir
    this.sshRunner = options.sshRunner ?? disconnectedHostExec
    this.timeoutMs = options.timeoutMs
    this.now = options.now ?? Date.now
  }

  async start(
    hosts: DiscoveryHostRef[] | undefined,
    onProgress?: (progress: DiscoveryProgress) => void
  ): Promise<DiscoveryRun> {
    const normalized = normalizeHosts(hosts)
    if (normalized.length === 0) {
      throw new DiscoveryPackError('no-hosts', '没有可摸排的主机。先勾选已经配置的 SSH 主机，并在旗鱼里连上。')
    }
    const startedAt = this.now()
    const id = `disc-${startedAt.toString(36)}-${randomBytes(3).toString('hex')}`
    const running: DiscoveryRun = {
      id,
      startedAt,
      status: 'running',
      hosts: normalized,
      outcomes: []
    }
    await this.writeRun(running)
    await this.writeIndex(running)
    try {
      const collected = await collectDiscovery({
        runId: id,
        hosts: normalized,
        exec: this.sshRunner,
        timeoutMs: this.timeoutMs,
        now: startedAt,
        onProgress
      })
      const done: DiscoveryRun = {
        ...running,
        status: 'done',
        finishedAt: this.now(),
        outcomes: collected.outcomes,
        ledger: collected.ledger
      }
      await this.writeRun(done)
      await this.writeAudit(id, serializeAuditRecords(collected.audits))
      await this.writeIndex(done)
      return done
    } catch (err) {
      const failed: DiscoveryRun = {
        ...running,
        status: 'failed',
        finishedAt: this.now(),
        error: err instanceof Error ? err.message : String(err)
      }
      await this.writeRun(failed)
      await this.writeIndex(failed)
      throw err instanceof DiscoveryPackError
        ? err
        : new DiscoveryPackError('collect-failed', failed.error ?? '摸排失败')
    }
  }

  async list(): Promise<DiscoveryRunSummary[]> {
    try {
      const raw = await readFile(this.indexPath(), 'utf8')
      const parsed = JSON.parse(raw) as DiscoveryRunSummary[]
      if (!Array.isArray(parsed)) return []
      return parsed
    } catch {
      return []
    }
  }

  async get(runId: string): Promise<DiscoveryRun | null> {
    try {
      const raw = await readFile(this.runPath(runId), 'utf8')
      return JSON.parse(raw) as DiscoveryRun
    } catch {
      return null
    }
  }

  async report(runId: string, kind: AssessmentKind | string): Promise<string> {
    if (!isAssessmentKind(kind)) {
      throw new DiscoveryPackError('invalid-kind', '评估类型只能是升级、扩容或迁移')
    }
    const run = await this.get(runId)
    if (!run) throw new DiscoveryPackError('run-not-found', `摸排轮次不存在：${runId}`)
    if (!run.ledger) throw new DiscoveryPackError('report-not-ready', '这一轮还没有台账，不能生成评估报告')
    return renderAssessmentReport(run.ledger, kind)
  }

  private indexPath(): string {
    return path.join(this.dataDir, 'index.json')
  }

  private runPath(runId: string): string {
    if (!/^disc-[A-Za-z0-9-]+$/.test(runId)) {
      throw new DiscoveryPackError('invalid-run-id', '轮次编号不合法')
    }
    return path.join(this.dataDir, 'runs', `${runId}.json`)
  }

  private async writeRun(run: DiscoveryRun): Promise<void> {
    const file = this.runPath(run.id)
    await mkdir(path.dirname(file), { recursive: true })
    await writeAtomic(file, JSON.stringify(run))
  }

  private async writeAudit(runId: string, body: string): Promise<void> {
    const file = path.join(this.dataDir, 'audit', `${runId}.jsonl`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeAtomic(file, body)
  }

  private async writeIndex(run: DiscoveryRun): Promise<void> {
    const summary: DiscoveryRunSummary = {
      id: run.id,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      status: run.status,
      hosts: run.hosts.map(host => host.host),
      riskCount: run.ledger?.risks.length ?? 0,
      gapCount: run.ledger?.gaps.length ?? 0,
      error: run.error
    }
    const current = await this.list()
    const next = [summary, ...current.filter(item => item.id !== run.id)]
    await mkdir(this.dataDir, { recursive: true })
    await writeAtomic(this.indexPath(), JSON.stringify(next))
  }
}

function normalizeHosts(hosts: DiscoveryHostRef[] | undefined): DiscoveryHostRef[] {
  const seen = new Set<string>()
  const normalized: DiscoveryHostRef[] = []
  for (const host of hosts ?? []) {
    const address = host.host?.trim()
    if (!address || seen.has(address)) continue
    seen.add(address)
    normalized.push({ host: address, label: host.label?.trim() || undefined })
  }
  return normalized
}

async function writeAtomic(file: string, body: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, body, 'utf8')
  await rename(tmp, file)
}
