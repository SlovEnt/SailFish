#!/usr/bin/env node
/**
 * 生成 release-meta.json，供桌面端更新弹窗展示版本摘要。
 * 用法: node scripts/generate-release-meta.js [version] [outputPath]
 *
 * version 保持调用方传入的版本号（定制包就是 X.Y.Z-ywzc.N）。
 * 摘要优先用同名 CHANGELOG 段；没有时改用上游版本里已经写好的摘要。
 */

const fs = require('fs')
const path = require('path')
const { readChangelogMatch } = require('./extract-changelog-summary')

const version = process.argv[2] || require('../package.json').version
const outPath = process.argv[3] || path.join(__dirname, '../release/release-meta.json')

const zh = readChangelogMatch(version, 'zh')
const en = readChangelogMatch(version, 'en')

const meta = {
  version,
  summary: {
    zh: zh.summary,
    en: en.summary,
  },
}

if (!meta.summary.zh && !meta.summary.en) {
  console.error(`[generate-release-meta] v${version}: CHANGELOG 中未找到版本摘要`)
  process.exit(1)
}

const fallbacks = [
  ['CHANGELOG_CN.md', zh],
  ['CHANGELOG.md', en],
].filter(([, match]) => match.fallback)

if (fallbacks.length === 2 && fallbacks[0][1].matchedVersion === fallbacks[1][1].matchedVersion) {
  console.log(`[generate-release-meta] v${version}: CHANGELOG 无该定制版本段，改用 v${fallbacks[0][1].matchedVersion} 的摘要`)
} else {
  for (const [label, match] of fallbacks) {
    console.log(`[generate-release-meta] v${version}: ${label} 无该定制版本段，改用 v${match.matchedVersion} 的摘要`)
  }
}

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, `${JSON.stringify(meta, null, 2)}\n`)
console.log(`[generate-release-meta] 已写入 ${outPath}`)
