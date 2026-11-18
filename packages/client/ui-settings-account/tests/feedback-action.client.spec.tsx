// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { FeedbackAction } from '../src/client/FeedbackAction.tsx'
import { en } from '../src/client/locales.ts'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'

afterEach(cleanup)

it('offers an icon-only feedback action with localized tooltip and contact behavior', () => {
  const contactUs = vi.fn()
  render(<FeedbackAction {...({} as GlobalStandardProps)} wide contactUs={contactUs} t={makeTranslate(en)} />)
  const button = screen.getByRole('button', { name: en.contactUs })
  expect(button.textContent).toBe('')
  fireEvent.focus(button)
  expect(screen.getByRole('tooltip').textContent).toBe(en.contactUs)
  fireEvent.click(button)
  expect(contactUs).toHaveBeenCalledOnce()
})
