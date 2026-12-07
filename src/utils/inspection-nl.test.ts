import { describe, it, expect } from 'vitest'
import { buildInspectionNlMessages, parseInspectionDraft } from './inspection-nl'

let seq = 0
function createId(): string {
  seq += 1
  return `id-${seq}`
}

const VALID_JSON = JSON.stringify({
  name: '盘前巡检',
  checks: [
    {
      name: '磁盘用量',
      command: "df -P / | awk 'NR==2 {print $5}'",
      expect: { notContains: '100%' },
    },
    {
      name: '做市进程',
      command: 'pgrep -fl marketmaker || echo DOWN',
      expect: { contains: 'marketmaker' },
    },
    {
      name: '时间同步',
      command: 'timedatectl status',
      expect: { contains: 'synchronized: yes', nonEmpty: true },
    },
  ],
})

describe('parseInspectionDraft', () => {
  it('标准 JSON：名称、三项检查与 contains/notContains/nonEmpty 判定都解析出来', () => {
    const draft = parseInspectionDraft(VALID_JSON, createId)
    expect(draft.name).toBe('盘前巡检')
    expect(draft.droppedCount).toBe(0)
    expect(draft.checks).toHaveLength(3)
    expect(draft.checks[0]).toMatchObject({
      name: '磁盘用量',
      command: "df -P / | awk 'NR==2 {print $5}'",
      expectNotContains: '100%',
      expectContains: '',
    })
    expect(draft.checks[1].expectContains).toBe('marketmaker')
    expect(draft.checks[2].expectNonEmpty).toBe(true)
    expect(draft.checks.every(c => c.id.length > 0)).toBe(true)
  })

  it('带代码围栏的 JSON 也能解析', () => {
    const draft = parseInspectionDraft('```json\n' + VALID_JSON + '\n```', createId)
    expect(draft.name).toBe('盘前巡检')
    expect(draft.checks).toHaveLength(3)
  })

  it('JSON 前后带解释文字也能解析（解释里的花括号不干扰）', () => {
    const raw = '好的，我按 {磁盘、进程} 两类帮你整理如下：\n' + VALID_JSON + '\n以上就是模板，请核对。'
    const draft = parseInspectionDraft(raw, createId)
    expect(draft.checks).toHaveLength(3)
    expect(draft.droppedCount).toBe(0)
  })

  it('字段缺失 / 类型不对的项被丢弃并计数，其余项保留', () => {
    const raw = JSON.stringify({
      name: '混合',
      checks: [
        { name: '正常项', command: 'uptime', expect: { contains: 'load' } },
        { name: '缺命令' },
        { name: 123, command: 'date' },
        '不是对象',
        { name: '多行命令', command: 'echo a\necho b' },
      ],
    })
    const draft = parseInspectionDraft(raw, createId)
    expect(draft.checks).toHaveLength(1)
    expect(draft.checks[0].name).toBe('正常项')
    expect(draft.droppedCount).toBe(4)
  })

  it('命令为空字符串的项被丢弃', () => {
    const raw = JSON.stringify({
      name: '空命令',
      checks: [
        { name: '空', command: '   ' },
        { name: '有', command: 'date' },
      ],
    })
    const draft = parseInspectionDraft(raw, createId)
    expect(draft.checks).toHaveLength(1)
    expect(draft.checks[0].command).toBe('date')
    expect(draft.droppedCount).toBe(1)
  })

  it('完全非法的输出抛错', () => {
    expect(() => parseInspectionDraft('我不会生成这个模板。', createId)).toThrow()
    expect(() => parseInspectionDraft('', createId)).toThrow()
    expect(() => parseInspectionDraft('{"name":"x"}', createId)).toThrow()
    expect(() => parseInspectionDraft('{"name":"x","checks":[]}', createId)).toThrow()
    expect(() => parseInspectionDraft('{"name":"x","checks":[{"name":"空"}]}', createId)).toThrow()
  })

  it('命令里带花括号（awk 脚本）不破坏 JSON 提取', () => {
    const raw = JSON.stringify({
      name: '花括号',
      checks: [
        { name: '负载', command: "uptime | awk '{print $NF}'", expect: { nonEmpty: true } },
      ],
    })
    const draft = parseInspectionDraft('说明：' + raw, createId)
    expect(draft.checks[0].command).toBe("uptime | awk '{print $NF}'")
  })

  it('平铺的 expectContains / expectNotContains 也兼容', () => {
    const raw = JSON.stringify({
      name: '平铺',
      checks: [
        { name: '日志', command: 'tail -100 /var/log/app.log', expectContains: 'started', expectNotContains: 'ERROR' },
      ],
    })
    const draft = parseInspectionDraft(raw, createId)
    expect(draft.checks[0].expectContains).toBe('started')
    expect(draft.checks[0].expectNotContains).toBe('ERROR')
  })

  it('没有 expect 的检查项判定字段为空，不算不合规', () => {
    const raw = JSON.stringify({
      name: '无判定',
      checks: [{ name: '主机名', command: 'hostname' }],
    })
    const draft = parseInspectionDraft(raw, createId)
    expect(draft.checks[0]).toMatchObject({ expectContains: '', expectNotContains: '', expectNonEmpty: false })
    expect(draft.droppedCount).toBe(0)
  })
})

describe('buildInspectionNlMessages', () => {
  it('生成 system+user 两条消息，约束里含只读 / 单行 / 只输出 JSON', () => {
    const messages = buildInspectionNlMessages('盘前巡检：磁盘别超过85%')
    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe('system')
    expect(messages[0].content).toContain('只输出一个 JSON 对象')
    expect(messages[0].content).toContain('只读')
    expect(messages[0].content).toContain('单行')
    expect(messages[1].role).toBe('user')
    expect(messages[1].content).toContain('磁盘别超过85%')
  })
})
