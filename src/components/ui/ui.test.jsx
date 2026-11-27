// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, test, expect, beforeAll } from 'vitest'
import Section from './Section.jsx'
import StatusDot from './StatusDot.jsx'

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

async function render (element) {
  const div = document.createElement('div')
  const root = createRoot(div)
  await act(async () => { root.render(element) })
  return { div, root }
}

describe('ui components', () => {
  test('StatusDot renders state class and text', async () => {
    const { div, root } = await render(<StatusDot state="error">Disconnected</StatusDot>)
    const el = div.querySelector('.status.status-error')
    expect(el).not.toBeNull()
    expect(el.querySelector('.status-dot')).not.toBeNull()
    expect(el.textContent).toBe('Disconnected')
    root.unmount()
  })

  test('Section renders title, actions and body', async () => {
    const { div, root } = await render(
      <Section title="Input" id="sec" actions={<button>Start</button>}>
        <p>body</p>
      </Section>
    )
    const card = div.querySelector('#sec')
    expect(card.classList.contains('section')).toBe(true)
    expect(card.querySelector('.card-header').textContent).toContain('Input')
    expect(card.querySelector('.card-header button').textContent).toBe('Start')
    expect(card.querySelector('.card-body').textContent).toBe('body')
    root.unmount()
  })
})
