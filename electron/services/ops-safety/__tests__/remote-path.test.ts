import { describe, expect, it } from 'vitest'
import { assessRemoteWritePath, remoteWritePolicyFor } from '../remote-path'

describe('远端写入路径', () => {
  it('没锁主机时拒绝系统位置，仍允许 /opt 和 /etc 下的普通配置', () => {
    const policy = remoteWritePolicyFor({ hostLocked: false })
    expect(assessRemoteWritePath('/opt/app/pkg.tar', policy).ok).toBe(true)
    expect(assessRemoteWritePath('/etc/nginx/nginx.conf', policy).ok).toBe(true)
    expect(assessRemoteWritePath('/usr/local/bin/app', policy).ok).toBe(true)
    expect(assessRemoteWritePath('/bin/sh', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/usr/bin/python', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/proc/1/mem', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/dev/sda', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/boot/vmlinuz', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/etc/passwd', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/etc/sudoers', policy).ok).toBe(false)
    expect(assessRemoteWritePath('relative/pkg.tar', policy).ok).toBe(false)
    expect(assessRemoteWritePath('/opt/../bin/sh', policy).ok).toBe(false)
  })

  it('锁了主机后只允许部署目录，显式远端白名单可以放行 /etc 下的指定目录', () => {
    const locked = remoteWritePolicyFor({ hostLocked: true })
    expect(assessRemoteWritePath('/opt/app/pkg.tar', locked).ok).toBe(true)
    expect(assessRemoteWritePath('/tmp/pkg.tar', locked).ok).toBe(true)
    expect(assessRemoteWritePath('/etc/nginx/nginx.conf', locked).ok).toBe(false)

    const named = remoteWritePolicyFor({
      hostLocked: true,
      remoteDirectories: ['/etc/nginx'],
    })
    expect(assessRemoteWritePath('/etc/nginx/nginx.conf', named).ok).toBe(true)
    expect(assessRemoteWritePath('/etc/shadow', named).ok).toBe(false)
    expect(assessRemoteWritePath('/opt/app/pkg.tar', named).ok).toBe(false)
  })

  it('额外自由区在白名单模式下也能放行', () => {
    const policy = remoteWritePolicyFor({
      hostLocked: true,
      extraFreeDirs: ['/var/lib/myapp'],
    })
    expect(assessRemoteWritePath('/var/lib/myapp/app.conf', policy).ok).toBe(true)
    expect(assessRemoteWritePath('/proc/self', policy).ok).toBe(false)
  })
})
