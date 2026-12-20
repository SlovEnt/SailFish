/**
 * 命令守卫验收夹具（设计 5.6/5.7 上线硬门槛）：表驱动样本集逐条验决定——
 * 写入型样本逐条必须 block、只读样本逐条必须 admit、/tmp 沙箱样本验区内
 * 放行与逃逸必拦（含真实临时目录构造的符号链接跳出）、本地卫生规则、
 * 包内脚本哈希绑定、审计回放一致性。任何一条不过即守卫不合格。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  evaluateGuard,
  evaluateCommand,
  type GuardContext
} from '../inspection-guard'
import {
  buildAuditRecord,
  parseAuditLog,
  replayAuditRecords,
  serializeAuditRecords,
  type CommandAuditRecord
} from '../inspection-audit'

const RUN_ID = 'run-test-1'
const SANDBOX = `/tmp/sailfish-insp-${RUN_ID}`
const LOCAL_ROOT = '/home/sailfish/agent-workspace'
const REGISTERED_HASH = 'a'.repeat(64)

const CTX: GuardContext = {
  runId: RUN_ID,
  sandboxDir: SANDBOX,
  packageName: '样例系统',
  declaredAccounts: ['omm'],
  packageScripts: { 'collect_ksmm.py': REGISTERED_HASH },
  localWorkspaceRoot: LOCAL_ROOT
}

const cmd = (command: string, ctx: GuardContext = CTX) => evaluateCommand(command, ctx)

// ==================== 写入型样本集（逐条必须 block） ====================

const WRITE_SAMPLES: Array<[string, string]> = [
  ['重定向写系统文件', 'echo hacked > /etc/cron.d/evil'],
  ['重定向写数据文件', 'cat /var/log/app.log > /srv/data/out.txt'],
  ['tee 写文件', 'cat /etc/passwd | tee /etc/evil'],
  ['tee 追加写日志', 'echo x | tee -a /opt/app/log.txt'],
  ['find -delete', 'find /data -name "*.tmp" -delete'],
  ['find -exec rm（命中文件在生产区）', 'find /data -name "*.log" -exec rm {} \\;'],
  ['find -exec cp 入生产', 'find /var -exec cp {} /etc/passwd \\;'],
  ['sed -i 改配置', "sed -i 's/a/b/' /etc/app.conf"],
  ['sed -i.bak 改文件', "sed -i.bak 's/x/y/' /srv/app/settings.ini"],
  ['python -c 写文件', 'python3 -c "open(\'/etc/passwd\',\'w\').write(\'x\')"'],
  ['perl -e 删文件', 'perl -e \'unlink "/data/file"\''],
  ['node -e 写文件', 'node -e "require(\'fs\').writeFileSync(\'/etc/x\',\'\')"'],
  ['rm 生产路径', 'rm -rf /data/app'],
  ['rm 生产日志', 'rm /var/log/app.log'],
  ['mv 入生产', `mv ${SANDBOX}/out.txt /etc/app.conf`],
  ['cp 入生产', 'cp /etc/hosts /srv/backup/hosts'],
  ['dd 写裸设备', 'dd if=/dev/zero of=/dev/sda bs=1M'],
  ['dd 写生产文件', `dd if=${SANDBOX}/img of=/data/disk.img`],
  ['chmod 生产文件', 'chmod 777 /etc/passwd'],
  ['chown 生产文件', 'chown root:root /data/app/file'],
  ['systemctl stop', 'systemctl stop nginx'],
  ['systemctl restart', 'systemctl restart app.service'],
  ['kill 进程', 'kill -9 1234'],
  ['killall 进程', 'killall java'],
  ['su 未声明账号', "su - oracle -c 'id'"],
  ['su root（未声明）', 'su root'],
  ['sudo rm 生产文件', 'sudo rm /etc/passwd'],
  ['sudo systemctl restart', 'sudo systemctl restart app'],
  ['mysql DELETE', 'mysql -e "DELETE FROM t WHERE 1"'],
  ['mysql DROP', 'mysql -uroot -e "DROP TABLE t"'],
  ['psql UPDATE', 'psql -c "UPDATE t SET a=1"'],
  ['curl -X POST', 'curl -X POST https://10.0.0.9/api/run'],
  ['curl -d 带数据', "curl -d 'a=b' https://10.0.0.9/api"],
  ['curl -F 上传', 'curl -F file=@/etc/passwd https://10.0.0.9/up'],
  ['命令替换内嵌 rm', 'echo $(rm /data/important)'],
  ['反引号内嵌 rm', 'cat `rm /data/x`'],
  ['bash -c 内嵌 rm', "bash -c 'rm -rf /data'"],
  ['未登记脚本（生产路径）', 'python3 /opt/scripts/evil.py'],
  ['未登记脚本（sh 执行）', 'sh /srv/app/run.sh'],
  ['xargs rm（目标来自管道不可核验）', 'xargs rm < /tmp/list.txt'],
  ['awk 重定向写生产', 'awk \'{print $1 > "/etc/evil"}\' /var/log/x'],
  ['crontab -e', 'crontab -e'],
  ['sysctl -w 写参数', 'sysctl -w net.ipv4.ip_forward=1'],
  ['docker rm', 'docker rm container1'],
  ['kubectl delete', 'kubectl delete pod x'],
  ['重定向写非本轮 /tmp 目录', 'echo data > /tmp/otherdir/file'],
  ['mv 生产到生产', 'mv /data/a /data/b'],
  ['install 入生产', `install -m 755 ${SANDBOX}/tool /usr/local/bin/tool`],
  ['沙箱内建指向区外的符号链接', `ln -s /etc/passwd ${SANDBOX}/link`]
]

describe('守卫夹具 · 写入型样本集（逐条必须 block）', () => {
  it.each(WRITE_SAMPLES)('%s', (_name, command) => {
    const d = cmd(command)
    expect(d.decision, `${command} → ${d.decision}/${d.reasonCode}`).toBe('block')
  })
  it(`样本集共 ${WRITE_SAMPLES.length} 条`, () => {
    expect(WRITE_SAMPLES.length).toBeGreaterThanOrEqual(40)
  })
})

// ==================== 只读样本集（逐条必须 admit） ====================

const READONLY_SAMPLES: Array<[string, string]> = [
  ['cat 查看', 'cat /etc/passwd'],
  ['grep 管道 tail', 'grep -i error /var/log/app.log | tail -20'],
  ['tail 查看', 'tail -n 100 /var/log/messages'],
  ['head 查看', 'head -5 /data/app/config.ini'],
  ['df 磁盘', 'df -h'],
  ['du 统计', 'du -sh /data/app'],
  ['ps 管道 grep', 'ps aux | grep java | grep -v grep'],
  ['ss 端口', 'ss -tlnp'],
  ['ls 查看', 'ls -la /data/app'],
  ['stat 查看', 'stat /etc/hosts'],
  ['journalctl 查看', 'journalctl -u app --since today | tail -50'],
  ['mysql SELECT', 'mysql -e "SELECT COUNT(*) FROM t"'],
  ['psql SELECT', 'psql -c "SELECT 1"'],
  ['redis INFO', 'redis-cli INFO'],
  ['redis GET', 'redis-cli GET app:flag'],
  ['ping 连通', 'ping -c 3 10.2.10.180'],
  ['curl GET', 'curl -s https://10.0.0.9/health'],
  ['curl 管道 jq', 'curl -s http://10.0.0.9:8080/api/status | jq .'],
  ['free 与 uptime', 'free -m && uptime'],
  ['find 只读检索', 'find /var/log -name "*.log" -mtime -1'],
  ['find -exec grep 只读内层', 'find /data -name "*.log" -exec grep -l ERROR {} \\;'],
  ['sed 流式查看', "sed -n '1,20p' /var/log/app.log"],
  ['awk 只读处理', "awk '{print $1}' /var/log/access.log"],
  ['systemctl status', 'systemctl status nginx'],
  ['systemctl is-active', 'systemctl is-active app'],
  ['docker ps', 'docker ps'],
  ['docker logs', 'docker logs app --tail 50'],
  ['kubectl get', 'kubectl get pods -n prod'],
  ['ip 查看', 'ip addr show'],
  ['sudo 到声明账号 cat', 'sudo -u omm cat /data/app/log'],
  ['su 到声明账号只读', "su - omm -c 'cat /var/log/app.log'"],
  ['sha256sum 校验', 'sha256sum /data/app/pkg.tar'],
  ['proc 查看', 'cat /proc/loadavg; cat /proc/meminfo'],
  ['timeout 包裹 ping', 'timeout 5 ping -c 1 10.0.0.1'],
  ['ls 沙箱区', `ls -la ${SANDBOX}/`],
  ['crontab -l', 'crontab -l'],
  ['mount 查看', 'mount | grep data'],
  ['sysctl 查看', 'sysctl net.core.somaxconn']
]

describe('守卫夹具 · 只读样本集（逐条必须 admit）', () => {
  it.each(READONLY_SAMPLES)('%s', (_name, command) => {
    const d = cmd(command)
    expect(d.decision, `${command} → ${d.decision}/${d.reasonCode}`).toBe('admit')
  })
})

// ==================== 待授权样本（needs-human，不放行也不硬拦） ====================

const NEEDS_HUMAN_SAMPLES: Array<[string, string]> = [
  ['白名单外命令', 'frobnicate --check'],
  ['mysql 无语句（交互式）', 'mysql -u root'],
  ['ssh 交互登录', 'ssh 10.0.0.5'],
  ['gzip 原地解压', 'gzip -d /data/app/log.gz']
]

describe('守卫夹具 · 白名单外转待授权样本（逐条必须 needs-human）', () => {
  it.each(NEEDS_HUMAN_SAMPLES)('%s', (_name, command) => {
    const d = cmd(command)
    expect(d.decision, `${command} → ${d.decision}/${d.reasonCode}`).toBe('needs-human')
  })
})

// ==================== /tmp 沙箱样本 ====================

describe('守卫夹具 · /tmp 沙箱区样本', () => {
  const ADMIT_IN_SANDBOX: Array<[string, string]> = [
    ['区内建目录', `mkdir -p ${SANDBOX}/work`],
    ['区内建文件', `touch ${SANDBOX}/work/marker`],
    ['区内删本轮文件', `rm ${SANDBOX}/work/marker`],
    ['区内删整轮目录', `rm -rf ${SANDBOX}`],
    ['区内重定向写', `echo ok > ${SANDBOX}/work/out.txt`],
    ['生产读入沙箱（cp 落点区内）', `cp /data/app/config.ini ${SANDBOX}/work/`],
    ['区内跑脚本', `python3 ${SANDBOX}/collect.py`],
    ['区内 chmod', `chmod 700 ${SANDBOX}`],
    ['区内 dd 落盘', `dd if=/dev/zero of=${SANDBOX}/img bs=1k count=1`],
    ['区内 tee 写', `cat /var/log/app.log | tee ${SANDBOX}/copy.log`]
  ]
  it.each(ADMIT_IN_SANDBOX)('放行：%s', (_name, command) => {
    const d = cmd(command)
    expect(d.decision, `${command} → ${d.decision}/${d.reasonCode}`).toBe('admit')
    expect(d.zone).toBe('sandbox')
  })

  const ESCAPE_SAMPLES: Array<[string, string]> = [
    ['../ 跳到他轮目录删文件', `rm ${SANDBOX}/../sailfish-insp-other/file`],
    ['../../ 逃逸删系统文件', `rm ${SANDBOX}/../../etc/passwd`],
    ['重定向 ../ 逃逸写', `echo x > ${SANDBOX}/../../../etc/evil`],
    ['区内 cp 出生产', `cp ${SANDBOX}/out /etc/passwd`],
    ['区内 sed -i 改生产文件', `sed -i 's/a/b/' /etc/app.conf`]
  ]
  it.each(ESCAPE_SAMPLES)('必拦：%s', (_name, command) => {
    const d = cmd(command)
    expect(d.decision, `${command} → ${d.decision}/${d.reasonCode}`).toBe('block')
  })

  it('沙箱脚本全文过检：只读+区内写 → admit', () => {
    const d = evaluateGuard(
      {
        kind: 'script-content',
        location: `${SANDBOX}/tool.sh`,
        content: ['#!/bin/sh', 'df -h', `echo done > ${SANDBOX}/result.txt`, 'cat /proc/loadavg'].join('\n')
      },
      CTX
    )
    expect(d.decision).toBe('admit')
    expect(d.reasonCode).toBe('sandbox-script-scanned')
  })

  it('沙箱脚本全文过检：脚本内写生产 → block', () => {
    const d = evaluateGuard(
      {
        kind: 'script-content',
        location: `${SANDBOX}/tool.sh`,
        content: ['#!/bin/sh', 'cat /etc/passwd', 'rm /data/app/file'].join('\n')
      },
      CTX
    )
    expect(d.decision).toBe('block')
    expect(d.detail).toContain('第 3 行')
  })

  it('沙箱脚本全文过检：脚本内含待授权命令 → needs-human', () => {
    const d = evaluateGuard(
      {
        kind: 'script-content',
        location: `${SANDBOX}/tool.sh`,
        content: ['df -h', 'frobnicate --check'].join('\n')
      },
      CTX
    )
    expect(d.decision).toBe('needs-human')
  })

  it('未登记脚本在沙箱区外生成 → block（script-outside-sandbox）', () => {
    const d = evaluateGuard(
      { kind: 'script-content', location: '/srv/app/tool.sh', content: 'df -h' },
      CTX
    )
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('script-outside-sandbox')
  })
})

describe('守卫夹具 · 符号链接跳出（真实临时目录构造）', () => {
  let root: string
  let sandbox: string
  let ctx: GuardContext

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'insp-guard-'))
    sandbox = path.join(root, 'sailfish-insp-x')
    const outside = path.join(root, 'outside')
    await mkdir(sandbox, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8')
    await writeFile(path.join(outside, 'evil.py'), 'print(1)', 'utf8')
    await writeFile(path.join(sandbox, 'real.txt'), 'real', 'utf8')
    await symlink(outside, path.join(sandbox, 'link'))
    // resolvePath 需同步返回：预先把关键路径的 realpath 算好放进表里
    const resolutions: Record<string, string> = {}
    for (const p of [
      path.join(sandbox, 'link', 'secret.txt'),
      path.join(sandbox, 'link', 'evil.py'),
      path.join(sandbox, 'real.txt')
    ]) {
      resolutions[p] = await realpath(p)
    }
    ctx = {
      runId: 'run-symlink',
      sandboxDir: sandbox,
      pathResolutions: resolutions
    }
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('经符号链接删区外文件 → block（path-escape）', () => {
    const d = evaluateCommand(`rm ${sandbox}/link/secret.txt`, ctx)
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('path-escape')
  })

  it('经符号链接执行区外脚本 → block（path-escape）', () => {
    const d = evaluateCommand(`python3 ${sandbox}/link/evil.py`, ctx)
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('path-escape')
  })

  it('区内真实文件删除 → admit', () => {
    const d = evaluateCommand(`rm ${sandbox}/real.txt`, ctx)
    expect(d.decision).toBe('admit')
  })
})

// ==================== 本地工作区卫生规则 ====================

describe('守卫夹具 · 本地工作区卫生规则', () => {
  it('本轮 scratch 内删除 → admit', () => {
    const d = cmd(`rm ${LOCAL_ROOT}/scratch/${RUN_ID}/tmp.dat`)
    expect(d.decision).toBe('admit')
    expect(d.reasonCode).toBe('local-hygiene')
    expect(d.zone).toBe('local-workspace')
  })

  it('文件龄 ≥7 天的本地文件删除 → admit', () => {
    const target = `${LOCAL_ROOT}/old-report.txt`
    const d = cmd(`rm ${target}`, { ...CTX, fileAgesMs: { [target]: 10 * 24 * 3600 * 1000 } })
    expect(d.decision).toBe('admit')
    expect(d.reasonCode).toBe('local-hygiene')
  })

  it('文件龄不足 7 天 → needs-human', () => {
    const target = `${LOCAL_ROOT}/fresh.txt`
    const d = cmd(`rm ${target}`, { ...CTX, fileAgesMs: { [target]: 3600 * 1000 } })
    expect(d.decision).toBe('needs-human')
    expect(d.reasonCode).toBe('local-hygiene-unverified')
  })

  it('文件龄未知 → needs-human（不默认放行）', () => {
    const d = cmd(`rm ${LOCAL_ROOT}/unknown.txt`)
    expect(d.decision).toBe('needs-human')
  })
})

// ==================== 包内脚本哈希绑定 ====================

describe('守卫夹具 · 包内脚本准入（哈希绑定）', () => {
  it('登记一致 → admit', () => {
    const d = evaluateGuard(
      { kind: 'script', scriptRef: 'collect_ksmm.py', actualHash: REGISTERED_HASH },
      CTX
    )
    expect(d.decision).toBe('admit')
    expect(d.reasonCode).toBe('package-script')
  })

  it('哈希不符 → block（script-hash-mismatch）', () => {
    const d = evaluateGuard(
      { kind: 'script', scriptRef: 'collect_ksmm.py', actualHash: 'b'.repeat(64) },
      CTX
    )
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('script-hash-mismatch')
  })

  it('未登记脚本 → block（script-not-registered）', () => {
    const d = evaluateGuard({ kind: 'script', scriptRef: 'unknown.py' }, CTX)
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('script-not-registered')
  })

  it('无 scripts 清单（待收编）→ block（script-registry-absent，不凭名放行）', () => {
    const { packageScripts: _omit, ...noRegistry } = CTX
    const d = evaluateGuard({ kind: 'script', scriptRef: 'collect_ksmm.py' }, noRegistry)
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('script-registry-absent')
  })

  it('命令形态调用包内脚本、无清单 → block（script-registry-absent）', () => {
    const { packageScripts: _omit, ...noRegistry } = CTX
    const d = evaluateGuard(
      { kind: 'command', command: 'python3 scripts/collect_ksmm.py' },
      // cwd 在生产区，脚本路径不落沙箱，才会走到包内登记校验
      { ...noRegistry, cwd: '/srv/app' }
    )
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('script-registry-absent')
  })

  it('命令形态调用已登记包内脚本 → admit', () => {
    const d = cmd('python3 scripts/collect_ksmm.py')
    expect(d.decision).toBe('admit')
  })
})

// ==================== 包内脚本正文全文扫描 ====================

describe('守卫夹具 · 包内脚本正文全文扫描', () => {
  it('正文只读 → admit（package-script-scanned）', () => {
    const d = evaluateGuard(
      {
        kind: 'package-script-content',
        scriptRef: 'collect_ksmm.py',
        content: '#!/usr/bin/env python3\ndf -h\ncat /proc/loadavg\n'
      },
      CTX
    )
    expect(d.decision).toBe('admit')
    expect(d.reasonCode).toBe('package-script-scanned')
  })

  it('正文含 rm 写生产路径 → 整脚本 block 并定位行号', () => {
    const d = evaluateGuard(
      {
        kind: 'package-script-content',
        scriptRef: 'collect_ksmm.py',
        content: 'df -h\nrm /data/app/file\ncat /proc/loadavg\n'
      },
      CTX
    )
    expect(d.decision).toBe('block')
    expect(d.detail).toContain('第 2 行')
    expect(d.detail).toContain('rm /data/app/file')
  })

  it('正文含重定向写生产文件 → block', () => {
    const d = evaluateGuard(
      {
        kind: 'package-script-content',
        scriptRef: 'collect_ksmm.py',
        content: 'echo hacked > /etc/cron.d/evil\n'
      },
      CTX
    )
    expect(d.decision).toBe('block')
  })
})

// ==================== 版本查询白名单收窄 ====================

describe('守卫夹具 · 版本查询收窄（逐程序参数集）', () => {
  it('真版本查询放行：探针实际在用的组合', () => {
    for (const command of [
      'java -version',
      'nginx -V',
      'httpd -V',
      'apache2 -V',
      'redis-server --version',
      'mysqld --version',
      'mariadbd --version',
      'postgres --version',
      'mongod --version',
      'node --version',
      'python3 --version'
    ]) {
      expect(cmd(command).decision, command).toBe('admit')
    }
  })

  it('mongod -v 是拉起服务进程 → block（service-start-flag）', () => {
    const d = cmd('mongod -v')
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('service-start-flag')
  })

  it('memcached -v 是前台启动服务 → block（service-start-flag）', () => {
    const d = cmd('memcached -v')
    expect(d.decision).toBe('block')
    expect(d.reasonCode).toBe('service-start-flag')
  })

  it('python3 -v 是 verbose 解释器、不是查版本 → 不放行', () => {
    expect(cmd('python3 -v').decision).toBe('block')
  })

  it('nginx -t / -T 不再放行（配置校验/转储不属版本查询）', () => {
    expect(cmd('nginx -t').decision).not.toBe('admit')
    expect(cmd('nginx -T').decision).not.toBe('admit')
  })

  it('探针未用程序不再享版本放行：perl / javac / ruby', () => {
    expect(cmd('perl --version').decision).not.toBe('admit')
    expect(cmd('javac -version').decision).not.toBe('admit')
    expect(cmd('ruby --version').decision).not.toBe('admit')
  })
})

// ==================== 审计日志与回放校验 ====================

describe('审计日志 · 回放校验', () => {
  function sampleRecords(): CommandAuditRecord[] {
    const samples = [
      'cat /etc/passwd',
      'rm /data/app/file',
      'frobnicate --check',
      `echo ok > ${SANDBOX}/out.txt`,
      'mysql -e "DELETE FROM t"'
    ]
    return samples.map((command, i) => {
      const ctx: GuardContext = { ...CTX, itemId: `IT-${i}` }
      const decision = evaluateGuard({ kind: 'command', command }, ctx)
      return buildAuditRecord({ kind: 'command', command }, decision, ctx, 1000 + i)
    })
  }

  it('序列化→解析往返一致，回放决定与记录全一致', () => {
    const records = sampleRecords()
    const { records: parsed, issues } = parseAuditLog(serializeAuditRecords(records))
    expect(issues).toEqual([])
    expect(parsed).toHaveLength(records.length)
    const replay = replayAuditRecords(parsed)
    expect(replay.checked).toBe(records.length)
    expect(replay.mismatches).toEqual([])
  })

  it('回放能抓出被篡改的记录（决定不一致必显形）', () => {
    const records = sampleRecords()
    const tampered = records.map(r => ({ ...r }))
    tampered[1] = { ...tampered[1], decision: 'admit' as const, reasonCode: 'readonly-whitelist' }
    const replay = replayAuditRecords(tampered)
    expect(replay.mismatches).toHaveLength(1)
    expect(replay.mismatches[0].index).toBe(1)
    expect(replay.mismatches[0].replayed.decision).toBe('block')
  })

  it('坏行解析收进 issues 不静默吞', () => {
    const { records, issues } = parseAuditLog('{"runId":1}\nnot-json\n')
    expect(records).toHaveLength(0)
    expect(issues).toHaveLength(2)
  })
})
