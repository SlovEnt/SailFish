/**
 * 多机事实汇总成资产台账，并按监听地址、已建立连接和配置上游推导拓扑。
 */
import type {
  AssetLedger,
  ConnectionFact,
  HostFacts,
  LedgerRelation,
  LedgerService
} from './discovery-types'
import { middlewareLabel } from './discovery-types'

const EDGE_CAP = 60

function specificAddresses(host: HostFacts): string[] {
  const addresses = new Set<string>([host.host])
  if (host.hostname) addresses.add(host.hostname)
  for (const listener of host.listeners) {
    if (listener.address !== '*') addresses.add(listener.address)
  }
  for (const connection of host.connections) {
    if (connection.localAddress !== '*') addresses.add(connection.localAddress)
  }
  return [...addresses]
}

function ownerOf(address: string, hosts: HostFacts[]): string | null {
  for (const host of hosts) {
    if (specificAddresses(host).includes(address)) return host.host
  }
  return null
}

function relationKey(relation: LedgerRelation): string {
  return [relation.fromHost, relation.toLabel, relation.port, relation.proto, relation.evidence, relation.process ?? ''].join('|')
}

function connectionsToRelations(host: HostFacts, hosts: HostFacts[]): LedgerRelation[] {
  return host.connections.map(connection => connectionRelation(host.host, connection, hosts))
}

function connectionRelation(fromHost: string, connection: ConnectionFact, hosts: HostFacts[]): LedgerRelation {
  const toHost = ownerOf(connection.remoteAddress, hosts)
  return {
    fromHost,
    toHost,
    toLabel: `${connection.remoteAddress}:${connection.remotePort}`,
    port: connection.remotePort,
    proto: connection.proto,
    process: connection.process,
    evidence: 'established'
  }
}

function configRelations(host: HostFacts, hosts: HostFacts[]): LedgerRelation[] {
  const relations: LedgerRelation[] = []
  for (const upstream of host.upstreams) {
    const parsed = /^(.*):(\d+)$/.exec(upstream.target)
    const address = parsed?.[1] ?? upstream.target
    const port = parsed ? Number(parsed[2]) : 0
    if (!address || port <= 0) continue
    relations.push({
      fromHost: host.host,
      toHost: ownerOf(address, hosts),
      toLabel: upstream.target,
      port,
      proto: 'tcp',
      evidence: 'config'
    })
  }
  return relations
}

export function deriveRelations(hosts: HostFacts[]): LedgerRelation[] {
  const relations: LedgerRelation[] = []
  const seen = new Set<string>()
  for (const host of hosts) {
    for (const relation of [...connectionsToRelations(host, hosts), ...configRelations(host, hosts)]) {
      const key = relationKey(relation)
      if (seen.has(key)) continue
      seen.add(key)
      relations.push(relation)
    }
  }
  return relations
}

function servicesFrom(hosts: HostFacts[]): LedgerService[] {
  const services: LedgerService[] = []
  const seen = new Set<string>()
  const push = (service: LedgerService) => {
    const key = [service.host, service.kind, service.port ?? '', service.name, service.version ?? ''].join('|')
    if (seen.has(key)) return
    seen.add(key)
    services.push(service)
  }
  for (const host of hosts) {
    for (const listener of host.listeners) {
      const middleware = host.middleware.find(item => listener.process && item.evidence.includes(listener.process))
      push({
        host: host.host,
        name: listener.process || `端口 ${listener.port}`,
        kind: middleware?.kind ?? 'listen',
        port: listener.port,
        proto: listener.proto,
        version: middleware?.version,
        evidence: `监听 ${listener.address}:${listener.port}`
      })
    }
    for (const item of host.middleware) {
      push({
        host: host.host,
        name: middlewareLabel(item.kind),
        kind: item.kind,
        version: item.version,
        evidence: item.evidence
      })
    }
    for (const unit of host.systemdUnits) {
      push({
        host: host.host,
        name: unit,
        kind: 'systemd',
        evidence: 'systemctl list-units 运行中'
      })
    }
    for (const container of host.dockerContainers) {
      push({
        host: host.host,
        name: container.name,
        kind: 'docker-container',
        version: container.image,
        evidence: `docker ps ${container.ports || container.status}`.trim()
      })
    }
  }
  return services
}

function mermaidId(raw: string, used: Map<string, string>): string {
  const base = `n_${raw.replace(/[^A-Za-z0-9]/g, '_')}`.slice(0, 78)
  const existing = used.get(raw)
  if (existing) return existing
  let id = base || 'n_node'
  let seq = 2
  const taken = new Set(used.values())
  while (taken.has(id)) {
    id = `${base.slice(0, 70)}_${seq}`
    seq += 1
  }
  used.set(raw, id)
  return id
}

function quoteLabel(text: string): string {
  return text.replace(/["#[\]{}<>|]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function buildTopologyMermaid(hosts: HostFacts[], relations: LedgerRelation[]): { mermaid: string; note?: string } {
  if (hosts.length === 0) {
    return { mermaid: 'flowchart LR\n  empty["本次没有主机采集结果"]' }
  }
  const used = new Map<string, string>()
  const lines: string[] = ['flowchart LR']
  for (const host of hosts) {
    const id = mermaidId(host.host, used)
    const listeners = host.listeners.slice(0, 4).map(item => `${item.process ?? item.proto}:${item.port}`).join(' ')
    const label = quoteLabel([host.host, host.label, listeners].filter(Boolean).join(' '))
    lines.push(`  ${id}["${label || host.host}"]`)
  }
  const capped = relations.slice(0, EDGE_CAP)
  for (const relation of capped) {
    const from = mermaidId(relation.fromHost, used)
    const externalKey = relation.toHost ?? `ext:${relation.toLabel}`
    if (!relation.toHost && !used.has(externalKey)) {
      const id = mermaidId(externalKey, used)
      lines.push(`  ${id}["${quoteLabel(`外部 ${relation.toLabel}`)}"]`)
    }
    const to = mermaidId(relation.toHost ?? externalKey, used)
    const edge = quoteLabel(relation.evidence === 'config' ? `配置 ${relation.port}` : `${relation.proto} ${relation.port}`)
    lines.push(`  ${from} -->|"${edge}"| ${to}`)
  }
  const note = relations.length > EDGE_CAP ? `调用边共 ${relations.length} 条，图中只画出前 ${EDGE_CAP} 条。` : undefined
  if (relations.length === 0) {
    lines.push('  %% 未观察到已建立连接或配置上游')
  }
  return { mermaid: lines.join('\n'), note }
}

export function buildAssetLedger(hosts: HostFacts[], generatedAt: number): AssetLedger {
  const relations = deriveRelations(hosts)
  const topology = buildTopologyMermaid(hosts, relations)
  return {
    generatedAt,
    hosts,
    services: servicesFrom(hosts),
    relations,
    risks: hosts.flatMap(host => host.risks.map(risk => ({ ...risk, host: host.host }))),
    gaps: hosts.flatMap(host => host.gaps.map(gap => ({ ...gap, host: host.host }))),
    topologyMermaid: topology.mermaid,
    topologyNote: topology.note
  }
}
