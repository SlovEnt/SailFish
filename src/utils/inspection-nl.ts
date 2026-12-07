/**
 * 自然语言建巡检模板（纯函数，可单测）
 *
 * 用户用一句话描述想查什么，模型一次性把它翻译成模板草稿的 JSON；
 * 这里负责两件事：拼提示词（buildInspectionNlMessages）、把模型返回的
 * 文本清洗成 InspectionCheck[]（parseInspectionDraft）。
 *
 * 安全边界：解析结果只是草稿数据，不落库、不执行任何命令——面板把
 * 草稿放进现有编辑界面，用户逐项核对、点保存后才进 store。
 */
import type { InspectionCheck } from '@shared/types'

export interface InspectionDraft {
  name: string
  checks: InspectionCheck[]
  /** 解析时被丢弃的不合规检查项数（字段缺失 / 类型不对 / 命令为空等） */
  droppedCount: number
}

export interface InspectionNlMessage {
  role: 'system' | 'user'
  content: string
}

const SYSTEM_PROMPT = `你是一个 Linux 运维助手，负责把用户的巡检需求翻译成结构化的检查项。

目标主机是 Linux 服务器。硬性要求：
1. 只输出一个 JSON 对象，不要输出任何解释文字、注释或 Markdown 代码围栏。
2. 每条命令必须是单行 POSIX shell 命令，能在 sh 下直接执行。
3. 命令只能是只读检查：df、ps、grep、cat、tail、systemctl status、timedatectl、date、uptime、free、ss 等查询类命令。严禁生成写文件、删除、重启、停止服务、修改配置类命令；如果用户描述里包含这类意图，只生成查询其当前状态的命令。
4. 判定规则优先用 expect：让命令输出明确的结果，再用 contains / notContains 匹配关键字；百分比阈值类需求（如磁盘不超过 85%），让命令用 awk 计算后只输出 OK 或 OVER，再用 contains 匹配 "OK"。没有明确判定需求时可以省略 expect。
5. 检查项数量与用户描述一一对应，不要自行增加无关检查。

JSON 结构（字段名严格照此）：
{
  "name": "模板名称（简短，如：盘前巡检）",
  "checks": [
    {
      "name": "检查项名称（简短）",
      "command": "单行 shell 命令",
      "expect": { "contains": "输出必须包含的关键字（可省略）", "notContains": "输出不能包含的关键字（可省略）", "nonEmpty": true }
    }
  ]
}

示例：用户说“磁盘别超过85%”，对应检查项为：
{"name":"磁盘用量","command":"df -P / | awk 'NR==2 {u=$5; gsub(/%/,\\"\\",u); print (u+0<=85) ? \\"OK\\" : \\"OVER \\" u \\"%\\"}'","expect":{"contains":"OK"}}`

/** 拼给一次性 AI 调用的消息（system 约束 + user 原话） */
export function buildInspectionNlMessages(description: string): InspectionNlMessage[] {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `请把下面的巡检需求翻译成模板 JSON：\n${description.trim()}` },
  ]
}

/**
 * 从模型返回文本里依次提取完整的 JSON 对象候选。
 * 容忍代码围栏和前后的解释文字；括号配平扫描时跳过字符串内部，
 * 避免命令里的 { } 把配平算错。解释文字里混着的 { } 也会成为候选，
 * 由调用方逐个试解析，第一个能解出结构的胜出。
 */
export function extractJsonObjectCandidates(text: string): string[] {
  const source = String(text || '')
  const candidates: string[] = []
  for (let start = source.indexOf('{'); start >= 0; start = source.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let i = start; i < source.length; i++) {
      const ch = source[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    // 从这个 { 起到文末都没配平：后面的 { 只会更短，不再有完整候选
    if (end < 0) break
    candidates.push(source.slice(start, end + 1))
  }
  return candidates
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 清洗单条检查项；不合规返回 null（由调用方计数丢弃） */
function cleanCheck(raw: unknown, createId: () => string): InspectionCheck | null {
  const item = asRecord(raw)
  if (!item) return null

  const command = item.command
  if (typeof command !== 'string') return null
  const trimmedCommand = command.trim()
  // 命令为空、或不是单行（提示词要求单行 POSIX），丢弃
  if (!trimmedCommand || /[\r\n]/.test(trimmedCommand)) return null

  let name = ''
  if (item.name !== undefined) {
    if (typeof item.name !== 'string') return null
    name = item.name.trim()
  }

  // 判定规则：优先嵌套 expect{contains,notContains,nonEmpty}，
  // 兼容模型直接平铺 expectContains / expectNotContains / expectNonEmpty
  let contains: unknown
  let notContains: unknown
  let nonEmpty: unknown
  if (item.expect !== undefined) {
    const expect = asRecord(item.expect)
    if (!expect) return null
    contains = expect.contains
    notContains = expect.notContains
    nonEmpty = expect.nonEmpty
  }
  if (item.expectContains !== undefined) contains = item.expectContains
  if (item.expectNotContains !== undefined) notContains = item.expectNotContains
  if (item.expectNonEmpty !== undefined) nonEmpty = item.expectNonEmpty

  const check: InspectionCheck = {
    id: createId(),
    name,
    command: trimmedCommand,
    expectContains: '',
    expectNotContains: '',
    expectNonEmpty: false,
  }
  if (typeof contains === 'string') check.expectContains = contains
  if (typeof notContains === 'string') check.expectNotContains = notContains
  if (typeof nonEmpty === 'boolean') check.expectNonEmpty = nonEmpty
  return check
}

/**
 * 把模型返回文本解析成模板草稿。
 * 完全无法解析、或清洗后一条有效检查都不剩时抛错（面板提示用户，
 * 不落库、不假装成功）；部分不合规的项丢弃并计数。
 */
export function parseInspectionDraft(raw: string, createId: () => string): InspectionDraft {
  const candidates = extractJsonObjectCandidates(raw)
  if (candidates.length === 0) {
    throw new Error('模型返回里找不到完整的 JSON 对象')
  }
  let root: Record<string, unknown> | null = null
  let rawChecks: unknown[] = []
  for (const candidate of candidates) {
    try {
      const parsed = asRecord(JSON.parse(candidate))
      if (parsed && Array.isArray(parsed.checks)) {
        root = parsed
        rawChecks = parsed.checks
        break
      }
    } catch {
      // 不是合法 JSON，试下一个候选
    }
  }
  if (!root) {
    throw new Error('模型返回的 JSON 无法解析或结构不对（缺少 checks 数组）')
  }
  const name = typeof root.name === 'string' ? root.name.trim() : ''
  const checks: InspectionCheck[] = []
  let droppedCount = 0
  for (const item of rawChecks) {
    const check = cleanCheck(item, createId)
    if (check) checks.push(check)
    else droppedCount += 1
  }
  if (checks.length === 0) {
    throw new Error('模型返回的检查项都不合规')
  }
  return { name, checks, droppedCount }
}
