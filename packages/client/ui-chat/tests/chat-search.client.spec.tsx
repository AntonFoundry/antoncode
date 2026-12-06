// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createRef } from 'react'
import { ChatSearch } from '../src/client/chat/ChatSearch.tsx'

const t = (key: string, values?: Record<string, number>): string => key === 'search.count'
  ? `${String(values?.current)} of ${String(values?.total)}` : key

it('finds and cycles matches only within its Chat viewport', () => {
  const column = document.createElement('div')
  column.innerHTML = '<article data-chat-anchor-key="one">Alpha needle</article><article data-chat-anchor-key="two">needle beta</article>'
  document.body.append(column)
  const ref = createRef<HTMLDivElement>()
  Object.defineProperty(ref, 'current', { value: column })
  const first = column.querySelector<HTMLElement>('[data-chat-anchor-key="one"]')!
  const second = column.querySelector<HTMLElement>('[data-chat-anchor-key="two"]')!
  first.scrollIntoView = vi.fn()
  second.scrollIntoView = vi.fn()
  render(<ChatSearch columnRef={ref} onOpenChange={() => {}} t={t as never} />)

  const searchRoot = document.querySelector<HTMLElement>('[data-chat-search]')!
  fireEvent(searchRoot, new Event('chat-search:open'))
  const input = screen.getByRole('textbox', { name: 'search.label' })
  fireEvent.change(input, { target: { value: 'needle' } })
  expect(screen.getByText('1 of 2')).toBeTruthy()
  expect(first.hasAttribute('data-chat-search-current')).toBe(true)
  fireEvent.keyDown(input, { key: 's', ctrlKey: true, code: 'KeyS' })
  expect(screen.getByText('2 of 2')).toBeTruthy()
  expect(second.hasAttribute('data-chat-search-current')).toBe(true)
  expect(second.scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' })
  fireEvent.keyDown(input, { key: 'f', metaKey: true, code: 'KeyF' })
  expect(first.hasAttribute('data-chat-search-current')).toBe(true)
  fireEvent.keyDown(input, { key: 'g', ctrlKey: true })
  expect(screen.queryByRole('textbox', { name: 'search.label' })).toBeNull()
  expect(first.hasAttribute('data-chat-search-match')).toBe(false)
  column.remove()
})
