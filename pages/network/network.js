// Network window: shows whether browsing goes through the American PC and, after the admin
// password, lets the admin change the Tailscale settings.
const $ = (id) => document.getElementById(id)
let ticket = ''
let state = null

const TITLES = {
  direct: 'Normal internet',
  connecting: 'Connecting...',
  connected: 'Through the American PC',
  blocked: 'Browsing is stopped'
}

function show (el, visible) { el.hidden = !visible }

function say (kind, text) {
  show($('error'), kind === 'error')
  show($('ok'), kind === 'ok')
  if (kind === 'error') $('error').textContent = text
  if (kind === 'ok') $('ok').textContent = text
}

function render (next) {
  state = next
  $('status-dot').className = 'dot ' + state.mode
  $('status-title').textContent = TITLES[state.mode] || state.mode
  $('status-message').textContent = state.message || ''
  show($('retry'), state.mode === 'blocked' || state.mode === 'connecting')
  show($('create-admin'), !state.hasAdmin)
  show($('unlock'), state.hasAdmin && !ticket)
  show($('settings'), Boolean(ticket))
  show($('key-saved'), state.hasAuthKey)
}

function fillSettings () {
  $('enabled').checked = state.enabled
  $('exit-node').value = state.exitNode
  $('hostname').value = state.hostname
  $('auth-key').value = ''
}

async function call (action, payload, button) {
  say()
  if (button) button.disabled = true
  try {
    const r = await window.network.call(action, payload)
    if (!r.ok) {
      say('error', r.message)
      if (/Unlock/.test(r.message)) { ticket = ''; render(state) }
      return null
    }
    return r
  } finally {
    if (button) button.disabled = false
  }
}

$('retry').addEventListener('click', async () => {
  const r = await call('retry', {}, $('retry'))
  if (r) render(r)
})

$('create-admin-button').addEventListener('click', async () => {
  const password = $('new-admin-password').value
  if (password !== $('new-admin-password2').value) return say('error', 'The two passwords are not the same.')
  const r = await call('createAdmin', { password }, $('create-admin-button'))
  if (!r) return
  ticket = r.ticket
  render(r.state)
  fillSettings()
  say('ok', 'Admin password created.')
})

$('unlock-button').addEventListener('click', async () => {
  const r = await call('unlock', { password: $('admin-password').value }, $('unlock-button'))
  $('admin-password').value = ''
  if (!r) return
  ticket = r.ticket
  render(state)
  fillSettings()
})

$('admin-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('unlock-button').click() })

$('save-button').addEventListener('click', async () => {
  const r = await call('save', {
    ticket,
    enabled: $('enabled').checked,
    exitNode: $('exit-node').value,
    hostname: $('hostname').value,
    authKey: $('auth-key').value
  }, $('save-button'))
  if (!r) return
  render(r.state)
  fillSettings()
  say('ok', 'Saved.')
})

$('change-password-button').addEventListener('click', async () => {
  const r = await call('changePassword', { ticket, password: $('change-password').value }, $('change-password-button'))
  $('change-password').value = ''
  if (!r) return
  ticket = r.ticket
  say('ok', 'Admin password changed.')
})

window.network.onState(render)
window.network.call('get').then((r) => r.ok && render(r))
