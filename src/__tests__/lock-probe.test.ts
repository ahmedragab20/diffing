// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isReviewUiProbeResponse, loopbackProbeHost, probeLockServerSync } from '../lib/lock-probe.js'

describe('review UI probe response', () => {
  it('accepts a successful HTML shell', () => {
    expect(isReviewUiProbeResponse({
      status: 200,
      contentType: 'text/html; charset=UTF-8',
      body: '<!DOCTYPE html><html><body><div id="root"></div></body></html>',
    })).toBe(true)
  })

  it('rejects API-only, error, and non-HTML responses', () => {
    expect(isReviewUiProbeResponse({
      status: 500,
      contentType: 'text/plain',
      body: 'Internal Server Error',
    })).toBe(false)
    expect(isReviewUiProbeResponse({
      status: 200,
      contentType: 'application/json',
      body: '{"round":0}',
    })).toBe(false)
    expect(isReviewUiProbeResponse({
      status: 200,
      contentType: 'text/html',
      body: 'not an html document',
    })).toBe(false)
  })
})

describe('loopbackProbeHost and non-positive ports', () => {
  it('maps wildcard and bracketed loopback hosts', () => {
    expect(loopbackProbeHost('0.0.0.0')).toBe('127.0.0.1')
    expect(loopbackProbeHost('::')).toBe('127.0.0.1')
    expect(loopbackProbeHost('[::1]')).toBe('::1')
    expect(loopbackProbeHost('::1')).toBe('::1')
    expect(loopbackProbeHost('127.0.0.1')).toBe('127.0.0.1')
  })

  it('returns false for non-TUI locks with port <= 0 and true for TUI locks', () => {
    const base = {
      host: '127.0.0.1',
      port: 0,
      pid: process.pid,
      repoRoot: '/tmp/repo',
      startedAt: 1,
      version: '0.0.0',
    }
    expect(probeLockServerSync({ ...base, mode: 'web' })).toBe(false)
    expect(probeLockServerSync({ ...base, mode: 'gh-pr' })).toBe(false)
    expect(probeLockServerSync({ ...base })).toBe(false)
    expect(probeLockServerSync({ ...base, mode: 'tui' })).toBe(true)
  })
})
