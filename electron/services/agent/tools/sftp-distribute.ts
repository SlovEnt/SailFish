/**
 * sftp_put 的多主机分发计划。真正上传由调用方注入，这里只解析目标、过滤失败重跑，并汇总结果。
 */

export interface DistributionTarget {
  id: string
  kind: 'pane' | 'session'
  remotePath: string
}

export interface DistributionHostResult {
  id: string
  kind: 'pane' | 'session'
  remotePath: string
  status: 'success' | 'failed' | 'skipped'
  error?: string
  detail?: string
}

export function readIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) ids.push(item.trim())
  }
  return ids
}

/**
 * targets 非空时返回要上传的主机。only_failed_ids 有值时只留下这些 id，其余标成 skipped 由调用方决定是否执行。
 * 没有 targets 时返回空数组，调用方走原来的单机路径。
 */
export function planDistribution(
  args: Record<string, unknown>,
  fallbackRemotePath: string
): { run: DistributionTarget[]; skipped: DistributionHostResult[] } {
  const rawTargets = args.targets
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return { run: [], skipped: [] }
  const onlyFailed = new Set(readIdList(args.only_failed_ids))
  const run: DistributionTarget[] = []
  const skipped: DistributionHostResult[] = []
  for (const item of rawTargets) {
    if (!item || typeof item !== 'object') {
      skipped.push({ id: '', kind: 'session', remotePath: fallbackRemotePath, status: 'failed', error: '目标不是对象' })
      continue
    }
    const record = item as Record<string, unknown>
    const paneId = typeof record.pane_id === 'string' ? record.pane_id.trim() : ''
    const sessionId = typeof record.session_id === 'string' ? record.session_id.trim() : ''
    const remotePath = typeof record.remote_path === 'string' && record.remote_path.trim()
      ? record.remote_path.trim()
      : fallbackRemotePath
    const id = paneId || sessionId
    const kind: DistributionTarget['kind'] = paneId ? 'pane' : 'session'
    if (!id) {
      skipped.push({ id: '', kind, remotePath, status: 'failed', error: '目标缺少 pane_id 或 session_id' })
      continue
    }
    if (onlyFailed.size > 0 && !onlyFailed.has(id)) {
      skipped.push({ id, kind, remotePath, status: 'skipped' })
      continue
    }
    run.push({ id, kind, remotePath })
  }
  return { run, skipped }
}

/** 作用域核对用：只含这次真正会跑的目标 */
export function effectiveDistributionTargets(args: Record<string, unknown>): DistributionTarget[] {
  const fallback = typeof args.remote_path === 'string' ? args.remote_path : ''
  return planDistribution(args, fallback).run
}

export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

export function summarizeDistribution(results: DistributionHostResult[]): string {
  const ok = results.filter(r => r.status === 'success')
  const failed = results.filter(r => r.status === 'failed')
  const skipped = results.filter(r => r.status === 'skipped')
  const lines = [
    `distribution_total: ${results.length}`,
    `distribution_ok: ${ok.length}`,
    `distribution_failed: ${failed.length}`,
    `distribution_skipped: ${skipped.length}`,
  ]
  for (const result of results) {
    const head = `${result.kind}:${result.id || '(missing)'} status=${result.status} remote_path=${result.remotePath || '(none)'}`
    if (result.status === 'success') lines.push(result.detail ? `${head}\n${result.detail}` : head)
    else if (result.status === 'failed') lines.push(`${head}\nerror: ${result.error || '上传失败'}`)
    else lines.push(head)
  }
  const failedIds = failed.map(r => r.id).filter(Boolean)
  lines.push(`failed_host_ids: ${failedIds.join(',')}`)
  if (failedIds.length > 0) {
    lines.push('只重跑失败主机时，把原来的 targets 原样再传一次，并把 only_failed_ids 设为上面的 failed_host_ids。')
  }
  return lines.join('\n')
}

export const SFTP_DISTRIBUTE_CONCURRENCY = 4
