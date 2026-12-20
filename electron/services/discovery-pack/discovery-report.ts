/**
 * 升级 / 扩容 / 迁移评估报告。
 * 正文只引用台账里的实测字段；缺的维度写成缺采，不补数字。
 */
import type { AssessmentKind, AssetLedger, HostFacts } from './discovery-types'
import { middlewareLabel } from './discovery-types'
import { formatBytes } from './discovery-parse'
import type { OfficeCliBatchCommand } from '../office/officecli'

const KIND_TITLE: Record<AssessmentKind, string> = {
  upgrade: '升级评估（实测基线）',
  scale: '扩容评估（实测基线）',
  migrate: '迁移评估（实测基线）'
}

const KIND_SECTION: Record<AssessmentKind, string> = {
  upgrade: '升级评估',
  scale: '扩容评估',
  migrate: '迁移评估'
}

export function isAssessmentKind(value: string): value is AssessmentKind {
  return value === 'upgrade' || value === 'scale' || value === 'migrate'
}

function cell(value: string | number | undefined): string {
  if (value === undefined || value === '') return '未采到'
  return String(value).replace(/\|/g, '/').replace(/\r?\n/g, ' ')
}

function hostTitle(host: HostFacts): string {
  return host.label ? `${host.host}（${host.label}）` : host.host
}

function memoryCell(host: HostFacts): string {
  if (host.memoryTotalBytes === undefined) return '未采到'
  const used = host.memoryUsedPercent === undefined ? '使用率未采到' : `已用 ${host.memoryUsedPercent}%`
  const avail = host.memoryAvailableBytes === undefined ? '' : `，可用 ${formatBytes(host.memoryAvailableBytes)}`
  return `总量 ${formatBytes(host.memoryTotalBytes)}，${used}${avail}`
}

function diskCell(host: HostFacts): string {
  if (host.disks.length === 0) return '未采到'
  return host.disks
    .slice(0, 6)
    .map(disk => `${disk.mount} ${disk.usePercent}%（剩余 ${formatBytes(disk.avail1k * 1024)}）`)
    .join('；')
}

function bulletList(items: string[]): string {
  if (items.length === 0) return '- 无'
  return items.map(item => `- ${item}`).join('\n')
}

function hostSpecLines(host: HostFacts): string[] {
  const lines: string[] = []
  const spec = [
    host.osPretty || host.osName ? `操作系统 ${host.osPretty ?? host.osName}` : '',
    host.osVersion ? `版本 ${host.osVersion}` : '',
    host.kernel ? `内核 ${host.kernel}` : '',
    host.arch ? `架构 ${host.arch}` : '',
    host.cpuCores !== undefined ? `CPU ${host.cpuCores} 核` : '',
    host.cpuModel ? host.cpuModel : ''
  ].filter(Boolean)
  if (spec.length > 0) lines.push(`${hostTitle(host)} 实测规格：${spec.join('，')}`)
  else lines.push(`${hostTitle(host)} 的操作系统 / CPU 规格未采到，不能当作规格依据`)
  if (host.memoryTotalBytes === undefined) lines.push(`${hostTitle(host)} 内存水位未采到`)
  else lines.push(`${hostTitle(host)} 内存：${memoryCell(host)}`)
  if (host.disks.length === 0) lines.push(`${hostTitle(host)} 磁盘剩余未采到，不能据此判断空间是否够用`)
  else lines.push(`${hostTitle(host)} 磁盘：${diskCell(host)}`)
  return lines
}

function versionLines(host: HostFacts): string[] {
  if (host.middleware.length === 0) return [`${hostTitle(host)} 未从进程或版本命令识别到中间件`]
  return host.middleware.map(item => {
    const version = item.version ? item.version : '版本未采到'
    const jdk = item.jdkVersion ? `，同机 JDK ${item.jdkVersion}` : ''
    return `${hostTitle(host)} ${middlewareLabel(item.kind)} ${version}${jdk}（证据：${item.evidence}）`
  })
}

function upgradePoints(ledger: AssetLedger): string[] {
  const points: string[] = []
  for (const host of ledger.hosts) {
    points.push(...hostSpecLines(host))
    points.push(...versionLines(host))
    if (host.disks.length > 0) {
      points.push(`${hostTitle(host)} 升级前用上面的剩余空间对照安装包和备份，不另估容量`)
    }
  }
  if (ledger.relations.length > 0) {
    points.push(`已观察到 ${ledger.relations.length} 条调用或配置上游，升级窗口要计入这些依赖`)
  } else {
    points.push('未观察到已建立连接或配置上游，不能据此判断调用链已经完整')
  }
  return points
}

function scalePoints(ledger: AssetLedger): string[] {
  const points: string[] = []
  for (const host of ledger.hosts) {
    if (host.cpuCores === undefined) points.push(`${hostTitle(host)} CPU 核数未采到，不能作为扩容核算依据`)
    else points.push(`${hostTitle(host)} 当前 ${host.cpuCores} 核${host.cpuModel ? `（${host.cpuModel}）` : ''}`)
    if (host.memoryUsedPercent === undefined) points.push(`${hostTitle(host)} 内存使用率未采到，不能作为扩容核算依据`)
    else points.push(`${hostTitle(host)} 内存已用 ${host.memoryUsedPercent}%`)
    const established = host.connections.length
    points.push(
      established > 0
        ? `${hostTitle(host)} 本次采到 ${established} 条活跃连接`
        : `${hostTitle(host)} 未采到活跃连接，不能用连接数判断是否该扩容`
    )
    if (host.disks.length === 0) points.push(`${hostTitle(host)} 磁盘使用率未采到，不能作为扩容核算依据`)
    points.push(...versionLines(host))
  }
  return points
}

function migratePoints(ledger: AssetLedger): string[] {
  const points: string[] = []
  for (const host of ledger.hosts) {
    if (host.listeners.length === 0) {
      points.push(`${hostTitle(host)} 监听端口未采到，迁移时不能把端口清单视为已核对`)
    } else {
      const ports = host.listeners.slice(0, 12).map(item => `${item.proto}/${item.port}${item.process ? `(${item.process})` : ''}`).join('、')
      points.push(`${hostTitle(host)} 需保持可达的监听：${ports}`)
    }
    for (const baseline of host.configBaselines) {
      const keys = baseline.items.slice(0, 8).map(item => `${item.key}=${item.value}`).join('，')
      points.push(`${hostTitle(host)} 配置 ${baseline.path}：${keys}`)
    }
    points.push(...versionLines(host))
  }
  const external = ledger.relations.filter(relation => relation.toHost === null)
  if (external.length === 0) points.push('没有落在本次主机清单之外的对端；若业务仍依赖外部系统，这次连接采集没有看到')
  for (const relation of external) {
    points.push(`对端 ${relation.toLabel} 不在本次主机清单内（来源 ${relation.fromHost}，${relation.evidence === 'config' ? '配置' : '已建立连接'}）`)
  }
  if (ledger.relations.length === 0) points.push('未采到已建立连接，迁移方案不能把调用链视为已核对')
  return points
}

function sectionFor(kind: AssessmentKind, ledger: AssetLedger): string[] {
  if (kind === 'upgrade') return upgradePoints(ledger)
  if (kind === 'scale') return scalePoints(ledger)
  return migratePoints(ledger)
}

export function renderAssessmentReport(ledger: AssetLedger, kind: AssessmentKind): string {
  const when = new Date(ledger.generatedAt).toISOString()
  const hostLine = ledger.hosts.map(hostTitle).join('、') || '无'
  const requiredGaps = ledger.gaps.filter(gap => gap.required)
  const optionalGaps = ledger.gaps.filter(gap => !gap.required)
  const lines: string[] = [
    `# ${KIND_TITLE[kind]}`,
    '',
    `采集时间：${when}`,
    `主机：${hostLine}`,
    '',
    '本报告只引用本次只读摸排采到的数据。没有采到的维度写明缺采，不补数字。',
    '',
    '## 实测主机规格与水位',
    '',
    '| 主机 | 操作系统 | 内核 | CPU | 内存 | 磁盘 |',
    '| --- | --- | --- | --- | --- | --- |'
  ]
  if (ledger.hosts.length === 0) lines.push('| 未采到 | 未采到 | 未采到 | 未采到 | 未采到 | 未采到 |')
  for (const host of ledger.hosts) {
    const cpu = [host.cpuCores !== undefined ? `${host.cpuCores} 核` : '', host.cpuModel ?? ''].filter(Boolean).join(' ')
    lines.push(
      `| ${cell(hostTitle(host))} | ${cell(host.osPretty ?? host.osName)} | ${cell(host.kernel)} | ${cell(cpu)} | ${cell(memoryCell(host))} | ${cell(diskCell(host))} |`
    )
  }
  lines.push('', '## 进程、端口与中间件版本', '')
  lines.push('| 主机 | 名称 | 类型 | 端口 | 版本 | 证据 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  const serviceRows = ledger.services.filter(service => service.kind !== 'systemd').slice(0, 80)
  if (serviceRows.length === 0) lines.push('| 未采到 | 未采到 | 未采到 | 未采到 | 未采到 | 未采到 |')
  for (const service of serviceRows) {
    lines.push(
      `| ${cell(service.host)} | ${cell(service.name)} | ${cell(middlewareLabel(service.kind))} | ${cell(service.port)} | ${cell(service.version)} | ${cell(service.evidence)} |`
    )
  }
  lines.push('', '## 上下游调用拓扑', '')
  if (ledger.topologyNote) lines.push(ledger.topologyNote, '')
  lines.push('```mermaid', ledger.topologyMermaid, '```', '')
  if (ledger.relations.length === 0) lines.push('未观察到已建立连接或配置上游。', '')
  else {
    lines.push('| 来源 | 去向 | 端口 | 依据 |')
    lines.push('| --- | --- | --- | --- |')
    for (const relation of ledger.relations.slice(0, 80)) {
      const where = relation.toHost ? `${relation.toLabel}（${relation.toHost}）` : `${relation.toLabel}（外部）`
      lines.push(`| ${cell(relation.fromHost)} | ${cell(where)} | ${cell(relation.port)} | ${relation.evidence === 'config' ? '配置' : '已建立连接'} |`)
    }
    lines.push('')
  }
  lines.push('## 配置基线', '')
  const baselines = ledger.hosts.flatMap(host => host.configBaselines.map(item => ({ host, item })))
  if (baselines.length === 0) lines.push('没有采到配置文件摘录。', '')
  for (const row of baselines) {
    lines.push(`### ${hostTitle(row.host)} ${row.item.path}`, '')
    for (const item of row.item.items) lines.push(`- ${item.key}：${item.value}`)
    lines.push('')
  }
  lines.push('## 风险点', '')
  if (ledger.risks.length === 0) lines.push('本次采到的数据里没有触发已约定的风险阈值。这不表示没有其他风险。', '')
  else lines.push(bulletList(ledger.risks.map(risk => `${risk.host}：${risk.text}`)), '')
  lines.push('## 缺采项', '', '### 必采未完成', '')
  lines.push(
    requiredGaps.length === 0
      ? '必采项均有成功输出。'
      : bulletList(requiredGaps.map(gap => `${gap.host} ${gap.title}：${gap.reason}`))
  )
  lines.push('', '### 可选组件未发现或无权限', '')
  lines.push(
    optionalGaps.length === 0
      ? '没有可选探针失败。'
      : bulletList(optionalGaps.map(gap => `${gap.host} ${gap.title}：${gap.reason}`))
  )
  lines.push('', `## ${KIND_SECTION[kind]}`, '', bulletList(sectionFor(kind, ledger)), '')
  return lines.join('\n')
}

export function assessmentDocxCommands(markdown: string): OfficeCliBatchCommand[] {
  const commands: OfficeCliBatchCommand[] = []
  let inFence = false
  let fenceIsMermaid = false
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.trim().startsWith('```')) {
      const opening = !inFence
      inFence = !inFence
      fenceIsMermaid = opening && line.includes('mermaid')
      if (opening && fenceIsMermaid) {
        commands.push(paragraph('拓扑图源码（Mermaid，可粘贴到支持 Mermaid 的编辑器）', 'Heading3'))
      }
      continue
    }
    if (!line.trim()) continue
    if (inFence) {
      commands.push(paragraph(line.trim()))
      continue
    }
    if (line.startsWith('### ')) commands.push(paragraph(line.slice(4).trim(), 'Heading3'))
    else if (line.startsWith('## ')) commands.push(paragraph(line.slice(3).trim(), 'Heading2'))
    else if (line.startsWith('# ')) commands.push(paragraph(line.slice(2).trim(), 'Heading1'))
    else commands.push(paragraph(line.replace(/^[-*]\s+/, '').trim()))
    if (commands.length >= 500) break
  }
  return commands
}

function paragraph(text: string, style?: string): OfficeCliBatchCommand {
  const props: Record<string, string> = { text: text.slice(0, 2000) }
  if (style) props.style = style
  return { command: 'add', parent: '/body', type: 'paragraph', props }
}
