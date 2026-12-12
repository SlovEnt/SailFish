/**
 * 业务支持组定制版的版本标记解析与展示。
 *
 * 定制包的版本串格式为 `<上游版本>-ywzc.<包号>`（如 `11.16.0-ywzc.14`），
 * 是合法的 semver prerelease：机器读的版本串保持 ASCII，包号即打包序号。
 * 给人看的场合（设置页关于区、窗口标题）把标记展开成完整标签；
 * 不带标记的版本串一律原样，上游原版行为不变。
 */

export interface CustomBuildVersion {
  /** 上游版本，如 `11.16.0` */
  upstreamVersion: string
  /** 包号（打包序号），如 `14` */
  buildNumber: number
}

/**
 * 标记段必须是版本串最后一段：`-ywzc.` 后跟纯数字。
 * 上游部分要求是正经的 semver 核心（可带自己的 prerelease/build 段），
 * 避免把任意带 ywzc 字样的串误判成定制版。
 */
const CUSTOM_BUILD_PATTERN = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)-ywzc\.(\d+)$/

/**
 * 解析定制版版本串。不是定制版（普通版本、畸形标记、空值）返回 null。
 */
export function parseCustomBuildVersion(version: string | null | undefined): CustomBuildVersion | null {
  if (!version) return null
  const match = CUSTOM_BUILD_PATTERN.exec(version.trim())
  if (!match) return null
  const buildNumber = Number.parseInt(match[2], 10)
  if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0) return null
  return { upstreamVersion: match[1], buildNumber }
}

/** 是否为业务支持组定制版版本串。 */
export function isCustomBuildVersion(version: string | null | undefined): boolean {
  return parseCustomBuildVersion(version) !== null
}

/**
 * 给人看的版本文案：定制版展开为完整标签，普通版本原样返回。
 * locale 只区分中英两种文案，其余语言回退英文。
 */
export function formatVersionForDisplay(version: string, locale: string): string {
  const custom = parseCustomBuildVersion(version)
  if (!custom) return version
  if (locale.toLowerCase().startsWith('zh')) {
    return `业务支持组定制版 · 基于上游 v${custom.upstreamVersion} · 第 ${custom.buildNumber} 包`
  }
  return `Business Support Custom Build · based on upstream v${custom.upstreamVersion} · build ${custom.buildNumber}`
}
