/**
 * 日常运维的变更护栏。
 *
 * 巡检守卫把写操作一律拦下（只读巡检）。这里复用同一类破坏性判定，
 * 但只硬拦会毁掉系统的命令；原地改文件则在执行前自动备份，失败时给出回退命令。
 * 装包、重启服务不拦，只附回退说明。
 */

export type DailyChangeDecision = 'allow' | 'block' | 'backup' | 'advise'

export interface DailyChangeReview {
  decision: DailyChangeDecision
  reasonCode: string
  detail: string
  files: string[]
  backupPaths: string[]
  rollbackCommands: string[]
  /** 拼在原命令前面的一条 shell。空字符串表示不改写命令。 */
  prelude: string
}

export interface CatastrophicHit {
  reasonCode: string
  detail: string
}

export function backupStamp(now = new Date()): string {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  return iso
}

/** 与巡检守卫对齐的灾难命令：根目录递归删除、写裸设备、mkfs/wipefs、fork bomb。 */
export function detectCatastrophicCommand(command: string): CatastrophicHit | null {
  const compact = command.replace(/\s+/g, '')
  if (compact.includes(':(){:|:&};:') || compact.includes(':(){ :|:& };:'.replace(/\s+/g, ''))) {
    return { reasonCode: 'destructive-fork-bomb', detail: '命令是 fork bomb，拒绝执行' }
  }
  for (const segment of splitTopLevel(command)) {
    const words = unwrapWrappers(splitShellWords(segment))
    if (words.length === 0) continue
    const program = baseName(words[0])
    if (['bash', 'sh', 'zsh', 'dash'].includes(program)) {
      const flag = words.indexOf('-c')
      if (flag >= 0 && words[flag + 1]) {
        const inner = detectCatastrophicCommand(words[flag + 1])
        if (inner) return inner
      }
    }
    if (program === 'rm' && isRootWipe(words)) {
      return { reasonCode: 'destructive-root-delete', detail: '递归删除根目录，拒绝执行' }
    }
    if (program === 'mkfs' || program.startsWith('mkfs.') || program === 'wipefs') {
      return { reasonCode: 'destructive-device-write', detail: `${program} 会破坏磁盘内容，拒绝执行` }
    }
    if (program === 'dd' && hasRawDeviceOutput(words)) {
      return { reasonCode: 'destructive-device-write', detail: 'dd 的输出指向裸设备，拒绝执行' }
    }
    if (program === 'shred' && words.some(w => isRawDevicePath(w))) {
      return { reasonCode: 'destructive-device-write', detail: 'shred 指向裸设备，拒绝执行' }
    }
  }
  return null
}

function unwrapWrappers(words: string[]): string[] {
  if (words.length === 0) return words
  const program = baseName(words[0])
  if (program === 'sudo' || program === 'command' || program === 'nohup' || program === 'nice' || program === 'timeout') {
    let i = 1
    const valueFlags = new Set(['-u', '-g', '-h', '-p', '-C'])
    if (program === 'timeout' && words[i] && /^[\d.]+[smhd]?$/.test(words[i])) i++
    while (i < words.length) {
      const word = words[i]
      if (word === '--') {
        i++
        break
      }
      if (valueFlags.has(word)) {
        i += 2
        continue
      }
      if (word.startsWith('-')) {
        i++
        continue
      }
      break
    }
    const rest = words.slice(i)
    return rest.length > 0 && rest[0] !== words[0] ? unwrapWrappers(rest) : words
  }
  if (program === 'env') {
    let i = 1
    while (i < words.length && (words[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++
    const rest = words.slice(i)
    return rest.length > 0 ? unwrapWrappers(rest) : words
  }
  return words
}

export function reviewDailyOpsCommand(command: string, now = new Date()): DailyChangeReview {
  const catastrophic = detectCatastrophicCommand(command)
  if (catastrophic) {
    return {
      decision: 'block',
      reasonCode: catastrophic.reasonCode,
      detail: catastrophic.detail,
      files: [],
      backupPaths: [],
      rollbackCommands: [],
      prelude: '',
    }
  }

  const files = new Set<string>()
  let advise = ''
  let reasonCode = 'allow'
  for (const segment of splitTopLevel(command)) {
    const words = splitShellWords(segment)
    if (words.length === 0) continue
    const program = baseName(words[0])
    collectMutationFiles(program, words, segment, files)
    const hint = adviseFor(program, words)
    if (hint) {
      advise = hint
      reasonCode = hint.startsWith('装包') ? 'package-change' : 'service-or-perm-change'
    }
  }
  for (const target of redirectTargets(command)) files.add(target)

  const fileList = [...files].filter(isAbsolutePath)
  if (fileList.length > 0) {
    const stamp = backupStamp(now)
    const backupPaths = fileList.map(file => `${file}.sailfish-bak-${stamp}`)
    const rollbackCommands = fileList.map((file, i) => `cp -a -- ${shellQuote(backupPaths[i])} ${shellQuote(file)}`)
    return {
      decision: 'backup',
      reasonCode: 'prechange-backup',
      detail: `变更前备份 ${fileList.join('、')}`,
      files: fileList,
      backupPaths,
      rollbackCommands,
      prelude: buildPrelude(fileList, backupPaths),
    }
  }
  if (advise) {
    return {
      decision: 'advise',
      reasonCode,
      detail: advise,
      files: [],
      backupPaths: [],
      rollbackCommands: [],
      prelude: '',
    }
  }
  return {
    decision: 'allow',
    reasonCode: 'allow',
    detail: '',
    files: [],
    backupPaths: [],
    rollbackCommands: [],
    prelude: '',
  }
}

/** 把备份前置到原命令上。原命令放在花括号里，失败时打印回退命令。
 * 整体包进子 shell 执行：exit 只退出子 shell、子 shell 退出码即原命令退出码；
 * 若裸用 exit，在交互终端窗格里执行会把登录 shell 一并退出、SSH 随之断开（2026-12-22 实测）。 */
export function wrapWithBackup(command: string, review: DailyChangeReview): string {
  if (!review.prelude) return command
  if (command.includes('sailfish-prechange-backup')) return command
  return `( ${review.prelude}; { ${command}; }; _sf_ec=$?; if [ "$_sf_ec" -ne 0 ]; then echo ${shellQuote(`sailfish-rollback: ${review.rollbackCommands.join(' ; ')}`)}; fi; exit $_sf_ec )`
}

function buildPrelude(files: string[], backupPaths: string[]): string {
  const copies = files.map((file, i) => {
    const src = shellQuote(file)
    const dest = shellQuote(backupPaths[i])
    return `if [ -e ${src} ]; then cp -a -- ${src} ${dest} || echo ${shellQuote(`sailfish-backup-failed: ${file}`)}; fi`
  }).join('; ')
  return `# sailfish-prechange-backup\n${copies}`
}

function adviseFor(program: string, words: string[]): string {
  if (['apt', 'apt-get', 'yum', 'dnf', 'apk', 'pacman', 'pip', 'pip3', 'npm'].includes(program)) {
    if (words.some(w => ['install', 'remove', 'erase', 'upgrade', 'uninstall', 'purge', 'reinstall'].includes(w))) {
      return '装包或卸包失败时，用同一包管理器移除本次动过的包，并从备份目录恢复配置与旧版本'
    }
  }
  if (program === 'systemctl' || program === 'service') {
    if (words.some(w => ['start', 'stop', 'restart', 'reload', 'enable', 'disable'].includes(w))) {
      return '服务变更失败时，用 systemctl 回到变更前的状态（停掉新拉起的服务，或重新启动被停掉的服务），并恢复已备份的单元文件与配置'
    }
  }
  if (program === 'chmod' || program === 'chown' || program === 'chgrp') {
    return '权限或属主变更前没有自动记下原模式。失败时按变更前的模式重新 chmod / chown'
  }
  return ''
}

function collectMutationFiles(program: string, words: string[], _segment: string, files: Set<string>): void {
  if (program === 'sed' && words.some(w => w === '-i' || w.startsWith('-i') || w === '--in-place' || w.startsWith('--in-place'))) {
    for (const file of positional(words).slice(1)) if (isAbsolutePath(file)) files.add(file)
  }
  if (program === 'tee') {
    for (const file of positional(words)) if (isAbsolutePath(file)) files.add(file)
  }
  if (program === 'cp' || program === 'install' || program === 'mv') {
    const args = positional(words)
    const dest = args[args.length - 1]
    if (dest && isAbsolutePath(dest)) files.add(dest)
  }
  if ((program === 'truncate') && words.length > 1) {
    const target = positional(words)[0]
    if (target && isAbsolutePath(target)) files.add(target)
  }
}

function redirectTargets(command: string): string[] {
  const targets: string[] = []
  let quote: "'" | '"' | null = null
  let i = 0
  while (i < command.length) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      i++
      continue
    }
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = quote === ch ? null : ch
      i++
      continue
    }
    if (quote) {
      i++
      continue
    }
    if (ch === '>' && command[i + 1] !== '&') {
      let j = i + 1
      if (command[j] === '>') j++
      while (command[j] === ' ' || command[j] === '\t') j++
      const rest = command.slice(j)
      const word = splitShellWords(rest)[0]
      if (word && isAbsolutePath(word) && word !== '/dev/null') targets.push(word)
      i = j
      continue
    }
    i++
  }
  return targets
}

function isRootWipe(words: string[]): boolean {
  const flags = words.filter(w => w.startsWith('-') && w !== '--')
  const recursive = flags.some(f => /[rR]/.test(f) || f === '--recursive')
  if (!recursive) return false
  return positional(words).some(p => p === '/' || p === '/*' || p === '/.' || p === '//' )
}

function hasRawDeviceOutput(words: string[]): boolean {
  return words.some(w => w.startsWith('of=') && isRawDevicePath(w.slice(3)))
}

function isRawDevicePath(path: string): boolean {
  return /^\/dev\/(sd[a-z]|nvme\d|mmcblk\d|vd[a-z]|xvd[a-z]|hd[a-z]|disk)/.test(path)
}

function positional(words: string[]): string[] {
  const out: string[] = []
  let skipNext = false
  for (const word of words.slice(1)) {
    if (skipNext) {
      skipNext = false
      continue
    }
    if (word === '--') continue
    if (word.startsWith('-')) {
      if (word === '-u' || word === '-g' || word === '-o') skipNext = true
      continue
    }
    out.push(word)
  }
  return out
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') && !value.includes('\0') && value !== '/dev/null'
}

function baseName(program: string): string {
  const slash = program.lastIndexOf('/')
  return slash >= 0 ? program.slice(slash + 1) : program
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 按 ; && || | & 切段，引号内不切。 */
export function splitTopLevel(command: string): string[] {
  const parts: string[] = []
  let buf = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      buf += ch
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      buf += ch
      if (i + 1 < command.length) buf += command[++i]
      continue
    }
    if ((ch === '"' || ch === "'") && !quote) {
      quote = ch
      buf += ch
      continue
    }
    if (ch === '"' && quote === '"') {
      quote = null
      buf += ch
      continue
    }
    if (!quote && (ch === ';' || ch === '|' || ch === '&')) {
      if (ch === '|' && command[i + 1] === '|') i++
      if (ch === '&' && command[i + 1] === '&') i++
      if (buf.trim()) parts.push(buf.trim())
      buf = ''
      continue
    }
    buf += ch
  }
  if (buf.trim()) parts.push(buf.trim())
  return parts.length > 0 ? parts : [command]
}

export function splitShellWords(command: string): string[] {
  const words: string[] = []
  let buf = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else buf += ch
      continue
    }
    if (ch === '\\') {
      if (i + 1 < command.length) buf += command[++i]
      continue
    }
    if (ch === '"') {
      if (quote === '"') quote = null
      else if (!quote) quote = '"'
      else buf += ch
      continue
    }
    if (ch === "'" && !quote) {
      quote = "'"
      continue
    }
    if (!quote && (ch === ' ' || ch === '\t' || ch === '\n')) {
      if (buf) {
        words.push(buf)
        buf = ''
      }
      continue
    }
    buf += ch
  }
  if (buf) words.push(buf)
  return words
}
