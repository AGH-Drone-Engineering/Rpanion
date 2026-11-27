import React, { useEffect, useState } from 'react'
import PropTypes from 'prop-types'
import Card from 'react-bootstrap/Card'
import Row from 'react-bootstrap/Row'
import Col from 'react-bootstrap/Col'

import Sparkline from './Sparkline.jsx'

const GB = 1024 * 1024 * 1024
// Pi 5 starts throttling the CPU at 85 C
const TEMP_LIMITS = { warn: 70, danger: 80 }
const USAGE_LIMITS = { warn: 80, danger: 90 }

function levelColor (value, limits) {
  if (value === null || value === undefined) return 'var(--bs-secondary-color)'
  if (value >= limits.danger) return 'var(--bs-danger)'
  if (value >= limits.warn) return 'var(--bs-warning)'
  return 'var(--bs-primary)'
}

// Temperature axis rounded to 5 C, at least 10 C tall
function tempScale (values) {
  const r = minMax(values) || { min: 40, max: 50 }
  let lo = Math.floor(r.min / 5) * 5
  let hi = Math.ceil(r.max / 5) * 5
  if (hi - lo < 10) {
    lo = Math.floor((r.min + r.max) / 2 / 5) * 5 - 5
    hi = lo + 10
  }
  const tickStep = hi - lo > 20 ? 10 : 5
  const ticks = []
  for (let t = lo; t <= hi; t += tickStep) ticks.push(t)
  return { yMin: lo, yMax: hi, yTicks: ticks }
}

const PERCENT_SCALE = { yMin: 0, yMax: 100, yTicks: [0, 25, 50, 75, 100] }

function minMax (values) {
  const finite = values.filter(v => v !== null && Number.isFinite(v))
  if (finite.length === 0) return null
  return { min: Math.min(...finite), max: Math.max(...finite) }
}

function timeTicks (capacity, intervalMs) {
  const perMinute = Math.round(60000 / intervalMs)
  const minutes = Math.round(capacity / perMinute)
  const ticks = []
  // every other label, so narrow cards do not overlap them
  for (let m = minutes; m >= 0; m--) {
    const label = m === 0 ? 'now' : (m % 2 === 0 ? `-${m}m` : '')
    ticks.push({ back: m * perMinute, label })
  }
  return ticks
}

function SystemMonitor ({ socket, token }) {
  const [stats, setStats] = useState({ capacity: 150, intervalMs: 2000, samples: [], latest: null })

  useEffect(() => {
    let cancelled = false
    fetch('/api/systemstats', { headers: { Authorization: `Bearer ${token}` } })
      .then(response => response.json())
      .then(data => {
        if (cancelled) return
        setStats(prev => ({
          capacity: data.capacity,
          intervalMs: data.intervalMs,
          // keep samples received over socket.io before the fetch completed
          samples: [...data.samples, ...prev.samples.filter(s => s.t > (data.samples.at(-1)?.t ?? 0))].slice(-data.capacity),
          latest: prev.latest ?? data.latest
        }))
      })
      .catch(err => console.log('Error fetching /api/systemstats', err))
    return () => { cancelled = true }
  }, [token])

  useEffect(() => {
    if (!socket) return
    const onSample = (sample) => setStats(prev => ({
      ...prev,
      samples: [...prev.samples, sample].slice(-prev.capacity),
      latest: sample
    }))
    // re-join the room after every (re)connect
    const subscribe = () => socket.emit('subscribeSystemStats')
    socket.on('SystemStats', onSample)
    socket.on('connect', subscribe)
    if (socket.connected) subscribe()
    return () => {
      socket.off('SystemStats', onSample)
      socket.off('connect', subscribe)
    }
  }, [socket])

  const { samples, capacity } = stats
  const latest = stats.latest || {}
  const xTicks = timeTicks(capacity, stats.intervalMs)
  const series = (key) => samples.map(s => s[key])
  const rangeText = (values, unit) => {
    const r = minMax(values)
    return r ? `min ${r.min.toFixed(1)}${unit} · max ${r.max.toFixed(1)}${unit}` : ''
  }
  const usage = (used, total) => (used !== null && used !== undefined && total)
    ? `${(used / GB).toFixed(1)} / ${(total / GB).toFixed(1)} GB` : ''

  const load = series('cpuPercent')
  const cpu = series('cpuTemp')
  const ram = series('ramPercent')
  const disk = series('diskPercent')
  const temp = { format: v => v.toFixed(1) + ' °C', formatY: v => v + '°', scale: tempScale(cpu) }
  const pct = { format: v => v.toFixed(0) + ' %', formatY: v => v + '%', scale: PERCENT_SCALE }
  const coreCount = latest.cpuCores?.length ?? samples.findLast(s => s.cpuCores)?.cpuCores.length ?? 0
  const loadDetails = [coreCount ? `${coreCount} cores` : '', rangeText(load, '%')].filter(Boolean).join(' · ')

  const statCard = (title, values, value, details, limits, chart) => {
    const color = levelColor(value, limits)
    return (
      <Col xs={6} lg={3} className="mb-3">
        <Card className="h-100">
          <Card.Body className="p-2">
            <div className="text-body-secondary small">{title}</div>
            <div className="fs-4 fw-semibold" style={{ color }}>{value === null || value === undefined ? 'n/a' : chart.format(value)}</div>
            <Sparkline values={values} capacity={capacity} color={color} label={title + ' history'}
              {...chart.scale} formatY={chart.formatY} xTicks={xTicks} />
            <div className="text-body-secondary small">{details}</div>
          </Card.Body>
        </Card>
      </Col>
    )
  }

  const coreCharts = () => {
    if (coreCount === 0) return null
    const latestCores = stats.latest?.cpuCores
    const cores = Array.from({ length: coreCount }, (_, i) => ({
      values: samples.map(s => s.cpuCores?.length === coreCount ? s.cpuCores[i] : null),
      value: latestCores?.length === coreCount ? latestCores[i] : null
    }))
    const edgeTicks = xTicks.map((t, i) => i === 0 ? { ...t, label: `-${xTicks.length - 1}m` } : (i === xTicks.length - 1 ? t : { ...t, label: '' }))
    return (
      <Col xs={12} className="mb-3">
        <Card>
          <Card.Body className="p-2">
            <div className="text-body-secondary small mb-1">CPU usage per core</div>
            <div className="cpu-cores">
              {cores.map((core, i) => {
                const color = levelColor(core.value, USAGE_LIMITS)
                return (
                  <div key={i}>
                    <div className="small d-flex justify-content-between">
                      <span className="text-body-secondary">cpu{i}</span>
                      <span style={{ color }}>{core.value === null || core.value === undefined ? 'n/a' : core.value.toFixed(0) + ' %'}</span>
                    </div>
                    <Sparkline compact values={core.values} capacity={capacity} color={color}
                      label={`cpu${i} usage history`} {...PERCENT_SCALE} yTicks={[0, 50, 100]}
                      formatY={v => v + '%'} xTicks={edgeTicks} />
                  </div>
                )
              })}
            </div>
          </Card.Body>
        </Card>
      </Col>
    )
  }

  return (
    <Row className="system-monitor">
      {statCard('CPU usage', load, latest.cpuPercent, loadDetails, USAGE_LIMITS, pct)}
      {statCard('CPU temperature', cpu, latest.cpuTemp, rangeText(cpu, '°'), TEMP_LIMITS, temp)}
      {statCard('RAM used', ram, latest.ramPercent, usage(latest.ramUsed, latest.ramTotal), USAGE_LIMITS, pct)}
      {statCard('Disk used (/)', disk, latest.diskPercent, usage(latest.diskUsed, latest.diskTotal), USAGE_LIMITS, pct)}
      {coreCharts()}
    </Row>
  )
}

SystemMonitor.propTypes = {
  socket: PropTypes.object,
  token: PropTypes.string
}

export default SystemMonitor
