import { describe, expect, it } from 'vitest'
import { buildSoftwareDeployRunbook, formatDeployRunbook } from '../deploy-runbook'

describe('软件部署四步清单', () => {
  it('按顺序包含预检、备份分发、幂等安装、探活回滚', () => {
    const runbook = buildSoftwareDeployRunbook({
      appName: 'billing',
      version: '1.4.0',
      packagePath: '/tmp/billing-1.4.0.tar.gz',
      remoteDir: '/opt/billing',
      serviceName: 'billing',
      port: 8080,
      configPaths: ['/etc/billing/app.conf'],
      hosts: ['s1', 's2'],
    })
    expect(runbook.steps.map(step => step.id)).toEqual([
      'precheck',
      'backup-and-distribute',
      'install',
      'verify-and-rollback',
    ])
    const text = formatDeployRunbook(runbook)
    expect(text).toContain('uname -a')
    expect(text).toContain('df -h')
    expect(text).toContain(':8080')
    expect(text).toContain('/etc/billing/app.conf')
    expect(text).toContain('sftp_put')
    expect(text).toContain('only_failed_ids')
    expect(text).toContain('mkdir -p')
    expect(text).toContain('curl -fsS')
    expect(text).toContain('systemctl stop')
    expect(text).toContain('hosts: s1,s2')
  })

  it('没有端口时用服务状态做探活', () => {
    const runbook = buildSoftwareDeployRunbook({
      appName: 'agent',
      remoteDir: '/opt/agent',
      healthcheck: 'curl -fsS http://127.0.0.1:9/health',
    })
    expect(runbook.steps[3].commands[0]).toBe('curl -fsS http://127.0.0.1:9/health')
  })
})
