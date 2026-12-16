// Network window: shows whether browsing goes through the American PC, this PC's link to the CRM
// (where a manager sets the network up) and the update. Nothing is set here.
const $ = (id) => document.getElementById(id)

const TITLES = {
  direct: 'Normal internet',
  connecting: 'Connecting...',
  connected: 'Through the American PC',
  blocked: 'Browsing is stopped'
}

const CRM = {
  starting: 'Connecting to the CRM...',
  pending: 'Connected. Waiting for a manager to approve this PC.',
  ok: 'Connected',
  offline: 'Cannot reach the CRM right now. The last settings stay in use.',
  error: 'The CRM refused this PC'
}

function show (el, visible) { el.hidden = !visible }

function render (state) {
  $('version').textContent = state.version ? 'v' + state.version : ''
  $('status-dot').className = 'dot ' + state.mode
  $('status-title').textContent = TITLES[state.mode] || state.mode
  $('status-message').textContent = state.message || ''
  $('pc-name').textContent = state.pcName
  $('hostname').textContent = state.enabled ? state.hostname : '-'
  $('using').textContent = state.enabled ? (state.using || 'not chosen yet') : '-'
  const crm = state.crm || {}
  $('crm').textContent = (CRM[crm.status] || crm.status) + (crm.message && crm.status !== 'ok' ? ' (' + crm.message + ')' : '')

  const u = state.update || {}
  show($('update'), u.state && u.state !== 'idle')
  show($('install-update'), u.state === 'ready')
  if (u.state === 'downloading') {
    $('update-title').textContent = 'Downloading version ' + u.version
    $('update-message').textContent = 'You can keep browsing.'
  } else if (u.state === 'ready') {
    $('update-title').textContent = 'Version ' + u.version + ' is ready'
    $('update-message').textContent = 'It is installed when you restart, or when you close the browser.'
  } else if (u.state === 'installing') {
    $('update-title').textContent = 'Installing version ' + u.version
    $('update-message').textContent = 'The browser opens again by itself.'
  } else if (u.state === 'failed') {
    $('update-title').textContent = 'The update to version ' + u.version + ' did not download'
    $('update-message').textContent = (u.error || '') + ' It is tried again later.'
  }
}

async function call (action, button) {
  show($('error'), false)
  if (button) button.disabled = true
  try {
    const r = await window.network.call(action)
    if (!r.ok) {
      $('error').textContent = r.message
      show($('error'), true)
      return
    }
    render(r)
  } finally {
    if (button) button.disabled = false
  }
}

$('retry').addEventListener('click', () => call('retry', $('retry')))
$('install-update').addEventListener('click', () => call('installUpdate', $('install-update')))
window.network.onState(render)
call('get')
