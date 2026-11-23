/** One-time migrations of the profile patches earlier Anton bridges wrote. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

/**
 * Remove the `tools` row earlier bridges wrote into each profile patch. The
 * 0.2 `tools` service accepts no options (`mode` and paged presentation were
 * removed), so a row setting `mode` fails its config and every tool-using
 * plugin, the agent loop included, waits forever. The row runs from its
 * `- id: tools` line to the comment block or list item that opens the next
 * row; the comment block directly above it describes it and goes with it.
 * The untouched original is kept as `cordis.patch.yml.pre-0.2`.
 * @param patchPath - one profile's cordis.patch.yml.
 */
export function removeObsoleteToolsRow(patchPath: string): void {
  if (!existsSync(patchPath)) return
  const text = readFileSync(patchPath, 'utf8')
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.trimEnd() === '- id: tools')
  if (start === -1) return
  const isRowStart = (line: string): boolean => line.startsWith('- ')
  const isComment = (line: string): boolean => line.startsWith('#')
  let end = start + 1
  while (end < lines.length && !isRowStart(lines[end] ?? '')) end += 1
  // A comment block (and blank lines) directly above the next row belongs to it.
  while (end > start + 1 && (isComment(lines[end - 1] ?? '') || (lines[end - 1] ?? '').trim() === '')) end -= 1
  if (!lines.slice(start, end).some(line => /^\s+mode:/.test(line))) return
  let from = start
  while (from > 0 && isComment(lines[from - 1] ?? '')) from -= 1
  const backup = `${patchPath}.pre-0.2`
  if (!existsSync(backup)) writeFileSync(backup, text)
  const next = [...lines.slice(0, from), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n')
  writeFileSync(patchPath, next.trim() === '' ? '[]\n' : next)
  console.info(`Removed the obsolete tools row from ${patchPath} (original kept as ${backup})`)
}

/** Replace Anton's managed desktop-tools row while preserving later user rows.
 * @param patch - existing profile patch text.
 * @returns patch with one current managed row.
 */
export function upsertDesktopToolsRow(patch: string): string {
  const marker = '# anton-desktop-tools: managed'
  const block = `${marker}\n- insert:\n    - id: anton-desktop-tools\n      name: ./plugins/anton-desktop-tools.js\n`
  const managed = /^# anton-desktop-tools: managed\r?\n- insert:\r?\n    - id: anton-desktop-tools\r?\n      name: [^\r\n]+\r?\n?/m
  if (patch.includes(marker) && !managed.test(patch)) throw new Error('Malformed managed desktop-tools row in profile patch')
  const body = patch.replace(managed, '').replace(/\n?\[\]\s*$/, '').trimEnd()
  return body === '' ? block : `${body}\n\n${block}`
}

/**
 * Replace Anton's managed OpenCode Console block while preserving user rows.
 *
 * The block inserts the console plugin and its MCP server, makes the agent
 * loop wait for the console service, and mounts the workspace's OpenCode Go
 * route on a second `llm-pi-ai` row that is isolated to the console credential
 * provider and owns its own directory entry. That row is isolated because the
 * plugin answers only `OPENCODE_CONSOLE_TOKEN`; keeping it separate leaves the
 * profile's other pi-ai routes on the root credential provider.
 * @param patch - existing profile patch text.
 * @param routes - console provider routes to mount on the isolated row.
 * @param llmPiAiEntry - absolute path of the installed `llm-pi-ai` plugin entry.
 * @param defaultModel - workspace route and model new sessions start on.
 * @returns patch with one current managed block.
 * @throws {Error} when only one of the block markers is present.
 */
export function upsertOpenCodeConsoleRow(
  patch: string,
  routes: Readonly<Record<string, unknown>>,
  llmPiAiEntry: string,
  defaultModel: { provider: string; model: string },
): string {
  const start = '# opencode-console:start'
  const end = '# opencode-console:end'
  const block = [
    start,
    '- insert:',
    '    - id: opencode-console',
    '      name: ./plugins/opencode-console.js',
    '      isolate:',
    '        credentials: opencode-console',
    '    - id: opencode-console-mcp-opencode_console',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      inject: [opencodeConsoleMcp]',
    '      config: !!js "ctx.opencodeConsoleMcp.server(\'opencode_console\')"',
    '    - id: llm-pi-ai-console',
    `      name: ${JSON.stringify(llmPiAiEntry)}`,
    '      isolate:',
    '        credentials: opencode-console',
    '      config:',
    '        declareCatalog: false',
    '        providers:',
    ...Object.entries(routes).map(([provider, route]) => `          ${provider}: ${JSON.stringify(route)}`),
    '- id: agent-loop',
    '  inject: [opencodeConsole]',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${JSON.stringify(defaultModel.provider)}`,
    `    model: ${JSON.stringify(defaultModel.model)}`,
    end,
  ].join('\n')
  const startIndex = patch.indexOf(start)
  const endIndex = patch.indexOf(end)
  if ((startIndex === -1) !== (endIndex === -1) || (startIndex !== -1 && endIndex < startIndex)) {
    throw new Error('Malformed managed OpenCode Console block in profile patch')
  }
  let body = patch
  if (startIndex !== -1) {
    body = `${patch.slice(0, startIndex)}${patch.slice(endIndex + end.length)}`.replace(/^\r?\n/, '')
  }
  body = body.replace(/\n?\[\]\s*$/, '').trimEnd()
  return body === '' ? `${block}\n` : `${body}\n\n${block}\n`
}
