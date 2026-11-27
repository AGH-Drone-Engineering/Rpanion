import React from 'react'
import PropTypes from 'prop-types'
import Button from 'react-bootstrap/Button'

export const PAGE_SIZE = 20

// Page index kept inside the list after it shrinks
export function clampPage (page, total, pageSize = PAGE_SIZE) {
  const last = Math.max(0, Math.ceil(total / pageSize) - 1)
  return Math.min(Math.max(0, page), last)
}

export function pageSlice (list, page, pageSize = PAGE_SIZE) {
  const p = clampPage(page, list.length, pageSize)
  return list.slice(p * pageSize, (p + 1) * pageSize)
}

function Pager ({ id, page, total, pageSize = PAGE_SIZE, onPage }) {
  if (total <= pageSize) return null
  const p = clampPage(page, total, pageSize)
  const first = p * pageSize + 1
  const last = Math.min(total, (p + 1) * pageSize)
  return (
    <div className="pager" id={id}>
      <Button variant="outline-primary" disabled={p === 0} onClick={() => onPage(p - 1)}>‹ Prev</Button>
      <span className="pager-range">{first}–{last} of {total}</span>
      <Button variant="outline-primary" disabled={last >= total} onClick={() => onPage(p + 1)}>Next ›</Button>
    </div>
  )
}

Pager.propTypes = {
  id: PropTypes.string,
  page: PropTypes.number.isRequired,
  total: PropTypes.number.isRequired,
  pageSize: PropTypes.number,
  onPage: PropTypes.func.isRequired
}

export default Pager
