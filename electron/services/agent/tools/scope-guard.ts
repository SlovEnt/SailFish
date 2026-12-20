/**
 * 作用域守卫：工具真正执行前，按这场对话的 `@` 锁定核对它要动手的目标。
 *
 * 没锁过：不拦截。
 * 锁了之后：工具必须已分类（_meta 的 hostScope / scopeCheck / scopePathFields，
 * 或 scope-policy 里的豁免、桌面、本机文件）。MCP、插件和任何没分类的工具直接拒绝。
 * 判定本身在 session-scope 里（与伙计 RemoteGrant 同一口径）。
 * 目标认不出来（窗格已不在）时，锁了机器就不放行。
 */
import * as os from 'os'
import type { SessionScope } from '@shared/types'
import { createLogger } from '../../../utils/logger'
import { getConfigService } from '../../config.service'
import { t } from '../i18n'
import { SessionScopeLock, scopeLockOf, type ScopeVerdict } from '../session-scope'
import { getMetaByName } from '../tool-metadata'
import { announcedLocalCwd, resolveToolLocalPath } from './file'
import { resolveScopePolicy } from './scope-policy'
import { effectiveDistributionTargets } from './sftp-distribute'
import type { ToolExecutorConfig, ToolResult } from './types'
import { resolveTargetPtyId } from './utils'

const log = createLogger('ScopeGuard')

export function checkToolScope(
  toolName: string,
  args: Record<string, unknown>,
  defaultPtyId: string | undefined,
  executor: ToolExecutorConfig
): ToolResult | undefined {
  const lock = scopeLockOf(executor.getSessionScope?.())
  if (!lock) return undefined
  const meta = getMetaByName(executor.getToolCatalog?.(), toolName)
  const policy = resolveScopePolicy(toolName, meta)

  if (policy.kind === 'exempt') return undefined
  if (policy.kind === 'unclassified') {
    log.warn(`作用域拦截 ${toolName}: 未分类`)
    return {
      success: false,
      output: '',
      error: formatScopeDenial(lock.raw, { kind: 'unclassified', target: toolName }),
    }
  }
  if (policy.kind === 'desktop') {
    if (!lock.localAllowed) {
      return {
        success: false,
        output: '',
        error: formatScopeDenial(lock.raw, { kind: 'local', target: 'local' }),
      }
    }
    if (lock.dirLocked) {
      log.warn(`作用域拦截 ${toolName}: 桌面操作不能限制在锁定目录内`)
      return {
        success: false,
        output: '',
        error: formatScopeDenial(lock.raw, { kind: 'desktop', target: toolName }),
      }
    }
    return undefined
  }

  const verdicts: Array<ScopeVerdict | undefined> = []

  if (policy.kind === 'local-files') {
    if (lock.hostLocked && !lock.localAllowed) verdicts.push(lock.checkLocal())
    if (lock.dirLocked) {
      let sawPath = false
      for (const field of policy.fields) {
        const raw = args[field]
        if (typeof raw !== 'string' || !raw.trim()) continue
        sawPath = true
        const resolved = resolveToolLocalPath(raw, defaultPtyId ?? '', executor)
        if (resolved) verdicts.push(lock.checkLocalPath(resolved, os.homedir()))
      }
      if (!sawPath && policy.requireWhenDirLocked) {
        verdicts.push({ allowed: false, deny: { kind: 'directory', target: t('scope.target_unbounded') } })
      }
    }
  }

  const declared = policy.kind === 'declared' ? meta : undefined
  const targetsPresent = declared?.scopeCheck === 'remoteTargets'
    && effectiveDistributionTargets(args).length > 0

  if (declared?.hostScope === 'pane' && !targetsPresent) {
    verdicts.push(checkPane(lock, resolveTargetPtyId(args, defaultPtyId ?? '') || undefined, executor))
  }

  switch (declared?.scopeCheck) {
    case 'local':
      verdicts.push(lock.checkLocal())
      verdicts.push(checkExecCwd(lock, args, defaultPtyId, executor))
      break
    case 'paneOpen':
      verdicts.push(checkPaneOpen(lock, args, defaultPtyId, executor))
      break
    case 'dispatchHosts':
      verdicts.push(checkDispatchHosts(lock, args))
      break
    case 'remoteTargets':
      verdicts.push(checkRemoteTargets(lock, args, defaultPtyId, executor))
      break
    case 'remoteHostArg':
      verdicts.push(checkRemoteHostArg(lock, args))
      break
  }

  if (declared?.scopePathFields) {
    for (const field of declared.scopePathFields) {
      const raw = args[field]
      if (typeof raw !== 'string' || !raw.trim()) {
        // 字段缺省按「不限范围」理解的工具：目录锁定后缺省即拒绝，不能跳过核对
        if (declared.scopePathRequired && lock.dirLocked) {
          verdicts.push({ allowed: false, deny: { kind: 'directory', target: t('scope.target_unbounded') } })
        }
        continue
      }
      const resolved = resolveToolLocalPath(raw, defaultPtyId ?? '', executor)
      if (resolved) verdicts.push(lock.checkLocalPath(resolved, os.homedir()))
    }
  }

  for (const verdict of verdicts) {
    if (verdict && !verdict.allowed) {
      log.warn(`作用域拦截 ${toolName}: ${verdict.deny.kind} ${verdict.deny.target}`)
      return {
        success: false,
        output: '',
        error: formatScopeDenial(lock.raw, verdict.deny),
      }
    }
  }
  return undefined
}

/** 窗格目标：本地窗按本机判，SSH 窗按它此刻连着的地址判；认不出（窗已不在）不拦，工具自己会报错 */
function checkPane(
  lock: SessionScopeLock,
  ptyId: string | undefined,
  executor: ToolExecutorConfig
): ScopeVerdict | undefined {
  if (!ptyId) return undefined
  const type = executor.terminalService.getTerminalType(ptyId)
  if (type === 'local') return lock.checkLocal()
  if (type !== 'ssh') return undefined
  const cfg = executor.getSshConfig?.(ptyId)
  if (!cfg?.host) {
    // 锁了机器却认不出这扇窗连的是哪台：没核对过就不放行
    return lock.hostLocked ? { allowed: false, deny: { kind: 'host', target: ptyId } } : undefined
  }
  return lock.checkHostAddress(`${cfg.username || 'unknown'}@${cfg.host}:${cfg.port ?? 22}`)
}

/** 本机命令的 cwd：参数里写了就按它，没写按技能工作目录 / 宣称目录 */
function checkExecCwd(
  lock: SessionScopeLock,
  args: Record<string, unknown>,
  defaultPtyId: string | undefined,
  executor: ToolExecutorConfig
): ScopeVerdict | undefined {
  if (!lock.dirLocked) return undefined
  const cwdArg = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : undefined
  const effective = cwdArg
    ?? executor.skillSession?.getWorkingDirectory()
    ?? announcedLocalCwd(executor.getAgentContext?.())
  if (!effective) return undefined
  const resolved = resolveToolLocalPath(effective, defaultPtyId ?? '', executor)
  return resolved ? lock.checkLocalPath(resolved, os.homedir()) : undefined
}

type PaneOpenTarget = { kind: 'inherit' } | { kind: 'local' } | { kind: 'ssh'; sessionId: string }

/** 与 split-pane 的 target 参数同形解析（那边不导出，这里只认作用域核对需要的部分） */
function parsePaneOpenTarget(raw: unknown): PaneOpenTarget | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (!s || s === 'inherit') return { kind: 'inherit' }
    if (s === 'local') return { kind: 'local' }
    if (s.startsWith('ssh:')) {
      const sessionId = s.slice(4).trim()
      return sessionId ? { kind: 'ssh', sessionId } : undefined
    }
    return undefined
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (obj.kind === 'inherit') return { kind: 'inherit' }
    if (obj.kind === 'local') return { kind: 'local' }
    if (obj.kind === 'ssh') {
      const sessionId = obj.sessionId ?? obj.session_id
      if (typeof sessionId === 'string' && sessionId) return { kind: 'ssh', sessionId }
    }
  }
  return undefined
}

function sessionAddress(sessionId: string): string | undefined {
  const session = getConfigService().getSshSessions().find(s => s.id === sessionId)
  return session ? `${session.username}@${session.host}:${session.port}` : undefined
}

/** 开窗/分屏/切换/重连：新开的连接按目标核对，已有窗格按它连着的机器核对；list/close 不动手，不核对 */
function checkPaneOpen(
  lock: SessionScopeLock,
  args: Record<string, unknown>,
  defaultPtyId: string | undefined,
  executor: ToolExecutorConfig
): ScopeVerdict | undefined {
  const action = typeof args.action === 'string' ? args.action : ''
  switch (action) {
    case 'open':
    case 'split': {
      const target = parsePaneOpenTarget(args.target) ?? (action === 'open' ? { kind: 'local' as const } : { kind: 'inherit' as const })
      if (target.kind === 'local') return lock.checkLocal()
      if (target.kind === 'ssh') return lock.checkSession(target.sessionId, sessionAddress(target.sessionId))
      return checkPane(lock, defaultPtyId, executor)
    }
    case 'focus':
    case 'ensure_connected': {
      const ptyId = resolveTargetPtyId(args, defaultPtyId ?? '') || undefined
      return checkPane(lock, ptyId, executor)
    }
    default:
      return undefined
  }
}

/** 多主机分发：每个 pane_id / session_id 都要在作用域内。only_failed_ids 收窄后，只核对真正会跑的那些。 */
function checkRemoteTargets(
  lock: SessionScopeLock,
  args: Record<string, unknown>,
  defaultPtyId: string | undefined,
  executor: ToolExecutorConfig
): ScopeVerdict | undefined {
  const targets = effectiveDistributionTargets(args)
  if (targets.length === 0) return undefined
  for (const target of targets) {
    if (target.kind === 'pane') {
      const verdict = checkPane(lock, target.id, executor)
      if (verdict && !verdict.allowed) return verdict
      continue
    }
    const verdict = lock.checkSession(target.id, sessionAddress(target.id))
    if (!verdict.allowed) return verdict
  }
  void defaultPtyId
  return undefined
}

/** remote_exec 的 host 参数是已存会话 id */
function checkRemoteHostArg(
  lock: SessionScopeLock,
  args: Record<string, unknown>
): ScopeVerdict | undefined {
  const host = typeof args.host === 'string' ? args.host.trim() : ''
  if (!host) return undefined
  return lock.checkSession(host, sessionAddress(host))
}

/** 派伙计：名单里每台已存会话都必须在本场作用域内（伙计自己的授权流程照旧，这里只多一道上限） */
function checkDispatchHosts(
  lock: SessionScopeLock,
  args: Record<string, unknown>
): ScopeVerdict | undefined {
  const ids = new Set<string>()
  const collect = (items: unknown): void => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      const hosts = (item as { hosts?: unknown } | null)?.hosts
      if (!Array.isArray(hosts)) continue
      for (const h of hosts) if (typeof h === 'string' && h) ids.add(h)
    }
  }
  collect(args.tasks)
  const batch = args.batch as { items?: unknown; entries?: unknown } | undefined
  if (batch) {
    collect(batch.items)
    collect(batch.entries)
  }
  for (const id of ids) {
    const verdict = lock.checkSession(id, sessionAddress(id))
    if (!verdict.allowed) return verdict
  }
  return undefined
}

/** 拒绝文案：被拒的目标、当前作用域、怎么加白或解锁，一次说清 */
export function formatScopeDenial(
  scope: SessionScope,
  deny: { kind: 'host' | 'directory' | 'local' | 'unclassified' | 'desktop'; target: string }
): string {
  const hostList = scope.hosts.map(h => `- ${h.name}（${h.address}）`).join('\n')
  const dirList = scope.directories.map(d => `- ${d}`).join('\n')
  const remoteList = (scope.remoteDirectories ?? []).map(d => `- ${d}`).join('\n')
  const parts: string[] = []
  if (deny.kind === 'host') parts.push(t('scope.denied_host', { target: deny.target }))
  else if (deny.kind === 'directory') parts.push(t('scope.denied_directory', { target: deny.target }))
  else if (deny.kind === 'unclassified') parts.push(t('scope.denied_unclassified', { target: deny.target }))
  else if (deny.kind === 'desktop') parts.push(t('scope.denied_desktop', { target: deny.target }))
  else parts.push(t('scope.denied_local'))
  parts.push(t('scope.denied_scope_title'))
  if (scope.hosts.length > 0) parts.push(t('scope.denied_hosts', { list: hostList }))
  if (scope.directories.length > 0) parts.push(t('scope.denied_directories', { list: dirList }))
  if (remoteList) parts.push(t('scope.denied_remote_directories', { list: remoteList }))
  parts.push(t('scope.denied_local_state', { state: t(scope.localAllowed === false ? 'scope.state_no' : 'scope.state_yes') }))
  parts.push(t('scope.denied_howto'))
  return parts.join('\n')
}
