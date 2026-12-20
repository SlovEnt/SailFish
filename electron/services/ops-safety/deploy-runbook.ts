/**
 * 软件安装部署的四步闭环。工具只生成可执行的步骤清单，真正动手仍走
 * sftp_put / 命令工具上的路径白名单、作用域守卫和变更备份。
 */

export interface DeployRunbookInput {
  appName: string
  version?: string
  /** 本地安装包绝对路径。分发步骤会引用它。 */
  packagePath?: string
  /** 远端安装目录，绝对路径 */
  remoteDir: string
  serviceName?: string
  port?: number
  /** 变更前要备份的远端配置文件 */
  configPaths?: string[]
  /** 装后探活命令；缺省时若给了端口则用本机 curl */
  healthcheck?: string
  hosts?: string[]
}

export interface DeployRunbookStep {
  id: 'precheck' | 'backup-and-distribute' | 'install' | 'verify-and-rollback'
  title: string
  commands: string[]
  notes: string[]
}

export interface DeployRunbook {
  appName: string
  hosts: string[]
  steps: DeployRunbookStep[]
}

export function buildSoftwareDeployRunbook(input: DeployRunbookInput): DeployRunbook {
  const app = input.appName.trim() || 'app'
  const remoteDir = input.remoteDir.trim()
  const version = input.version?.trim()
  const service = input.serviceName?.trim() || app
  const configs = (input.configPaths ?? []).map(p => p.trim()).filter(Boolean)
  const hosts = (input.hosts ?? []).map(h => h.trim()).filter(Boolean)
  const packageBase = input.packagePath ? baseName(input.packagePath) : ''
  const remotePackage = packageBase ? `${remoteDir.replace(/\/$/, '')}/${packageBase}` : ''
  const port = typeof input.port === 'number' && input.port > 0 ? input.port : undefined

  const precheck: string[] = [
    'uname -a',
    'cat /etc/os-release',
    `df -h ${shellQuote(remoteDir)}`,
    'id',
  ]
  if (port) precheck.push(`ss -lnt | awk 'NR==1 || $4 ~ /:${port}$/'`)
  precheck.push(`ps -ef | awk 'NR==1 || $0 ~ /${escapeAwk(service)}/'`)
  if (input.packagePath) {
    precheck.push('command -v tar || command -v unzip || true')
  }

  const backup: string[] = []
  for (const config of configs) {
    backup.push(`if [ -e ${shellQuote(config)} ]; then cp -a -- ${shellQuote(config)} ${shellQuote(`${config}.sailfish-bak-$(date -u +%Y%m%dT%H%M%SZ)`)}; fi`)
  }
  if (remoteDir) {
    backup.push(`if [ -d ${shellQuote(remoteDir)} ]; then cp -a -- ${shellQuote(remoteDir)} ${shellQuote(`${remoteDir}.sailfish-bak-$(date -u +%Y%m%dT%H%M%SZ)`)}; fi`)
  }
  if (input.packagePath && remotePackage) {
    const targetNote = hosts.length > 0 ? hosts.join(',') : '当前 SSH 主机'
    backup.push(`# 用 sftp_put 把 ${input.packagePath} 分发到 ${targetNote}:${remotePackage}。多台主机用 targets，失败后用 only_failed_ids 只重跑失败主机。`)
  }

  const install: string[] = [
    `mkdir -p -- ${shellQuote(remoteDir)}`,
  ]
  if (remotePackage) {
    install.push(`test -f ${shellQuote(remotePackage)}`)
    if (packageBase.endsWith('.tar.gz') || packageBase.endsWith('.tgz')) {
      install.push(`tar -xzf ${shellQuote(remotePackage)} -C ${shellQuote(remoteDir)}`)
    } else if (packageBase.endsWith('.zip')) {
      install.push(`unzip -n ${shellQuote(remotePackage)} -d ${shellQuote(remoteDir)}`)
    }
  }
  install.push(`# 安装与配置保持幂等：单元文件和配置先写到临时路径，校验后再安装到目标路径。版本${version ? ` ${version}` : ''}已在包名或目录中体现时，重复执行应得到同一结果。`)
  if (service) {
    install.push(`systemctl daemon-reload && systemctl enable --now ${shellQuote(service)} || true`)
  }

  const health = input.healthcheck?.trim()
    || (port ? `curl -fsS --max-time 5 http://127.0.0.1:${port}/` : `systemctl is-active ${shellQuote(service)}`)
  const rollback: string[] = [
    health,
    `# 探活失败时：停掉 ${service}，把 .sailfish-bak-* 备份拷回原路径，再启动变更前的版本。`,
  ]
  if (service) {
    rollback.push(`systemctl stop ${shellQuote(service)} || true`)
  }
  for (const config of configs) {
    rollback.push(`# 恢复 ${config}：cp -a -- ${config}.sailfish-bak-<时间> ${config}`)
  }
  if (remoteDir) {
    rollback.push(`# 恢复安装目录：rm -rf ${remoteDir} && cp -a -- ${remoteDir}.sailfish-bak-<时间> ${remoteDir}`)
  }
  if (service) rollback.push(`systemctl start ${shellQuote(service)} || true`)

  return {
    appName: app,
    hosts,
    steps: [
      {
        id: 'precheck',
        title: '装前环境预检',
        commands: precheck,
        notes: ['看系统版本、安装目录所在磁盘剩余空间、端口是否已被占用、依赖命令是否存在、同名进程是否已在跑。'],
      },
      {
        id: 'backup-and-distribute',
        title: '配置与旧版本备份、安装包分发',
        commands: backup,
        notes: ['已有配置和安装目录先复制备份，再分发安装包。备份文件名带 sailfish-bak 和时间。'],
      },
      {
        id: 'install',
        title: '幂等安装与配置变更',
        commands: install,
        notes: ['重复执行应落到同一版本。写配置前目标若已存在，命令工具会自动再留一份备份。'],
      },
      {
        id: 'verify-and-rollback',
        title: '装后探活与失败回滚',
        commands: [health, ...rollback.slice(1)],
        notes: ['探活失败就停服务、用备份恢复配置和安装目录，再启动。不要在探活成功后删除备份。'],
      },
    ],
  }
}

export function formatDeployRunbook(runbook: DeployRunbook): string {
  const lines = [`app: ${runbook.appName}`]
  if (runbook.hosts.length > 0) lines.push(`hosts: ${runbook.hosts.join(',')}`)
  runbook.steps.forEach((step, index) => {
    lines.push('')
    lines.push(`${index + 1}. ${step.title} (${step.id})`)
    for (const note of step.notes) lines.push(`note: ${note}`)
    for (const command of step.commands) lines.push(`- ${command}`)
  })
  return lines.join('\n')
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function baseName(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return slash >= 0 ? filePath.slice(slash + 1) : filePath
}

function escapeAwk(value: string): string {
  return value.replace(/[\\/[\]().*+?^$|]/g, '\\$&')
}
