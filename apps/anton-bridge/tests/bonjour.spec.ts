import { describe, expect, it, vi } from 'vitest'
import { startBonjour } from '../src/bonjour.ts'

describe('optional Bonjour publisher', () => {
  it.each([[false, true], [true, false], [false, false]])('does not launch without both opt-ins (%s, %s)', (enabled, lanEnabled) => {
    const launch = vi.fn()
    startBonjour({ enabled, lanEnabled, port: 4321, launch, warn: vi.fn() })()
    expect(launch).not.toHaveBeenCalled()
  })

  it('passes the bound port and closes the registration once', () => {
    const close = vi.fn()
    const launch = vi.fn(() => ({ close }))
    const stop = startBonjour({ enabled: true, lanEnabled: true, port: 4321, launch, warn: vi.fn() })
    expect(launch).toHaveBeenCalledWith(4321)
    stop()
    stop()
    expect(close).toHaveBeenCalledOnce()
  })

  it('contains a launch failure', () => {
    const failure = new Error('helper unavailable')
    const warn = vi.fn()
    const stop = startBonjour({ enabled: true, lanEnabled: true, port: 4321, launch() { throw failure }, warn })
    expect(warn).toHaveBeenCalledWith(failure)
    expect(stop).not.toThrow()
  })
})
