import React from 'react'
import basePage from './basePage.jsx'
import LinkStatus from './components/wfb/LinkStatus.jsx'
import BundleSection from './components/wfb/BundleSection.jsx'
import PowerSection from './components/wfb/PowerSection.jsx'
import { needsTunnelConfirm, TUNNEL_CONFIRM_TEXT } from './components/wfb/wfbModel.js'

const POLL_MS = 2000

class WfbPage extends basePage {
  constructor (props) {
    super(props)
    this.state = { ...this.state, status: null, file: null, busy: false }
    this.timer = null
    this.pollFailed = false
    this.mounted = false
  }

  componentDidMount () {
    this.mounted = true
    this.poll()
    this.timer = setInterval(this.poll, POLL_MS)
  }

  componentWillUnmount () {
    this.mounted = false
    clearInterval(this.timer)
    super.componentWillUnmount()
  }

  headers (extra = {}) {
    return { Authorization: `Bearer ${this.state.token}`, ...extra }
  }

  poll = async () => {
    if (this.state.busy) return
    try {
      const response = await fetch('/api/wfb', { headers: this.headers() })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Request failed')
      if (!this.mounted || this.state.busy) return
      this.pollFailed = false
      this.setState({ status: data })
      this.loadDone()
    } catch (err) {
      if (!this.mounted || this.pollFailed) return
      this.pollFailed = true
      this.setState({ error: 'Failed to fetch wfb-ng status', loading: false })
    }
  }

  send = async (url, options) => {
    this.setState({ busy: true })
    try {
      const response = await fetch(url, { method: 'POST', ...options })
      const data = await response.json()
      if (!response.ok) {
        this.setState({ error: data.error || 'Request failed' })
      } else if (this.mounted) {
        this.setState({ status: data })
        return true
      }
    } catch (err) {
      this.setState({ error: 'Request failed' })
    } finally {
      if (this.mounted) this.setState({ busy: false })
    }
    return false
  }

  confirmed () {
    return !needsTunnelConfirm(this.state.status) || window.confirm(TUNNEL_CONFIRM_TEXT)
  }

  handleUpload = async () => {
    if (!this.state.file || !this.confirmed()) return
    const body = new FormData()
    body.append('bundle', this.state.file)
    if (await this.send('/api/wfb/bundle', { headers: this.headers(), body })) {
      this.setState({ file: null })
    }
  }

  handleSavePower = (powerSource, txpower) => {
    if (!this.confirmed()) return
    this.send('/api/wfb/power', {
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ powerSource, txpower })
    })
  }

  handleEnabled = (enabled) => {
    if (!enabled && !this.confirmed()) return
    this.send('/api/wfb/enabled', {
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ enabled })
    })
  }

  renderTitle () {
    return 'wfb-ng'
  }

  renderContent () {
    const { status, file, busy } = this.state
    if (!status) return <div />
    return (
      <div>
        <LinkStatus status={status} busy={busy} onEnabled={this.handleEnabled} />
        <BundleSection
          status={status}
          file={file}
          busy={busy}
          onFile={(f) => this.setState({ file: f })}
          onUpload={this.handleUpload}
        />
        <PowerSection
          powerSource={status.powerSource}
          txpower={status.txpower}
          busy={busy}
          onSave={this.handleSavePower}
        />
      </div>
    )
  }
}

export default WfbPage
