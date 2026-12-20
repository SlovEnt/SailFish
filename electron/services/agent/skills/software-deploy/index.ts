/**
 * 软件安装部署技能。
 * 四步清单由 deploy_runbook 按参数生成；执行仍走命令工具和 sftp_put。
 */
import { registerSkill } from '../registry'
import type { Skill } from '../types'
import { softwareDeployTools } from './tools'

const softwareDeploySkill: Skill = {
  id: 'software-deploy',
  name: '软件安装部署',
  description: '生成软件安装的四步清单：装前预检、备份与安装包分发、幂等安装、装后探活和失败回滚。清单本身不改机器，执行时用命令工具和 sftp_put。',
  tools: softwareDeployTools,
  content: [
    '这个技能提供 `deploy_runbook`。它按应用名、远端安装目录，以及可选的版本、安装包、端口、服务名、配置路径和主机，返回四步清单。',
    '四步分别是：装前环境预检（系统版本、磁盘、端口、依赖、已有进程）、配置和旧版本备份并分发安装包、幂等安装与配置变更、装后探活以及失败时用备份回滚。',
    '清单里的命令和上传需要再用命令工具或 `sftp_put` 执行。多台主机用 `sftp_put` 的 targets；失败主机放进 only_failed_ids 可以只重跑那些主机。',
    '锁了主机时，远端写入只落在部署目录或本场 remoteDirectories 里。写入 /proc、/sys、/dev、/boot 会被拒绝。原地改文件的命令会在执行前留下一份 `.sailfish-bak-` 备份，失败输出里带有回退命令。',
  ].join('\n\n'),
}

registerSkill(softwareDeploySkill)

export { softwareDeploySkill }
