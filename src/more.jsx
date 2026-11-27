import React from 'react'
import PropTypes from 'prop-types'
import { Link } from 'react-router-dom'

import { PageTitle } from './components/DeviceName.jsx'
import LogoutButton from './components/LogoutButton.jsx'
import { MAIN_NAV, MORE_NAV, PHONE_NAV } from './components/shell/nav.js'

const PHONE_PATHS = PHONE_NAV.map(n => n.to)

function MorePage ({ authEnabled }) {
  const list = (items) => (
    <div className="list-group more-list mb-3">
      {items.map(item => (
        <Link key={item.to} to={item.to} className="list-group-item list-group-item-action">{item.label}</Link>
      ))}
    </div>
  )

  return (
    <div className="page">
      <PageTitle title="More" />
      <h1 className="page-title">More</h1>
      {list(MAIN_NAV.filter(n => !PHONE_PATHS.includes(n.to)))}
      {list(MORE_NAV)}
      {authEnabled && (
        <div className="list-group more-list mb-3">
          <LogoutButton className="list-group-item list-group-item-action" />
        </div>
      )}
    </div>
  )
}

MorePage.propTypes = {
  authEnabled: PropTypes.bool
}

export default MorePage
