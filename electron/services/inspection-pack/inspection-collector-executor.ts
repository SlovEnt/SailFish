/**
 * 本地采集器执行器（路线 B）：有些系统的采集是整轮在本机跑一次的
 * 流水线（如做市商 collect_ksmm.py：本机装配、并发采集、落盘结果，
 * 再由判定器出结论），不是逐台下发的脚本/命令。本模块给引擎补上
 * 这一执行形态，守卫不放松：
 *
 * - 条目在 items.yaml 以 collector 字段引用 package.yaml collectors
 *   登记的采集器；采集器定义（入口/配套脚本 + 整轮命令串全集）由
 *   服务层按当前包解析后注入（resolveCollector）。
 * - planCommands 整批预告：入口脚本 + 配套脚本各一条 script 请求
 *   （登记/哈希校验，GuardedExecutor 装配了正文来源时再全文逐行
 *   过检），加上命令串全集逐条 command 请求——任一条 block，整批
 *   条目都不下发、不启动采集器；任一条 needs-human，整批转待授权。
 *   每次 collect 的预告都含全集：同轮每个采集器条目重复过检、重复
 *   落审计，换来的是任一条目被拦时整批口径一致，不出现「先跑的
 *   条目已放行、后拦的命令已下发」。
 * - collect 整轮只真正跑一次：同轮首个采集器条目触发 runner，
 *   其余条目共享同一份产物（按 runId 备忘）；产物按条目 id 回填
 *   payload/verdict/summary。采集器没产出某条目的结果 → 该条抛错
 *   记未巡·执行失败，不冒充通过；采集器进程失败 → 本批条目同因
 *   记执行失败。条目引用了未登记的采集器 → 转待授权（补登记后
 *   可定点补巡）。
 * - 整轮预算：采集器条目经 collectTimeoutsFor 向引擎申报整轮预算
 *   （缺省 10 分钟），软/硬超时都按此预算，不套单项 20 秒/90 秒
 *   口径——流水线整轮验收线本来就是分钟级（任务单 ≤8 分钟）。
 *
 * 生产 runner（LocalCollectorRunner）的调用契约（引擎侧约定，与
 * 既有流水线脚本对接时以适配为准，见 SPEC「本地采集器」一节）：
 * 以「<解释器> <包内 scripts/入口脚本> --run-id <运行号> --items
 * <条目 id 逗号分隔>」在包目录下启动，结果从标准输出逐行读 JSON：
 * 每行一个条目 {"itemId","hosts":{"<IP>":{"<字段>":"<值>"}},"verdict"?,
 * "summary"?}；非 JSON 行视为流水线日志忽略。退出码非 0 整轮失败。
 */
import { spawn } from 'node:child_process'
import type { GuardRequest } from './inspection-guard'
import type { InspectionItem } from './inspection-items'
import type {
  CollectContext,
  CollectResult,
  CollectTimeoutOverrides,
  CollectedPayload,
  InspectionExecutor
} from './inspection-executor'

/** 采集器整轮预算缺省值：10 分钟（任务单整轮 ≤8 分钟验收线 + 余量）。 */
export const COLLECTOR_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

/** 采集器在当前包内的解析结果（服务层按当前包注入，执行器不碰文件系统）。 */
export interface ResolvedCollector {
  /** 采集器名（collectors 登记键）。 */
  name: string
  /** 入口脚本名（登记/扫描的请求以此为准）。 */
  script: string
  /** 配套脚本名（判定器等）：与入口同批登记 +全文扫描，runner 只拉起入口。 */
  extraScripts: string[]
  /** 整轮下发到各主机的命令串全集（预告守卫逐条过检）。 */
  commands: string[]
  /** 入口脚本绝对路径（旗鱼本机）。 */
  scriptPath: string
  /** 包目录（采集器进程的工作目录）。 */
  packageDir: string
}

export interface CollectorRunRequest {
  collector: ResolvedCollector
  runId: string
  /** 本轮绑定该采集器的条目 id 全集（整轮只跑一次，按此集合要产出）。 */
  itemIds: string[]
}

/** 采集器对单个条目的产出（回填 CollectResult.data 的原料）。 */
export interface CollectorItemOutput {
  payload: CollectedPayload
  verdict?: 'pass' | 'abnormal'
  summary?: string
}

/** 本地采集器进程口：生产实现 LocalCollectorRunner；单测注入替身。 */
export interface CollectorRunner {
  runCollector(request: CollectorRunRequest): Promise<Map<string, CollectorItemOutput>>
}

function interpreterForScript(script: string): string {
  const ext = script.slice(script.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'py') return process.platform === 'win32' ? 'python' : 'python3'
  if (ext === 'js') return 'node'
  if (ext === 'pl') return 'perl'
  if (ext === 'sh') return 'bash'
  return 'sh'
}

/**
 * 解析采集器标准输出：逐行 JSON、每行一个条目；非 JSON 行（流水线
 * 进度日志）忽略，不合结构的行不入表——缺产出的条目由 collect 抛错
 * 显形，不在这里编造。
 */
export function parseCollectorStdout(stdout: string): Map<string, CollectorItemOutput> {
  const outputs = new Map<string, CollectorItemOutput>()
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let row: unknown
    try {
      row = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (typeof row !== 'object' || row === null) continue
    const rec = row as Record<string, unknown>
    if (typeof rec.itemId !== 'string' || !rec.itemId) continue
    const payload: CollectedPayload = {}
    if (typeof rec.hosts === 'object' && rec.hosts !== null) {
      for (const [ip, fields] of Object.entries(rec.hosts as Record<string, unknown>)) {
        if (typeof fields !== 'object' || fields === null) continue
        const flat: Record<string, string> = {}
        for (const [k, v] of Object.entries(fields as Record<string, unknown>))
          flat[k] = String(v)
        payload[ip] = flat
      }
    }
    const out: CollectorItemOutput = { payload }
    if (rec.verdict === 'pass' || rec.verdict === 'abnormal') out.verdict = rec.verdict
    if (typeof rec.summary === 'string' && rec.summary) out.summary = rec.summary
    outputs.set(rec.itemId, out)
  }
  return outputs
}

export interface LocalCollectorRunnerOptions {
  /** 整轮预算（毫秒）：超时终止进程并抛错。缺省 COLLECTOR_DEFAULT_TIMEOUT_MS。 */
  timeoutMs?: number
}

/** 生产 runner：本机子进程拉起包内入口脚本，按文件头契约读标准输出。 */
export class LocalCollectorRunner implements CollectorRunner {
  readonly timeoutMs: number

  constructor(options: LocalCollectorRunnerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? COLLECTOR_DEFAULT_TIMEOUT_MS
  }

  runCollector(request: CollectorRunRequest): Promise<Map<string, CollectorItemOutput>> {
    const { collector, runId, itemIds } = request
    const command = interpreterForScript(collector.script)
    const args = [collector.scriptPath, '--run-id', runId, '--items', itemIds.join(',')]
    const timeoutMs = this.timeoutMs
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd: collector.packageDir, windowsHide: true })
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(
          new Error(
            `采集器 ${collector.name} 整轮超时（${Math.round(timeoutMs / 1000)} 秒），已终止`
          )
        )
      }, timeoutMs)
      child.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString('utf8')
      })
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString('utf8')
      })
      child.on('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`采集器 ${collector.name} 启动失败：${err.message}`))
      })
      child.on('close', code => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code !== 0) {
          const tail = stderr.trim().slice(-500)
          reject(
            new Error(
              `采集器 ${collector.name} 退出码 ${code ?? '—'}${tail ? `：${tail}` : ''}`
            )
          )
          return
        }
        const outputs = parseCollectorStdout(stdout)
        if (outputs.size === 0) {
          reject(
            new Error(`采集器 ${collector.name} 未产出任何条目结果（标准输出无合法结果行）`)
          )
          return
        }
        resolve(outputs)
      })
    })
  }
}

export interface CollectorExecutorOptions {
  runner: CollectorRunner
  /** 按名解析当前包的采集器（服务层注入）；未登记/上下文未刷新返回 null。 */
  resolveCollector: (name: string) => ResolvedCollector | null
  /** 整轮预算（毫秒）：经 collectTimeoutsFor 申报给引擎。缺省 COLLECTOR_DEFAULT_TIMEOUT_MS。 */
  timeoutMs?: number
}

export class CollectorExecutor implements InspectionExecutor {
  readonly name = 'collector'
  private readonly runner: CollectorRunner
  private readonly resolveCollector: (name: string) => ResolvedCollector | null
  private readonly timeoutMs: number
  /**
   * 整轮备忘：runId → 本轮产物。同轮多个条目共享一次流水线运行；
   * 失败同样备忘（同轮同因，不重复拉起）。备忘随进程存活，量级与
   * 引擎 runs 表同阶（单机单用户串行轮次），不另设淘汰。
   */
  private readonly runs = new Map<string, Promise<Map<string, CollectorItemOutput>>>()

  constructor(options: CollectorExecutorOptions) {
    this.runner = options.runner
    this.resolveCollector = options.resolveCollector
    this.timeoutMs = options.timeoutMs ?? COLLECTOR_DEFAULT_TIMEOUT_MS
  }

  private defFor(item: InspectionItem): ResolvedCollector | null {
    if (!item.collector) return null
    return this.resolveCollector(item.collector)
  }

  /**
   * 整批预告：入口 + 配套脚本的登记/扫描请求 + 命令串全集逐条命令
   * 请求。采集器未登记时返回空清单——collect 转待授权显形，不让
   * 守卫拿着不完整的面放行。
   */
  planCommands(ctx: CollectContext): GuardRequest[] {
    const def = this.defFor(ctx.item)
    if (!def) return []
    const requests: GuardRequest[] = [{ kind: 'script', scriptRef: def.script }]
    for (const extra of def.extraScripts) requests.push({ kind: 'script', scriptRef: extra })
    for (const command of def.commands) requests.push({ kind: 'command', command })
    return requests
  }

  collectTimeoutsFor(ctx: CollectContext): CollectTimeoutOverrides | undefined {
    if (!ctx.item.collector) return undefined
    return { softTimeoutMs: this.timeoutMs, hardTimeoutMs: this.timeoutMs }
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const def = this.defFor(ctx.item)
    if (!def) {
      return {
        kind: 'authorization-required',
        reason:
          `条目 ${ctx.item.id} 引用的采集器「${ctx.item.collector ?? ''}」未在包内 ` +
          'package.yaml 的 collectors 登记（或登记未随本轮刷新），无法整批预告过检，转待授权。'
      }
    }
    let shared = this.runs.get(ctx.runId)
    if (!shared) {
      const peers = (ctx.runItems ?? [ctx.item]).filter(i => i.collector === def.name)
      const itemIds = [...new Set(peers.map(i => i.id))]
      shared = this.runner.runCollector({ collector: def, runId: ctx.runId, itemIds })
      this.runs.set(ctx.runId, shared)
      // 备忘的 promise 即使本轮无人再 await 也要有着落点，避免进程级
      // unhandled rejection 噪音；各条目 await 的仍是同一份结果。
      shared.catch(() => undefined)
    }
    const outputs = await shared
    const out = outputs.get(ctx.item.id)
    if (!out)
      throw new Error(
        `采集器 ${def.name} 本轮未产出条目 ${ctx.item.id} 的结果（输出缺失），按执行失败记账，不冒充通过`
      )
    return {
      kind: 'data',
      payload: out.payload,
      verdict: out.verdict,
      summary: out.summary ?? `本地采集器 ${def.name} 整轮回填（${ctx.item.id}）`
    }
  }
}

/**
 * 形态分发执行器：collector 条目走 CollectorExecutor，其余条目原样
 * 交给内层逐项执行器（SSH/桩）。planCommands 与 collectTimeoutsFor
 * 同口径分发——内层未预告（undefined）时守卫回落 scriptRef 通道的
 * 既有行为不变。
 */
export class CollectorAwareExecutor implements InspectionExecutor {
  readonly name: string
  private readonly base: InspectionExecutor
  private readonly collector: CollectorExecutor

  constructor(base: InspectionExecutor, collector: CollectorExecutor) {
    this.base = base
    this.collector = collector
    // 执行器名透传内层（与 GuardedExecutor 同惯例）：运行记录里的
    // executorName 仍指主体采集者，采集器条目由其摘要与审计证明。
    this.name = base.name
  }

  planCommands(ctx: CollectContext): GuardRequest[] | undefined {
    if (ctx.item.collector) return this.collector.planCommands(ctx)
    return this.base.planCommands?.(ctx)
  }

  collectTimeoutsFor(ctx: CollectContext): CollectTimeoutOverrides | undefined {
    if (ctx.item.collector) return this.collector.collectTimeoutsFor(ctx)
    return this.base.collectTimeoutsFor?.(ctx)
  }

  collect(ctx: CollectContext): Promise<CollectResult> {
    if (ctx.item.collector) return this.collector.collect(ctx)
    return this.base.collect(ctx)
  }
}
