import { describe, expect, it, vi } from 'vitest'
import { startBonjour, stopBonjourProcess } from '../src/bonjour.ts'

describe('optional Bonjour publisher', () => {
  it.each([[false, true], [true, false], [false, false]])('does not launch without both opt-ins (%s, %s)', (enabled, lanEnabled) => {
    const launch = vi.fn()
    startBonjour({ enabled, lanEnabled, port: 4321, launch, warn: vi.fn() })()
    expect(launch).not.toHaveBeenCalled()
  })

  it('passes the bound port and closes the registration once', async () => {
    const close = vi.fn()
    const launch = vi.fn(() => ({ close }))
    const stop = startBonjour({ enabled: true, lanEnabled: true, port: 4321, launch, warn: vi.fn() })
    expect(launch).toHaveBeenCalledWith(4321)
    await Promise.all([stop(), stop()])
    expect(close).toHaveBeenCalledOnce()
  })

  it('contains a launch failure', async () => {
    const failure = new Error('helper unavailable')
    const warn = vi.fn()
    const stop = startBonjour({ enabled: true, lanEnabled: true, port: 4321, launch() { throw failure }, warn })
    expect(warn).toHaveBeenCalledWith(failure)
    await expect(stop()).resolves.toBeUndefined()
  })
})

describe('Bonjour process shutdown', () => {
  it('waits for EOF-driven exit without signaling', async () => {
    const exit = Promise.withResolvers<number>()
    const child = { stdin: { end: vi.fn(() => exit.resolve(0)) }, exited: exit.promise, kill: vi.fn() }
    await stopBonjourProcess(child)
    expect(child.stdin.end).toHaveBeenCalledOnce()
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('kills a stalled helper and waits for its exit', async () => {
    const exit = Promise.withResolvers<number>()
    const child = { stdin: { end: vi.fn() }, exited: exit.promise, kill: vi.fn(() => exit.resolve(1)) }
    await stopBonjourProcess(child, 1)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('bounds the wait even when termination does not settle', async () => {
    const child = { stdin: { end: vi.fn() }, exited: new Promise<number>(() => {}), kill: vi.fn() }
    await expect(stopBonjourProcess(child, 1)).rejects.toThrow('did not exit')
  })
})
