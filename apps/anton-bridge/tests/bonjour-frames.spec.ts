import { expect, test } from 'bun:test'
import { createBonjourFrameParser, type BonjourFrame } from '../src/bonjour-frames.ts'

const bytes = (s: string) => new TextEncoder().encode(s)

test('decodes bytewise chunks and preserves exact uint64 IDs', () => {
  const output: BonjourFrame[] = []
  const parser = createBonjourFrameParser((frame) => { output.push(frame) })
  for (const byte of bytes('upsert\t18446744073709551615\tHost.LOCAL\t65535\nremove\t1\n')) {
    parser.push(Uint8Array.of(byte))
  }
  parser.end()
  expect(output).toEqual([
    { kind: 'upsert', id: '18446744073709551615', host: 'host.local', port: 65535 },
    { kind: 'remove', id: '1' },
  ])
  expect(() => parser.push(bytes('remove\t1\n'))).toThrow()
})

test('accepts a maximum-size canonical frame', () => {
  const host = [...Array<string>(3).fill('a'.repeat(63)), 'a'.repeat(55), 'local'].join('.')
  const chunk = bytes(`upsert\t18446744073709551615\t${host}\t65535\n`)
  expect(chunk.length).toBe(288)
  const output: BonjourFrame[] = []
  const parser = createBonjourFrameParser((frame) => { output.push(frame) })
  parser.push(chunk)
  parser.end()
  expect(output).toHaveLength(1)
})

test.each([
  'remove\t0\n', 'remove\t01\n', 'remove\t18446744073709551616\n', 'remove\t1\t\n', 'remove\t1\r\n',
  'upsert\t1\ta.local\t080\n', 'upsert\t1\ta.local\t65536\n', 'upsert\t1\ta.local\t0\n',
  'upsert\t1\ta.local.\t80\n', 'upsert\t1\t-a.local\t80\n', 'upsert\t1\té.local\t80\n',
  'upsert\t1\ta.local\t80\tTXT\n', 'x'.repeat(288),
])('rejects malformed input and never resumes', (line) => {
  const output: BonjourFrame[] = []
  const parser = createBonjourFrameParser((frame) => { output.push(frame) })
  expect(() => parser.push(bytes(line))).toThrow()
  expect(() => parser.push(bytes('remove\t1\n'))).toThrow()
  expect(output).toEqual([])
})

test('rejects partial EOF and latches on callback failure', () => {
  const partial = createBonjourFrameParser(() => {})
  partial.push(bytes('remove\t1'))
  expect(() => partial.end()).toThrow()
  expect(() => partial.push(bytes('\n'))).toThrow()
  const failed = createBonjourFrameParser(() => { throw new Error('recipient failed') })
  expect(() => failed.push(bytes('remove\t1\n'))).toThrow('recipient failed')
  expect(() => failed.push(bytes('remove\t2\n'))).toThrow('closed')
})
