import { expect, test } from 'bun:test'
import { trackBonjourChild } from '../src/bonjour-child.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function fixture() {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const stdout = new ReadableStream<Uint8Array>({ start(controller) { stream = controller } })
  const exit = Promise.withResolvers<number>()
  const close = Promise.withResolvers<undefined>()
  let closes = 0
  let now = 0
  const tracker = trackBonjourChild({ now: () => now, child: {
    stdout, exited: exit.promise, close() { closes++; return close.promise },
  } })
  return { tracker, stream, exit, close, closes: () => closes, advance: (time: number) => { now = time } }
}

test('tracks chunks, removals and local expiry without trusting an endpoint', async () => {
  const f = fixture()
  f.stream.enqueue(bytes('upsert\t1\tA.local\t'))
  f.stream.enqueue(bytes('80\nupsert\t2\tb.local\t90\nremove\t1\n'))
  await tick()
  expect(f.tracker.snapshot()).toEqual([{ id: '2', host: 'b.local', port: 90, expiresAt: 120_000 }])
  f.advance(120_000)
  expect(f.tracker.snapshot()).toEqual([])
  f.close.resolve(undefined)
  await f.tracker.stop()
})

test.each(['stop', 'eof', 'exit', 'malformed', 'truncated', 'stream', 'exit-error'] as const)(
  'clears hints before cleanup completes on %s', async (reason) => {
    const f = fixture()
    f.stream.enqueue(bytes('upsert\t1\ta.local\t80\n'))
    await tick()
    expect(f.tracker.snapshot()).toHaveLength(1)
    switch (reason) {
      case 'stop': void f.tracker.stop(); expect(f.tracker.snapshot()).toEqual([]); break
      case 'eof': f.stream.close(); break
      case 'exit': f.exit.resolve(0); f.stream.enqueue(bytes('upsert\t2\tb.local\t80\n')); break
      case 'malformed': f.stream.enqueue(bytes('broken\nupsert\t2\tb.local\t80\n')); break
      case 'truncated': f.stream.enqueue(bytes('remove\t1')); f.stream.close(); break
      case 'stream': f.stream.error(new Error('private diagnostic')); break
      case 'exit-error': f.exit.reject(new Error('private diagnostic')); break
    }
    await tick()
    expect(f.tracker.snapshot()).toEqual([])
    expect(f.closes()).toBe(1)
    expect(f.tracker.stop()).toBe(f.tracker.done)
    f.close.resolve(undefined)
    if (reason === 'stop' || reason === 'eof' || reason === 'exit') await f.tracker.done
    else await expect(f.tracker.done).rejects.toThrow('Bonjour browser feed failed')
    expect(f.closes()).toBe(1)
  },
)

test('sanitizes cleanup failure and remains terminal', async () => {
  const f = fixture()
  const done = f.tracker.stop()
  f.close.reject(new Error('private diagnostic'))
  await expect(done).rejects.toThrow('Bonjour browser cleanup failed')
  expect(f.tracker.snapshot()).toEqual([])
  expect(f.closes()).toBe(1)
})
