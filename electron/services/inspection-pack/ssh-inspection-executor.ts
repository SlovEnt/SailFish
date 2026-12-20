/**
 * 真实 SSH 巡检执行器。
 *
 * 引擎只看见 InspectionExecutor：本类按条目 hosts 与 scriptRef 算出要下发的
 * 命令或包内脚本，planCommands 把这份清单交给守卫（GuardedExecutor 在
 * collect 之前逐条准入并按 runId 落审计）。守卫放行后才经注入的主机执行口
 * 跑非交互命令。
 *
 * 主机没有已连接会话、鉴权被拒、或输出停在 sudo/密码/确认提示时，返回
 * authorization-required，引擎标未巡·待授权，不在无终端通道里干等。
 * 命令超时抛出引擎认得的硬超时标记，该项记未巡·超时跳过。
 *
 * 脚本正文由服务层按当前包注入（readScript）。scriptRef 只是说明文字、
 * 抽不出命令也抽不出脚本文件时，同样转待授权，不编造一条命令去跑。
 */
import type { GuardRequest } from './inspection-guard'
import type { InspectionItem } from './inspection-items'
import type {
  CollectContext,
  CollectResult,
  CollectedPayload,
  InspectionExecutor
} from './inspection-executor'
import type { SshControlledExecResult } from '../ssh-remote-exec'

export interface InspectionHostExec {
  execOnHost(
    host: string,
    command: string,
    timeoutMs: number,
    stdin?: string
  ): Promise<SshControlledExecResult>
}

export interface SshInspectionExecutorOptions {
  runner: InspectionHostExec
  /** 包内脚本名 → 正文。缺文件返回 null。 */
  readScript?: (scriptName: string) => string | null
  /** 单条远程命令超时（毫秒）。缺省 20 秒，短于引擎硬超时，超时由本类收口。 */
  commandTimeoutMs?: number
}

interface ScriptLaunch {
  name: string
  command: string
}

export interface InspectionCommandPlan {
  requests: GuardRequest[]
  /** 逐台要执行的只读命令（脚本下发不在这里，走 script）。 */
  commands: string[]
  script?: ScriptLaunch
}

const SCRIPT_FILE_RE = /^[\w.-]+\.(py|sh|pl|rb|js|ps1|bat)$/i
const COMMAND_LINE_RE = /^[A-Za-z0-9_./-][A-Za-z0-9_./-]*(\s|$)/

function interpreterFor(name: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'py') return 'python3 -'
  if (ext === 'js') return 'node -'
  if (ext === 'pl') return 'perl -'
  if (ext === 'sh') return 'bash -s'
  return 'sh -s'
}

function isProse(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (/^(无|执行端)/.test(trimmed)) return true
  if (/[\u4e00-\u9fff]/.test(trimmed) && !SCRIPT_FILE_RE.test(trimmed)) return true
  return false
}

/**
 * 从 scriptRef 抽出守卫请求与实际要跑的命令。
 * 纯函数：单测直接覆盖「命令 / 脚本 / 说明文字」三种形态。
 */
export function planInspectionCommands(item: InspectionItem, _runId: string): InspectionCommandPlan {
  const ref = item.scriptRef.trim()
  if (isProse(ref)) return { requests: [], commands: [] }

  if (SCRIPT_FILE_RE.test(ref)) {
    return {
      requests: [{ kind: 'script', scriptRef: ref }],
      commands: [],
      script: { name: ref, command: interpreterFor(ref) }
    }
  }

  const lines = ref
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
  const commands = (lines.length > 0 ? lines : [ref]).filter(line => COMMAND_LINE_RE.test(line))
  if (commands.length === 0) return { requests: [], commands: [] }
  return {
    requests: commands.map(command => ({ kind: 'command' as const, command })),
    commands
  }
}

function fieldsFromOutput(stdout: string, stderr: string, exitCode: number | null): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const line of stdout.split(/\r?\n/)) {
    const matched = /^([A-Za-z_][\w.-]{0,64})\s*[:=]\s*(.*)$/.exec(line.trim())
    if (matched) fields[matched[1]] = matched[2]
  }
  const out = stdout.trim()
  if (out) fields.stdout = out.slice(0, 4000)
  const err = stderr.trim()
  if (err) fields.stderr = err.slice(0, 2000)
  if (exitCode !== null) fields.exitCode = String(exitCode)
  return fields
}

function authResult(host: string, result: SshControlledExecResult): CollectResult {
  if (result.status === 'not-connected') {
    return {
      kind: 'authorization-required',
      reason: `主机 ${host} 未连接：${result.error ?? '没有已连接的 SSH 会话'}。连上后再定点补巡。`
    }
  }
  if (result.status === 'auth-blocked') {
    return {
      kind: 'authorization-required',
      reason: `主机 ${host} 鉴权受阻：${result.error ?? '认证失败'}。处理登录后再定点补巡。`
    }
  }
  return {
    kind: 'authorization-required',
    reason: `主机 ${host} 需要交互授权（${result.prompt ?? result.error ?? '确认或密码提示'}）。在终端处理后再定点补巡。`
  }
}

export class SshInspectionExecutor implements InspectionExecutor {
  readonly name = 'ssh'
  private readonly runner: InspectionHostExec
  private readonly readScript?: (scriptName: string) => string | null
  private readonly commandTimeoutMs: number

  constructor(options: SshInspectionExecutorOptions) {
    this.runner = options.runner
    this.readScript = options.readScript
    this.commandTimeoutMs = options.commandTimeoutMs ?? 20_000
  }

  planCommands(ctx: CollectContext): GuardRequest[] {
    return planInspectionCommands(ctx.item, ctx.runId).requests
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const plan = planInspectionCommands(ctx.item, ctx.runId)
    if (plan.commands.length === 0 && !plan.script) {
      if (ctx.item.hosts.length === 0) {
        return {
          kind: 'data',
          payload: {},
          verdict: 'pass',
          summary: `执行端判定（${ctx.item.id}，无远程主机）`
        }
      }
      return {
        kind: 'authorization-required',
        reason: `条目 ${ctx.item.id} 的 scriptRef 不是可下发的只读命令或包内脚本，转待授权。`
      }
    }

    if (ctx.item.hosts.length === 0) {
      return {
        kind: 'data',
        payload: {},
        verdict: 'pass',
        summary: `执行端判定（${ctx.item.id}，无远程主机）`
      }
    }

    let scriptBody: string | undefined
    if (plan.script) {
      scriptBody = this.readScript?.(plan.script.name) ?? undefined
      if (scriptBody === undefined || scriptBody === null) {
        return {
          kind: 'authorization-required',
          reason: `包内脚本 ${plan.script.name} 不在当前巡检包里，无法下发。补齐脚本或改条目后再补巡。`
        }
      }
    }

    const payload: CollectedPayload = {}
    const notes: string[] = []
    let abnormal = false

    for (const host of ctx.item.hosts) {
      const merged: Record<string, string> = {}
      if (plan.script && scriptBody !== undefined) {
        const result = await this.runner.execOnHost(
          host,
          plan.script.command,
          this.commandTimeoutMs,
          scriptBody
        )
        const mapped = this.mapHostResult(host, plan.script.command, result)
        if (mapped.kind === 'authorization-required') return mapped
        if (mapped.kind === 'timeout') this.throwTimeout()
        Object.assign(merged, mapped.fields)
        if (mapped.abnormal) abnormal = true
        notes.push(mapped.note)
      }
      for (const command of plan.commands) {
        const result = await this.runner.execOnHost(host, command, this.commandTimeoutMs)
        const mapped = this.mapHostResult(host, command, result)
        if (mapped.kind === 'authorization-required') return mapped
        if (mapped.kind === 'timeout') this.throwTimeout()
        Object.assign(merged, mapped.fields)
        if (mapped.abnormal) abnormal = true
        notes.push(mapped.note)
      }
      payload[host] = merged
    }

    return {
      kind: 'data',
      payload,
      verdict: abnormal ? 'abnormal' : 'pass',
      summary: notes.join('；')
    }
  }

  private throwTimeout(): never {
    throw new Error(`__hard_timeout__:${this.commandTimeoutMs}`)
  }

  private mapHostResult(
    host: string,
    command: string,
    result: SshControlledExecResult
  ):
    | { kind: 'authorization-required'; reason: string }
    | { kind: 'timeout' }
    | { kind: 'data'; fields: Record<string, string>; abnormal: boolean; note: string } {
    if (result.status === 'timeout') return { kind: 'timeout' }
    if (
      result.status === 'not-connected' ||
      result.status === 'auth-blocked' ||
      result.status === 'interactive'
    ) {
      const blocked = authResult(host, result)
      if (blocked.kind !== 'authorization-required') {
        return { kind: 'authorization-required', reason: `主机 ${host} 未能完成采集` }
      }
      return blocked
    }
    if (result.status === 'error') {
      throw new Error(`主机 ${host} 执行失败（${command}）：${result.error ?? '未知错误'}`)
    }
    const abnormal = result.exitCode !== null && result.exitCode !== 0
    const fields = fieldsFromOutput(result.stdout, result.stderr, result.exitCode)
    return {
      kind: 'data',
      fields,
      abnormal,
      note: `${host} ${command} 退出码 ${result.exitCode ?? '—'}`
    }
  }
}
