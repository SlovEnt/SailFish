/**
 * 远端校验降级：sha256sum 不在时，用目标 Linux 上常见的替代命令在远端算摘要，
 * 避免把安装包再读回本地。
 */

export type RemoteHashAlgorithm = 'sha256' | 'md5' | 'cksum'

export type RemoteHashTool =
  | 'sha256sum'
  | 'shasum'
  | 'python3'
  | 'python'
  | 'openssl'
  | 'perl'
  | 'md5sum'
  | 'cksum'

export interface RemoteHashProbe {
  tool: RemoteHashTool
  algorithm: RemoteHashAlgorithm
  command: string
}

const PY_SHA256 = [
  'import hashlib,sys',
  'h=hashlib.sha256()',
  'f=open(sys.argv[1],"rb")',
  'd=f.read(1048576)',
  'while d:',
  ' h.update(d); d=f.read(1048576)',
  'print(h.hexdigest())',
].join('\n')

const PERL_SHA256 = 'use Digest::SHA qw(sha256_hex); open my $f, "<:raw", $ARGV[0] or die $!; local $/; print sha256_hex(<$f>), "\\n"'

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 按优先顺序给出远端探测命令。前面的能算出 SHA-256 就不再降级。 */
export function buildRemoteHashProbes(remotePath: string): RemoteHashProbe[] {
  const q = shellQuote(remotePath)
  const py = shellQuote(PY_SHA256)
  const perl = shellQuote(PERL_SHA256)
  return [
    { tool: 'sha256sum', algorithm: 'sha256', command: `sha256sum -- ${q}` },
    { tool: 'shasum', algorithm: 'sha256', command: `shasum -a 256 -- ${q}` },
    { tool: 'python3', algorithm: 'sha256', command: `python3 -c ${py} ${q}` },
    { tool: 'python', algorithm: 'sha256', command: `python -c ${py} ${q}` },
    { tool: 'openssl', algorithm: 'sha256', command: `openssl dgst -sha256 ${q}` },
    { tool: 'perl', algorithm: 'sha256', command: `perl -e ${perl} ${q}` },
    { tool: 'md5sum', algorithm: 'md5', command: `md5sum -- ${q}` },
    { tool: 'cksum', algorithm: 'cksum', command: `cksum ${q}` },
  ]
}

export function parseHexDigest(stdout: string, length: 64 | 32): string | null {
  const match = stdout.trim().match(new RegExp(`\\b([0-9a-fA-F]{${length}})\\b`))
  return match ? match[1].toLowerCase() : null
}

export function parseCksumOutput(stdout: string): { crc: string; size: number } | null {
  const match = stdout.trim().match(/^(\d+)\s+(\d+)\b/)
  if (!match) return null
  const size = Number(match[2])
  if (!Number.isFinite(size)) return null
  return { crc: match[1], size }
}

/**
 * POSIX cksum（coreutils 同款 CRC，多项式 0x04C11DB7）。
 * 用于和远端 `cksum` 的输出比对，不必把文件读回来。
 */
export function createPosixCksum(): {
  update(buf: Buffer): void
  digest(): { crc: number; size: number }
} {
  let crc = 0
  let size = 0
  const fold = (byte: number) => {
    crc = (crc << 8) ^ POSIX_CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]
    crc >>>= 0
  }
  return {
    update(buf: Buffer) {
      for (let i = 0; i < buf.length; i++) {
        fold(buf[i])
        size++
      }
    },
    digest() {
      let n = size
      while (n > 0) {
        fold(n & 0xff)
        n = Math.floor(n / 256)
      }
      return { crc: (~crc) >>> 0, size }
    },
  }
}

export function posixCksum(buf: Buffer): { crc: number; size: number } {
  const hasher = createPosixCksum()
  hasher.update(buf)
  return hasher.digest()
}

const POSIX_CRC_TABLE = buildPosixCrcTable()

function buildPosixCrcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i << 24
    for (let k = 0; k < 8; k++) {
      c = (c & 0x80000000) !== 0 ? ((c << 1) ^ 0x04c11db7) >>> 0 : (c << 1) >>> 0
    }
    table[i] = c >>> 0
  }
  return table
}
