import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error The vendored JavaScript bundle ships without declarations.
import { install } from '../index.js'

function requestHeaders() {
  const listeners = new Map<string, (...args: never[]) => unknown>()
  const ctx = {
    on: (event: string, listener: (...args: never[]) => unknown) => listeners.set(event, listener),
    provide: () => () => {},
    get: () => undefined,
    effect: () => {},
    tools: { guard: () => {}, register: () => {} },
  }
  install(ctx, {})
  return listeners.get('llm-pi-ai/request-headers')! as (
    request: { sessionId: string | undefined }, headers: Record<string, string>, next: () => Record<string, string>,
  ) => Record<string, string>
}

describe('OpenCode Console request headers hook', () => {
  it('adds session attribution for a case-insensitive marker and preserves other headers', () => {
    const headers = { 'X-OpenCode-Plugin': 'console', authorization: 'Bearer token', 'X-Harness': 'harness' }
    const next = vi.fn(() => headers)
    expect(requestHeaders()({ sessionId: 'session-1' }, headers, next)).toBe(headers)
    expect(headers).toEqual({ 'X-OpenCode-Plugin': 'console', authorization: 'Bearer token', 'X-Harness': 'harness', 'x-opencode-session': 'session-1' })
    expect(next).toHaveBeenCalledOnce()
  })

  it('replaces all case variants of an existing session header', () => {
    const headers = { 'x-opencode-plugin': 'console', 'X-OpenCode-Session': 'old', 'X-OPENCODE-SESSION': 'older' }
    const next = vi.fn(() => headers)
    requestHeaders()({ sessionId: 'session-2' }, headers, next)
    expect(headers).toEqual({ 'x-opencode-plugin': 'console', 'x-opencode-session': 'session-2' })
    expect(next).toHaveBeenCalledOnce()
  })

  it.each([
    [{ sessionId: 'session-1' }, { 'other-header': 'value' }],
    [{ sessionId: undefined }, { 'x-opencode-plugin': 'console', 'X-OpenCode-Session': 'old' }],
  ])('delegates without changing unrelated or sessionless requests', (request, headers) => {
    const original = { ...headers }
    const result = { downstream: 'result' }
    const next = vi.fn(() => result)
    expect(requestHeaders()(request, headers, next)).toBe(result)
    expect(headers).toEqual(original)
    expect(next).toHaveBeenCalledOnce()
  })
})
