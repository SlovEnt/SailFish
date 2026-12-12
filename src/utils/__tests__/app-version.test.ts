import { describe, expect, it } from 'vitest'
import {
  formatVersionForDisplay,
  isCustomBuildVersion,
  parseCustomBuildVersion,
} from '../app-version'

describe('parseCustomBuildVersion', () => {
  it('parses a ywzc version into upstream version and build number', () => {
    expect(parseCustomBuildVersion('11.16.0-ywzc.14')).toEqual({
      upstreamVersion: '11.16.0',
      buildNumber: 14,
    })
    expect(parseCustomBuildVersion('11.16.0-ywzc.1')).toEqual({
      upstreamVersion: '11.16.0',
      buildNumber: 1,
    })
  })

  it('keeps an upstream prerelease segment in the upstream part', () => {
    expect(parseCustomBuildVersion('12.0.0-beta.1-ywzc.3')).toEqual({
      upstreamVersion: '12.0.0-beta.1',
      buildNumber: 3,
    })
  })

  it('returns null for plain upstream versions', () => {
    expect(parseCustomBuildVersion('11.16.0')).toBeNull()
    expect(parseCustomBuildVersion('11.16.0-beta.1')).toBeNull()
    expect(parseCustomBuildVersion('1.0')).toBeNull()
  })

  it('returns null for malformed ywzc markers', () => {
    expect(parseCustomBuildVersion('11.16.0-ywzc.')).toBeNull()
    expect(parseCustomBuildVersion('11.16.0-ywzc.x')).toBeNull()
    expect(parseCustomBuildVersion('11.16.0-ywzc.14a')).toBeNull()
    expect(parseCustomBuildVersion('11.16.0-ywzc.14-beta')).toBeNull()
    expect(parseCustomBuildVersion('11.16.0-ywzc.0')).toBeNull()
    expect(parseCustomBuildVersion('11.16.0-ywzc.-1')).toBeNull()
    expect(parseCustomBuildVersion('ywzc.14')).toBeNull()
    expect(parseCustomBuildVersion('v11.16.0-ywzc.14')).toBeNull()
    expect(parseCustomBuildVersion('11.16-ywzc.14')).toBeNull()
  })

  it('returns null for empty input', () => {
    expect(parseCustomBuildVersion('')).toBeNull()
    expect(parseCustomBuildVersion(null)).toBeNull()
    expect(parseCustomBuildVersion(undefined)).toBeNull()
  })

  it('trims surrounding whitespace', () => {
    expect(parseCustomBuildVersion('  11.16.0-ywzc.14  ')).toEqual({
      upstreamVersion: '11.16.0',
      buildNumber: 14,
    })
  })
})

describe('isCustomBuildVersion', () => {
  it('agrees with parseCustomBuildVersion', () => {
    expect(isCustomBuildVersion('11.16.0-ywzc.14')).toBe(true)
    expect(isCustomBuildVersion('11.16.0')).toBe(false)
    expect(isCustomBuildVersion('11.16.0-ywzc.x')).toBe(false)
  })
})

describe('formatVersionForDisplay', () => {
  it('expands the Chinese label for custom builds', () => {
    expect(formatVersionForDisplay('11.16.0-ywzc.14', 'zh-CN')).toBe(
      '业务支持组定制版 · 基于上游 v11.16.0 · 第 14 包',
    )
  })

  it('expands the English label for custom builds', () => {
    expect(formatVersionForDisplay('11.16.0-ywzc.14', 'en-US')).toBe(
      'Business Support Custom Build · based on upstream v11.16.0 · build 14',
    )
  })

  it('returns plain versions unchanged in both locales', () => {
    expect(formatVersionForDisplay('11.16.0', 'zh-CN')).toBe('11.16.0')
    expect(formatVersionForDisplay('11.16.0', 'en-US')).toBe('11.16.0')
  })
})
