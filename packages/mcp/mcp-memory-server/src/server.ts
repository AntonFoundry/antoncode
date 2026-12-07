/**
 * MCP server assembly. Verifies the key is read-only before registering tools.
 * @module @deepseek-ai/dsh-mcp-memory-server/server
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { assertReadOnly, resolveConfig, ServerConfigError, type Config } from './config.ts'
import { createEngineClient, type EngineClient, type FetchLike } from './engine.ts'
import { toolDefinitions } from './tools.ts'

/** A connected MCP server handle. */
export interface ServerHandle {
  readonly server: Server
  readonly config: Config
  readonly engine: EngineClient
  connect(transport: Parameters<Server['connect']>[0]): Promise<void>
  close(): Promise<void>
}

/**
 * Build the MCP server after verifying least privilege against the engine.
 * @param env - environment snapshot, injectable for tests.
 * @param transport - engine HTTP transport, injectable for tests.
 * @returns the server handle after configuration and scope validation.
 */
export async function createServer(
  env: Readonly<Record<string, string | undefined>> = process.env,
  transport?: FetchLike,
): Promise<ServerHandle> {
  const config = resolveConfig(env)
  const engine = createEngineClient(config, transport)
  const whoami = await engine.whoami()
  assertReadOnly(whoami, config.allowedProjects)

  const definitions = toolDefinitions(engine, `mcp-${Date.now()}`)
  const server = new Server(
    { name: 'dsh-mcp-memory-server', version: '0.2.2-alpha.2' },
    { capabilities: { tools: {} }, instructions: 'Read-only access to this machine\'s c0ntext memory.' },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: definitions.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    const tool = definitions.find(candidate => candidate.name === name)
    if (tool === undefined) throw new Error(`unknown tool: ${name}`)
    const text = await tool.handler(args ?? {})
    return { content: [{ type: 'text' as const, text }] }
  })

  return {
    server, config, engine,
    connect: async (t) => { await server.connect(t) },
    close: async () => { await server.close() },
  }
}

export { ServerConfigError }
