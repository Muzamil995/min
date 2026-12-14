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
  show($('api-token-saved'), state.hasApiToken)
  show($('using'), Boolean(state.using) && state.mode !== 'direct')
  $('using').textContent = state.using ? 'This PC uses: ' + state.using : ''
}

function fillSettings () {
  $('enabled').checked = state.enabled
  $('follow-admin').checked = state.followAdmin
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
  if (state.hasApiToken) loadOffice()
})

$('admin-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('unlock-button').click() })

$('save-button').addEventListener('click', async () => {
  const r = await call('save', {
    ticket,
    enabled: $('enabled').checked,
    followAdmin: $('follow-admin').checked,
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

// --- Office control: choose the American PC for every browser ---
function ago (iso) {
  const t = Date.parse(iso)
  if (!t) return ''
  const min = Math.round((Date.now() - t) / 60000)
  if (min < 2) return 'just now'
  if (min < 120) return min + ' min ago'
  if (min < 48 * 60) return Math.round(min / 60) + ' h ago'
  return Math.round(min / 1440) + ' days ago'
}

function el (tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function renderOffice (office) {
  const list = $('office-exits')
  list.replaceChildren()
  if (!office.exits.length) {
    list.append(el('p', 'hint', 'No American PC is approved as an exit node in Tailscale yet.'))
  }
  for (const exit of office.exits) {
    const row = el('div', 'exit-row' + (exit.active ? ' active' : ''))
    const info = el('div', 'info')
    info.append(el('strong', '', exit.name))
    const bits = [exit.online ? 'Online' : 'Offline' + (exit.lastSeen ? ' (seen ' + ago(exit.lastSeen) + ')' : '')]
    if (exit.publicIp) bits.push('Public IP ' + exit.publicIp)
    info.append(el('small', '', bits.join(' · ')))
    row.append(info)
    if (exit.active) {
      row.append(el('span', 'badge', 'Used by all browsers'))
    } else {
      const use = el('button', '', 'Use for all browsers')
      use.addEventListener('click', async () => {
        const r = await call('officeAssign', { ticket, nodeId: exit.nodeId }, use)
        if (!r) return
        renderOffice(r.office)
        say('ok', 'All browsers that follow the admin now move to ' + exit.name + '.')
      })
      row.append(use)
    }
    list.append(row)
  }
  show($('office-pending'), office.pending.length > 0)
  $('office-pending').textContent = office.pending.length
    ? 'Waiting for approval as exit node in the Tailscale admin console: ' + office.pending.join(', ')
    : ''
  show($('office-browsers-box'), true)
  const online = office.browsers.filter((b) => b.online).length
  $('office-browsers-title').textContent = 'Browsers: ' + online + ' online of ' + office.browsers.length
  const ul = $('office-browsers')
  ul.replaceChildren()
  for (const b of office.browsers) {
    ul.append(el('li', b.online ? '' : 'off', b.name + (b.online ? '' : ' (offline' + (b.lastSeen ? ', seen ' + ago(b.lastSeen) : '') + ')')))
  }
}

async function loadOffice (button) {
  const r = await call('officeList', { ticket }, button)
  if (r) renderOffice(r.office)
}

$('api-token-button').addEventListener('click', async () => {
  const r = await call('saveApiToken', { ticket, token: $('api-token').value }, $('api-token-button'))
  $('api-token').value = ''
  if (!r) return
  render(r.state)
  say('ok', 'API access token saved on this PC.')
  loadOffice()
})

$('office-refresh').addEventListener('click', () => loadOffice($('office-refresh')))
