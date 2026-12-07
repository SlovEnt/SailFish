/**
 * 预置巡检模板库（纯数据常量，可单测）
 *
 * 每套预置都是一份普通草稿的原料：名称 / 检查名走 i18n
 * （inspection.presets.<presetKey>.name、.checks.<checkKey>），
 * 命令与判定在这里写死。点选后由面板翻译成本地化的草稿，
 * 与自然语言生成同一口径：可改可删，保存才落库。
 *
 * 命令口径与自然语言生成一致：单行 POSIX、只读检查
 * （df / free / pgrep / awk / ping / ss 等），不含写操作。
 */

export interface InspectionPresetCheck {
  /** i18n 检查名键（inspection.presets.<presetKey>.checks.<key>） */
  key: string
  command: string
  expectContains?: string
  expectNotContains?: string
  expectNonEmpty?: boolean
}

export interface InspectionPreset {
  key: string
  checks: InspectionPresetCheck[]
}

export const INSPECTION_PRESETS: InspectionPreset[] = [
  {
    key: 'system',
    checks: [
      { key: 'disk', command: 'df -h / | tail -1', expectNotContains: '100%', expectNonEmpty: true },
      { key: 'inode', command: 'df -i / | tail -1', expectNotContains: '100%', expectNonEmpty: true },
      { key: 'memory', command: 'free -m | grep "^Mem:"', expectNonEmpty: true },
      { key: 'load', command: 'uptime', expectNonEmpty: true },
    ],
  },
  {
    key: 'timeSync',
    checks: [
      { key: 'syncStatus', command: 'timedatectl status', expectContains: 'synchronized: yes' },
      {
        key: 'ntpService',
        command: 'systemctl is-active chronyd systemd-timesyncd 2>/dev/null | grep -x active | head -1',
        expectContains: 'active',
      },
      { key: 'clock', command: "date '+%F %T %Z'", expectNonEmpty: true },
    ],
  },
  {
    key: 'processes',
    checks: [
      { key: 'sshd', command: 'pgrep -x sshd >/dev/null && echo RUNNING || echo DOWN', expectContains: 'RUNNING' },
      { key: 'cron', command: '(pgrep -x crond || pgrep -x cron) >/dev/null && echo RUNNING || echo DOWN', expectContains: 'RUNNING' },
      { key: 'rsyslog', command: 'pgrep -x rsyslogd >/dev/null && echo RUNNING || echo DOWN', expectContains: 'RUNNING' },
    ],
  },
  {
    key: 'logErrors',
    checks: [
      {
        key: 'messages',
        command: `awk '/[Ee]rror|[Pp]anic|[Ff]ailed/ {c++} END {print (c+0==0) ? "OK" : "FOUND " c}' /var/log/messages 2>/dev/null || echo OK`,
        expectContains: 'OK',
      },
      {
        key: 'kernel',
        command: `dmesg 2>/dev/null | awk '/[Ee]rror|[Ff]ail/ {c++} END {print (c+0==0) ? "OK" : "FOUND " c}'`,
        expectContains: 'OK',
      },
      {
        key: 'journal',
        command: `journalctl -p err -n 1 --no-pager 2>/dev/null | grep -q 'No entries' && echo OK || echo FOUND`,
        expectContains: 'OK',
      },
    ],
  },
  {
    key: 'network',
    checks: [
      {
        key: 'gateway',
        command: `GW=$(ip route 2>/dev/null | awk '/default/ {print $3; exit}'); [ -n "$GW" ] && ping -c 3 -W 2 "$GW" >/dev/null 2>&1 && echo OK || echo FAIL`,
        expectContains: 'OK',
      },
      {
        key: 'sshPort',
        command: `ss -tln | awk '$4 ~ /:22$/ {found=1} END {print found ? "OK" : "MISSING"}'`,
        expectContains: 'OK',
      },
      {
        key: 'dns',
        command: 'getent hosts $(hostname) >/dev/null && echo OK || echo FAIL',
        expectContains: 'OK',
      },
    ],
  },
]
