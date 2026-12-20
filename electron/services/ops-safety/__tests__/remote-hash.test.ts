import { describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  buildRemoteHashProbes,
  parseCksumOutput,
  parseHexDigest,
  posixCksum,
} from '../remote-hash'

describe('远端摘要降级', () => {
  it('探测顺序是 SHA-256 工具优先，最后才是 md5sum 和 cksum', () => {
    const probes = buildRemoteHashProbes('/opt/app/pkg.tar.gz')
    expect(probes.map(item => item.tool)).toEqual([
      'sha256sum', 'shasum', 'python3', 'python', 'openssl', 'perl', 'md5sum', 'cksum',
    ])
    expect(probes[0].command).toContain("'/opt/app/pkg.tar.gz'")
    expect(probes.every(item => item.tool === 'cksum' || item.tool === 'md5sum' || item.algorithm === 'sha256')).toBe(true)
    expect(probes.find(item => item.tool === 'md5sum')?.algorithm).toBe('md5')
  })

  it('能从常见命令输出里取出摘要', () => {
    expect(parseHexDigest('abc123\n', 64)).toBeNull()
    expect(parseHexDigest(`${'a'.repeat(64)}  /opt/a\n`, 64)).toBe('a'.repeat(64))
    expect(parseHexDigest(`SHA256(/opt/a)= ${'b'.repeat(64)}\n`, 64)).toBe('b'.repeat(64))
    expect(parseHexDigest(`${'c'.repeat(32)}  /opt/a\n`, 32)).toBe('c'.repeat(32))
    expect(parseCksumOutput('12345 9 /opt/a\n')).toEqual({ crc: '12345', size: 9 })
  })

  it('POSIX cksum 与本机 cksum 一致', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cksum-'))
    const file = path.join(dir, 'pkg.bin')
    const buf = Buffer.from('sailfish-package-bytes')
    fs.writeFileSync(file, buf)
    try {
      const local = posixCksum(buf)
      let system = ''
      try {
        system = execFileSync('cksum', [file], { encoding: 'utf8' })
      } catch {
        return
      }
      const parsed = parseCksumOutput(system)
      expect(parsed?.crc).toBe(String(local.crc))
      expect(parsed?.size).toBe(local.size)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
