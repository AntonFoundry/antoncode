#!/usr/bin/env node
/** stdio entry point: started directly by the client agent, never by a dsh profile. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createServer, ServerConfigError } from './server.ts'

try {
  const handle = await createServer()
  await handle.connect(new StdioServerTransport())
} catch (error) {
  // Never print the key. Config errors name only the variable at fault.
  const message = error instanceof ServerConfigError
    ? error.message
    : 'memory server failed to start (check C0NTEXT_ENDPOINT and the engine)'
  process.stderr.write(`mcp-memory-server: ${message}\n`)
  process.exitCode = 1
}
