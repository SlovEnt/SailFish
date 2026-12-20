import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseCustomBuildVersion } from '../../src/utils/app-version'

const require = createRequire(import.meta.url)
const {
  customBuildUpstreamVersion,
  extractVersionSummary,
  matchChangelogVersion,
  readChangelogSummary,
} = require('../extract-changelog-summary.js') as {
  customBuildUpstreamVersion: (version: string) => string
  extractVersionSummary: (content: string, version: string) => string
  matchChangelogVersion: (content: string, version: string) => {
    summary: string
    matchedVersion: string
    fallback: boolean
  }
  readChangelogSummary: (version: string, lang?: string) => string
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const baseAndCustom = `# Changelog

## v11.18.0-ywzc.20

> package 20

## v11.18.0 (2026-12-18) (Latest)

> base summary

### New Features
- something
`

describe('customBuildUpstreamVersion', () => {
  it('matches the app custom-build parser for versions without a v prefix', () => {
    const samples = [
      '11.18.0-ywzc.19',
      '11.16.0-ywzc.1',
      '12.0.0-beta.1-ywzc.3',
      '11.18.0+exp.1-ywzc.2',
      '  11.18.0-ywzc.14  ',
      '11.18.0',
      '11.18.0-beta.1',
      '11.18.0-ywzc.0',
      '11.18.0-ywzc.x',
      '11.18.0-ywzc.19-beta',
      '11.18.0-ywzc.',
    ]
    for (const sample of samples) {
      const parsed = parseCustomBuildVersion(sample)
      expect(customBuildUpstreamVersion(sample)).toBe(parsed ? parsed.upstreamVersion : '')
    }
  })
})

describe('extractVersionSummary custom build fallback', () => {
  it('uses the base version summary when the custom section is absent', () => {
    expect(extractVersionSummary(baseAndCustom, '11.18.0-ywzc.19')).toBe('base summary')
    expect(extractVersionSummary(baseAndCustom, 'v11.18.0-ywzc.19')).toBe('base summary')
    const match = matchChangelogVersion(baseAndCustom, '11.18.0-ywzc.19')
    expect(match).toMatchObject({ matchedVersion: '11.18.0', fallback: true })
  })

  it('prefers an existing custom section over the base version', () => {
    const content = `## v11.18.0-ywzc.19

> custom summary

## v11.18.0

> base summary
`
    expect(extractVersionSummary(content, '11.18.0-ywzc.19')).toBe('custom summary')
    expect(matchChangelogVersion(content, '11.18.0-ywzc.19').fallback).toBe(false)
  })

  it('does not replace an empty custom section with the base summary', () => {
    const content = `## v11.18.0-ywzc.19

## v11.18.0

> base summary
`
    expect(extractVersionSummary(content, '11.18.0-ywzc.19')).toBe('')
    expect(matchChangelogVersion(content, '11.18.0-ywzc.19')).toMatchObject({
      matchedVersion: '11.18.0-ywzc.19',
      fallback: false,
    })
  })

  it('does not use another custom package section as the base summary', () => {
    expect(extractVersionSummary(baseAndCustom, '11.18.0-ywzc.19')).toBe('base summary')
    const onlySibling = `## v11.18.0-ywzc.20

> package 20
`
    expect(extractVersionSummary(onlySibling, '11.18.0-ywzc.19')).toBe('')
    expect(extractVersionSummary(`## v11.18.0-ywzc.190\n\n> longer\n`, '11.18.0-ywzc.19')).toBe('')
    expect(extractVersionSummary(`## v11.18.0-ywzc.19.1\n\n> dotted\n`, '11.18.0-ywzc.19')).toBe('')
  })

  it('falls back to the upstream prerelease, not the final version', () => {
    const content = `## v12.0.0

> final

## v12.0.0-beta.1

> beta summary
`
    expect(extractVersionSummary(content, '12.0.0-beta.1-ywzc.3')).toBe('beta summary')
    expect(extractVersionSummary(`## v12.0.0\n\n> final\n`, '12.0.0-beta.1-ywzc.3')).toBe('')
  })

  it('keeps summary rules when falling back: blockquote, otherwise the first body line', () => {
    const noQuote = `## v11.18.0

First line summary

- bullet
`
    expect(extractVersionSummary(noQuote, '11.18.0-ywzc.2')).toBe('First line summary')
    expect(extractVersionSummary(`## [v11.18.0]\n\n> bracket summary\n`, '11.18.0-ywzc.2')).toBe('bracket summary')
    expect(extractVersionSummary(`## 11.18.0\n\n> no v prefix\n`, '11.18.0-ywzc.2')).toBe('no v prefix')
  })

  it('does not treat a longer version number as the upstream section', () => {
    const content = `## v10.0.0

> ten

## v11.18.0

> base summary
`
    expect(extractVersionSummary(content, '0.0.0-ywzc.1')).toBe('')
    expect(extractVersionSummary(content, '1.18.0-ywzc.1')).toBe('')
    expect(extractVersionSummary(content, '11.18.0-ywzc.1')).toBe('base summary')
    expect(extractVersionSummary(content, '0.0.0')).toBe('ten')
  })

  it('does not fall back for a plain version or a malformed ywzc marker', () => {
    const content = `## v11.18.0

> base summary
`
    expect(extractVersionSummary(content, '11.18.0')).toBe('base summary')
    expect(extractVersionSummary(content, 'v11.18.0')).toBe('base summary')
    expect(extractVersionSummary(content, '11.18.0-ywzc.0')).toBe('')
    expect(extractVersionSummary(content, '11.18.0-ywzc.x')).toBe('')
    expect(extractVersionSummary(content, '11.18.0-ywzc.19-beta')).toBe('')
    expect(extractVersionSummary(content, '9.9.9')).toBe('')
    expect(matchChangelogVersion(content, '11.18.0').fallback).toBe(false)
  })

  it('keeps the existing loose match for a plain version', () => {
    expect(extractVersionSummary(baseAndCustom, '11.18.0')).toBe('package 20')
  })
})

describe('repo changelogs and generate-release-meta', () => {
  it('reads v11.18.0 notes for 11.18.0-ywzc.19 because that custom section is not written', () => {
    for (const file of ['CHANGELOG.md', 'CHANGELOG_CN.md']) {
      const content = fs.readFileSync(path.join(repoRoot, file), 'utf8')
      expect(content).not.toMatch(/^##\s+.*v?11\.18\.0-ywzc\.19(?![0-9A-Za-z.+-]).*$/m)
    }
    expect(readChangelogSummary('11.18.0-ywzc.19', 'en')).toBe(readChangelogSummary('11.18.0', 'en'))
    expect(readChangelogSummary('11.18.0-ywzc.19', 'zh')).toBe(readChangelogSummary('11.18.0', 'zh'))
    expect(readChangelogSummary('11.18.0', 'en')).not.toBe('')
    expect(readChangelogSummary('11.18.0', 'zh')).not.toBe('')
  })

  it('writes release-meta for a custom version and still fails when no changelog section exists', () => {
    const out = path.join(os.tmpdir(), `release-meta-${process.pid}-${Date.now()}.json`)
    const script = path.join(repoRoot, 'scripts/generate-release-meta.js')
    try {
      const stdout = execFileSync(process.execPath, [script, '11.18.0-ywzc.19', out], {
        cwd: repoRoot,
        encoding: 'utf8',
      })
      expect(stdout).toContain('CHANGELOG 无该定制版本段，改用 v11.18.0 的摘要')
      const meta = JSON.parse(fs.readFileSync(out, 'utf8')) as {
        version: string
        summary: { zh: string; en: string }
      }
      expect(meta.version).toBe('11.18.0-ywzc.19')
      expect(meta.summary.en).toBe(readChangelogSummary('11.18.0', 'en'))
      expect(meta.summary.zh).toBe(readChangelogSummary('11.18.0', 'zh'))

      const plainOut = path.join(os.tmpdir(), `release-meta-plain-${process.pid}.json`)
      const plainStdout = execFileSync(process.execPath, [script, '11.18.0', plainOut], {
        cwd: repoRoot,
        encoding: 'utf8',
      })
      expect(plainStdout).not.toContain('无该定制版本段')
      const plain = JSON.parse(fs.readFileSync(plainOut, 'utf8')) as { version: string; summary: { en: string } }
      expect(plain.version).toBe('11.18.0')
      expect(plain.summary.en).toBe(meta.summary.en)
      fs.rmSync(plainOut, { force: true })

      let failed: unknown
      try {
        execFileSync(process.execPath, [script, '0.0.0-ywzc.1', out], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: 'pipe',
        })
      } catch (error) {
        failed = error
      }
      const err = failed as { status?: number; stderr?: string | Buffer }
      expect(err.status).toBe(1)
      expect(String(err.stderr)).toContain('CHANGELOG 中未找到版本摘要')
    } finally {
      fs.rmSync(out, { force: true })
    }
  })
})
