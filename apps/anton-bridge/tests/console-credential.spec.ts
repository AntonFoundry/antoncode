import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CONSOLE_KEY_REF, storedCredentialRef } from '../src/console-credential.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function homeWith(text: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'anton-console-key-'))
  directories.push(directory)
  if (text.length > 0) writeFileSync(join(directory, '.credentials.yaml'), text)
  return directory
}

describe('storedCredentialRef', () => {
  it('reads a plain and a single-quoted refs entry', () => {
    const home = homeWith([
      'version: 1',
      'records:',
      '  some/record:',
      '    kind: grant',
      'refs:',
      `  ${CONSOLE_KEY_REF}: sk-console-123`,
      '  OTHER_REF: plain-value',
    ].join('\n'))
    expect(storedCredentialRef(home, CONSOLE_KEY_REF)).toBe('sk-console-123')
    expect(storedCredentialRef(home, 'OTHER_REF')).toBe('plain-value')
  })

  it('unquotes YAML single-quoted values and restores doubled quotes', () => {
    const home = homeWith("refs:\n  KEY: 'it''s \"quoted\"'\n")
    expect(storedCredentialRef(home, 'KEY')).toBe('it\'s "quoted"')
  })

  it('reads the refs block only and ignores later top-level keys', () => {
    const home = homeWith([
      'refs:',
      '  A: one',
      'records:',
      '  B: two',
    ].join('\n'))
    expect(storedCredentialRef(home, 'A')).toBe('one')
    expect(storedCredentialRef(home, 'B')).toBeUndefined()
  })

  it('answers undefined without the document, block, entry, or empty value', () => {
    expect(storedCredentialRef(homeWith(''), CONSOLE_KEY_REF)).toBeUndefined()
    expect(storedCredentialRef(homeWith('version: 1\n'), CONSOLE_KEY_REF)).toBeUndefined()
    expect(storedCredentialRef(homeWith('refs:\n  OTHER: x\n'), CONSOLE_KEY_REF)).toBeUndefined()
    expect(storedCredentialRef(homeWith('refs:\n  KEY: \n'), 'KEY')).toBeUndefined()
  })
})
