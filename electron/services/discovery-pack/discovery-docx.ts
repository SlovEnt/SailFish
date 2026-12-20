/**
 * 用 OfficeCLI 把评估报告写成 docx。
 * 命令清单是纯数据；真正写文件时才加载 OfficeCLI。
 */
import type { OfficeCliBatchCommand } from '../office/officecli'
import { assessmentDocxCommands } from './discovery-report'

export class DiscoveryDocxError extends Error {
  readonly code: 'officecli-missing' | 'docx-failed'

  constructor(code: 'officecli-missing' | 'docx-failed', message: string) {
    super(message)
    this.name = 'DiscoveryDocxError'
    this.code = code
  }
}

export async function writeAssessmentDocx(filePath: string, markdown: string): Promise<void> {
  const commands: OfficeCliBatchCommand[] = assessmentDocxCommands(markdown)
  let office: typeof import('../office/officecli')
  try {
    office = await import('../office/officecli')
  } catch (err) {
    throw new DiscoveryDocxError('officecli-missing', err instanceof Error ? err.message : String(err))
  }
  let cli: { createBlank: (path: string, opts?: { force?: boolean }) => Promise<void>; batch: (path: string, commands: OfficeCliBatchCommand[]) => Promise<unknown> }
  try {
    cli = office.OfficeCli.create()
  } catch (err) {
    if (err instanceof office.OfficeCliNotFoundError) {
      throw new DiscoveryDocxError('officecli-missing', '本机没有 OfficeCLI，不能生成 Word。可以改导出 Markdown。')
    }
    throw new DiscoveryDocxError('docx-failed', err instanceof Error ? err.message : String(err))
  }
  try {
    await cli.createBlank(filePath, { force: true })
    if (commands.length > 0) await cli.batch(filePath, commands)
  } catch (err) {
    if (err instanceof DiscoveryDocxError) throw err
    throw new DiscoveryDocxError('docx-failed', err instanceof Error ? err.message : String(err))
  }
}
