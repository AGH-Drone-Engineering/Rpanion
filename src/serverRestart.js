// Polls /api/auth until the restarted server answers: 401/403 once the new process
// rejects the old token, or any reply after the server was unreachable
// (RPANION_SECRET_KEY keeps tokens valid). Resolves false on timeout.
export async function waitForServerRestart (token, { fetchFn = fetch, intervalMs = 1000, timeoutMs = 60000, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  let wentDown = false
  for (let elapsed = 0; elapsed < timeoutMs; elapsed += intervalMs) {
    await wait(intervalMs)
    try {
      const response = await fetchFn('/api/auth', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
      if (response.status === 401 || response.status === 403 || (wentDown && response.ok)) {
        return true
      }
    } catch {
      wentDown = true
    }
  }
  return false
}
