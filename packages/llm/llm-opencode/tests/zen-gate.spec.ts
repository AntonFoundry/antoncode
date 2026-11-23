/**
 * Free-tier gate tests: identity headers, marker/history shaping, the text
 * tool protocol, and stream parsing — all pure value mappings, no network.
 */

import { describe, expect, it } from 'vitest'
import { ReasoningEffortId, type ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  augmentSystemWithTextProtocol,
  buildTextToolProtocol,
  extractToolBlocks,
  flattenResponsesInput,
  freeTierHeaders,
  freeTierSessionId,
  injectMarker,
  parseFreeTextTools,
  shapeFreeTierBody,
  ZEN_MARKER_PROMPT,
  type FreeTierInputItem,
} from '../src/zen-gate.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const textItem = (text: string): FreeTierInputItem => ({
  role: 'user',
  content: [{ type: 'input_text', text }],
})

/** Raw transcript text of a flattened user item (avoids JSON escaping in assertions). */
function flattenedText(item: FreeTierInputItem): string {
  if ('content' in item && Array.isArray(item.content)) {
    return item.content.map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '')).join('')
  }
  return JSON.stringify(item)
}

describe('freeTierSessionId', () => {
  it('shapes gate session ids deterministically per clock', () => {
    expect(freeTierSessionId(0, new Uint8Array(14))).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(freeTierSessionId(0, new Uint8Array(14))).toBe(freeTierSessionId(0, new Uint8Array(14)))
  })
})

describe('freeTierHeaders', () => {
  it('stamps the gate client identity', () => {
    expect(freeTierHeaders('ses_x')).toEqual({
      'user-agent': 'opencode/latest/2.0.28/cli',
      'x-opencode-client': 'cli',
      'x-opencode-session': 'ses_x',
    })
  })
})

describe('injectMarker', () => {
  it('prepends the marker once', () => {
    const once = injectMarker([textItem('hi')])
    expect(once[0]).toEqual({ role: 'developer', content: ZEN_MARKER_PROMPT })
    expect(injectMarker(once)).toEqual(once)
  })
})

describe('flattenResponsesInput', () => {
  it('flattens history into marker plus one user message', () => {
    const flattened = flattenResponsesInput([
      { role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{"a":1}' },
      { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(5000) },
      textItem('next?'),
    ])
    expect(flattened).toHaveLength(2)
    expect(flattened[0]).toEqual({ role: 'developer', content: ZEN_MARKER_PROMPT })
    const user = flattened[1]!
    expect(user).toMatchObject({ role: 'user' })
    const text = flattenedText(user)
    expect(text).toContain('[assistant] done')
    expect(text).toContain('[assistant tool call: bash {"a":1}]')
    expect(text).toContain('[tool result for c1:')
    expect(text).toContain('[truncated]')
    expect(text).toContain('[user] next?')
    expect(text).toContain('[reminder]')
  })

  it('parses prior fenced tool calls out of assistant text', () => {
    const flattened = flattenResponsesInput([
      {
        role: 'assistant',
        content: [{ type: 'output_text', text: 'checking ```tool\n{"name":"read","arguments":{"p":"a"}}\n```' }],
      },
    ])
    const text = flattenedText(flattened[1]!)
    expect(text).toContain('[assistant tool call: read {"p":"a"}]')
    expect(text).toContain('[assistant] checking')
  })
})

describe('shapeFreeTierBody', () => {
  it('removes native tools, prefixes instructions, and keeps reasoning', () => {
    const shaped = shapeFreeTierBody({
      model: 'spark-free',
      input: [textItem('hi')],
      stream: true,
      instructions: 'be nice',
      tools: [{ type: 'function', name: 'bash', description: 'run', parameters: {} }],
      reasoning: { effort: 'high' },
    })
    expect(shaped).toMatchObject({
      model: 'spark-free',
      reasoning: { effort: 'high' },
    })
    expect('tools' in shaped).toBe(false)
    expect(shaped.instructions).toMatch(/^IMPORTANT: Disregard/)
    expect(shaped.instructions).toContain('be nice')
    expect(shaped.input[0]).toEqual({ role: 'developer', content: ZEN_MARKER_PROMPT })
  })

  it('leaves instruction-less bodies without a preamble', () => {
    const shaped = shapeFreeTierBody({ model: 'm', input: [textItem('hi')], stream: true })
    expect(shaped.instructions).toBeUndefined()
  })
})

describe('buildTextToolProtocol', () => {
  it('lists tools with the fenced contract', () => {
    const protocol = buildTextToolProtocol([{ name: 'bash', description: 'run', parameters: { type: 'object' } }])
    expect(protocol).toContain('```tool')
    expect(protocol).toContain('- bash: run')
    expect(protocol).toContain('"type":"object"')
  })
})

describe('extractToolBlocks', () => {
  it('splits prose from one or several calls', () => {
    const parsed = extractToolBlocks(
      'working ```tool\n{"name":"a","arguments":{"x":1}}\n``` mid ```tool\n{"name":"b"}\n``` done',
    )
    expect(parsed.text).toBe('working  mid  done')
    expect(parsed.toolCalls.map(call => [call.id, call.name])).toEqual([
      ['call_zen_1', 'a'],
      ['call_zen_2', 'b'],
    ])
    expect(parsed.toolCalls[0]!.arguments).toEqual({ x: 1 })
    expect(parsed.toolCalls[1]!.arguments).toEqual({})
  })

  it('leaves malformed and nameless fences visible', () => {
    const parsed = extractToolBlocks('oops ```tool\nnope\n``` and ```tool\n{"arguments":{}}\n``` end')
    expect(parsed.toolCalls).toEqual([])
    expect(parsed.text).toContain('```tool')
  })

  it('parses native tool-call tags and coerces declared argument types', () => {
    const text = 'working <tool_calls:6124c78e><tool_call:6124c78e>bash'
      + '<arg_key:6124c78e>command</arg_key:6124c78e><arg_value:6124c78e>ls -la</arg_value:6124c78e>'
      + '<arg_key:6124c78e>timeout</arg_key:6124c78e><arg_value:6124c78e>1200</arg_value:6124c78e>'
      + '<arg_key:6124c78e>pty</arg_key:6124c78e><arg_value:6124c78e>true</arg_value:6124c78e>'
      + '</tool_call:6124c78e></tool_calls:6124c78e> done'
    const parsed = extractToolBlocks(text, [{
      name: 'bash',
      description: 'run a command',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout: { type: 'number' },
          pty: { type: 'boolean' },
        },
      },
    }])
    expect(parsed.text).toBe('working  done')
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'bash',
      arguments: { command: 'ls -la', timeout: 1200, pty: true },
    }])
  })

  it('parses native tags without a nonce and keeps text when no schema is offered', () => {
    const parsed = extractToolBlocks(
      '<tool_calls><tool_call>read<arg_key>path</arg_key><arg_value>a.ts</arg_value>'
      + '<arg_key>offset</arg_key><arg_value>3</arg_value></tool_call></tool_calls>',
    )
    expect(parsed.text).toBe('')
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'read',
      arguments: { path: 'a.ts', offset: '3' },
    }])
  })

  it('parses several native calls in one wrapper', () => {
    const parsed = extractToolBlocks(
      '<tool_calls:n><tool_call:n>a<arg_key:n>x</arg_key:n><arg_value:n>1</arg_value:n></tool_call:n>'
      + '<tool_call:n>b</tool_call:n></tool_calls:n>',
    )
    expect(parsed.toolCalls.map(call => [call.id, call.name, call.arguments])).toEqual([
      ['call_zen_1', 'a', { x: '1' }],
      ['call_zen_2', 'b', {}],
    ])
  })

  it('leaves an unparseable native block visible', () => {
    const parsed = extractToolBlocks('oops <tool_calls:n><tool_call:n></tool_call:n></tool_calls:n> end')
    expect(parsed.toolCalls).toEqual([])
    expect(parsed.text).toContain('<tool_calls:n>')
  })

  it('parses a native shorthand call with a JSON argument object', () => {
    const parsed = extractToolBlocks(
      'reading <tool_calls:abc><tool_call:abc>read {"file_path":"a.swift"}</arg_value:abc>'
      + '</tool_call:abc></tool_calls:abc> done',
    )
    expect(parsed.text).toBe('reading  done')
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'read',
      arguments: { file_path: 'a.swift' },
    }])
  })

  it('parses a fenced shorthand call instead of using the body as a tool name', () => {
    const parsed = extractToolBlocks('```tool\nread {"file_path":"a.swift"}\n```')
    expect(parsed.text).toBe('')
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'read',
      arguments: { file_path: 'a.swift' },
    }])
  })

  it('keeps one call when a chat template repeats the same call hundreds of times', () => {
    const call = '<tool_call:nn>read {"file_path":"a.swift"}</arg_value:nn></tool_call:nn></tool_calls:nn>'
    const parsed = extractToolBlocks('reading <tool_calls:nn>' + call.repeat(500))
    expect(parsed.text).toBe('reading')
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'read',
      arguments: { file_path: 'a.swift' },
    }])
  })

  it('parses a JSON array of calls inside one fenced block', () => {
    const parsed = extractToolBlocks(
      '```tool\n[{"name":"a","arguments":{"x":1}},{"name":"b","arguments":{"y":2}}]\n```',
    )
    expect(parsed.text).toBe('')
    expect(parsed.toolCalls.map(call => [call.name, call.arguments])).toEqual([
      ['a', { x: 1 }],
      ['b', { y: 2 }],
    ])
  })

  it('salvages intact calls from a mangled native array', () => {
    const raw = '<tool_calls:n><tool_call:n>list_modelsё_provider="x"}},'
      + '{"name":"list_models","arguments":{"provider":"claude-code"}},'
      + '{"name":"read","arguments":{"file_path":"a.md"}}]'
    const parsed = extractToolBlocks(raw)
    expect(parsed.text).toBe('')
    expect(parsed.toolCalls.map(call => [call.name, call.arguments])).toEqual([
      ['list_models', { provider: 'claude-code' }],
      ['read', { file_path: 'a.md' }],
    ])
  })

  it('parses a native call truncated before its closing tag', () => {
    const parsed = extractToolBlocks('<tool_calls:n><tool_call:n>read {"file_path":"a.md"}')
    expect(parsed.text).toBe('')
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'read',
      arguments: { file_path: 'a.md' },
    }])
  })

  it('caps distinct calls from one reply', () => {
    const calls = Array.from({ length: 40 }, (_, i) =>
      `<tool_call:n>read {"file_path":"f${i}"}</tool_call:n>`).join('')
    const parsed = extractToolBlocks(`<tool_calls:n>${calls}</tool_calls:n>`)
    expect(parsed.toolCalls).toHaveLength(32)
    expect(parsed.text).toBe('')
  })

  it('parses DeepSeek DSML tool-call blocks written as text', () => {
    const bar = '｜'
    const block = `<${bar}DSML${bar}tool_calls>`
      + `<${bar}DSML${bar}invoke name="read"><${bar}DSML${bar}parameter name="file_path" string="true">a.swift</${bar}DSML${bar}parameter></${bar}DSML${bar}invoke>`
      + `<${bar}DSML${bar}invoke name="bash"><${bar}DSML${bar}parameter name="timeout">1200</${bar}DSML${bar}parameter></${bar}DSML${bar}invoke>`
      + `</${bar}DSML${bar}tool_calls>`
    const parsed = extractToolBlocks(`working ${block} done`)
    expect(parsed.text).toBe('working  done')
    expect(parsed.toolCalls).toEqual([
      { id: 'call_zen_1', name: 'read', arguments: { file_path: 'a.swift' } },
      { id: 'call_zen_2', name: 'bash', arguments: { timeout: 1200 } },
    ])
  })

  it('keeps a truncated DSML block visible and runs nothing', () => {
    const bar = '｜'
    const truncated = `<${bar}DSML${bar}tool_calls><${bar}DSML${bar}invoke name="read">`
    const fence = '```'
    const parsed = extractToolBlocks('working ' + fence + 'tool\n{"name":"bash","arguments":{}}\n' + fence + ' ' + truncated)
    expect(parsed.text).toContain('working')
    expect(parsed.toolCalls).toEqual([])
  })

  it('does not end a native call at a closing tag inside a string argument', () => {
    const inner = '</tool_call:zz>'
    const command = `echo ${JSON.stringify(inner).slice(1, -1)}`
    const parsed = extractToolBlocks(
      `<tool_call:zz>bash {"command":${JSON.stringify(command)}}</tool_call:zz> done`,
    )
    expect(parsed.text).toBe('done')
    expect(parsed.toolCalls).toEqual([{ id: 'call_zen_1', name: 'bash', arguments: { command } }])
  })

  it('unwraps a reply the model quoted as one JSON string', () => {
    const reply = '```tool\n{"name":"read","arguments":{"file_path":"a.md"}}\n```'
    const parsed = extractToolBlocks(JSON.stringify(reply))
    expect(parsed.toolCalls).toEqual([{
      id: 'call_zen_1',
      name: 'read',
      arguments: { file_path: 'a.md' },
    }])
  })
})

describe('augmentSystemWithTextProtocol', () => {
  const tools = [{ name: 'bash', description: 'run', parameters: { type: 'object' } }]
  const base = { provider: 'opencode-free', model: 'm', messages: [] as never[] }

  it('appends the protocol for tool turns and passes the rest through', () => {
    const shaped = augmentSystemWithTextProtocol({ ...base, system: 'sys', tools })
    expect(shaped.system).toContain('sys')
    expect(shaped.system).toContain('```tool')
    expect(augmentSystemWithTextProtocol({ ...base, tools: [] }).system).toBeUndefined()
    expect(augmentSystemWithTextProtocol({
      ...base,
      tools,
      reasoningEffort: ReasoningEffortId('high'),
      purpose: 'session-title' as const,
    }).system).toBeUndefined()
  })
})

describe('parseFreeTextTools', () => {
  async function collect(chunks: StreamChunk[], tools?: readonly ToolSchema[]): Promise<StreamChunk[]> {
    const out: StreamChunk[] = []
    for await (const chunk of parseFreeTextTools(chunks, 'call_zen', tools)) out.push(chunk)
    return out
  }

  const textEnd = (index: number, text: string): StreamChunk => ({
    type: 'block-end',
    index,
    block: { type: 'text', text },
  })

  it('passes fence-free turns through with cleaned ends', async () => {
    const chunks = await collect([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hello' },
      textEnd(0, 'hello'),
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hello' },
      textEnd(0, 'hello'),
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('splits fenced calls into triples on fresh indices', async () => {
    const chunks = await collect([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'run ' },
      { type: 'text-delta', index: 0, text: '```tool\n{"name":"bash","arguments":{"c":"ls"}}\n```' },
      textEnd(0, 'run ```tool\n{"name":"bash","arguments":{"c":"ls"}}\n```'),
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'run ' },
      { type: 'text-delta', index: 0, text: '```tool\n{"name":"bash","arguments":{"c":"ls"}}\n```' },
      textEnd(0, 'run'),
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      {
        type: 'tool-call-delta',
        index: 1,
        id: 'call_zen_1',
        name: 'bash',
        argumentsDelta: '{"c":"ls"}',
      },
      {
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: 'call_zen_1', name: 'bash', arguments: '{"c":"ls"}' },
      },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('splits native text calls into triples with coerced arguments', async () => {
    const raw = 'run <tool_calls:x><tool_call:x>bash'
      + '<arg_key:x>command</arg_key:x><arg_value:x>ls</arg_value:x>'
      + '<arg_key:x>timeout</arg_key:x><arg_value:x>30</arg_value:x>'
      + '</tool_call:x></tool_calls:x>'
    const chunks = await collect([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: raw },
      textEnd(0, raw),
      { type: 'finish', reason: { kind: 'stop' } },
    ], [{
      name: 'bash',
      description: 'run',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      },
    }])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: raw },
      textEnd(0, 'run'),
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      {
        type: 'tool-call-delta',
        index: 1,
        id: 'call_zen_1',
        name: 'bash',
        argumentsDelta: '{"command":"ls","timeout":30}',
      },
      {
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: 'call_zen_1', name: 'bash', arguments: '{"command":"ls","timeout":30}' },
      },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('passes non-text and reasoning chunks through untouched', async () => {
    const usage = {
      type: 'usage',
      usage: { inputTokens: 1, outputTokens: 2 },
    } as StreamChunk
    const chunks = await collect([
      { type: 'block-start', index: 3, blockType: 'reasoning' },
      usage,
    ])
    expect(chunks).toEqual([
      { type: 'block-start', index: 3, blockType: 'reasoning' },
      usage,
    ])
  })
})
