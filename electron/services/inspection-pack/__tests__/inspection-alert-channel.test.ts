/**
 * 真实告警通道：IM/Webhook 失败进待发队列，恢复后 retry 补发；
 * 黄项攒批不即时推，flush 时合成一条。本地 outbox 仍然落盘。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AlertDispatcher, combineYellowAlerts } from '../inspection-alert'
import type { InspectionAlert } from '../inspection-report'
import {
  buildWebhookBody,
  createAlertTransport,
  validateAlertChannelConfig
} from '../inspection-alert-transport'

let root: string
let outbox: string
let stateDir: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'insp-alert-ch-'))
  outbox = path.join(root, 'outbox')
  stateDir = path.join(root, 'alerts')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function redAlert(id: string): InspectionAlert {
  return {
    id,
    kind: 'red-instant',
    level: 'red',
    system: '样例系统',
    packageVersion: 'v20261213.01',
    runId: 'run-1',
    createdAt: 1_700_000_000_000,
    title: '红项',
    channels: ['wecom', 'pushplus'],
    items: [
      {
        itemId: 'DB-02',
        name: '主备',
        conclusion: '新发异常',
        evidence: 'role=t',
        fingerprint: '样例系统::DB-02::red'
      }
    ],
    reportPath: '/tmp/report.md'
  }
}

function yellowAlert(id: string): InspectionAlert {
  return {
    ...redAlert(id),
    kind: 'yellow-batch',
    level: 'yellow',
    title: '黄项',
    channels: ['pushplus'],
    items: [
      {
        itemId: 'DB-09',
        name: '磁盘',
        conclusion: '新发异常',
        evidence: '92%',
        fingerprint: `样例系统::${id}::yellow`
      }
    ]
  }
}

describe('通道配置与 Webhook 正文', () => {
  it('没填地址或不是 http(s) 时不放行', () => {
    expect(
      validateAlertChannelConfig({
        mode: 'webhook',
        imPlatform: '',
        webhookUrl: '',
        webhookFormat: 'generic'
      })
    ).toContain('地址')
    expect(
      validateAlertChannelConfig({
        mode: 'webhook',
        imPlatform: '',
        webhookUrl: 'ftp://example.com/hook',
        webhookFormat: 'generic'
      })
    ).toContain('http')
    expect(
      validateAlertChannelConfig({
        mode: 'local',
        imPlatform: '',
        webhookUrl: '',
        webhookFormat: 'generic'
      })
    ).toBeNull()
  })

  it('企微、钉钉、飞书和通用 JSON 各用各的字段', () => {
    const alert = redAlert('a')
    expect(buildWebhookBody('wecom', '标题', '正文', alert)).toMatchObject({ msgtype: 'markdown' })
    expect(buildWebhookBody('dingtalk', '标题', '正文', alert)).toMatchObject({
      markdown: { title: '标题' }
    })
    expect(buildWebhookBody('feishu', '标题', '正文', alert)).toMatchObject({ msg_type: 'text' })
    expect(buildWebhookBody('generic', '标题', '正文', alert)).toMatchObject({ title: '标题', alert })
  })
})

describe('AlertDispatcher 真实通道', () => {
  it('红项推送失败入队，outbox 仍在；通道恢复后补发出队', async () => {
    const sent: string[] = []
    let fail = true
    const dispatcher = new AlertDispatcher({
      outboxDir: outbox,
      stateDir,
      transport: {
        async send(message) {
          if (fail) throw new Error('webhook down')
          sent.push(message.title)
        }
      }
    })
    dispatcher.setChannel({
      mode: 'webhook',
      imPlatform: '',
      webhookUrl: 'https://example.com/hook',
      webhookFormat: 'wecom'
    })

    const outcome = await dispatcher.deliver(redAlert('a1'))
    expect(outcome.delivered).toBe(false)
    expect(outcome.queued).toBe(true)
    expect(outcome.error).toContain('webhook down')
    expect(readdirSync(outbox)).toHaveLength(1)
    expect(dispatcher.pendingCount()).toBe(1)

    fail = false
    expect(await dispatcher.flushQueue()).toEqual({ flushed: 1, remaining: 0 })
    expect(sent).toEqual(['红项'])
    expect(dispatcher.pendingCount()).toBe(0)
  })

  it('黄项只攒批，flush 时合成一条推送', async () => {
    const sent: string[] = []
    const dispatcher = new AlertDispatcher({
      outboxDir: outbox,
      stateDir,
      transport: {
        async send(message) {
          sent.push(message.text)
        }
      }
    })
    dispatcher.setChannel({
      mode: 'im',
      imPlatform: 'wecom',
      webhookUrl: '',
      webhookFormat: 'generic'
    })
    const outcome = await dispatcher.deliver(yellowAlert('y1'))
    expect(outcome.delivered).toBe(true)
    expect(outcome.batched).toBe(true)
    expect(sent).toEqual([])
    expect(dispatcher.yellowBatchCount()).toBe(1)
    expect(existsSync(path.join(outbox, readdirSync(outbox)[0]))).toBe(true)

    const flushed = await dispatcher.flushYellowBatch()
    expect(flushed).toEqual({ flushed: 1, remaining: 0 })
    expect(sent[0]).toContain('黄项攒批')
    expect(dispatcher.yellowBatchCount()).toBe(0)
  })

  it('createAlertTransport：IM 失败时整次抛错，成功时把正文交给发送口', async () => {
    const posts: unknown[] = []
    let imError: string | undefined = '没有联系人'
    const config = {
      mode: 'im+webhook' as const,
      imPlatform: 'feishu' as const,
      webhookUrl: 'https://hooks.example.com/a',
      webhookFormat: 'generic' as const
    }
    const transport = createAlertTransport(
      {
        sendIm: async () => ({ success: !imError, error: imError }),
        postJson: async (_url, body) => {
          posts.push(body)
          return { ok: true, status: 200 }
        }
      },
      () => config
    )
    await expect(
      transport.send({ alert: redAlert('t'), title: '红项', text: '正文' })
    ).rejects.toThrow(/没有联系人/)
    expect(posts).toHaveLength(0)

    imError = undefined
    await transport.send({ alert: redAlert('t'), title: '红项', text: '正文' })
    expect(posts).toHaveLength(1)
  })

  it('攒批合成标题带条数', () => {
    const combined = combineYellowAlerts([yellowAlert('y1'), yellowAlert('y2')], 10)
    expect(combined.title).toContain('2 条')
    expect(combined.items).toHaveLength(2)
  })
})

describe('通道文件', () => {
  it('非法 Webhook 不落盘', () => {
    const dispatcher = new AlertDispatcher({ outboxDir: outbox, stateDir })
    expect(() =>
      dispatcher.setChannel({
        mode: 'webhook',
        imPlatform: '',
        webhookUrl: 'not a url',
        webhookFormat: 'generic'
      })
    ).toThrow(/URL/)
    expect(existsSync(path.join(stateDir, 'channel.json'))).toBe(false)
  })

  it('保存后再读回是同一份', async () => {
    const dispatcher = new AlertDispatcher({ outboxDir: outbox, stateDir })
    dispatcher.setChannel({
      mode: 'webhook',
      imPlatform: '',
      webhookUrl: 'https://example.com/hook',
      webhookFormat: 'dingtalk'
    })
    const raw = await readFile(path.join(stateDir, 'channel.json'), 'utf8')
    expect(raw).toContain('dingtalk')
    expect(dispatcher.getChannel().webhookFormat).toBe('dingtalk')
  })
})
