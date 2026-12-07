/**
 * Read-only tools exposed to the client agent.
 *
 * Names and descriptions are phrased in task terms, never transport terms.
 * There is deliberately no write, curate, archive or ingest tool.
 * @module @deepseek-ai/dsh-mcp-memory-server/tools
 */

import { z, type ZodType } from 'zod'
import type { EngineClient } from './engine.ts'

/** Cap on serialized tool output before the truncation marker is appended. */
export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024
/** Truncation marker appended to bounded output. */
export const TRUNCATION_MARKER = '\n…[output truncated]'

/** Tool names exposed over MCP. */
export const TOOL_NAMES = ['c0ntext_search', 'c0ntext_map', 'c0ntext_health'] as const

const querySchema = z.object({
  query: z.string().min(1).max(4000).describe('What you want to recall from memory'),
  zones: z.array(z.string().min(1).max(80)).max(16).optional().describe('Optional memory zones to focus on'),
  time: z.record(z.string(), z.unknown()).optional().describe('Optional time constraint such as order oldest_first'),
})

const mapSchema = z.object({
  zone: z.string().min(1).max(80).optional().describe('Optional zone to expand'),
  offset: z.number().int().min(0).max(100000).optional().describe('Page offset when walking zones'),
})

/** Description of one MCP tool and its handler factory. */
export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly handler: (args: Record<string, unknown>) => Promise<string>
}

/**
 * Define the read-only tools for a memory MCP server.
 * @param engine - client for the validated memory engine.
 * @param session - alias for session-scoped memory reads.
 * @returns tool definitions and their request handlers.
 */
export function toolDefinitions(engine: EngineClient, session: string): readonly ToolDefinition[] {
  return [
    {
      name: 'c0ntext_search',
      description: 'Search this machine\'s durable memory for relevant earlier work, decisions and notes. Read-only.',
      inputSchema: zodToJson(querySchema),
      handler: async (args) => {
        const input = querySchema.parse(args)
        const result = await engine.query({
          query: input.query,
          ...(input.zones === undefined ? {} : { zones: input.zones }),
          ...(input.time === undefined ? {} : { time: input.time as Record<string, unknown> }),
        })
        const evidence = Array.isArray(result.evidence) ? result.evidence.slice(0, 400) : []
        const manifest = typeof result.context_manifest === 'object' && result.context_manifest !== null
          ? result.context_manifest as Record<string, unknown> : {}
        const zones = Array.isArray(manifest.zones) ? manifest.zones.slice(0, 16) : []
        return bound(JSON.stringify({
          intent: typeof result.intent === 'string' ? result.intent : '',
          evidence,
          manifest: { manifest_id: manifest.manifest_id, token_estimate: manifest.token_estimate, zones },
        }, null, 2))
      },
    },
    {
      name: 'c0ntext_map',
      description: 'Show the memory zone index and short previews so you can choose where to search. Read-only.',
      inputSchema: zodToJson(mapSchema),
      handler: async (args) => {
        const input = mapSchema.parse(args)
        const digest = await engine.digest(defaultProject(), session)
        const manifest = await engine.manifest(defaultProject(), session)
        const zones = Array.isArray(manifest.zones) ? manifest.zones : []
        const selected = input.zone === undefined ? zones : zones.filter((zone) => {
          return typeof zone === 'object' && zone !== null
            && (zone as Record<string, unknown>).zone_id === input.zone
        })
        const offset = input.offset ?? 0
        const page = selected.slice(offset, offset + 12)
        return bound(JSON.stringify({ digest, offset, zones: page, total_zones: selected.length }, null, 2))
      },
    },
    {
      name: 'c0ntext_health',
      description: 'Report which memory channels are active (embedding, reranking, worker). No secrets are included.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const health = await engine.health()
        const safe: Record<string, unknown> = {}
        for (const key of ['engine', 'events', 'worker', 'vector', 'reranker', 'nav', 'uptime_s', 'health_age_s', 'channels']) {
          if (Object.hasOwn(health, key)) safe[key] = health[key]
        }
        return bound(JSON.stringify(safe, null, 2))
      },
    },
  ]
}

/** Alias used by the MCP server's session-scoped calls. */
function defaultProject(): string {
  return process.env.C0NTEXT_PROJECT?.trim() || 'c0ntext'
}

/**
 * Bound a serialized response with a visible truncation marker.
 * @param text - response before applying the output byte limit.
 * @returns the response or its marked prefix if it exceeds the limit.
 */
export function bound(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_TOOL_OUTPUT_BYTES) return text
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8')
  const cut = Buffer.from(text, 'utf8').subarray(0, MAX_TOOL_OUTPUT_BYTES - markerBytes).toString('utf8')
  return cut + TRUNCATION_MARKER
}

/** Minimal zod-to-JSON-schema projection for MCP tool registration. */
function zodToJson(schema: ZodType): Record<string, unknown> {
  const description = schema.description === undefined ? {} : { description: schema.description }
  if (schema instanceof z.ZodObject) {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, value] of Object.entries(schema.shape)) {
      properties[key] = zodToJson(value as ZodType)
      if (!(value as ZodType).isOptional()) required.push(key)
    }
    return { type: 'object', properties, required, additionalProperties: false, ...description }
  }
  if (schema instanceof z.ZodString) return { type: 'string', ...description }
  if (schema instanceof z.ZodNumber) return { type: 'integer', ...description }
  if (schema instanceof z.ZodArray) return { type: 'array', items: zodToJson(schema.element as ZodType), ...description }
  if (schema instanceof z.ZodRecord) return { type: 'object', additionalProperties: true, ...description }
  if (schema instanceof z.ZodOptional) return zodToJson(schema.unwrap() as ZodType)
  return { ...description }
}

/** Stable listing of tool names for the no-mutation test. */
export const LISTED_TOOLS: readonly string[] = TOOL_NAMES
