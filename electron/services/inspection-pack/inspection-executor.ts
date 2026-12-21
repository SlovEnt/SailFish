/**
 * 巡检执行器抽象（引擎与真实采集之间的唯一接缝）。
 *
 * 引擎只认 InspectionExecutor 接口：给一条巡检项，返回采集结果三态之一——
 * 拿到数据 / 需授权（包外项或需人决定的动作）/ 等待人工响应（底层工具弹出
 * 确认类等待）。引擎据此走状态机（待授权立即跳过、等人超时降级等，设计 5.3）。
 *
 * StubExecutor 是桩：做市商包 scripts 本体（collect_ksmm.py /
 * verdict-table.yaml 等）尚待小旗收编（见包内 scripts/脚本清单.md），真实采集未就位，
 * 本桩按可编程行为表立即返回合成数据，供引擎与进度视图联调。替换点：服务层构造
 * 引擎时把 StubExecutor 换成真实实现即可，引擎与 UI 不动。
 *
 * 真实实现是 SshInspectionExecutor（ssh-inspection-executor.ts）：按条目
 * hosts 与 scriptRef，经 SshService.execOnHost / execRemote 做非交互采集，
 * 把逐台输出整形成 CollectResult.data。命令准入由 GuardedExecutor 在
 * collect 之前完成，本接口不自己过滤命令。
 *
 * 本地采集器形态（路线 B，inspection-collector-executor.ts）：条目以
 * collector 字段绑定包内登记的整轮流水线，由 CollectorExecutor 在本机
 * 整轮跑一次、产物按条目回填；CollectorAwareExecutor 按条目形态在
 * 采集器与逐项执行器之间分发，服务层装配在 GuardedExecutor 之内。
 */
import type { InspectionItem } from './inspection-items'
import type { GuardRequest } from './inspection-guard'

export interface CollectContext {
  runId: string
  item: InspectionItem
  /**
   * 本轮（定点补巡时为本次补巡批次）的条目清单：整轮型执行器（本地
   * 采集器）据此算出与本项绑定同一采集器的条目全集，整轮只跑一次；
   * 逐项型执行器忽略。引擎缺省提供，执行器单独被调用时可缺省。
   */
  runItems?: InspectionItem[]
}

/** 单项采集超时覆盖（整轮型执行器用）：未给的项沿用引擎默认口径。 */
export interface CollectTimeoutOverrides {
  softTimeoutMs?: number
  hardTimeoutMs?: number
}

/** 采集到的数据：逐台（键=IP，执行端判定条目用空对象）→ 字段名 → 字段值。 */
export type CollectedPayload = Record<string, Record<string, string>>

export type CollectResult =
  | {
      kind: 'data'
      payload: CollectedPayload
      /** 执行器侧的初步判定（单机自包含项用；勾连项的判定由引擎拼合，不看这里）。 */
      verdict?: 'pass' | 'abnormal'
      /** 人可读摘要（进报告/进度视图的证据摘录）。 */
      summary?: string
      detail?: string
    }
  | {
      /** 撞上包外项或需人决定的动作：引擎立即标「未巡·待授权」并继续（设计 5.3）。 */
      kind: 'authorization-required'
      reason: string
    }
  | {
      /**
       * 被命令守卫硬拦截（写操作/哈希不符/未登记脚本等）：引擎标
       * 「未巡·守卫拦截」（reason='guard-blocked'）并继续，不弹确认不等用户
       * （设计 5.2 第一层）。只有守卫包装器（GuardedExecutor）产出此态，
       * 真实执行器不直接返回。
       */
      kind: 'guard-blocked'
      reason: string
    }
  | {
      /**
       * 底层工具在等人工响应（如 SSH 首次指纹、sudo 密码提示）：
       * response 在人工完成/拒绝时 settle（true=已处理可继续采集，false=拒绝）；
       * 引擎以 humanWaitTimeoutMs（默认 120 秒）赛跑，超时按拒绝降级（设计 5.3）。
       */
      kind: 'awaiting-human'
      reason: string
      response: Promise<boolean>
    }

export interface InspectionExecutor {
  /** 执行器名（进运行记录，便于报告棒区分桩/真实）。 */
  readonly name: string
  collect(ctx: CollectContext): Promise<CollectResult>
  /**
   * 本项采集将要执行的命令/脚本清单（守卫接线口，GuardedExecutor 用）：
   * 返回 undefined = 本执行器不预告命令面（如纯桩），守卫包装器改按条目
   * scriptRef 走脚本准入通道判定；返回数组（含空数组）则逐条过守卫，
   * 任一 block/needs-human 即不调 collect。
   */
  planCommands?(ctx: CollectContext): GuardRequest[] | undefined
  /**
   * 本项采集的软/硬超时覆盖：整轮型执行器（本地采集器整轮预算以分钟
   * 计）按自身预算申报，引擎据此赛跑与记软超时，不套单项默认口径；
   * 返回 undefined = 用引擎默认（软 20 秒 / 硬 90 秒）。
   */
  collectTimeoutsFor?(ctx: CollectContext): CollectTimeoutOverrides | undefined
}

/** 桩行为：按条目 id 编程，联调与单测共用。 */
export interface StubBehavior {
  /** 模拟采集耗时（毫秒）。 */
  delayMs?: number
  /** 返回的数据载荷（缺省按条目 hosts 合成 { stub: 'ok'}）。 */
  payload?: CollectedPayload
  verdict?: 'pass' | 'abnormal'
  summary?: string
  /** 模拟撞上包外项/需授权动作。 */
  authorizationRequired?: string
  /** 模拟等待人工：respondAfterMs 内以 approved settle；null = 永不响应（验超时降级）。 */
  awaitingHuman?: { respondAfterMs: number | null; approved?: boolean }
  /** 模拟执行器抛错（脚本失败类）。 */
  throwError?: string
  /**
   * 本项预告的待执行命令（守卫联调用）：经 GuardedExecutor 时逐条过守卫，
   * 演示 admit/block/needs-human 三类决定；不经守卫包装时无作用。
   */
  commands?: string[]
  /** 本项预告的沙箱脚本全文（守卫联调用）：{位置, 内容}，过检后才采集。 */
  scriptContent?: { location: string; content: string }
}

export interface StubExecutorOptions {
  behaviors?: Record<string, StubBehavior>
  /** 无专属行为条目的统一延迟（毫秒），缺省 0。 */
  defaultDelayMs?: number
}

/**
 * 合成采集结果，不连任何主机、不跑任何命令。
 * 存在的唯一理由是包内脚本本体待收编期间让引擎/视图先联调；
 * 真实执行器就位后本类只留给单测与演示，不进生产路径。
 */
export class StubExecutor implements InspectionExecutor {
  readonly name = 'stub'
  private readonly behaviors: Record<string, StubBehavior>
  private readonly defaultDelayMs: number

  constructor(options: StubExecutorOptions = {}) {
    this.behaviors = options.behaviors ?? {}
    this.defaultDelayMs = options.defaultDelayMs ?? 0
  }

  planCommands(ctx: CollectContext): GuardRequest[] | undefined {
    const behavior = this.behaviors[ctx.item.id] ?? {}
    if (!behavior.commands && !behavior.scriptContent) return undefined
    const requests: GuardRequest[] = []
    for (const command of behavior.commands ?? [])
      requests.push({ kind: 'command', command })
    if (behavior.scriptContent)
      requests.push({
        kind: 'script-content',
        location: behavior.scriptContent.location,
        content: behavior.scriptContent.content
      })
    return requests
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const behavior = this.behaviors[ctx.item.id] ?? {}
    const delay = behavior.delayMs ?? this.defaultDelayMs
    if (behavior.awaitingHuman) {
      const { respondAfterMs, approved } = behavior.awaitingHuman
      return {
        kind: 'awaiting-human',
        reason: `桩模拟：等待人工响应（${ctx.item.id}）`,
        response:
          respondAfterMs === null
            ? new Promise<boolean>(() => {})
            : new Promise<boolean>(resolve =>
                setTimeout(() => resolve(approved ?? true), respondAfterMs)
              )
      }
    }
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    if (behavior.throwError) throw new Error(behavior.throwError)
    if (behavior.authorizationRequired)
      return { kind: 'authorization-required', reason: behavior.authorizationRequired }
    const payload: CollectedPayload =
      behavior.payload ?? Object.fromEntries(ctx.item.hosts.map(ip => [ip, { stub: 'ok' }]))
    return {
      kind: 'data',
      payload,
      verdict: behavior.verdict ?? 'pass',
      summary: behavior.summary ?? `桩采集完成（${ctx.item.id}，未连真实主机）`
    }
  }
}
