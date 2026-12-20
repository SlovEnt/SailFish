/**
 * 受控非交互执行：用假的 SSH exec 通道覆盖成功、超时、交互提示、鉴权失败。
 * 不连真实主机。
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  classifyExecFailure,
  detectInteractivePrompt,
  execControlled,
  type ControlledExecStream
} from '../ssh-remote-exec'

class FakeStream extends EventEmitter {
  stderr = new EventEmitter()
  closed = false
  stdin = ''
  write(data: string): boolean {
    this.stdin += data
    return true
  }
  end(data?: string): void {
    if (data) this.stdin += data
    this.emit('close')
  }
  close(): void {
    this.closed = true
    this.emit('close')
  }
  destroy(): void {
    this.close()
  }
}

function clientPlaying(play: (stream: FakeStream) => void, fail?: Error) {
  return {
    exec(_command: string, callback: (err: Error | undefined, stream: ControlledExecStream) => void) {
      if (fail) {
        callback(fail, undefined as unknown as ControlledExecStream)
        return
      }
      const stream = new FakeStream()
      callback(undefined, stream)
      queueMicrotask(() => play(stream))
    }
  }
}

describe('detectInteractivePrompt / classifyExecFailure', () => {
  it('认出 sudo、密码和确认提示，忽略正文中间的 password 字样', () => {
    expect(detectInteractivePrompt('load=0.1\n[sudo] password for root:')).toContain('sudo')
    expect(detectInteractivePrompt('请输入密码：')).toContain('密码')
    expect(detectInteractivePrompt("Are you sure you want to continue connecting (yes/no)?")).toBeTruthy()
    const noisy = `${'password = hunter2\n'.repeat(20)}ok=1`
    expect(detectInteractivePrompt(noisy)).toBeNull()
  })

  it('鉴权失败和未连接分开', () => {
    expect(classifyExecFailure('All configured authentication methods failed')).toBe('auth-blocked')
    expect(classifyExecFailure('SSH instance not found')).toBe('not-connected')
    expect(classifyExecFailure('channel closed')).toBe('error')
  })
})

describe('execControlled', () => {
  it('成功：stdout、stderr、退出码分开', async () => {
    const result = await execControlled(
      clientPlaying(stream => {
        stream.emit('data', Buffer.from('load=0.10\n'))
        stream.stderr.emit('data', Buffer.from('warn\n'))
        stream.emit('exit', 0)
        stream.emit('close')
      }),
      'cat /proc/loadavg',
      { timeoutMs: 1000 }
    )
    expect(result.status).toBe('ok')
    expect(result.stdout).toContain('load=0.10')
    expect(result.stderr).toContain('warn')
    expect(result.exitCode).toBe(0)
  })

  it('超时收口，不等通道自己结束', async () => {
    const result = await execControlled(clientPlaying(() => {}), 'sleep 100', { timeoutMs: 30 })
    expect(result.status).toBe('timeout')
    expect(result.error).toContain('没有结束')
  })

  it('交互提示立刻返回 interactive，并关掉通道', async () => {
    let stream: FakeStream | undefined
    const result = await execControlled(
      clientPlaying(current => {
        stream = current
        current.emit('data', Buffer.from('[sudo] password for root:'))
      }),
      'sudo id',
      { timeoutMs: 1000 }
    )
    expect(result.status).toBe('interactive')
    expect(result.prompt).toContain('sudo')
    expect(stream?.closed).toBe(true)
  })

  it('鉴权错误与没有客户端分别落 auth-blocked / not-connected', async () => {
    const auth = await execControlled(
      clientPlaying(() => {}, new Error('All configured authentication methods failed')),
      'id',
      { timeoutMs: 200 }
    )
    expect(auth.status).toBe('auth-blocked')
    const missing = await execControlled(null, 'id')
    expect(missing.status).toBe('not-connected')
  })

  it('标准输入在脚本下发时写进通道', async () => {
    let seen = ''
    const result = await execControlled(
      {
        exec(_command, callback) {
          const stream = new FakeStream()
          callback(undefined, stream)
          seen = stream.stdin
        }
      },
      'python3 -',
      { timeoutMs: 1000, stdin: 'print(1)\n' }
    )
    expect(seen).toContain('print(1)')
    expect(result.status).toBe('ok')
  })
})
