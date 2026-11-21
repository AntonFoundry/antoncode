import { describe, expect, it } from 'vitest'
import { assertReadOnly, resolveConfig, ServerConfigError } from '../src/config.ts'
import { FAKE_ENV, FAKE_KEY } from './fake-engine.ts'

describe('configuration', () => {
  it('resolves defaults with a fake key', () => {
    expect(resolveConfig(FAKE_ENV)).toMatchObject({ endpoint: 'http://127.0.0.1:18099', apiKey: FAKE_KEY, project: 'c0ntext' })
  })

  it('refuses a missing key', () => {
    expect(() => resolveConfig({ ...FAKE_ENV, C0NTEXT_API_KEY: '  ' })).toThrow(ServerConfigError)
  })

  it.each(['http://example.com:8090', 'ftp://127.0.0.1', 'http://user:pass@127.0.0.1:8090', 'not a url'])(
    'refuses a non-loopback or credentialed endpoint: %s', (endpoint) => {
      expect(() => resolveConfig({ ...FAKE_ENV, C0NTEXT_ENDPOINT: endpoint })).toThrow(ServerConfigError)
    },
  )

  it('accepts loopback http and https endpoints', () => {
    expect(resolveConfig({ ...FAKE_ENV, C0NTEXT_ENDPOINT: 'http://localhost:8090/' }).endpoint).toBe('http://localhost:8090')
    expect(resolveConfig({ ...FAKE_ENV, C0NTEXT_ENDPOINT: 'https://127.0.0.1:8090' }).endpoint).toBe('https://127.0.0.1:8090')
  })

  it('rejects malformed project names and empty allow-lists', () => {
    expect(() => resolveConfig({ ...FAKE_ENV, C0NTEXT_PROJECT: 'bad project!' })).toThrow(ServerConfigError)
    expect(() => resolveConfig({ ...FAKE_ENV, C0NTEXT_ALLOWED_PROJECTS: ' , ' })).toThrow(ServerConfigError)
  })

  it('accepts only read scope', () => {
    expect(() => assertReadOnly({ scopes: ['read'] }, undefined)).not.toThrow()
    expect(() => assertReadOnly({ scopes: [] }, undefined)).toThrow(/read scope only/)
  })

  it.each([['write'], ['admin'], ['read', 'write'], ['admin', 'read']])(
    'refuses key with scopes %j', (...scopes) => {
      expect(() => assertReadOnly({ scopes }, undefined)).toThrow(/read scope only/)
    },
  )

  it('refuses a missing or malformed scope list', () => {
    expect(() => assertReadOnly({}, undefined)).toThrow(/scope list/)
    expect(() => assertReadOnly({ scopes: ['read', 3] }, undefined)).toThrow(/scope list/)
  })

  it('checks the engine project allow-list against the configured subset', () => {
    expect(() => assertReadOnly({ scopes: ['read'], projects: ['c0ntext'] }, ['c0ntext'])).not.toThrow()
    expect(() => assertReadOnly({ scopes: ['read'], projects: ['other'] }, ['c0ntext'])).toThrow(/outside C0NTEXT_ALLOWED_PROJECTS/)
    expect(() => assertReadOnly({ scopes: ['read'], projects: ['c0ntext'] }, undefined)).not.toThrow()
  })

  it('error messages never contain the key value', () => {
    try { resolveConfig({ ...FAKE_ENV, C0NTEXT_ENDPOINT: 'http://example.com' }) } catch (error) {
      expect(String(error)).not.toContain(FAKE_KEY)
    }
  })
})
