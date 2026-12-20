/**
 * 系统部署摸排的对外数据结构。
 * 页面、报告和测试都认这套字段：采到的才有值，没采到就空着，不补默认数字。
 */

export type AssessmentKind = 'upgrade' | 'scale' | 'migrate'

export type ProbeDimension =
  | 'host'
  | 'cpu'
  | 'memory'
  | 'disk'
  | 'mount'
  | 'process'
  | 'listen'
  | 'connection'
  | 'service'
  | 'middleware'
  | 'config'

export interface DiscoveryProbe {
  id: string
  title: string
  dimension: ProbeDimension
  /** 必采失败要在报告里单独列出；可选失败表示组件未安装或无权限。 */
  required: boolean
  command: string
}

export type ProbeRunStatus = 'ok' | 'degraded' | 'skipped' | 'blocked'

export interface ProbeOutcome {
  probeId: string
  title: string
  required: boolean
  host: string
  status: ProbeRunStatus
  command: string
  exitCode: number | null
  stdout: string
  stderr: string
  reason?: string
  durationMs: number
}

export interface DiskUsage {
  filesystem: string
  mount: string
  blocks1k: number
  used1k: number
  avail1k: number
  usePercent: number
}

export interface MountPoint {
  source: string
  target: string
  fstype: string
}

export interface BlockDevice {
  name: string
  size: string
  type: string
  rotational?: string
}

export interface ProcessFact {
  pid: string
  user: string
  cpu: string
  mem: string
  rss: string
  args: string
}

export interface ListenerFact {
  proto: string
  address: string
  port: number
  process?: string
}

export interface ConnectionFact {
  proto: string
  localAddress: string
  localPort: number
  remoteAddress: string
  remotePort: number
  state: string
  process?: string
}

export interface MiddlewareFact {
  kind: string
  version?: string
  /** JDK 版本（Tomcat/Kafka 等跑在 JVM 上时另记，不冒充组件版本）。 */
  jdkVersion?: string
  evidence: string
  pid?: string
}

export interface ConfigItem {
  key: string
  value: string
}

export interface ConfigBaseline {
  probeId: string
  path: string
  items: ConfigItem[]
}

export interface DeclaredUpstream {
  /** host 或 host:port，来自配置原文，不做 DNS。 */
  target: string
  via: string
}

export interface DiscoveryGap {
  probeId: string
  title: string
  required: boolean
  reason: string
}

export interface DiscoveryRisk {
  code: string
  text: string
}

export interface HostFacts {
  host: string
  label?: string
  hostname?: string
  osPretty?: string
  osName?: string
  osVersion?: string
  kernel?: string
  arch?: string
  cpuModel?: string
  cpuCores?: number
  memoryTotalBytes?: number
  memoryAvailableBytes?: number
  /** 已用占总量的百分比，一位小数。两边都采到才有。 */
  memoryUsedPercent?: number
  disks: DiskUsage[]
  mounts: MountPoint[]
  blockDevices: BlockDevice[]
  processes: ProcessFact[]
  listeners: ListenerFact[]
  connections: ConnectionFact[]
  middleware: MiddlewareFact[]
  systemdUnits: string[]
  dockerVersion?: string
  dockerContainers: Array<{ name: string; image: string; ports: string; status: string }>
  configBaselines: ConfigBaseline[]
  upstreams: DeclaredUpstream[]
  gaps: DiscoveryGap[]
  risks: DiscoveryRisk[]
}

export interface LedgerService {
  host: string
  name: string
  kind: string
  port?: number
  proto?: string
  version?: string
  evidence: string
}

export type RelationEvidence = 'established' | 'config'

export interface LedgerRelation {
  fromHost: string
  /** 对端落在本次主机清单（或该主机已采到的具体监听地址）时填主机地址，否则为 null（外部）。 */
  toHost: string | null
  toLabel: string
  port: number
  proto: string
  process?: string
  evidence: RelationEvidence
}

export interface AssetLedger {
  generatedAt: number
  hosts: HostFacts[]
  services: LedgerService[]
  relations: LedgerRelation[]
  risks: Array<DiscoveryRisk & { host: string }>
  gaps: Array<DiscoveryGap & { host: string }>
  topologyMermaid: string
  topologyNote?: string
}

export interface DiscoveryHostRef {
  host: string
  label?: string
}

export type DiscoveryRunStatus = 'running' | 'done' | 'failed'

export interface DiscoveryRun {
  id: string
  startedAt: number
  finishedAt?: number
  status: DiscoveryRunStatus
  hosts: DiscoveryHostRef[]
  outcomes: ProbeOutcome[]
  ledger?: AssetLedger
  error?: string
}

export interface DiscoveryRunSummary {
  id: string
  startedAt: number
  finishedAt?: number
  status: DiscoveryRunStatus
  hosts: string[]
  riskCount: number
  gapCount: number
  error?: string
}

export interface DiscoveryProgress {
  runId: string
  phase: 'running' | 'done' | 'failed'
  completed: number
  total: number
  host?: string
  probeId?: string
  message: string
}

export const MIDDLEWARE_LABELS: Record<string, string> = {
  nginx: 'Nginx',
  httpd: 'Apache',
  tomcat: 'Tomcat',
  kafka: 'Kafka',
  redis: 'Redis',
  mysql: 'MySQL',
  postgres: 'PostgreSQL',
  oracle: 'Oracle',
  elasticsearch: 'Elasticsearch',
  docker: 'Docker',
  java: 'Java',
  node: 'Node.js',
  python: 'Python',
  memcached: 'Memcached',
  mongod: 'MongoDB'
}

export function middlewareLabel(kind: string): string {
  return MIDDLEWARE_LABELS[kind] ?? kind
}
