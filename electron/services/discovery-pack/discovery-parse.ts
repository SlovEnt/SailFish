/**
 * 把摸排命令输出解析成单机事实。
 * 只填输出里能读到的字段；解析不到就留空，由缺采项说明。
 */
import type {
  BlockDevice,
  ConfigBaseline,
  ConnectionFact,
  DeclaredUpstream,
  DiscoveryGap,
  DiscoveryRisk,
  DiskUsage,
  HostFacts,
  ListenerFact,
  MiddlewareFact,
  MountPoint,
  ProbeOutcome,
  ProcessFact
} from './discovery-types'

interface DockerContainer {
  name: string
  image: string
  ports: string
  status: string
}

const OUTPUT_CAP = 24_000

const SKIP_FS = new Set([
  'proc',
  'sysfs',
  'devtmpfs',
  'devpts',
  'cgroup',
  'cgroup2',
  'tmpfs',
  'securityfs',
  'pstore',
  'bpf',
  'debugfs',
  'tracefs',
  'fusectl',
  'configfs',
  'mqueue',
  'hugetlbfs',
  'ramfs',
  'autofs',
  'binfmt_misc',
  'rpc_pipefs',
  'nfsd'
])

const PUBLIC_BIND = new Set(['*', '0.0.0.0', '::', '[::]'])

const PUBLIC_SERVICE_PORTS: Record<number, string> = {
  3306: 'MySQL',
  5432: 'PostgreSQL',
  6379: 'Redis',
  1521: 'Oracle',
  27017: 'MongoDB',
  9092: 'Kafka',
  9200: 'Elasticsearch',
  2181: 'ZooKeeper',
  11211: 'Memcached',
  5672: 'RabbitMQ'
}

const DISK_HIGH_PERCENT = 85
const MEMORY_LOW_AVAILABLE_PERCENT = 15

export function redactSecrets(text: string): string {
  return text
    .replace(/\b(requirepass|masterauth)\s+\S+/gi, '$1 <已隐去>')
    .replace(/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=<已隐去>')
    .replace(/--(password|passwd|secret|token)\s+\S+/gi, '--$1 <已隐去>')
}

export function capOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_CAP) return { text, truncated: false }
  return { text: text.slice(0, OUTPUT_CAP), truncated: true }
}

export function prepareProbeText(stdout: string, stderr: string): { stdout: string; stderr: string; truncated: boolean } {
  const out = capOutput(redactSecrets(stdout))
  const err = capOutput(redactSecrets(stderr))
  return { stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated }
}

function textOf(outcomes: ProbeOutcome[], id: string): string {
  const found = outcomes.find(item => item.probeId === id)
  if (!found || found.status === 'blocked' || found.status === 'skipped') return ''
  return redactSecrets(`${found.stdout}\n${found.stderr}`).trim()
}

function stdoutOf(outcomes: ProbeOutcome[], id: string): string {
  const found = outcomes.find(item => item.probeId === id)
  if (!found || found.status === 'blocked' || found.status === 'skipped') return ''
  return redactSecrets(found.stdout)
}

function firstMatch(text: string, pattern: RegExp): string | undefined {
  const matched = pattern.exec(text)
  return matched?.[1]?.trim() || undefined
}

function formatPercent(value: number): number {
  return Math.round(value * 10) / 10
}

export function parseIdentity(text: string): Pick<
  HostFacts,
  'hostname' | 'kernel' | 'arch' | 'osPretty' | 'osName' | 'osVersion'
> {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  let hostname: string | undefined
  let kernel: string | undefined
  let arch: string | undefined
  const fields = new Map<string, string>()
  for (const line of lines) {
    const kv = /^([A-Z][A-Z0-9_]+)=(.*)$/.exec(line)
    if (kv) {
      fields.set(kv[1], kv[2].replace(/^"|"$/g, ''))
      continue
    }
    const uname = /^Linux\s+(\S+)\s+(\S+)$/.exec(line)
    if (uname) {
      kernel = uname[1]
      arch = uname[2]
      continue
    }
    if (!hostname && !line.includes('=') && !line.startsWith('Linux ')) hostname = line
  }
  return {
    hostname,
    kernel,
    arch,
    osPretty: fields.get('PRETTY_NAME'),
    osName: fields.get('NAME'),
    osVersion: fields.get('VERSION') ?? fields.get('VERSION_ID')
  }
}

export function parseCpu(text: string): { model?: string; cores?: number } {
  const coresLine = text.split(/\r?\n/).map(line => line.trim()).find(line => /^\d+$/.test(line))
  const cores = coresLine ? Number(coresLine) : undefined
  const model = firstMatch(text, /model name\s*:\s*(.+)/i) ?? firstMatch(text, /^model\s*:\s*(.+)/im)
  return {
    model: model?.trim(),
    cores: cores !== undefined && Number.isFinite(cores) ? cores : undefined
  }
}

export function parseFreeBytes(text: string): { totalBytes?: number; availableBytes?: number } {
  for (const line of text.split(/\r?\n/)) {
    const matched = /^Mem:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/.exec(line.trim())
    if (!matched) continue
    return { totalBytes: Number(matched[1]), availableBytes: Number(matched[6]) }
  }
  return {}
}

export function parseMeminfo(text: string): { totalBytes?: number; availableBytes?: number } {
  const totalKb = firstMatch(text, /^MemTotal:\s+(\d+)\s+kB/m)
  const availKb = firstMatch(text, /^MemAvailable:\s+(\d+)\s+kB/m)
  return {
    totalBytes: totalKb ? Number(totalKb) * 1024 : undefined,
    availableBytes: availKb ? Number(availKb) * 1024 : undefined
  }
}

export function parseDf(text: string): DiskUsage[] {
  const disks: DiskUsage[] = []
  for (const line of text.split(/\r?\n/)) {
    const matched = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\S+)$/.exec(line.trim())
    if (!matched) continue
    if (matched[1] === 'Filesystem') continue
    disks.push({
      filesystem: matched[1],
      blocks1k: Number(matched[2]),
      used1k: Number(matched[3]),
      avail1k: Number(matched[4]),
      usePercent: Number(matched[5]),
      mount: matched[6]
    })
  }
  return disks
}

export function parseMounts(text: string): MountPoint[] {
  const mounts: MountPoint[] = []
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    const [source, target, fstype] = parts
    if (!source || !target || !fstype || source === 'rootfs') continue
    if (SKIP_FS.has(fstype)) continue
    mounts.push({ source, target, fstype })
  }
  return mounts
}

export function parseLsblk(text: string): BlockDevice[] {
  const devices: BlockDevice[] = []
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    if (parts[0] === 'NAME') continue
    devices.push({
      name: parts[0],
      size: parts[1],
      type: parts[2],
      rotational: parts[3]
    })
  }
  return devices
}

export function parseProcesses(text: string): ProcessFact[] {
  const processes: ProcessFact[] = []
  for (const line of text.split(/\r?\n/)) {
    const matched = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!matched) continue
    processes.push({
      pid: matched[1],
      user: matched[2],
      cpu: matched[3],
      mem: matched[4],
      rss: matched[5],
      args: matched[6].trim()
    })
  }
  return processes
}

function normalizeIp(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return mapped[1]
  if (ip === '::' || ip === '[::]' || ip === '0.0.0.0' || ip === '*') return '*'
  return ip
}

interface SocketRow {
  proto: string
  state: string
  localAddress: string
  localPort: number
  remoteAddress: string
  remotePort: number
  process?: string
}

const ADDR_RE = /(?:\[([0-9a-fA-F:.%]+)\]|(\d{1,3}(?:\.\d{1,3}){3})|\*):(\d+|\*)/g

export function parseSocketLines(text: string): SocketRow[] {
  const rows: SocketRow[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const protoMatch = /^(tcp|udp)\S*/i.exec(line)
    if (!protoMatch) continue
    const addresses: Array<{ address: string; port: number | null }> = []
    ADDR_RE.lastIndex = 0
    let found: RegExpExecArray | null
    while ((found = ADDR_RE.exec(line))) {
      const address = normalizeIp(found[1] || found[2] || '*')
      const portToken = found[3]
      addresses.push({ address, port: portToken === '*' ? null : Number(portToken) })
    }
    if (addresses.length < 2 || addresses[0].port === null) continue
    const stateMatch = /\b(LISTEN|ESTABLISHED|ESTAB|TIME-WAIT|TIME_WAIT|SYN-SENT|CLOSE-WAIT|UNCONN)\b/i.exec(line)
    const state = (stateMatch?.[1] ?? '').toUpperCase().replace('ESTABLISHED', 'ESTAB').replace('TIME_WAIT', 'TIME-WAIT')
    const processMatch = /users:\(\("([^"]+)"/.exec(line) ?? /\s(\d+)\/(\S+)\s*$/.exec(line)
    const process = processMatch ? (processMatch[2] && processMatch[1] !== processMatch[2] ? processMatch[2] : processMatch[1]) : undefined
    const procName = process && /^\d+$/.test(process) ? undefined : process
    rows.push({
      proto: protoMatch[1].toLowerCase(),
      state,
      localAddress: addresses[0].address,
      localPort: addresses[0].port,
      remoteAddress: addresses[1].address,
      remotePort: addresses[1].port ?? 0,
      process: procName
    })
  }
  return rows
}

function listenersFrom(rows: SocketRow[]): ListenerFact[] {
  const seen = new Set<string>()
  const listeners: ListenerFact[] = []
  for (const row of rows) {
    const listening = row.state === 'LISTEN' || (row.proto === 'udp' && row.remotePort === 0)
    if (!listening) continue
    const key = `${row.proto}:${row.localAddress}:${row.localPort}:${row.process ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    listeners.push({
      proto: row.proto,
      address: row.localAddress,
      port: row.localPort,
      process: row.process
    })
  }
  return listeners
}

function connectionsFrom(rows: SocketRow[]): ConnectionFact[] {
  const active = new Set(['ESTAB', 'SYN-SENT', 'CLOSE-WAIT'])
  const seen = new Set<string>()
  const connections: ConnectionFact[] = []
  for (const row of rows) {
    if (!active.has(row.state) || row.remotePort === 0) continue
    const key = `${row.proto}:${row.localAddress}:${row.localPort}:${row.remoteAddress}:${row.remotePort}:${row.process ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    connections.push({
      proto: row.proto,
      localAddress: row.localAddress,
      localPort: row.localPort,
      remoteAddress: row.remoteAddress,
      remotePort: row.remotePort,
      state: row.state,
      process: row.process
    })
  }
  return connections
}

export function parseSystemdUnits(text: string): string[] {
  const units: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const matched = /^(\S+\.service)\b/.exec(line.trim())
    if (matched) units.push(matched[1])
  }
  return units
}

export function parseDockerVersion(text: string): string | undefined {
  const serverIdx = text.search(/^\s*Server:/m)
  const slice = serverIdx >= 0 ? text.slice(serverIdx) : text
  return firstMatch(slice, /Version:\s*(\S+)/)
}

export function parseDockerPs(text: string): DockerContainer[] {
  const containers: DockerContainer[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('CONTAINER')) continue
    const parts = trimmed.split('|')
    if (parts.length < 4) continue
    containers.push({
      name: parts[0].trim(),
      image: parts[1].trim(),
      ports: parts[2].trim(),
      status: parts.slice(3).join('|').trim()
    })
  }
  return containers
}

function commandBase(args: string): string {
  const first = args.trim().split(/\s+/)[0] ?? ''
  return (first.split('/').pop() ?? first).toLowerCase()
}

function pushMiddleware(list: MiddlewareFact[], fact: MiddlewareFact): void {
  const same = list.find(item => item.kind === fact.kind && item.pid === fact.pid)
  if (same) {
    if (!same.version && fact.version) same.version = fact.version
    if (fact.evidence && !same.evidence.includes(fact.evidence)) same.evidence = `${same.evidence}；${fact.evidence}`
    return
  }
  list.push(fact)
}

export function middlewareFromProcesses(processes: ProcessFact[]): MiddlewareFact[] {
  const list: MiddlewareFact[] = []
  for (const proc of processes) {
    const args = proc.args
    const base = commandBase(args)
    let kind: string | undefined
    let version: string | undefined
    if (/kafka\.Kafka|kafka-server-start|kafka\.server/i.test(args)) {
      kind = 'kafka'
      version = firstMatch(args, /kafka_[\d.]+-(\d+\.\d+[\w.-]*)/)
    } else if (/org\.apache\.catalina|catalina\.base|catalina\.home/i.test(args)) {
      kind = 'tomcat'
      version = firstMatch(args, /tomcat(?:-embed-core|-coyote|-util)?-(\d+\.\d+[\w.-]*)/i)
        ?? firstMatch(args, /apache-tomcat-(\d+\.\d+[\w.-]*)/i)
    } else if (/org\.elasticsearch\.bootstrap/i.test(args)) {
      kind = 'elasticsearch'
      version = firstMatch(args, /elasticsearch-(\d+\.\d+[\w.-]*)/)
    } else if (base === 'nginx') kind = 'nginx'
    else if (base === 'httpd' || base === 'apache2') kind = 'httpd'
    else if (base === 'redis-server') kind = 'redis'
    else if (base === 'mysqld' || base === 'mariadbd') kind = 'mysql'
    else if (base === 'postgres' || base === 'postmaster') kind = 'postgres'
    else if (base === 'mongod') kind = 'mongod'
    else if (base === 'memcached') kind = 'memcached'
    else if (/tnslsnr|ora_pmon_/.test(args)) kind = 'oracle'
    else if (base === 'dockerd') kind = 'docker'
    else if (base === 'java') kind = 'java'
    else if (base === 'node') kind = 'node'
    else if (base === 'python' || base === 'python3' || /^python\d/.test(base)) kind = 'python'
    if (!kind) continue
    pushMiddleware(list, {
      kind,
      version,
      evidence: `进程 ${proc.pid} ${args.slice(0, 180)}`,
      pid: proc.pid
    })
  }
  return list
}

function attachVersion(list: MiddlewareFact[], kind: string, version: string | undefined, evidence: string): void {
  if (!version) return
  const found = list.filter(item => item.kind === kind)
  if (found.length === 0) {
    list.push({ kind, version, evidence })
    return
  }
  for (const item of found) {
    if (!item.version) item.version = version
    if (!item.evidence.includes(evidence)) item.evidence = `${item.evidence}；${evidence}`
  }
}

export function applyVersionProbes(list: MiddlewareFact[], outcomes: ProbeOutcome[]): void {
  const blob = (id: string) => textOf(outcomes, id)
  const javaVersion = firstMatch(blob('java-version'), /version "([^"]+)"/)
  const nginxVersion = firstMatch(blob('nginx-version'), /nginx\/([0-9][0-9.]*)/)
  const httpdVersion = firstMatch(blob('httpd-version'), /Apache\/([0-9][0-9.]*)/)
    ?? firstMatch(blob('apache2-version'), /Apache\/([0-9][0-9.]*)/)
  const redisVersion = firstMatch(blob('redis-info'), /redis_version:([0-9][0-9.]*)/)
    ?? firstMatch(blob('redis-server-version'), /v=([0-9][0-9.]*)/)
  const mysqlVersion = firstMatch(blob('mysqld-version'), /Ver\s+([0-9][0-9.]*)/)
    ?? firstMatch(blob('mariadbd-version'), /Ver\s+([0-9][0-9.]*)/)
    ?? firstMatch(blob('mysql-version'), /(?:^|\s)version\s+(\S+)/i)
  const postgresVersion = firstMatch(blob('psql-version'), /^\s*(\d+\.\d+(?:\.\d+)?)\s*$/m)
    ?? firstMatch(blob('postgres-version'), /PostgreSQL\)\s+([0-9][0-9.]*)/)
    ?? firstMatch(blob('postgres-version'), /(\d+\.\d+(?:\.\d+)?)/)
  const mongoVersion = firstMatch(blob('mongod-version'), /db version\s+v?([0-9][0-9.]*)/i)
    ?? firstMatch(blob('mongod-version'), /version:?\s*v?([0-9][0-9.]*)/i)
  const nodeVersion = firstMatch(blob('node-version'), /v?(\d+\.\d+\.\d+)/)
  const pythonVersion = firstMatch(blob('python-version'), /Python\s+([0-9][0-9.]*)/)

  attachVersion(list, 'nginx', nginxVersion, 'nginx -V')
  attachVersion(list, 'httpd', httpdVersion, 'httpd/apache2 -V')
  attachVersion(list, 'redis', redisVersion, 'redis 版本命令')
  attachVersion(list, 'mysql', mysqlVersion, 'mysql 版本命令')
  attachVersion(list, 'postgres', postgresVersion, 'postgres 版本命令')
  attachVersion(list, 'mongod', mongoVersion, 'mongod --version')
  attachVersion(list, 'node', nodeVersion, 'node --version')
  attachVersion(list, 'python', pythonVersion, 'python3 --version')
  attachVersion(list, 'java', javaVersion, 'java -version')
  if (javaVersion) {
    for (const item of list) {
      if (item.kind === 'tomcat' || item.kind === 'kafka' || item.kind === 'elasticsearch') {
        item.jdkVersion = javaVersion
      }
    }
  }
}

function stripComment(line: string): string {
  const hash = line.indexOf('#')
  return (hash >= 0 ? line.slice(0, hash) : line).trim()
}

export function parseNginxConfig(text: string): { items: ConfigBaseline['items']; upstreams: DeclaredUpstream[] } {
  const cleaned = text
    .split(/\r?\n/)
    .map(line => stripComment(line))
    .join('\n')
  const items: ConfigBaseline['items'] = []
  const upstreams: DeclaredUpstream[] = []
  const push = (key: string, value: string) => {
    const trimmed = value.replace(/;$/, '').trim()
    if (!trimmed || trimmed === '{') return
    items.push({ key, value: trimmed.slice(0, 240) })
  }
  const addTarget = (raw: string, via: string) => {
    const target = endpointFromUrl(raw.replace(/;$/, ''))
    if (!target || !target.includes(':')) return
    upstreams.push({ target, via })
    push(via, target)
  }
  for (const match of cleaned.matchAll(/\bworker_processes\s+(\S+)/g)) push('worker_processes', match[1])
  for (const match of cleaned.matchAll(/\bworker_connections\s+(\S+)/g)) push('worker_connections', match[1])
  for (const match of cleaned.matchAll(/\blisten\s+(\S+)/g)) push('listen', match[1])
  for (const match of cleaned.matchAll(/\bserver_name\s+([^;\n]+)/g)) push('server_name', match[1])
  for (const match of cleaned.matchAll(/\bproxy_pass\s+(\S+)/g)) addTarget(match[1], 'proxy_pass')
  for (const match of cleaned.matchAll(/\bserver\s+(\S+:\d+)/g)) addTarget(match[1], 'upstream')
  return { items, upstreams }
}

function endpointFromUrl(raw: string): string | null {
  const cleaned = raw.replace(/\/$/, '')
  if (cleaned.startsWith('unix:')) return null
  const withScheme = /^(https?):\/\/([^/\s]+)/i.exec(cleaned)
  if (withScheme) return hostPort(withScheme[2], withScheme[1].toLowerCase() === 'https' ? 443 : 80)
  if (cleaned.includes('://')) return null
  return hostPort(cleaned.split('/')[0], undefined)
}

function hostPort(hostAndPort: string, defaultPort: number | undefined): string | null {
  if (!hostAndPort || hostAndPort.startsWith('[')) {
    const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostAndPort)
    if (!v6) return null
    const port = v6[2] ? Number(v6[2]) : defaultPort
    return port ? `${v6[1]}:${port}` : v6[1]
  }
  const matched = /^(.*?):(\d+)$/.exec(hostAndPort)
  if (matched) return `${matched[1]}:${matched[2]}`
  if (!defaultPort) return hostAndPort || null
  return `${hostAndPort}:${defaultPort}`
}

export function parseRedisConfig(text: string): { items: ConfigBaseline['items']; publicBind: boolean; hasPassword: boolean } {
  const items: ConfigBaseline['items'] = []
  let publicBind = false
  let hasPassword = false
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw)
    if (!line) continue
    const bind = /^bind\s+(.+)/i.exec(line)
    if (bind) {
      items.push({ key: 'bind', value: bind[1].trim() })
      if (/\b0\.0\.0\.0\b|\*/.test(bind[1])) publicBind = true
    }
    const port = /^port\s+(\d+)/i.exec(line)
    if (port) items.push({ key: 'port', value: port[1] })
    const memory = /^maxmemory\s+(\S+)/i.exec(line)
    if (memory) items.push({ key: 'maxmemory', value: memory[1] })
    const aof = /^appendonly\s+(\S+)/i.exec(line)
    if (aof) items.push({ key: 'appendonly', value: aof[1] })
    if (/^requirepass\b/i.test(line) || /^masterauth\b/i.test(line)) {
      hasPassword = true
      items.push({ key: 'requirepass', value: '已设置（值已隐去）' })
    }
  }
  return { items, publicBind, hasPassword }
}

export function parseMysqlCnf(text: string): ConfigBaseline['items'] {
  const items: ConfigBaseline['items'] = []
  const keys = ['port', 'datadir', 'socket', 'innodb_buffer_pool_size', 'max_connections']
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw)
    if (!line || line.startsWith('[')) continue
    const matched = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line)
    if (!matched) continue
    if (!keys.includes(matched[1])) continue
    items.push({ key: matched[1], value: matched[2].trim().slice(0, 240) })
  }
  return items
}

function memoryPair(freeText: string, procText: string): { total?: number; available?: number } {
  const fromFree = parseFreeBytes(freeText)
  if (fromFree.totalBytes !== undefined && fromFree.availableBytes !== undefined) {
    return { total: fromFree.totalBytes, available: fromFree.availableBytes }
  }
  const fromProc = parseMeminfo(procText)
  return {
    total: fromFree.totalBytes ?? fromProc.totalBytes,
    available: fromFree.availableBytes ?? fromProc.availableBytes
  }
}

function gapsFromOutcomes(outcomes: ProbeOutcome[]): DiscoveryGap[] {
  return outcomes
    .filter(item => item.status !== 'ok')
    .map(item => ({
      probeId: item.probeId,
      title: item.title,
      required: item.required,
      reason: item.reason || item.status
    }))
}

function risksFor(facts: Omit<HostFacts, 'risks' | 'gaps'> & { gaps: DiscoveryGap[] }, redisPublic: { publicBind: boolean; hasPassword: boolean; seen: boolean }): DiscoveryRisk[] {
  const risks: DiscoveryRisk[] = []
  for (const disk of facts.disks) {
    if (disk.usePercent >= DISK_HIGH_PERCENT) {
      risks.push({
        code: 'disk-high',
        text: `挂载点 ${disk.mount} 使用率 ${disk.usePercent}%（达到 ${DISK_HIGH_PERCENT}% 阈值），文件系统 ${disk.filesystem}`
      })
    }
  }
  if (
    facts.memoryTotalBytes !== undefined &&
    facts.memoryAvailableBytes !== undefined &&
    facts.memoryTotalBytes > 0
  ) {
    const availablePercent = (facts.memoryAvailableBytes / facts.memoryTotalBytes) * 100
    if (availablePercent < MEMORY_LOW_AVAILABLE_PERCENT) {
      risks.push({
        code: 'memory-low',
        text: `可用内存 ${formatBytes(facts.memoryAvailableBytes)}，低于总量 ${formatBytes(facts.memoryTotalBytes)} 的 ${MEMORY_LOW_AVAILABLE_PERCENT}%`
      })
    }
  }
  const listenFailed = facts.gaps.some(gap => gap.probeId === 'listen' && gap.required)
  if (!listenFailed) {
    for (const listener of facts.listeners) {
      const name = PUBLIC_SERVICE_PORTS[listener.port]
      if (!name || !PUBLIC_BIND.has(listener.address)) continue
      risks.push({
        code: 'public-bind',
        text: `${name} 端口 ${listener.port} 在所有网卡上监听（${listener.address}）${listener.process ? `，进程 ${listener.process}` : ''}`
      })
    }
  }
  if (redisPublic.seen && redisPublic.publicBind) {
    risks.push({
      code: 'redis-public-bind',
      text: redisPublic.hasPassword
        ? 'Redis 配置 bind 包含 0.0.0.0，访问口令已设置（值已隐去）'
        : 'Redis 配置 bind 包含 0.0.0.0，配置中未见 requirepass'
    })
  }
  return risks
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return '未采到'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = n
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const digits = index === 0 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[index]}`
}

export function factsFromOutcomes(host: string, outcomes: ProbeOutcome[], label?: string): HostFacts {
  const identity = parseIdentity(textOf(outcomes, 'identity'))
  const cpu = parseCpu(textOf(outcomes, 'cpu'))
  const memory = memoryPair(textOf(outcomes, 'memory'), textOf(outcomes, 'memory-proc'))
  const ssListeners = listenersFrom(parseSocketLines(stdoutOf(outcomes, 'listen')))
  const listeners = ssListeners.length > 0 ? ssListeners : listenersFrom(parseSocketLines(stdoutOf(outcomes, 'listen-netstat')))
  const ssConnections = connectionsFrom(parseSocketLines(stdoutOf(outcomes, 'connection')))
  const connections = ssConnections.length > 0 ? ssConnections : connectionsFrom(parseSocketLines(stdoutOf(outcomes, 'connection-netstat')))
  const processes = parseProcesses(stdoutOf(outcomes, 'process'))
  const middleware = middlewareFromProcesses(processes)
  applyVersionProbes(middleware, outcomes)
  const dockerVersion = parseDockerVersion(textOf(outcomes, 'docker-version'))
  if (dockerVersion) attachVersion(middleware, 'docker', dockerVersion, 'docker version')
  const nginx = parseNginxConfig(textOf(outcomes, 'nginx-conf'))
  const redisPrimary = textOf(outcomes, 'redis-conf')
  const redisAlt = textOf(outcomes, 'redis-conf-alt')
  const redisText = redisPrimary || redisAlt
  const redis = parseRedisConfig(redisText)
  const mysqlItems = parseMysqlCnf(textOf(outcomes, 'mysql-cnf'))
  const configBaselines: ConfigBaseline[] = []
  if (nginx.items.length > 0) configBaselines.push({ probeId: 'nginx-conf', path: '/etc/nginx/nginx.conf', items: nginx.items })
  if (redis.items.length > 0) {
    configBaselines.push({
      probeId: redisPrimary ? 'redis-conf' : 'redis-conf-alt',
      path: redisPrimary ? '/etc/redis/redis.conf' : '/etc/redis.conf',
      items: redis.items
    })
  }
  if (mysqlItems.length > 0) configBaselines.push({ probeId: 'mysql-cnf', path: '/etc/my.cnf', items: mysqlItems })
  const kafkaUnit = stdoutOf(outcomes, 'kafka-unit').trim()
  if (kafkaUnit && !/No files found|could not be found|Failed to cat/i.test(kafkaUnit)) {
    configBaselines.push({
      probeId: 'kafka-unit',
      path: 'kafka.service',
      items: [{ key: 'unit', value: kafkaUnit.split(/\r?\n/).slice(0, 8).join(' | ').slice(0, 400) }]
    })
  }
  const memoryUsedPercent =
    memory.total && memory.available !== undefined && memory.total > 0
      ? formatPercent(((memory.total - memory.available) / memory.total) * 100)
      : undefined
  const gaps = gapsFromOutcomes(outcomes)
  const partial: Omit<HostFacts, 'risks'> = {
    host,
    label,
    hostname: identity.hostname,
    osPretty: identity.osPretty,
    osName: identity.osName,
    osVersion: identity.osVersion,
    kernel: identity.kernel,
    arch: identity.arch,
    cpuModel: cpu.model,
    cpuCores: cpu.cores,
    memoryTotalBytes: memory.total,
    memoryAvailableBytes: memory.available,
    memoryUsedPercent,
    disks: parseDf(stdoutOf(outcomes, 'disk')),
    mounts: parseMounts(stdoutOf(outcomes, 'mount')),
    blockDevices: parseLsblk(stdoutOf(outcomes, 'lsblk')),
    processes,
    listeners,
    connections,
    middleware,
    systemdUnits: parseSystemdUnits(stdoutOf(outcomes, 'systemd')),
    dockerVersion,
    dockerContainers: parseDockerPs(stdoutOf(outcomes, 'docker-ps')),
    configBaselines,
    upstreams: nginx.upstreams,
    gaps
  }
  return {
    ...partial,
    risks: risksFor(partial, { ...redis, seen: redis.items.length > 0 })
  }
}
