/**
 * 按探针清单逐条采集。每条命令先过只读守卫，不放行就不下发。
 */
import { buildAuditRecord, type CommandAuditRecord } from '../inspection-pack/inspection-audit'
import { evaluateGuard, sandboxDirForRun, type GuardContext } from '../inspection-pack/inspection-guard'
import type { InspectionHostExec } from '../inspection-pack/ssh-inspection-executor'
import type { SshControlledExecResult } from '../ssh-remote-exec'
import { buildAssetLedger } from './discovery-ledger'
import { factsFromOutcomes, prepareProbeText } from './discovery-parse'
import { DISCOVERY_PROBES } from './discovery-probes'
import type {
  AssetLedger,
  DiscoveryHostRef,
  DiscoveryProbe,
  DiscoveryProgress,
  ProbeOutcome
} from './discovery-types'

export interface CollectDiscoveryInput {
  runId: string
  hosts: DiscoveryHostRef[]
  exec: InspectionHostExec
  probes?: DiscoveryProbe[]
  timeoutMs?: number
  now?: number
  onProgress?: (progress: DiscoveryProgress) => void
}

export interface CollectDiscoveryResult {
  outcomes: ProbeOutcome[]
  ledger: AssetLedger
  audits: CommandAuditRecord[]
}

function reasonFor(result: SshControlledExecResult): string {
  if (result.status === 'not-connected') return result.error || '主机没有已连接的 SSH 会话'
  if (result.status === 'auth-blocked') return result.error || '登录被拒绝'
  if (result.status === 'interactive') return `需要交互授权（${result.prompt || result.error || '确认或密码提示'}），已停止等待`
  if (result.status === 'timeout') return '命令超时，本条跳过'
  if (result.status === 'error') return result.error || '执行失败'
  const stderr = result.stderr.trim().split(/\r?\n/)[0]
  if (result.exitCode !== 0 && result.exitCode !== null) return stderr || `退出码 ${result.exitCode}`
  return stderr || '无输出'
}

export async function collectDiscovery(input: CollectDiscoveryInput): Promise<CollectDiscoveryResult> {
  const probes = input.probes ?? DISCOVERY_PROBES
  const timeoutMs = input.timeoutMs ?? 12_000
  const now = input.now ?? Date.now()
  const outcomes: ProbeOutcome[] = []
  const audits: CommandAuditRecord[] = []
  const total = input.hosts.length * probes.length
  let completed = 0

  const emit = (phase: DiscoveryProgress['phase'], host: string | undefined, probeId: string | undefined, message: string) => {
    input.onProgress?.({
      runId: input.runId,
      phase,
      completed,
      total,
      host,
      probeId,
      message
    })
  }

  for (const target of input.hosts) {
    let hostAborted = false
    let abortReason = ''
    const guardCtx: GuardContext = {
      runId: input.runId,
      sandboxDir: sandboxDirForRun(input.runId),
      packageName: '系统部署摸排',
      host: target.host
    }
    for (const probe of probes) {
      if (hostAborted) {
        outcomes.push({
          probeId: probe.id,
          title: probe.title,
          required: probe.required,
          host: target.host,
          status: 'skipped',
          command: probe.command,
          exitCode: null,
          stdout: '',
          stderr: '',
          reason: abortReason,
          durationMs: 0
        })
        completed += 1
        emit('running', target.host, probe.id, `${target.host} 后续采集未下发`)
        continue
      }
      guardCtx.itemId = probe.id
      const decision = evaluateGuard({ kind: 'command', command: probe.command }, guardCtx)
      audits.push(buildAuditRecord({ kind: 'command', command: probe.command }, decision, guardCtx, now))
      if (decision.decision !== 'admit') {
        outcomes.push({
          probeId: probe.id,
          title: probe.title,
          required: probe.required,
          host: target.host,
          status: decision.decision === 'block' ? 'blocked' : 'skipped',
          command: probe.command,
          exitCode: null,
          stdout: '',
          stderr: '',
          reason: `${decision.reasonCode}：${decision.detail}`,
          durationMs: 0
        })
        completed += 1
        emit('running', target.host, probe.id, `${target.host} ${probe.title} 未下发`)
        continue
      }
      emit('running', target.host, probe.id, `正在采集 ${target.host} · ${probe.title}`)
      const result = await input.exec.execOnHost(target.host, probe.command, timeoutMs)
      const prepared = prepareProbeText(result.stdout, result.stderr)
      const failed = result.status !== 'ok' || (result.exitCode !== 0 && result.exitCode !== null)
      const reason = failed ? reasonFor({ ...result, stdout: prepared.stdout, stderr: prepared.stderr }) : undefined
      const truncated = prepared.truncated ? '输出已截断' : ''
      outcomes.push({
        probeId: probe.id,
        title: probe.title,
        required: probe.required,
        host: target.host,
        status: failed ? 'degraded' : 'ok',
        command: probe.command,
        exitCode: result.exitCode,
        stdout: prepared.stdout,
        stderr: prepared.stderr,
        reason: [reason, truncated].filter(Boolean).join('；') || undefined,
        durationMs: result.durationMs
      })
      completed += 1
      if (result.status === 'not-connected' || result.status === 'auth-blocked') {
        hostAborted = true
        abortReason = `主机未就绪（${reasonFor(result)}），后续采集未下发`
      }
    }
  }

  const facts = input.hosts.map(target =>
    factsFromOutcomes(
      target.host,
      outcomes.filter(item => item.host === target.host),
      target.label
    )
  )
  const ledger = buildAssetLedger(facts, now)
  emit('done', undefined, undefined, '摸排完成')
  return { outcomes, ledger, audits }
}
