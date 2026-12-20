/**
 * 远端写入路径范围。
 *
 * 没锁过作用域时只拒绝会破坏系统的路径（/proc、/sys、/dev、/boot、/bin 等），
 * 已有的单机上传（/opt、/etc、/usr/local、家目录）保持可用。
 * 锁了主机、或显式给了 remoteDirectories 时，改走目录白名单。
 */

export const HARD_DENY_REMOTE_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/run',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/lib64',
  '/etc/sudoers.d',
  '/root/.ssh',
] as const

/** 锁了主机但没有单独的远端白名单时，允许写入的部署目录 */
export const DEFAULT_DEPLOY_ALLOW_PREFIXES = [
  '/tmp',
  '/var/tmp',
  '/home',
  '/root',
  '/opt',
  '/srv',
  '/data',
  '/usr/local',
  '/var/www',
  '/mnt',
  '/media',
] as const

const HARD_DENY_EXACT = new Set(['/etc/passwd', '/etc/shadow', '/etc/sudoers', '/etc/gshadow'])

export interface RemoteWritePolicy {
  /** allowlist：必须落在 allowDirs 内；hard-deny：只拦破坏性路径 */
  mode: 'allowlist' | 'hard-deny'
  allowDirs: string[]
}

export type RemoteWriteVerdict =
  | { ok: true; normalized: string }
  | { ok: false; reason: string; normalized?: string }

export function normalizeRemotePosix(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/')) return null
  if (trimmed.includes('\0')) return null
  const parts: string[] = []
  for (const seg of trimmed.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return `/${parts.join('/')}`
}

export function isUnderDir(path: string, root: string): boolean {
  const normalizedRoot = root.endsWith('/') && root !== '/' ? root.slice(0, -1) : root
  return path === normalizedRoot || path.startsWith(`${normalizedRoot}/`)
}

export function isHardDeniedRemotePath(normalized: string): boolean {
  if (HARD_DENY_EXACT.has(normalized)) return true
  if (normalized === '/root/.ssh' || normalized.startsWith('/root/.ssh/')) return true
  return HARD_DENY_REMOTE_PREFIXES.some(prefix => isUnderDir(normalized, prefix))
}

export function assessRemoteWritePath(rawPath: string, policy: RemoteWritePolicy): RemoteWriteVerdict {
  const normalized = normalizeRemotePosix(rawPath)
  if (!normalized) {
    return { ok: false, reason: '远端路径必须是绝对路径，且不能用 .. 跳出根目录' }
  }
  if (isHardDeniedRemotePath(normalized)) {
    return { ok: false, normalized, reason: `远端路径 ${normalized} 落在受保护的系统位置，拒绝写入` }
  }
  if (policy.mode === 'hard-deny') return { ok: true, normalized }
  const allow = policy.allowDirs.map(dir => normalizeRemotePosix(dir)).filter((dir): dir is string => !!dir)
  if (allow.length === 0) {
    return { ok: false, normalized, reason: `远端路径 ${normalized} 不在允许写入的目录内` }
  }
  if (!allow.some(dir => isUnderDir(normalized, dir))) {
    return { ok: false, normalized, reason: `远端路径 ${normalized} 不在允许写入的目录内` }
  }
  return { ok: true, normalized }
}

/** 由作用域和用户配置的额外自由区决定本次远端写入用哪套规则 */
export function remoteWritePolicyFor(input: {
  hostLocked: boolean
  remoteDirectories?: string[]
  extraFreeDirs?: string[]
}): RemoteWritePolicy {
  const extra = (input.extraFreeDirs ?? []).map(d => d.trim()).filter(d => d.startsWith('/'))
  const declared = (input.remoteDirectories ?? []).map(d => d.trim()).filter(d => d.startsWith('/'))
  if (declared.length > 0) {
    return { mode: 'allowlist', allowDirs: [...declared, ...extra] }
  }
  if (input.hostLocked) {
    return { mode: 'allowlist', allowDirs: [...DEFAULT_DEPLOY_ALLOW_PREFIXES, ...extra] }
  }
  return { mode: 'hard-deny', allowDirs: extra }
}
