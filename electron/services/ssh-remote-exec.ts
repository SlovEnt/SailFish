/**
 * 受控的非交互 SSH 命令执行（巡检等后台采集用）。
 *
 * 与终端里的 executeInTerminal 分开：走独立 exec 通道，不往主 shell 写、
 * 不分配交互终端。调用方给超时；stdout / stderr / 退出码分开交回。
 * 输出末尾出现 sudo、密码、yes/no 这类确认提示时立刻收口为 interactive，
 * 关掉通道返回，不等用户在这条无终端的通道里输入。
 *
 * 主机没连上、会话已断开时不抛错，返回 not-connected，让上层转待授权。
 */
import { ChunkTextDecoder } from '../utils/encoding'

export type SshControlledExecStatus =
  | 'ok'
  | 'timeout'
  | 'not-connected'
  | 'auth-blocked'
  | 'interactive'
  | 'error'

export interface SshControlledExecResult {
  status: SshControlledExecStatus
  stdout: string
  stderr: string
  exitCode: number | null
  durationMs: number
  /** interactive 时，命中的提示片段（给待授权说明看）。 */
  prompt?: string
  error?: string
}

export interface ControlledExecStream {
  on(event: 'data', listener: (data: Buffer) => void): this
  on(event: 'exit', listener: (code: number | null, signal?: string) => void): this
  on(event: 'close', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  stderr: { on(event: 'data', listener: (data: Buffer) => void): void }
  write(data: string): boolean
  end(data?: string): void
  close(): void
  destroy?: () => void
}

export interface ControlledExecClient {
  exec(
    command: string,
    callback: (err: Error | undefined, stream: ControlledExecStream) => void
  ): void
}

export interface ControlledExecOptions {
  timeoutMs?: number
  /** 提供时写入命令的标准输入并关闭（包内脚本经 python3 - / bash -s 下发）。 */
  stdin?: string
  encoding?: string
}

const PROMPT_PATTERNS: RegExp[] = [
  /\[sudo\]/i,
  /password\s*[：:]/i,
  /passphrase\s*[：:]/i,
  /密码\s*[：:]/,
  /口令\s*[：:]/,
  /\(yes\/no(?:\/\[fingerprint\])?\)/i,
  /\[y\/n\]/i,
  /\[Y\/n\]/,
  /are you sure you want to continue/i,
  /确认(?:继续|执行|覆盖)\s*[？?]/,
  /a terminal is required/i,
  /no tty present/i,
  /must be run from a terminal/i
]

/** 只看输出末尾几行，避免把日志正文里的 password 字样误认成交互提示。 */
export function detectInteractivePrompt(text: string): string | null {
  const lines = text
    .slice(-500)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  const tail = lines.slice(-3).join('\n')
  if (!tail) return null
  for (const pattern of PROMPT_PATTERNS) {
    const matched = pattern.exec(tail)
    if (matched) return matched[0]
  }
  return null
}

export function classifyExecFailure(message: string): 'auth-blocked' | 'not-connected' | 'error' {
  if (
    /authentication methods failed|authentication fail|auth(?:entication)? fail|permission denied \(publickey|所有配置的认证|认证失败|认证被拒|密钥被拒/i.test(
      message
    )
  )
    return 'auth-blocked'
  if (/instance not found|no session|会话不存在|未连接|ECONNREFUSED|connection refused|not connected/i.test(message))
    return 'not-connected'
  return 'error'
}

function notConnected(error: string, startedAt: number): SshControlledExecResult {
  return {
    status: 'not-connected',
    stdout: '',
    stderr: '',
    exitCode: null,
    durationMs: Date.now() - startedAt,
    error
  }
}

function closeStream(stream: ControlledExecStream): void {
  try {
    stream.close()
  } catch {
    /* 通道可能已经关了 */
  }
  try {
    stream.destroy?.()
  } catch {
    /* 同上 */
  }
}

/**
 * 在已建立的 SSH 客户端上跑一条命令。client 为空视为未连接。
 * 超时、交互提示、鉴权失败都在本函数内收口，不把 Promise 挂死。
 */
export function execControlled(
  client: ControlledExecClient | null | undefined,
  command: string,
  options: ControlledExecOptions = {}
): Promise<SshControlledExecResult> {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? 15_000
  if (!client) return Promise.resolve(notConnected('SSH 客户端不存在', startedAt))

  return new Promise(resolve => {
    let settled = false
    let exitCode: number | null = null
    let stdout = ''
    let stderr = ''
    const timerBox: { id?: ReturnType<typeof setTimeout> } = {}
    let streamRef: ControlledExecStream | undefined
    const stdoutText = new ChunkTextDecoder(options.encoding)
    const stderrText = new ChunkTextDecoder(options.encoding)

    const finish = (result: SshControlledExecResult) => {
      if (settled) return
      settled = true
      if (timerBox.id) clearTimeout(timerBox.id)
      resolve({ ...result, durationMs: Date.now() - startedAt })
    }

    const watchInteractive = () => {
      const prompt = detectInteractivePrompt(`${stdout}\n${stderr}`)
      if (!prompt) return false
      finish({
        status: 'interactive',
        stdout,
        stderr,
        exitCode,
        durationMs: 0,
        prompt,
        error: `命令停在交互提示：${prompt}`
      })
      return true
    }

    timerBox.id = setTimeout(() => {
      finish({
        status: 'timeout',
        stdout,
        stderr,
        exitCode,
        durationMs: 0,
        error: `命令在 ${timeoutMs} 毫秒内没有结束`
      })
      if (streamRef) closeStream(streamRef)
    }, timeoutMs)

    try {
      client.exec(command, (err, stream) => {
        if (err) {
          const message = err.message || String(err)
          const status = classifyExecFailure(message)
          finish({
            status,
            stdout,
            stderr,
            exitCode: null,
            durationMs: 0,
            error: message
          })
          return
        }
        streamRef = stream
        if (settled) {
          closeStream(stream)
          return
        }

        const arm = (which: 'stdout' | 'stderr', chunk: Buffer) => {
          const text = (which === 'stdout' ? stdoutText : stderrText).push(chunk)
          if (which === 'stdout') stdout += text
          else stderr += text
          if (watchInteractive()) closeStream(stream)
        }

        stream.on('data', (data: Buffer) => arm('stdout', data))
        stream.stderr.on('data', (data: Buffer) => arm('stderr', data))
        stream.on('exit', (code: number | null) => {
          exitCode = typeof code === 'number' ? code : null
        })
        stream.on('error', (streamErr: Error) => {
          const message = streamErr.message || String(streamErr)
          finish({
            status: classifyExecFailure(message),
            stdout: stdout + stdoutText.end(),
            stderr: stderr + stderrText.end(),
            exitCode,
            durationMs: 0,
            error: message
          })
          closeStream(stream)
        })
        stream.on('close', () => {
          stdout += stdoutText.end()
          stderr += stderrText.end()
          if (watchInteractive()) return
          finish({
            status: 'ok',
            stdout,
            stderr,
            exitCode,
            durationMs: 0
          })
        })

        if (options.stdin !== undefined) {
          try {
            stream.end(options.stdin)
          } catch (writeErr) {
            const message = writeErr instanceof Error ? writeErr.message : String(writeErr)
            finish({
              status: 'error',
              stdout,
              stderr,
              exitCode,
              durationMs: 0,
              error: message
            })
            closeStream(stream)
          }
        }
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      finish({
        status: classifyExecFailure(message),
        stdout,
        stderr,
        exitCode: null,
        durationMs: 0,
        error: message
      })
    }
  })
}
