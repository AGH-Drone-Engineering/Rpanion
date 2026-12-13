export const MAIN_NAV = [
  { to: '/', label: 'Overview' },
  { to: '/controller', label: 'Flight Controller' },
  { to: '/video', label: 'Camera' },
  { to: '/flightlogs', label: 'Logs & Media' },
  { to: '/network', label: 'Network' },
  { to: '/wfb', label: 'wfb-ng' },
  { to: '/terminal', label: 'Terminal' },
  { to: '/system', label: 'System' }
]

export const MORE_NAV = [
  { to: '/ntrip', label: 'NTRIP' },
  { to: '/ppp', label: 'PPP' },
  { to: '/vpn', label: 'VPN' },
  { to: '/cloud', label: 'Cloud Upload' },
  { to: '/adhoc', label: 'Adhoc Wi-Fi' }
]

export const PHONE_NAV = [
  { to: '/', label: 'Overview' },
  { to: '/video', label: 'Camera' },
  { to: '/network', label: 'Network' },
  { to: '/terminal', label: 'Terminal' },
  { to: '/more', label: 'More' }
]

const EXTRA_TITLES = { '/more': 'More' }

export function pageName (pathname, items = [...MAIN_NAV, ...MORE_NAV]) {
  const item = items.find(n => n.to === pathname)
  return item ? item.label : (EXTRA_TITLES[pathname] || '')
}
