import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { createServer, ServerConfigError } from '../src/server.ts'
import { bound, MAX_TOOL_OUTPUT_BYTES, TOOL_NAMES, TRUNCATION_MARKER } from '../src/tools.ts'
import { FAKE_ENV, FAKE_KEY, fakeEngine } from './fake-engine.ts'

async function connect(options: Parameters<typeof fakeEngine>[0] = {}, env: Record<string, string> = FAKE_ENV) {
  const fake = fakeEngine(options)
  const handle = await createServer(env, fake.fetch)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'fake-coding-agent', version: '1.0.0' })
  await Promise.all([handle.connect(serverTransport), client.connect(clientTransport)])
  return { client, handle, fake }
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content
  return content?.find(part => part.type === 'text')?.text ?? ''
}

describe('MCP memory server', () => {
  it('lists exactly the three read-only tools with task-facing names', async () => {
    const { client, handle } = await connect()
    const listed = await client.listTools()
    expect(listed.tools.map(tool => tool.name)).toEqual([...TOOL_NAMES])
    for (const tool of listed.tools) {
      expect(tool.description).toMatch(/read-only|no secrets/i)
      expect(JSON.stringify(tool)).not.toContain('X-API-Key')
    }
    expect(JSON.stringify(TOOL_NAMES)).not.toMatch(/write|ingest|curate|archive|delete/i)
    await handle.close()
  })

  it('searches memory and returns bounded evidence', async () => {
    const { client, handle, fake } = await connect()
    const result = await client.callTool({ name: 'c0ntext_search', arguments: { query: 'memory' } })
    const parsed = JSON.parse(textOf(result))
    expect(parsed.evidence[0].summary).toBe('a memory')
    expect(fake.requests.some(request => request.url.includes('/context/query'))).toBe(true)
    expect(fake.requests.every(request => request.headers['x-api-key'] === FAKE_KEY)).toBe(true)
    await handle.close()
  })

  it('maps zones with offset paging', async () => {
    const { client, handle } = await connect()
    const result = await client.callTool({ name: 'c0ntext_map', arguments: { zone: 'findings', offset: 0 } })
    const parsed = JSON.parse(textOf(result))
    expect(parsed.total_zones).toBe(1)
    expect(parsed.zones[0].zone_id).toBe('findings')
    await handle.close()
  })

  it('reports health channels without secrets', async () => {
    const { client, handle } = await connect()
    const result = await client.callTool({ name: 'c0ntext_health', arguments: {} })
    const parsed = JSON.parse(textOf(result))
    expect(parsed).toMatchObject({ engine: 'c0ntext-go', vector: 'up' })
    expect(JSON.stringify(parsed)).not.toContain(FAKE_KEY)
    await handle.close()
  })

  it('never accepts write/admin keys', async () => {
    for (const scopes of [['write'], ['admin'], ['read', 'write']]) {
      const fake = fakeEngine({ whoami: { status: 'ok', id: 'key_bad', scope: scopes[0], scopes } })
      await expect(createServer(FAKE_ENV, fake.fetch)).rejects.toThrow(ServerConfigError)
    }
  })

  it('fails closed when whoami is missing or malformed', async () => {
    for (const whoami of [{}, { scopes: 'read' }, { scopes: ['read', 1] }]) {
      const fake = fakeEngine({ whoami })
      await expect(createServer(FAKE_ENV, fake.fetch)).rejects.toThrow(ServerConfigError)
    }
  })

  it.each([401, 403, 429, 500])('reports engine HTTP %i without leaking the key', async (status) => {
    const fake = fakeEngine({ status })
    try {
      await createServer(FAKE_ENV, fake.fetch)
    } catch (error) {
      expect(String(error)).not.toContain(FAKE_KEY)
    }
  })

  it('bounds oversized tool output with a truncation marker', () => {
    const text = bound('x'.repeat(200000))
    expect(Buffer.byteLength(text, 'utf8')).toBe(MAX_TOOL_OUTPUT_BYTES)
    expect(text.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(bound('short')).toBe('short')
  })

  it('rejects an engine response over the response cap as invalid', async () => {
    const huge = 'x'.repeat(200000)
    const { client, handle } = await connect({
      bodies: { '/context/query': { status: 'success', evidence: [{ summary: huge }], context_manifest: { zones: [] } } },
    })
    await expect(client.callTool({ name: 'c0ntext_search', arguments: { query: 'x' } })).rejects.toThrow(/invalid JSON/)
    await handle.close()
  })

  it('rejects a non-loopback endpoint before any HTTP call', async () => {
    const fake = fakeEngine()
    await expect(createServer({ ...FAKE_ENV, C0NTEXT_ENDPOINT: 'http://example.com' }, fake.fetch)).rejects.toThrow(ServerConfigError)
    expect(fake.requests).toHaveLength(0)
  })
})
