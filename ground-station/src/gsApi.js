export function readToken () {
  try {
    return JSON.parse(localStorage.getItem('token'))?.token
  } catch {
    return undefined
  }
}

function headers (json) {
  const h = {}
  const token = readToken()
  if (token) h.Authorization = `Bearer ${token}`
  if (json) h['Content-Type'] = 'application/json'
  return h
}

async function failure (response) {
  const data = await response.json().catch(() => ({}))
  const err = new Error(data.error || `Request failed (${response.status})`)
  err.status = response.status
  return err
}

export async function getJson (url) {
  const response = await fetch(url, { headers: headers(false) })
  if (!response.ok) throw await failure(response)
  return response.json()
}

export async function sendJson (url, method, body) {
  const response = await fetch(url, {
    method,
    headers: headers(true),
    body: JSON.stringify(body ?? {})
  })
  if (!response.ok) throw await failure(response)
  return response.json()
}

export async function postForBlob (url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: headers(true),
    body: JSON.stringify(body)
  })
  if (!response.ok) throw await failure(response)
  return response.blob()
}

export function saveBlob (blob, filename) {
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(href)
}
