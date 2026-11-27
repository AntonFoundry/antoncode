// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { BrowserGuide, type BrowserGuideProps } from '../src/client/BrowserGuide.tsx'

function setup(extra: { description?: string; keys?: string[] } = {}) {
  const openTab = vi.fn()
  const props = {
    title: 'Browser', description: extra.description, kind: 'browser', entryId: 'new',
    useTabInfo: () => ({ tab: { actions: { openTab } } }),
    useShortcuts: (select: (entries: unknown[]) => unknown) => select(extra.keys === undefined ? [] : [{ id: 'browser.new', keys: extra.keys, aria: 'Meta+T' }]),
    t: (key: string) => key,
  } as unknown as BrowserGuideProps
  return { openTab, view: render(<BrowserGuide {...props} />) }
}

afterEach(cleanup)

describe('BrowserGuide', () => {
  it('shows the description and effective shortcut on the card', () => {
    const { view } = setup({ description: 'Browse web pages', keys: ['⌘', 'T'] })
    expect(view.getByText('Browse web pages')).toBeDefined()
    expect(view.getByRole('button', { name: /Browser/ }).getAttribute('aria-keyshortcuts')).toBe('Meta+T')
  })

  it('keeps the card opening an empty Browser tab', () => {
    const { openTab, view } = setup()
    fireEvent.click(view.getByText('Browser'))
    expect(openTab).toHaveBeenCalledWith('browser', { replaceTab: true })
  })

  it('opens a Browser tab with the normalized address', () => {
    const { openTab, view } = setup()
    fireEvent.change(view.getByLabelText('address.placeholder'), { target: { value: 'example.test/a' } })
    fireEvent.click(view.getByText('go'))
    expect(openTab).toHaveBeenCalledWith('browser', { replaceTab: true, params: { url: 'https://example.test/a' } })
  })

  it('refuses invalid addresses with a localized alert and clears it on edit', () => {
    const { openTab, view } = setup()
    const input = view.getByLabelText('address.placeholder')
    fireEvent.change(input, { target: { value: 'ftp://example.test' } })
    fireEvent.click(view.getByText('go'))
    expect(openTab).not.toHaveBeenCalled()
    expect(view.getByRole('alert').textContent).toBe('error.protocol')
    fireEvent.change(input, { target: { value: 'x' } })
    expect(view.queryByRole('alert')).toBeNull()
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(view.getByText('go'))
    expect(view.getByRole('alert').textContent).toBe('error.empty')
  })
})
