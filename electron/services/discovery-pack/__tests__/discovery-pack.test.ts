import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAuditLog, replayAuditRecords } from '../../inspection-pack/inspection-audit'
import { evaluateCommand, type GuardContext } from '../../inspection-pack/inspection-guard'
import type { InspectionHostExec } from '../../inspection-pack/ssh-inspection-executor'
import { buildAssetLedger } from '../discovery-ledger'
import { DiscoveryPackService } from '../discovery-pack.service'
import { factsFromOutcomes, prepareProbeText } from '../discovery-parse'
import { DISCOVERY_PROBES } from '../discovery-probes'
import { assessmentDocxCommands, renderAssessmentReport } from '../discovery-report'
import { collectDiscovery } from '../discovery-runner'
import type { ProbeOutcome } from '../discovery-types'

const GUARD: GuardContext = {
  runId: 'disc-test',
  sandboxDir: '/tmp/sailfish-insp-disc-test',
  packageName: '系统部署摸排'
}

function outcome(probeId: string, stdout: string, stderr = '', host = '10.0.0.2'): ProbeOutcome {
  const probe = DISCOVERY_PROBES.find(item => item.id === probeId)
  if (!probe) throw new Error(probeId)
  return {
    probeId,
    title: probe.title,
    required: probe.required,
    host,
    status: 'ok',
    command: probe.command,
    exitCode: 0,
    stdout,
    stderr,
    durationMs: 3
  }
}

const APP = '10.0.0.2'
const DB = '10.0.0.3'

function appOutcomes(): ProbeOutcome[] {
  return [
    outcome('identity', 'app-1\nLinux 5.15.0-91-generic x86_64\nNAME="Ubuntu"\nVERSION="22.04.4 LTS"\nPRETTY_NAME="Ubuntu 22.04.4 LTS"\n'),
    outcome('cpu', '8\nmodel name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz\n'),
    outcome('memory', '               total        used        free      shared  buff/cache   available\nMem:     16777216000  8388608000  4194304000   100000000  4194304000  8000000000\n'),
    outcome('disk', 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1        104857600  94371840  10485760      90% /\n'),
    outcome('mount', '/dev/sda1 / ext4 rw,relatime 0 0\nproc /proc proc rw 0 0\n/dev/sdb1 /data xfs rw 0 0\n'),
    outcome(
      'process',
      '  PID USER     %CPU %MEM   RSS COMMAND\n 1400 app       10.0 20.0 500000 java -Dcatalina.base=/opt/tomcat org.apache.catalina.startup.Bootstrap\n 1201 nginx     0.1  0.2  1234 nginx: master process nginx\n'
    ),
    outcome(
      'listen',
      'Netid State Recv-Q Send-Q Local Address:Port Peer Address:PortProcess\ntcp LISTEN 0 128 0.0.0.0:8080 0.0.0.0:* users:(("java",pid=1400,fd=20))\ntcp LISTEN 0 128 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=1201,fd=6))\n'
    ),
    outcome(
      'connection',
      'Netid State Recv-Q Send-Q Local Address:Port Peer Address:PortProcess\ntcp ESTAB 0 0 10.0.0.2:45678 10.0.0.3:3306 users:(("java",pid=1400,fd=30))\ntcp ESTAB 0 0 10.0.0.2:45679 10.1.9.9:443 users:(("java",pid=1400,fd=31))\n'
    ),
    outcome('java-version', '', 'openjdk version "11.0.21" 2023-10-17\n'),
    outcome('nginx-version', '', 'nginx version: nginx/1.18.0\n'),
    outcome(
      'nginx-conf',
      'worker_processes auto;\nevents { worker_connections 1024; }\nhttp {\n  upstream api { server 10.0.0.4:8080; }\n  server {\n    listen 80;\n    server_name app.example.com;\n    location / { proxy_pass http://10.0.0.4:8080; }\n  }\n}\n'
    )
  ]
}

function dbOutcomes(): ProbeOutcome[] {
  return [
    outcome('identity', 'db-1\nLinux 5.15.0-91-generic x86_64\nPRETTY_NAME="Ubuntu 22.04.4 LTS"\n', '', DB),
    outcome('cpu', '4\nmodel name\t: Intel(R) Xeon(R) CPU\n', '', DB),
    outcome(
      'memory',
      'Mem:      8589934592  8000000000   100000000           0   489934592   400000000\n',
      '',
      DB
    ),
    outcome('disk', '/dev/sdb1 209715200 104857600 104857600 50% /data\n', '', DB),
    outcome(
      'process',
      ' 1302 mysql 2.0 5.0 99999 /usr/sbin/mysqld --port=3306\n',
      '',
      DB
    ),
    outcome(
      'listen',
      'tcp LISTEN 0 128 0.0.0.0:3306 0.0.0.0:* users:(("mysqld",pid=1302,fd=10))\n',
      '',
      DB
    ),
    outcome('mysqld-version', '/usr/sbin/mysqld  Ver 8.0.36 for Linux on x86_64 (MySQL Community Server - GPL)\n', '', DB),
    outcome('redis-conf', 'bind 0.0.0.0\nport 6379\nrequirepass supersecret\nmaxmemory 1gb\nappendonly yes\n', '', DB)
  ]
}

describe('摸排命令守卫', () => {
  it('清单里的每条命令都只读放行', () => {
    for (const probe of DISCOVERY_PROBES) {
      const decision = evaluateCommand(probe.command, GUARD)
      expect(decision.decision, probe.id).toBe('admit')
    }
  })

  it('版本参数放行，启动和任意代码仍然拦住', () => {
    expect(evaluateCommand('java -version', GUARD).decision).toBe('admit')
    expect(evaluateCommand('nginx -V', GUARD).decision).toBe('admit')
    expect(evaluateCommand('node --version', GUARD).decision).toBe('admit')
    expect(evaluateCommand('node', GUARD).decision).toBe('block')
    expect(evaluateCommand('java -jar app.jar', GUARD).decision).not.toBe('admit')
    expect(evaluateCommand('nginx -s reload', GUARD).decision).not.toBe('admit')
    expect(evaluateCommand("node -e 'process.exit(1)'", GUARD).decision).toBe('block')
    expect(evaluateCommand('rm -rf /', GUARD).decision).toBe('block')
  })
})

describe('摸排解析、台账与拓扑', () => {
  const ledger = buildAssetLedger(
    [factsFromOutcomes(APP, appOutcomes(), '应用'), factsFromOutcomes(DB, dbOutcomes(), '数据库')],
    0
  )

  it('解析主机规格、水位、进程版本，并隐去口令', () => {
    const app = ledger.hosts[0]
    expect(app.hostname).toBe('app-1')
    expect(app.osPretty).toBe('Ubuntu 22.04.4 LTS')
    expect(app.kernel).toBe('5.15.0-91-generic')
    expect(app.cpuCores).toBe(8)
    expect(app.cpuModel).toContain('Xeon')
    expect(app.memoryTotalBytes).toBe(16777216000)
    expect(app.memoryAvailableBytes).toBe(8000000000)
    expect(app.disks[0].usePercent).toBe(90)
    expect(app.mounts.map(item => item.target)).toEqual(['/', '/data'])
    expect(app.middleware.find(item => item.kind === 'nginx')?.version).toBe('1.18.0')
    expect(app.middleware.find(item => item.kind === 'tomcat')?.jdkVersion).toBe('11.0.21')
    expect(app.listeners.map(item => item.port).sort()).toEqual([80, 8080])

    const db = ledger.hosts[1]
    expect(db.middleware.find(item => item.kind === 'mysql')?.version).toBe('8.0.36')
    expect(db.memoryUsedPercent).toBeGreaterThan(90)
    const redis = db.configBaselines.find(item => item.path.endsWith('redis.conf'))
    expect(redis?.items.find(item => item.key === 'requirepass')?.value).toContain('已隐去')
    expect(JSON.stringify(db)).not.toContain('supersecret')
    expect(db.risks.some(risk => risk.code === 'redis-public-bind')).toBe(true)
    expect(db.risks.some(risk => risk.code === 'public-bind' && risk.text.includes('3306'))).toBe(true)
    expect(db.risks.some(risk => risk.code === 'memory-low')).toBe(true)
    expect(app.risks.some(risk => risk.code === 'disk-high' && risk.text.includes('90%'))).toBe(true)
  })

  it('用监听和已建立连接推导上下游，外部对端单独成节点', () => {
    const mysqlEdge = ledger.relations.find(item => item.port === 3306 && item.evidence === 'established')
    expect(mysqlEdge).toMatchObject({ fromHost: APP, toHost: DB, toLabel: '10.0.0.3:3306' })
    const external = ledger.relations.find(item => item.toLabel === '10.1.9.9:443')
    expect(external?.toHost).toBeNull()
    const configured = ledger.relations.find(item => item.evidence === 'config' && item.port === 8080)
    expect(configured).toMatchObject({ fromHost: APP, toHost: null, toLabel: '10.0.0.4:8080' })
    expect(ledger.topologyMermaid).toContain('flowchart LR')
    expect(ledger.topologyMermaid).toContain('10.0.0.2')
    expect(ledger.topologyMermaid).toContain('外部 10.1.9.9:443')
    expect(ledger.topologyMermaid).toContain('tcp 3306')
    expect(ledger.services.some(item => item.host === DB && item.kind === 'mysql' && item.version === '8.0.36')).toBe(true)
  })

  it('netstat 输出也能解析监听', () => {
    const facts = factsFromOutcomes(APP, [
      outcome(
        'listen-netstat',
        'tcp        0      0 0.0.0.0:80              0.0.0.0:*               LISTEN      1201/nginx\n'
      )
    ])
    expect(facts.listeners).toEqual([
      expect.objectContaining({ address: '*', port: 80, process: 'nginx', proto: 'tcp' })
    ])
  })
})

describe('评估报告', () => {
  const ledger = buildAssetLedger(
    [factsFromOutcomes(APP, appOutcomes(), '应用'), factsFromOutcomes(DB, dbOutcomes(), '数据库')],
    0
  )

  it('三类模板都引用实测数据、拓扑和缺采，不写出被隐去的口令', () => {
    for (const kind of ['upgrade', 'scale', 'migrate'] as const) {
      const report = renderAssessmentReport(ledger, kind)
      expect(report).toContain('1970-01-01T00:00:00.000Z')
      expect(report).toContain('10.0.0.2')
      expect(report).toContain('Ubuntu 22.04.4 LTS')
      expect(report).toContain('8 核')
      expect(report).toContain('Nginx 1.18.0')
      expect(report).toContain('8.0.36')
      expect(report).toContain('```mermaid')
      expect(report).toContain('90%')
      expect(report).not.toContain('supersecret')
      expect(report).toContain('缺采项')
    }
    expect(renderAssessmentReport(ledger, 'upgrade')).toContain('## 升级评估')
    expect(renderAssessmentReport(ledger, 'scale')).toContain('## 扩容评估')
    expect(renderAssessmentReport(ledger, 'scale')).toContain('内存已用')
    const migrate = renderAssessmentReport(ledger, 'migrate')
    expect(migrate).toContain('## 迁移评估')
    expect(migrate).toContain('10.1.9.9:443')
    expect(migrate).toContain('不在本次主机清单内')
  })

  it('内存没采到时明确写缺采，不补百分比', () => {
    const partial = factsFromOutcomes(APP, [outcome('identity', 'app-1\nLinux 5.15.0 x86_64\nPRETTY_NAME="Ubuntu"\n')])
    const report = renderAssessmentReport(buildAssetLedger([partial], 0), 'upgrade')
    expect(report).toContain('内存水位未采到')
    expect(report).not.toMatch(/已用 \d/)
    expect(renderAssessmentReport(buildAssetLedger([partial], 0), 'scale')).toContain('不能作为扩容核算依据')
  })

  it('Word 命令携带报告标题和实测主机，不带口令', () => {
    const markdown = renderAssessmentReport(ledger, 'upgrade')
    const commands = assessmentDocxCommands(markdown)
    const texts = commands.map(command => command.props?.text ?? '')
    expect(texts.some(text => text.includes('升级评估'))).toBe(true)
    expect(texts.some(text => text.includes('10.0.0.2'))).toBe(true)
    expect(texts.join('\n')).not.toContain('supersecret')
    expect(commands.every(command => command.command === 'add' && command.type === 'paragraph')).toBe(true)
  })
})

describe('摸排执行', () => {
  it('守卫拦截的命令不会下发，未连接的主机不再继续', async () => {
    const calls: string[] = []
    const exec: InspectionHostExec = {
      async execOnHost(host, command) {
        calls.push(`${host} ${command}`)
        return {
          status: host === 'down' ? 'not-connected' : 'ok',
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          durationMs: 1
        }
      }
    }
    const probes = [
      { id: 'safe', title: '只读', dimension: 'host' as const, required: true, command: 'uname -srm' },
      { id: 'bad', title: '删除', dimension: 'host' as const, required: true, command: 'rm -rf /' },
      { id: 'later', title: '下一条', dimension: 'host' as const, required: false, command: 'hostname' }
    ]
    const result = await collectDiscovery({
      runId: 'disc-guard',
      hosts: [{ host: 'down' }, { host: '10.0.0.2' }],
      exec,
      probes,
      now: 0
    })
    expect(calls).toEqual(['down uname -srm', '10.0.0.2 uname -srm', '10.0.0.2 hostname'])
    expect(result.outcomes.find(item => item.host === '10.0.0.2' && item.probeId === 'bad')?.status).toBe('blocked')
    expect(result.outcomes.find(item => item.host === 'down' && item.probeId === 'later')?.status).toBe('skipped')
    expect(result.audits.some(record => record.decision === 'block')).toBe(true)
    expect(replayAuditRecords(result.audits).mismatches).toEqual([])
  })

  it('交互提示记为降级并继续别的命令', async () => {
    const exec: InspectionHostExec = {
      async execOnHost(_host, command) {
        if (command.startsWith('mysql')) {
          return {
            status: 'interactive',
            stdout: '',
            stderr: '',
            exitCode: null,
            durationMs: 4,
            prompt: 'password:'
          }
        }
        return { status: 'ok', stdout: 'app-1', stderr: '', exitCode: 0, durationMs: 1 }
      }
    }
    const result = await collectDiscovery({
      runId: 'disc-prompt',
      hosts: [{ host: APP }],
      exec,
      probes: [DISCOVERY_PROBES.find(item => item.id === 'mysql-version')!, DISCOVERY_PROBES.find(item => item.id === 'identity')!],
      now: 0
    })
    expect(result.outcomes[0].status).toBe('degraded')
    expect(result.outcomes[0].reason).toContain('交互授权')
    expect(result.outcomes[1].status).toBe('ok')
  })

  it('落盘后能回放审计并生成引用实测的报告', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'discovery-pack-'))
    try {
      const exec: InspectionHostExec = {
        async execOnHost() {
          return { status: 'ok', stdout: 'app-1\nLinux 5.15.0 x86_64\n', stderr: '', exitCode: 0, durationMs: 1 }
        }
      }
      const service = new DiscoveryPackService({ dataDir: dir, sshRunner: exec, now: () => 0 })
      const run = await service.start([{ host: APP, label: '应用' }])
      expect(run.status).toBe('done')
      expect(run.ledger?.hosts[0].hostname).toBe('app-1')
      const listed = await service.list()
      expect(listed.map(item => item.id)).toContain(run.id)
      const report = await service.report(run.id, 'migrate')
      expect(report).toContain('迁移评估')
      expect(report).toContain(APP)
      const audit = parseAuditLog(await readFile(path.join(dir, 'audit', `${run.id}.jsonl`), 'utf8'))
      expect(audit.issues).toEqual([])
      expect(audit.records.length).toBe(DISCOVERY_PROBES.length)
      expect(replayAuditRecords(audit.records).mismatches).toEqual([])
      await expect(service.report(run.id, 'nope')).rejects.toThrow(/升级、扩容或迁移/)
      await expect(service.start([])).rejects.toThrow(/没有可摸排的主机/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('输出截断与脱敏', () => {
  it('口令在进入解析前被换成已隐去', () => {
    const prepared = prepareProbeText('requirepass supersecret\n', 'password=hunter2 --password letmein')
    expect(prepared.stdout).not.toContain('supersecret')
    expect(prepared.stderr).not.toContain('hunter2')
    expect(prepared.stderr).not.toContain('letmein')
    expect(prepared.stdout).toContain('已隐去')
  })
})
