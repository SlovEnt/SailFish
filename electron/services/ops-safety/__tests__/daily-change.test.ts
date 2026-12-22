import { describe, expect, it } from 'vitest'
import { detectCatastrophicCommand, reviewDailyOpsCommand, wrapWithBackup } from '../daily-change'
import { evaluateCommand } from '../../inspection-pack/inspection-guard'

const CTX = {
  runId: 't',
  sandboxDir: '/tmp/sailfish-insp-t',
}

describe('日常运维变更护栏', () => {
  it('灾难命令直接拒绝，巡检守卫同样拒绝', () => {
    const samples = [
      'rm -rf /',
      'rm -rf /*',
      "sudo rm -rf /",
      "bash -c 'rm -rf /'",
      'dd if=/dev/zero of=/dev/sda bs=1M',
      'mkfs.ext4 /dev/sdb',
      'wipefs -a /dev/nvme0n1',
      ':(){ :|:& };:',
    ]
    for (const command of samples) {
      expect(detectCatastrophicCommand(command), command).not.toBeNull()
      expect(reviewDailyOpsCommand(command).decision, command).toBe('block')
      expect(evaluateCommand(command, CTX).decision, command).toBe('block')
    }
  })

  it('普通删除和查看不当成灾难', () => {
    expect(detectCatastrophicCommand('rm -rf /data/app/cache')).toBeNull()
    expect(reviewDailyOpsCommand('ls /opt').decision).toBe('allow')
    expect(reviewDailyOpsCommand("sed -n '1,20p' /var/log/app.log").decision).toBe('allow')
  })

  it('原地改文件会生成备份前置和失败回退命令', () => {
    const review = reviewDailyOpsCommand("sed -i 's/a/b/' /etc/app.conf", new Date('2026-12-20T01:02:03Z'))
    expect(review.decision).toBe('backup')
    expect(review.files).toEqual(['/etc/app.conf'])
    expect(review.backupPaths[0]).toContain('/etc/app.conf.sailfish-bak-')
    expect(review.rollbackCommands[0]).toContain('cp -a --')
    const wrapped = wrapWithBackup("sed -i 's/a/b/' /etc/app.conf", review)
    expect(wrapped).toContain('sailfish-prechange-backup')
    expect(wrapped).toContain('cp -a --')
    expect(wrapped).toContain('sailfish-rollback')
    // 必须包进子 shell：裸 exit 在交互终端里会退出登录 shell、断开 SSH（2026-12-22 实测回归）
    expect(wrapped.startsWith('( ')).toBe(true)
    expect(wrapped.endsWith(' )')).toBe(true)
    expect(wrapWithBackup(wrapped, review)).toBe(wrapped)
  })

  it('重定向和 tee 也备份目标文件', () => {
    expect(reviewDailyOpsCommand('echo x > /etc/app.conf').files).toEqual(['/etc/app.conf'])
    expect(reviewDailyOpsCommand('echo x > /dev/null').decision).toBe('allow')
    expect(reviewDailyOpsCommand('printf hi | tee /opt/app/env').files).toEqual(['/opt/app/env'])
  })

  it('装包和重启不拦，只给回退说明', () => {
    const install = reviewDailyOpsCommand('apt-get install -y nginx')
    expect(install.decision).toBe('advise')
    expect(install.detail).toContain('包管理器')
    const restart = reviewDailyOpsCommand('systemctl restart nginx')
    expect(restart.decision).toBe('advise')
    expect(restart.prelude).toBe('')
  })
})
