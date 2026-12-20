import type { ToolExecutorConfig, AgentConfig, ToolResult } from '../../tools/types'
import { buildSoftwareDeployRunbook, formatDeployRunbook } from '../../../ops-safety/deploy-runbook'

export async function executeSoftwareDeployTool(
  toolName: string,
  _ptyId: string,
  args: Record<string, unknown>,
  _toolCallId: string,
  _config: AgentConfig,
  _executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (toolName !== 'deploy_runbook') {
    return { success: false, output: '', error: `未知的部署工具: ${toolName}` }
  }
  const appName = typeof args.app_name === 'string' ? args.app_name.trim() : ''
  const remoteDir = typeof args.remote_dir === 'string' ? args.remote_dir.trim() : ''
  if (!appName || !remoteDir) {
    return { success: false, output: '', error: 'app_name 和 remote_dir 都要写' }
  }
  if (!remoteDir.startsWith('/')) {
    return { success: false, output: '', error: 'remote_dir 要写远端绝对路径' }
  }
  const configPaths = Array.isArray(args.config_paths)
    ? args.config_paths.filter((item): item is string => typeof item === 'string')
    : []
  const hosts = Array.isArray(args.hosts)
    ? args.hosts.filter((item): item is string => typeof item === 'string')
    : []
  const runbook = buildSoftwareDeployRunbook({
    appName,
    version: typeof args.version === 'string' ? args.version : undefined,
    packagePath: typeof args.package_path === 'string' ? args.package_path : undefined,
    remoteDir,
    serviceName: typeof args.service_name === 'string' ? args.service_name : undefined,
    port: typeof args.port === 'number' ? args.port : undefined,
    configPaths,
    healthcheck: typeof args.healthcheck === 'string' ? args.healthcheck : undefined,
    hosts,
  })
  return { success: true, output: formatDeployRunbook(runbook) }
}
