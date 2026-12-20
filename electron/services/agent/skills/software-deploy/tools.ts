/**
 * 软件安装部署技能的工具定义。
 * 工具只返回四步清单，不代替 sftp_put 和命令工具动手。
 */
import type { ToolDefinitionWithMeta } from '../../tools'

export const softwareDeployTools: ToolDefinitionWithMeta[] = [
  {
    type: 'function',
    function: {
      name: 'deploy_runbook',
      description: `根据应用名、安装目录和可选的端口、服务名、配置路径、安装包，返回软件安装的四步清单：装前预检、备份与分发、幂等安装、装后探活与回滚。

清单里的命令需要再交给现有的命令工具或 sftp_put 执行。本工具本身不连接主机，也不改文件。`,
      parameters: {
        type: 'object',
        properties: {
          app_name: { type: 'string', description: '应用名称' },
          version: { type: 'string', description: '要安装的版本（可选）' },
          package_path: { type: 'string', description: '本机安装包绝对路径（可选）' },
          remote_dir: { type: 'string', description: '远端安装目录，绝对路径' },
          service_name: { type: 'string', description: 'systemd 服务名（可选，缺省用应用名）' },
          port: { type: 'number', description: '探活端口（可选）' },
          config_paths: {
            type: 'array',
            items: { type: 'string' },
            description: '变更前要备份的远端配置文件绝对路径',
          },
          healthcheck: { type: 'string', description: '装后探活命令（可选）。不传时，有端口则 curl 本机该端口，否则看服务是否 active' },
          hosts: {
            type: 'array',
            items: { type: 'string' },
            description: '要分发到的已存 SSH 会话 id（可选）',
          },
        },
        required: ['app_name', 'remote_dir'],
      },
    },
    _meta: {
      scopeExempt: true,
      parallelizable: true,
    },
  },
]
