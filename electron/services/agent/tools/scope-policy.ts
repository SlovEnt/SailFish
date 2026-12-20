/**
 * 作用域分类。
 *
 * 锁定后，工具必须能归到下面某一类，否则拒绝执行：
 * - declared：工具自己的 _meta 写了 hostScope / scopeCheck / scopePathFields
 * - exempt：不对本机目录、远程主机或桌面动手
 * - desktop：操作本机桌面或浏览器，锁了目录或移出本机时拒绝
 * - local-files：参数里的本机路径必须落在锁定目录内
 * - unclassified：MCP、插件，以及任何没归类的工具。锁定后拒绝。
 *
 * 没锁过作用域时，调用方不会来问这里。
 */
import type { ToolMeta } from '../tools'

export type ScopePolicy =
  | { kind: 'exempt' }
  | { kind: 'declared' }
  | { kind: 'desktop' }
  | { kind: 'local-files'; fields: string[]; requireWhenDirLocked: boolean }
  | { kind: 'unclassified' }

const DESKTOP_PREFIXES = ['cua_', 'browser_']

const LOCAL_FILE_PREFIXES: Array<{ prefix: string; fields: string[] }> = [
  { prefix: 'word_', fields: ['path', 'markdown_path', 'output_path', 'output'] },
  { prefix: 'excel_', fields: ['path', 'markdown_path', 'output'] },
  { prefix: 'ppt_', fields: ['path', 'output'] },
  { prefix: 'pdf_', fields: ['path'] },
  { prefix: 'code_', fields: ['path'] },
]

/** 名字对不上前缀、但会读或写本机路径的工具 */
const LOCAL_FILE_TOOLS: Record<string, { fields: string[]; requireWhenDirLocked?: boolean }> = {
  generate_chart: { fields: ['data_file'] },
  render_echarts_option: { fields: ['option_file'] },
  inspect_chart_file: { fields: ['path'], requireWhenDirLocked: true },
  email_download_attachment: { fields: ['save_dir'], requireWhenDirLocked: true },
  skill_install_local: { fields: ['source_path'], requireWhenDirLocked: true },
  add_knowledge: { fields: ['path'] },
  feishu_write: { fields: ['file_path'] },
  dingtalk_write: { fields: ['file_path'] },
  wecom_write: { fields: ['file_path'] },
  send_to_chat: { fields: ['file_path'], requireWhenDirLocked: true },
  manage_workbench_artifacts: { fields: ['path'] },
}

/**
 * 明确不碰本机目录、远程主机和桌面的内置工具。
 * 新工具不在这张表里、也没有作用域元数据时，锁定后拒绝。
 */
const EXEMPT_TOOLS = new Set([
  'skill', 'load_skill', 'unload_skill', 'load_user_skill',
  'web_search', 'web_fetch',
  'goal', 'await_exec', 'ask_user', 'plan', 'create_plan', 'update_plan', 'clear_plan',
  'recall', 'recall_task', 'deep_recall', 'search_history',
  'followup_agent', 'wait_agents', 'interrupt_agent', 'team_say',
  'list_ssh_sessions', 'talk_to_user', 'await_file_transfer',
  'context', 'check_context', 'compress_context', 'recall_compressed', 'manage_memory',
  'search_knowledge', 'list_knowledge', 'focus_knowledge_folder', 'get_knowledge_doc',
  'remove_knowledge', 'archive_create_folder', 'archive_move', 'archive_rename_folder', 'archive_delete_folder',
  'contact_search', 'contact_list', 'contact_add', 'contact_update', 'contact_delete',
  'todo_list', 'todo_create', 'todo_update', 'todo_complete', 'todo_delete',
  'watch_list', 'watch_create', 'watch_update', 'watch_delete', 'watch_toggle', 'watch_trigger', 'watch_history', 'watch_state_update',
  'calendar_connect', 'calendar_list', 'calendar_create', 'calendar_update', 'calendar_delete',
  'calendar_todo_list', 'calendar_todo_create', 'calendar_todo_update', 'calendar_todo_delete',
  'email_connect', 'email_list', 'email_read', 'email_search', 'email_send', 'email_delete',
  'personality_get', 'personality_craft', 'personality_preview', 'soul_craft',
  'config_list', 'config_get', 'config_set', 'im_connect',
  'email_verify', 'email_account_add', 'email_account_delete',
  'calendar_verify', 'calendar_account_add', 'calendar_account_delete',
  'config_mcp_server_add', 'config_mcp_server_update', 'config_mcp_server_delete',
  'config_ai_profile', 'config_ssh_session', 'config_web_search',
  'feishu_read', 'dingtalk_read', 'wecom_read',
  'skill_create', 'skill_list', 'skill_delete', 'skill_update', 'skill_get_path',
  'skill_market_search', 'skill_preview', 'skill_market_install',
  'skill_set_env', 'skill_list_env', 'skill_delete_env',
  'list_workbench_artifacts',
  'wait',
  'mcp_load',
  'deploy_runbook',
])

export function hasDeclaredScope(meta: ToolMeta | undefined): boolean {
  if (!meta) return false
  if (meta.scopeExempt) return true
  if (meta.hostScope) return true
  if (meta.scopeCheck) return true
  return Array.isArray(meta.scopePathFields) && meta.scopePathFields.length > 0
}

export function resolveScopePolicy(toolName: string, meta: ToolMeta | undefined): ScopePolicy {
  if (meta?.scopeExempt) return { kind: 'exempt' }
  if (meta && (meta.hostScope || meta.scopeCheck || (meta.scopePathFields && meta.scopePathFields.length > 0))) {
    return { kind: 'declared' }
  }
  if (toolName.startsWith('mcp_') || toolName.startsWith('plugin_')) return { kind: 'unclassified' }
  if (DESKTOP_PREFIXES.some(prefix => toolName.startsWith(prefix))) return { kind: 'desktop' }
  const named = LOCAL_FILE_TOOLS[toolName]
  if (named && named.fields.length > 0) {
    return { kind: 'local-files', fields: named.fields, requireWhenDirLocked: named.requireWhenDirLocked === true }
  }
  const prefixed = LOCAL_FILE_PREFIXES.find(item => toolName.startsWith(item.prefix))
  if (prefixed) return { kind: 'local-files', fields: prefixed.fields, requireWhenDirLocked: true }
  if (EXEMPT_TOOLS.has(toolName)) return { kind: 'exempt' }
  return { kind: 'unclassified' }
}
