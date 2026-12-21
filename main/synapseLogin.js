/* Synapse Labs Browser sign-in: nobody browses until they sign in with their CRM account.
 *
 * - When the browser opens and nobody is signed in on this PC, only the Sign in window is shown: the
 *   person's CRM email, then the code from their email or from an office authenticator, exactly as
 *   on the CRM login page. No browser window can be opened before that (see createWindow in main.js).
 * - The CRM answers with a sign-in for this PC that lasts 7 days. It is kept encrypted with the
 *   operating system's key (safeStorage), so it cannot be copied to another PC, and the CRM accepts it
 *   only from this PC.
 * - It is the browser's own sign-in: it starts no CRM session (attendance and the dialer are untouched).
 * - Every check-in (main/synapseTunnel.js) carries it. When the CRM says it no longer holds (7 days
 *   over, signed out by a manager, account made inactive) the browser windows are hidden and muted and
 *   the Sign in window comes back; after signing in they are shown again as they were.
 * - While the CRM cannot be reached, a sign-in that has not run out keeps working.
 * - Help > Sign out of the browser signs out by hand.
 *
 * main/ files are concatenated into one script, so everything here stays inside this block.
 */
/* global windows */
{
  const { app: lApp, BrowserWindow: LWindow, ipcMain: lIpc, webContents: lContents } = require('electron')
  const lPath = require('path')

  const CHECK_MS = 30 * 1000
  const crmApi = () => global.synapseCrm

  const login = { window: null, openFirst: null, message: '', hidden: [], muted: [] }

  // --- the sign-in kept on this PC: { tokenEnc, expiresAt, name, email } in the network settings file ---
  function stored () {
    try { return crmApi().readConfig().login || null } catch (e) { return null }
  }

  function token () {
    const s = stored()
    if (!s) return ''
    return s.tokenEnc ? crmApi().unseal(s.tokenEnc) : String(s.tokenPlain || '')
  }

  function signedIn () {
    const s = stored()
    return Boolean(s && Number(s.expiresAt) > Date.now() && token())
  }

  const locked = () => !signedIn()

  function save (r) {
    crmApi().updateConfig((c) => {
      c.login = { expiresAt: Number(r.expiresAt), name: String((r.user && r.user.name) || ''), email: String((r.user && r.user.email) || '') }
      try {
        c.login.tokenEnc = crmApi().seal(r.token)
      } catch (e) {
        c.login.tokenPlain = r.token
      }
      c.lastEmail = c.login.email
    })
  }

  function clear () {
    crmApi().updateConfig((c) => { delete c.login })
  }

  // --- the browser windows while nobody is signed in ---
  function lock (message) {
    login.message = message || ''
    for (const win of windows.getAll()) {
      if (win.isVisible()) {
        login.hidden.push(win)
        win.hide()
      }
    }
    for (const wc of lContents.getAllWebContents()) {
      try {
        if (!wc.isAudioMuted()) {
          wc.setAudioMuted(true)
          login.muted.push(wc)
        }
      } catch (e) {}
    }
    show()
  }

  function unlock () {
    login.message = ''
    const win = login.window
    login.window = null
    if (win && !win.isDestroyed()) win.destroy()
    for (const wc of login.muted) {
      try { if (!wc.isDestroyed()) wc.setAudioMuted(false) } catch (e) {}
    }
    const hidden = login.hidden.filter((w) => !w.isDestroyed())
    login.hidden = []
    login.muted = []
    hidden.forEach((w) => w.show())
    if (!windows.getAll().length && login.openFirst) login.openFirst()
  }

  // --- Sign in window ---
  function publicState () {
    let email = ''
    try { email = crmApi().readConfig().lastEmail || '' } catch (e) {}
    return { message: login.message, email, version: lApp.getVersion() }
  }

  function show () {
    if (!lApp.isReady()) return
    if (login.window && !login.window.isDestroyed()) {
      login.window.show()
      login.window.focus()
      login.window.webContents.send('synapse-login:state', publicState())
      return
    }
    const win = new LWindow({
      width: 440,
      height: 620,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'Sign in - Synapse Labs Browser',
      icon: lPath.join(__dirname, 'icons', 'icon256.png'),
      autoHideMenuBar: true,
      webPreferences: {
        preload: lPath.join(__dirname, 'pages', 'login', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    login.window = win
    if (process.platform !== 'darwin') win.removeMenu()
    win.loadFile(lPath.join(__dirname, 'pages', 'login', 'index.html'))
    // The page stays what it is: no link or script moves it elsewhere, and it opens no windows.
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('closed', () => {
      if (login.window === win) login.window = null
      // Closed without signing in: the browser closes too.
      if (locked() && !lApp.isQuitting) lApp.quit()
    })
  }

  const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max)

  const handlers = {
    get: () => publicState(),
    // Step 1: is there an account, and may it use an office authenticator code from here?
    email: async (p) => {
      const r = await crmApi().json('/api/auth/check-email', { email: text(p.email, 120) })
      return { email: r.email, authenticator: Boolean(r.authenticator) }
    },
    sendCode: async (p) => {
      const r = await crmApi().json('/api/auth/request-otp', { email: text(p.email, 120) })
      return { note: r.alreadySent ? String(r.message || '') : '', retryAfter: Number(r.retryAfter) || 30 }
    },
    // Step 2: the code from the email (method "email") or from an office authenticator.
    verify: async (p) => {
      const code = text(p.code, 12).replace(/\s/g, '')
      const body = p.method === 'authenticator' ? { email: text(p.email, 120), code } : { email: text(p.email, 120), otp: code }
      let r
      try {
        r = await crmApi().asDevice('/api/synapse-browser/agent/login', body)
      } catch (e) {
        if (e.status === 404 && !e.code && /answered 404/.test(e.message)) throw new Error('This CRM does not have the browser sign-in yet. Tell your manager.')
        throw e
      }
      if (!r.token || !r.expiresAt) throw new Error('The CRM did not sign you in. Try again.')
      save(r)
      unlock()
      crmApi().checkInSoon()
      return { done: true }
    }
  }

  lIpc.handle('synapse-login', async (e, action, payload) => {
    if (!login.window || login.window.isDestroyed() || e.sender !== login.window.webContents) return { ok: false, message: 'Not allowed.' }
    try {
      if (!Object.prototype.hasOwnProperty.call(handlers, action)) throw new Error('Unknown action.')
      return Object.assign({ ok: true }, await handlers[action](payload || {}))
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })

  // What the CRM said about the sign-in this check-in carried (sent). Nothing from an older CRM.
  function onCheckIn (session, sent) {
    if (!session || typeof session.ok !== 'boolean' || !sent || sent !== token()) return
    if (!session.ok) {
      clear()
      lock('Your sign-in has ended. Sign in again to keep using the browser.')
      return
    }
    const s = stored()
    if (s && session.expiresAt && (Number(session.expiresAt) !== Number(s.expiresAt) || session.name !== s.name)) {
      crmApi().updateConfig((c) => {
        if (c.login) Object.assign(c.login, { expiresAt: Number(session.expiresAt), name: String(session.name || ''), email: String(session.email || c.login.email || '') })
      })
    }
  }

  async function signOut () {
    const t = token()
    clear()
    lock('You signed out of the browser.')
    if (t) {
      try { await crmApi().asDevice('/api/synapse-browser/agent/logout', { session: t }) } catch (e) {}
    }
  }

  // The 7 days ran out while the browser was open (also without the CRM).
  function tick () {
    if (lApp.isQuitting || signedIn()) return
    if (stored()) clear()
    if (windows.getAll().some((w) => w.isVisible())) lock('Your 7-day sign-in has ended. Sign in again to keep using the browser.')
  }

  // Called once the app is ready: the first browser window, or the Sign in window.
  function start (openFirst) {
    login.openFirst = openFirst
    if (!crmApi().isMainCopy()) return
    setInterval(tick, CHECK_MS)
    if (signedIn()) openFirst()
    else show()
  }

  global.synapseLogin = { start, show, locked, token, onCheckIn, signOut, who: () => stored() }
}
