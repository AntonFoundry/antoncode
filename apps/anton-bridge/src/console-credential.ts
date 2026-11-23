/** The Console key login the bridge forwards from the managed credential document. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Credential reference the console route's key field writes. */
export const CONSOLE_KEY_REF = 'OPENCODE_CONSOLE_TOKEN'

/**
 * The environment name the Console plugin reads its key login from. It wins
 * over the stored workspace sign-in, so a pasted key takes precedence until
 * it is removed and the harness restarts.
 */
export const CONSOLE_KEY_ENV = 'OPENCODE_API_KEY'

/**
 * Read one `refs:` entry out of the managed credential document. The document
 * is credentials-local's YAML: a top-level `refs:` map whose keys sit at a
 * two-space indent and whose values are plain or single-quoted scalars. The
 * narrow shape keeps the bridge free of a YAML dependency; a document that
 * drifts from it simply yields no key.
 * @param home - the DSH home holding `.credentials.yaml`.
 * @param ref - the credential reference to read.
 * @returns the stored value, or undefined when the document or entry is absent.
 */
export function storedCredentialRef(home: string, ref: string): string | undefined {
  const path = join(home, '.credentials.yaml')
  if (!existsSync(path)) return undefined
  const lines = readFileSync(path, 'utf8').split('\n')
  const refsAt = lines.findIndex(line => line.trimEnd() === 'refs:')
  if (refsAt === -1) return undefined
  for (let index = refsAt + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim().length === 0) continue
    if (!line.startsWith('  ')) break
    const entry = /^ {2}([A-Za-z0-9_]+): (.*)$/.exec(line)
    if (entry === null || entry[1] !== ref) continue
    const raw = entry[2] ?? ''
    const value = /^'(.*)'$/.exec(raw) !== null
      ? (/^'(.*)'$/.exec(raw)?.[1] ?? '').replace(/''/g, "'")
      : /^"(.*)"$/.exec(raw) !== null
        ? (/^"(.*)"$/.exec(raw)?.[1] ?? '').replace(/\\"/g, '"')
        : raw
    return value.length > 0 ? value : undefined
  }
  return undefined
}
