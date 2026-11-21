/** Read-only MCP bridge to a local c0ntext memory engine. */
export { createServer, ServerConfigError, type ServerHandle } from './server.ts'
export { resolveConfig, type Config } from './config.ts'
export { createEngineClient, type EngineClient, type EngineResult } from './engine.ts'
export { toolDefinitions, TOOL_NAMES, LISTED_TOOLS } from './tools.ts'
