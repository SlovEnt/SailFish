/**
 * 守卫包装执行器（引擎与执行器之间的接线，设计 5.2 第一层落点）：
 * 每个条目采集前，先向内层执行器取本项预告的命令/脚本清单逐条过守卫，
 * 每条判定落审计记录；任一 block → 本项不采集、返回 guard-blocked
 * （引擎标未巡·守卫拦截）；任一 needs-human → 返回 authorization-required
 * （引擎走既有待授权路径标未巡·待授权）；全部 admit 才交内层执行器采集。
 *
 * 包内脚本在登记/哈希校验 admit 之后还要过正文全文扫描：readScript
 * 注入时（生产装配必注入，与内层执行器同一来源），按脚本名取正文逐行
 * 过检，命中写操作整脚本拦截并定位行号；正文取不到时不在守卫层拦，
 * 交内层执行器按「脚本不在包里」转待授权（两处读同一来源，不会出现
 * 守卫读不到、执行器却读到并下发的分叉）。未注入 readScript（桩/演示
 * 装配）时只有登记/哈希校验，与既有联调口径一致。
 *
 * 内层执行器未预告命令面（planCommands 返回 undefined，如纯桩）时，
 * 按条目 scriptRef 提取脚本文件名走脚本准入通道判定（包内脚本哈希绑定）；
 * scriptRef 是自由文本说明、无脚本文件名时，该项没有命令可审（审计按
 * 命令记账，不产生记录），直接交内层采集。
 *
 * 真实 SSH 执行器接入时（见 inspection-executor.ts 接点说明）：其
 * planCommands 应逐条返回将要下发的命令原文，守卫与审计即按本棒形态
 * 生效，引擎与服务层不用再改。
 */
import type {
  CollectContext,
  CollectResult,
  CollectTimeoutOverrides,
  InspectionExecutor
} from './inspection-executor'
import {
  evaluateGuard,
  sandboxDirForRun,
  type GuardContext,
  type GuardRequest
} from './inspection-guard'
import { buildAuditRecord, type CommandAuditRecord } from './inspection-audit'

export interface GuardedExecutorOptions {
  /**
   * 每次采集的守卫上下文补充（包级信息：脚本登记表/实际哈希/声明账号/
   * 本地工作区根/路径解析等，由服务层按当前包注入）；runId、sandboxDir、
   * itemId、host 由包装器按 CollectContext 填充，补充里同名字段被覆盖。
   */
  contextFor?: (ctx: CollectContext) => Partial<GuardContext>
  /** 审计记录出口（服务层落盘 audit/<运行号>.jsonl）；缺省不落审计（单测可注入收集）。 */
  audit?: (record: CommandAuditRecord) => void
  /**
   * 包内脚本名 → 正文（服务层按当前包注入，与内层执行器同一来源）。
   * 注入时：脚本引用过登记/哈希校验后，再对正文全文逐行过检；
   * 取不到正文（返回 null）时守卫层不拦，交内层执行器转待授权。
   */
  readScript?: (scriptName: string) => string | null
}

const SCRIPT_FILE_RE = /[\w.-]+\.(?:py|sh|pl|rb|js|ps1|bat)/g

export class GuardedExecutor implements InspectionExecutor {
  readonly name: string
  private readonly inner: InspectionExecutor
  private readonly contextFor?: GuardedExecutorOptions['contextFor']
  private readonly audit?: GuardedExecutorOptions['audit']
  private readonly readScript?: GuardedExecutorOptions['readScript']

  constructor(inner: InspectionExecutor, options: GuardedExecutorOptions = {}) {
    this.inner = inner
    // 执行器名透传内层：守卫是透明中间层，运行记录里的 executorName 仍指
    // 实际采集者（桩/真实），守卫在场与否由审计日志证明，不靠改名。
    this.name = inner.name
    this.contextFor = options.contextFor
    this.audit = options.audit
    this.readScript = options.readScript
  }

  /** 超时覆盖透传内层（守卫是透明中间层，不改采集时限口径）。 */
  collectTimeoutsFor(ctx: CollectContext): CollectTimeoutOverrides | undefined {
    return this.inner.collectTimeoutsFor?.(ctx)
  }

  private buildContext(ctx: CollectContext): GuardContext {
    const extra = this.contextFor?.(ctx) ?? {}
    return {
      ...extra,
      runId: ctx.runId,
      sandboxDir: extra.sandboxDir ?? sandboxDirForRun(ctx.runId),
      itemId: ctx.item.id,
      host: ctx.item.hosts[0]
    }
  }

  /** 本项要过守卫的请求清单：预告优先；无预告按 scriptRef 提取脚本名；再无则条目声明本身。 */
  private requestsFor(ctx: CollectContext): GuardRequest[] {
    const planned = this.inner.planCommands?.(ctx)
    if (planned !== undefined) return planned
    const scriptFiles = ctx.item.scriptRef.match(SCRIPT_FILE_RE) ?? []
    if (scriptFiles.length > 0)
      return [...new Set(scriptFiles)].map(name => ({ kind: 'script' as const, scriptRef: name }))
    return []
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const guardCtx = this.buildContext(ctx)
    const requests = this.requestsFor(ctx)
    // 条目无可执行命令面（scriptRef 为执行端说明、无脚本文件、执行器未预告
    // 命令）：没有命令可审，审计按命令记账故不产生记录，直接交内层采集。
    if (requests.length === 0) return this.inner.collect(ctx)
    for (const request of requests) {
      const decision = evaluateGuard(request, guardCtx)
      this.audit?.(buildAuditRecord(request, decision, guardCtx))
      if (decision.decision === 'block')
        return {
          kind: 'guard-blocked',
          reason: `守卫拦截（${decision.reasonCode}）：${decision.detail}`
        }
      if (decision.decision === 'needs-human')
        return {
          kind: 'authorization-required',
          reason: `守卫转待授权（${decision.reasonCode}）：${decision.detail}`
        }
      // 脚本引用已过登记/哈希校验：注入了正文来源时再全文逐行过检，
      // 登记只证明正文没被换过，不证明正文只读。
      if (request.kind === 'script' && this.readScript) {
        const content = this.readScript(request.scriptRef)
        if (content !== null) {
          const scanRequest: GuardRequest = {
            kind: 'package-script-content',
            scriptRef: request.scriptRef,
            content
          }
          const scan = evaluateGuard(scanRequest, guardCtx)
          this.audit?.(buildAuditRecord(scanRequest, scan, guardCtx))
          if (scan.decision === 'block')
            return {
              kind: 'guard-blocked',
              reason: `守卫拦截（${scan.reasonCode}）：${scan.detail}`
            }
          if (scan.decision === 'needs-human')
            return {
              kind: 'authorization-required',
              reason: `守卫转待授权（${scan.reasonCode}）：${scan.detail}`
            }
        }
      }
    }
    return this.inner.collect(ctx)
  }
}
