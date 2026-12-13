import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

export async function render (element) {
  const div = document.createElement('div')
  document.body.appendChild(div)
  const root = createRoot(div)
  await act(async () => { root.render(element) })
  await act(async () => {})
  return { div, root }
}

export function jsonResponse (data, status = 200) {
  return { ok: status < 400, status, json: () => Promise.resolve(data) }
}

export const button = (div, text) => [...document.body.querySelectorAll('button')].find(b => b.textContent === text)
