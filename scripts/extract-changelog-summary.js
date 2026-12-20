/**
 * 从 CHANGELOG 中提取指定版本的条目摘要
 *
 * CLI：node scripts/extract-changelog-summary.js <version>
 * 库：extractVersionSummary(content, version) / readChangelogSummary(version, lang)
 *
 * 定制包版本号形如 `<上游版本>-ywzc.<包号>`（与 src/utils/app-version.ts 一致）。
 * 有同名标题时用该段；没有时回退到上游版本的已有摘要，不编造说明。
 * 普通版本号仍按原来的宽松标题匹配，行为不变。
 */

const fs = require('fs')
const path = require('path')

/** 普通版本沿用原来的标题匹配：标题后允许接 ] 或词边界。 */
const LOOSE_MODE = 'loose'
/**
 * 定制版本的精确匹配。版本号两侧都不能再接 semver 字符，
 * 避免 `0.0.0` 命中 `v10.0.0`，或 `11.18.0` 命中 `11.18.0-ywzc.N`。
 */
const STRICT_MODE = 'strict'
/**
 * 与 src/utils/app-version.ts 的 CUSTOM_BUILD_PATTERN 相同。
 * 调用前会先去掉可选的 v 前缀。
 */
const CUSTOM_BUILD_PATTERN = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)-ywzc\.(\d+)$/

const NO_MATCH = { summary: '', matchedVersion: '', fallback: false }

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeVersion(version) {
  return String(version || '').replace(/^v/i, '').trim()
}

/**
 * 定制包的上游版本。不是定制包（普通版本、包号不是正整数、畸形标记）返回空字符串。
 */
function customBuildUpstreamVersion(version) {
  const normalized = normalizeVersion(version)
  const match = CUSTOM_BUILD_PATTERN.exec(normalized)
  if (!match) return ''
  const buildNumber = Number.parseInt(match[2], 10)
  if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0) return ''
  return match[1]
}

/**
 * 找到版本标题后的正文。没找到标题返回 null；标题在但正文为空返回空字符串。
 */
function locateVersionSection(content, version, mode) {
  const escaped = escapeRegExp(version)
  const headerRegex = mode === STRICT_MODE
    ? new RegExp(`^##\\s+(?:.*[^0-9A-Za-z.+-])?v?${escaped}(?![0-9A-Za-z.+-]).*$`, 'm')
    : new RegExp(`^##\\s+.*v?${escaped}(?:\\b|\\]).*$`, 'm')
  const match = content.match(headerRegex)
  if (!match) return null

  const startIdx = match.index + match[0].length
  const rest = content.slice(startIdx)
  const nextHeader = rest.match(/^##\s+/m)
  return (nextHeader ? rest.slice(0, nextHeader.index) : rest).trim()
}

function summarizeSection(section) {
  if (!section) return ''

  const blockquote = section.match(/^>\s*(.+)$/m)
  if (blockquote?.[1]) {
    return blockquote[1].trim()
  }

  const firstLine = section.split('\n').find((line) => line.trim() && !line.startsWith('#'))
  return firstLine?.trim() || ''
}

function matchAt(content, version, mode, fallback) {
  const section = locateVersionSection(content, version, mode)
  if (section === null) return null
  return {
    summary: summarizeSection(section),
    matchedVersion: version,
    fallback,
  }
}

/**
 * 解析实际用到的 CHANGELOG 版本。
 * fallback 为 true 表示定制版本段不存在，摘要来自上游版本。
 */
function matchChangelogVersion(content, version) {
  const normalized = normalizeVersion(version)
  if (!normalized || !content) return NO_MATCH

  const upstream = customBuildUpstreamVersion(normalized)
  if (!upstream) {
    return matchAt(content, normalized, LOOSE_MODE, false) || NO_MATCH
  }

  const exact = matchAt(content, normalized, STRICT_MODE, false)
  if (exact) return exact

  const base = matchAt(content, upstream, STRICT_MODE, true)
  return base || NO_MATCH
}

/**
 * 从已读取的 CHANGELOG 正文中提取版本摘要（首条 blockquote，否则首段非空行）
 * 未找到时返回空字符串，不抛错、不 exit。
 */
function extractVersionSummary(content, version) {
  return matchChangelogVersion(content, version).summary
}

function changelogPathFor(lang) {
  const file = lang === 'zh' ? 'CHANGELOG_CN.md' : 'CHANGELOG.md'
  return path.join(__dirname, '..', file)
}

/** 按语言读取 CHANGELOG，并说明摘要来自哪一个版本标题。读不到文件时当作未找到。 */
function readChangelogMatch(version, lang = 'en') {
  try {
    const content = fs.readFileSync(changelogPathFor(lang), 'utf-8')
    return matchChangelogVersion(content, version)
  } catch {
    return NO_MATCH
  }
}

/** 按语言读取 CHANGELOG 并提取摘要 */
function readChangelogSummary(version, lang = 'en') {
  return readChangelogMatch(version, lang).summary
}

module.exports = {
  customBuildUpstreamVersion,
  extractVersionSummary,
  matchChangelogVersion,
  readChangelogMatch,
  readChangelogSummary,
}

if (require.main === module) {
  const version = process.argv[2]
  if (!version) {
    console.error('Usage: node extract-changelog-summary.js <version>')
    process.exit(1)
  }

  const match = readChangelogMatch(version, 'en')
  if (!match.summary) {
    console.error(`Version ${version} not found in CHANGELOG.md`)
    process.exit(1)
  }

  if (match.fallback) {
    console.error(`[extract-changelog-summary] v${normalizeVersion(version)}: CHANGELOG.md 无该定制版本段，改用 v${match.matchedVersion} 的摘要`)
  }

  process.stdout.write(match.summary)
}
