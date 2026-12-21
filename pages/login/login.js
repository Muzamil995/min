// Sign in window: the person's CRM email, then the code from their email or from an office
// authenticator, as on the CRM login page. The browser opens once the CRM accepts the code.
const $ = (id) => document.getElementById(id)

const state = { email: '', authenticator: false, method: 'email', sent: false, resendIn: 0, busy: false }
let timer = null

function show (el, visible) { el.hidden = !visible }

function error (message) {
  $('error').textContent = message || ''
  show($('error'), Boolean(message))
}

function busy (on) {
  state.busy = on
  for (const id of ['continue', 'sign-in', 'send', 'resend', 'change', 'tab-authenticator', 'tab-email']) $(id).disabled = on
  if (!on) renderResend()
}

async function call (action, payload) {
  const r = await window.login.call(action, payload)
  if (!r.ok) throw new Error(r.message || 'Something went wrong. Try again.')
  return r
}

function renderResend () {
  $('resend').textContent = state.resendIn > 0 ? 'Resend code in ' + state.resendIn + 's' : 'Resend code'
  $('resend').disabled = state.busy || state.resendIn > 0
}

function startResendWait (seconds) {
  clearInterval(timer)
  state.resendIn = Math.max(0, Math.round(seconds))
  renderResend()
  timer = setInterval(() => {
    state.resendIn -= 1
    if (state.resendIn <= 0) clearInterval(timer)
    renderResend()
  }, 1000)
}

function renderCodeStep () {
  const byAuthenticator = state.method === 'authenticator'
  show($('email-form'), false)
  show($('code-form'), true)
  $('who').textContent = state.email
  show($('methods'), state.authenticator)
  $('tab-authenticator').className = byAuthenticator ? 'active' : ''
  $('tab-email').className = byAuthenticator ? '' : 'active'
  const needsSend = !byAuthenticator && !state.sent
  show($('send'), needsSend)
  show($('code-box'), !needsSend)
  show($('resend'), !byAuthenticator && state.sent)
  $('code-label').textContent = byAuthenticator ? 'Authenticator code' : 'Access code'
  $('code-hint').textContent = byAuthenticator
    ? 'Enter the 6-digit code from the office authenticator app.'
    : state.sent ? 'Enter the 6-digit code sent to your email. Check the spam folder too.' : 'We will send a 6-digit code to your email.'
  if (!needsSend) $('code').focus()
}

function renderEmailStep () {
  clearInterval(timer)
  Object.assign(state, { authenticator: false, method: 'email', sent: false, resendIn: 0 })
  show($('code-form'), false)
  show($('email-form'), true)
  $('code').value = ''
  $('email').focus()
}

async function sendCode () {
  const r = await call('sendCode', { email: state.email })
  state.sent = true
  startResendWait(r.retryAfter)
  return r
}

async function run (work) {
  if (state.busy) return
  error('')
  busy(true)
  try {
    await work()
  } catch (e) {
    error(e.message)
  } finally {
    busy(false)
  }
}

$('email-form').addEventListener('submit', (e) => {
  e.preventDefault()
  run(async () => {
    const typed = $('email').value.trim()
    if (!typed) throw new Error('Enter your work email.')
    const found = await call('email', { email: typed })
    state.email = found.email
    state.authenticator = found.authenticator
    state.method = found.authenticator ? 'authenticator' : 'email'
    state.sent = false
    // No office authenticator: the email code is sent straight away.
    if (!found.authenticator) await sendCode()
    renderCodeStep()
  })
})

async function verify (code) {
  if (!/^\d{6}$/.test(code)) throw new Error('Enter the 6-digit code.')
  try {
    await call('verify', { email: state.email, code, method: state.method })
  } catch (e) {
    // A wrong code is cleared, ready for the next one.
    $('code').value = ''
    $('code').focus()
    throw e
  }
}

$('code-form').addEventListener('submit', (e) => {
  e.preventDefault()
  run(() => verify($('code').value.replace(/\D/g, '')))
})

$('code').addEventListener('input', () => {
  const code = $('code').value.replace(/\D/g, '').slice(0, 6)
  $('code').value = code
  // The authenticator code changes every 30 seconds: it is sent as soon as its 6th digit is typed.
  if (state.method === 'authenticator' && code.length === 6) run(() => verify(code))
})

$('send').addEventListener('click', () => run(async () => { await sendCode(); renderCodeStep() }))
$('resend').addEventListener('click', () => run(async () => {
  const r = await sendCode()
  if (r.note) error(r.note)
}))
$('change').addEventListener('click', () => { error(''); renderEmailStep() })
$('tab-authenticator').addEventListener('click', () => { error(''); state.method = 'authenticator'; $('code').value = ''; renderCodeStep() })
$('tab-email').addEventListener('click', () => { error(''); state.method = 'email'; $('code').value = ''; renderCodeStep() })

function applyState (s) {
  $('notice').textContent = s.message || ''
  show($('notice'), Boolean(s.message))
  $('version').textContent = s.version ? 'v' + s.version : ''
  if (s.email && !$('email').value && !$('email-form').hidden) $('email').value = s.email
}

window.login.onState(applyState)
call('get').then(applyState).catch(() => {})
$('email').focus()
