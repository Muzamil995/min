/* Synapse Labs Browser network: all browsing through an American PC over Tailscale.
 *
 * Standalone: everything is set inside the browser (Network window), behind an admin password.
 * - Not set up (or turned off by the admin): the browser uses this PC's normal internet.
 * - Turned on: every website goes through Tailscale's exit node (the American PC). Tailscale runs
 *   inside the browser (userspace: no install, no admin rights on the PC) and the browser's sessions
 *   use its local SOCKS5 proxy. If the tunnel is down the browser is blocked - it never falls back
 *   to this PC's own internet - and the Network window says why.
 * - The Tailscale auth key is kept encrypted with the operating system's key (safeStorage); the
 *   admin password is kept as a scrypt hash.
 *
 * main/ files are concatenated into one script, so everything here stays inside this block.
 */
{
  const { app: tApp, BrowserWindow: TWindow, ipcMain: tIpc, safeStorage: tSafe, session: tSession } = require('electron')
  const tPath = require('path')
  const tFs = require('fs')
  const tNet = require('net')
  const tOs = require('os')
  const tCrypto = require('crypto')
  const { spawn: tSpawn, execFile: tExecFile } = require('child_process')

  const POLL_MS = 5000
  const UNLOCK_MS = 10 * 60 * 1000
  // A proxy nobody listens on: while the tunnel is down every request fails instead of leaving
  // through this PC's own internet.
  const BLOCKED_PROXY = { proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' }
  const EXIT_NODE = /^[A-Za-z0-9][A-Za-z0-9.\-:]{0,99}$/
  const HOSTNAME = /^[a-z0-9][a-z0-9-]{0,62}$/

  const dataDir = () => tPath.join(tApp.getPath('userData'), 'synapse-network')
  const configFile = () => tPath.join(dataDir(), 'config.json')
  const tsStateDir = () => tPath.join(dataDir(), 'tailscale')
  const binDir = tPath.join(__dirname, 'tailscale', process.platform + '-' + process.arch)
  const exe = (name) => tPath.join(binDir, name + (process.platform === 'win32' ? '.exe' : ''))
  const socketPath = () => process.platform === 'win32'
    ? '\\\\.\\pipe\\synapse-browser-' + String(tOs.userInfo().username || 'user').replace(/[^A-Za-z0-9_-]/g, '')
    : tPath.join(tsStateDir(), 'tailscaled.sock')
  const defaultHostname = () => ('synapse-' + tOs.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, '-')).slice(0, 63).replace(/-+$/, '')

  const tunnel = {
    // direct: normal internet. connecting / connected / blocked: turned on (strict).
    mode: 'direct',
    message: '',
    socksPort: 0,
    child: null,
    sessions: new Set(),
    window: null,
    timer: null,
    busy: false,
    tickets: new Map(), // unlock ticket -> expiry
    failures: { count: 0, until: 0 }
  }

  // --- settings file ---
  function readConfig () {
    try {
      return JSON.parse(tFs.readFileSync(configFile(), 'utf8'))
    } catch (e) {
      return {}
    }
  }

  function writeConfig (config) {
    tFs.mkdirSync(dataDir(), { recursive: true })
    tFs.writeFileSync(configFile(), JSON.stringify(config, null, 2))
  }

  function seal (text) {
    if (!tSafe.isEncryptionAvailable()) throw new Error('This computer cannot keep the key encrypted.')
    return tSafe.encryptString(text).toString('base64')
  }

  function unseal (text) {
    try { return text ? tSafe.decryptString(Buffer.from(text, 'base64')) : '' } catch (e) { return '' }
  }

  // --- admin password ---
  function hashPassword (password, salt = tCrypto.randomBytes(16).toString('hex')) {
    return { salt, hash: tCrypto.scryptSync(String(password), salt, 64).toString('hex') }
  }

  function passwordMatches (password, saved) {
    if (!saved || !saved.salt || !saved.hash) return false
    const test = Buffer.from(hashPassword(password, saved.salt).hash, 'hex')
    const good = Buffer.from(saved.hash, 'hex')
    return test.length === good.length && tCrypto.timingSafeEqual(test, good)
  }

  function newTicket () {
    const ticket = tCrypto.randomBytes(24).toString('hex')
    tunnel.tickets.set(ticket, Date.now() + UNLOCK_MS)
    return ticket
  }

  function checkTicket (ticket) {
    const until = tunnel.tickets.get(ticket)
    if (!until || until < Date.now()) {
      tunnel.tickets.delete(ticket)
      throw new Error('Unlock with the admin password again.')
    }
  }

  // --- proxy on every session ---
  function proxyFor (mode) {
    if (mode === 'direct') return { mode: 'direct' }
    if (mode === 'connected' && tunnel.socksPort) return { proxyRules: 'socks5://127.0.0.1:' + tunnel.socksPort, proxyBypassRules: '<-loopback>' }
    return BLOCKED_PROXY
  }

  function applyProxy () {
    const config = proxyFor(tunnel.mode)
    for (const ses of tunnel.sessions) {
      ses.setProxy(config).then(() => ses.closeAllConnections && ses.closeAllConnections()).catch(() => {})
    }
  }

  function setMode (mode, message) {
    const changed = tunnel.mode !== mode || tunnel.message !== (message || '')
    const proxyChanged = tunnel.mode !== mode
    tunnel.mode = mode
    tunnel.message = message || ''
    if (proxyChanged) applyProxy()
    if (changed) {
      sendState()
      if (mode === 'blocked') showWindow()
    }
  }

  tApp.on('session-created', (ses) => {
    tunnel.sessions.add(ses)
    ses.setProxy(proxyFor(tunnel.mode)).catch(() => {})
  })

  // WebRTC must not reveal this PC's own address around the proxy.
  tApp.on('web-contents-created', (e, wc) => {
    try { wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp') } catch (err) {}
  })

  // --- Tailscale (userspace, inside the browser) ---
  function freePort () {
    return new Promise((resolve, reject) => {
      const srv = tNet.createServer()
      srv.unref()
      srv.on('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port
        srv.close(() => resolve(port))
      })
    })
  }

  function ts (args, timeout = 30000) {
    return new Promise((resolve) => {
      tExecFile(exe('tailscale'), ['--socket=' + socketPath(), ...args], { timeout, windowsHide: true }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
      })
    })
  }

  async function tsStatus () {
    if (!tunnel.child) return null
    const r = await ts(['status', '--json'], 10000)
    try { return JSON.parse(r.stdout) } catch (e) { return null }
  }

  async function startDaemon () {
    if (tunnel.child && tunnel.child.exitCode === null) return
    if (!tFs.existsSync(exe('tailscaled'))) throw new Error('The network files are missing from this installation. Reinstall Synapse Labs Browser.')
    tFs.mkdirSync(tsStateDir(), { recursive: true })
    tunnel.socksPort = await freePort()
    const args = [
      '--tun=userspace-networking',
      '--socks5-server=127.0.0.1:' + tunnel.socksPort,
      '--statedir=' + tsStateDir(),
      '--socket=' + socketPath(),
      '--no-logs-no-support'
    ]
    if (process.platform === 'win32') args.unshift('--windows-mode=dev')
    const log = tFs.openSync(tPath.join(dataDir(), 'tailscaled.log'), 'w')
    const child = tSpawn(exe('tailscaled'), args, { windowsHide: true, stdio: ['ignore', log, log] })
    tunnel.child = child
    child.on('exit', () => {
      if (tunnel.child === child) tunnel.child = null
      if (tunnel.mode !== 'direct' && !tApp.isQuitting) setMode('blocked', 'The network stopped. Press Try again.')
    })
    for (let i = 0; i < 40; i++) {
      if (await tsStatus()) return
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error('The network did not start.')
  }

  function stopDaemon () {
    const child = tunnel.child
    tunnel.child = null
    if (child) {
      try { child.kill() } catch (e) {}
    }
  }

  // Signs in with the saved key when needed and points Tailscale at the American PC.
  async function bringUp (config) {
    await startDaemon()
    const status = await tsStatus()
    const needsLogin = !status || ['NeedsLogin', 'NoState', 'Stopped'].includes(status.BackendState)
    const hostname = config.hostname || defaultHostname()
    if (needsLogin) {
      const key = unseal(config.authKeyEnc)
      if (!key) throw new Error('The admin has to add a Tailscale auth key.')
      const keyFile = tPath.join(dataDir(), 'key.tmp')
      tFs.writeFileSync(keyFile, key, { mode: 0o600 })
      try {
        const r = await ts(['up', '--reset', '--auth-key=file:' + keyFile, '--hostname=' + hostname, '--exit-node=' + config.exitNode, '--exit-node-allow-lan-access=false', '--timeout=60s'], 75000)
        if (!r.ok) throw new Error((r.stderr || r.stdout).trim().split('\n').pop() || 'Could not sign in to Tailscale.')
      } finally {
        try { tFs.unlinkSync(keyFile) } catch (e) {}
      }
    } else {
      const r = await ts(['set', '--exit-node=' + config.exitNode, '--hostname=' + hostname, '--exit-node-allow-lan-access=false'], 20000)
      if (!r.ok) throw new Error((r.stderr || r.stdout).trim().split('\n').pop() || 'Could not use the American PC.')
    }
  }

  // Connected only when Tailscale runs and the American PC answers as the exit node.
  async function checkTunnel () {
    if (tunnel.mode === 'direct' || tunnel.busy) return
    const config = readConfig()
    const status = await tsStatus()
    const ok = status && status.BackendState === 'Running' && status.ExitNodeStatus && status.ExitNodeStatus.Online
    if (ok) setMode('connected', 'Connected through the American PC (' + config.exitNode + ').')
    else if (status && status.BackendState === 'Running' && !status.ExitNodeStatus) setMode('blocked', 'The American PC (' + config.exitNode + ') is not working as an exit node. Check it is online and approved as an exit node in Tailscale.')
    else if (status && status.BackendState === 'Running') setMode('blocked', 'The American PC (' + config.exitNode + ') is offline.')
    else if (status && status.BackendState === 'NeedsLogin') setMode('blocked', 'Tailscale signed this PC out. The admin has to add a new auth key.')
    else setMode('blocked', 'Not connected yet.')
  }

  // Applies the saved settings. Called at start, after saving and on Try again.
  async function sync () {
    if (tunnel.busy) return
    tunnel.busy = true
    try {
      const config = readConfig()
      if (!config.enabled) {
        stopDaemon()
        setMode('direct', config.exitNode ? 'Turned off by the admin: normal internet.' : 'Not set up: normal internet.')
        return
      }
      if (tunnel.mode === 'direct') setMode('connecting', 'Connecting to the American PC...')
      try {
        await bringUp(config)
      } catch (err) {
        setMode('blocked', err.message)
        return
      }
    } finally {
      tunnel.busy = false
    }
    await checkTunnel()
  }

  function publicState () {
    const config = readConfig()
    return {
      mode: tunnel.mode,
      message: tunnel.message,
      hasAdmin: Boolean(config.admin),
      enabled: Boolean(config.enabled),
      exitNode: config.exitNode || '',
      hostname: config.hostname || defaultHostname(),
      hasAuthKey: Boolean(config.authKeyEnc)
    }
  }

  function sendState () {
    if (tunnel.window && !tunnel.window.isDestroyed()) tunnel.window.webContents.send('synapse-network:state', publicState())
  }

  function showWindow () {
    if (!tApp.isReady()) return
    if (tunnel.window && !tunnel.window.isDestroyed()) {
      tunnel.window.show()
      tunnel.window.focus()
      return
    }
    tunnel.window = new TWindow({
      width: 500,
      height: 640,
      resizable: false,
      maximizable: false,
      title: 'Network - Synapse Labs Browser',
      autoHideMenuBar: true,
      webPreferences: {
        preload: tPath.join(__dirname, 'pages', 'network', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    tunnel.window.loadFile(tPath.join(__dirname, 'pages', 'network', 'index.html'))
    tunnel.window.on('closed', () => { tunnel.window = null })
  }

  // --- what the Network window can do ---
  function guardTries () {
    if (tunnel.failures.until > Date.now()) throw new Error('Too many wrong passwords. Wait a minute.')
  }

  const handlers = {
    get: () => publicState(),
    retry: async () => { await sync(); return publicState() },
    // First time only: the admin password.
    createAdmin: async ({ password }) => {
      const config = readConfig()
      if (config.admin) throw new Error('The admin password is already set.')
      if (String(password || '').length < 8) throw new Error('Use at least 8 characters.')
      config.admin = hashPassword(password)
      writeConfig(config)
      return { state: publicState(), ticket: newTicket() }
    },
    unlock: async ({ password }) => {
      guardTries()
      if (!passwordMatches(password, readConfig().admin)) {
        tunnel.failures.count++
        if (tunnel.failures.count >= 5) { tunnel.failures = { count: 0, until: Date.now() + 60000 } }
        throw new Error('Wrong admin password.')
      }
      tunnel.failures.count = 0
      return { ticket: newTicket() }
    },
    save: async ({ ticket, enabled, exitNode, hostname, authKey, clearAuthKey }) => {
      checkTicket(ticket)
      const config = readConfig()
      const next = Object.assign({}, config)
      const node = String(exitNode || '').trim()
      if (node && !EXIT_NODE.test(node)) throw new Error('The American PC must be its Tailscale name or its 100.x.x.x address.')
      next.exitNode = node
      const host = String(hostname || '').trim().toLowerCase()
      if (host && !HOSTNAME.test(host)) throw new Error('The PC name on Tailscale may only use a-z, 0-9 and -.')
      next.hostname = host
      const key = String(authKey || '').trim()
      let newKey = false
      if (key) {
        if (!key.startsWith('tskey-')) throw new Error('A Tailscale auth key starts with "tskey-".')
        next.authKeyEnc = seal(key)
        newKey = true
      }
      if (clearAuthKey) next.authKeyEnc = ''
      next.enabled = Boolean(enabled)
      if (next.enabled && !next.exitNode) throw new Error('Set the American PC before turning it on.')
      if (next.enabled && !next.authKeyEnc && !config.enabled) throw new Error('Add the Tailscale auth key before turning it on.')
      writeConfig(next)
      // A new key: sign in again with it.
      if (newKey && tunnel.child) await ts(['logout'], 20000)
      await sync()
      return { state: publicState() }
    },
    changePassword: async ({ ticket, password }) => {
      checkTicket(ticket)
      if (String(password || '').length < 8) throw new Error('Use at least 8 characters.')
      const config = readConfig()
      config.admin = hashPassword(password)
      writeConfig(config)
      tunnel.tickets.clear()
      return { ticket: newTicket() }
    }
  }

  tIpc.handle('synapse-network', async (e, action, payload) => {
    if (!tunnel.window || e.sender !== tunnel.window.webContents) return { ok: false, message: 'Not allowed.' }
    try {
      if (!handlers[action]) throw new Error('Unknown action.')
      return Object.assign({ ok: true }, await handlers[action](payload || {}))
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })

  // A PC that is turned on starts blocked until the tunnel is up (decided before any page loads).
  try { if (readConfig().enabled) tunnel.mode = 'connecting' } catch (e) {}

  tApp.on('ready', () => {
    tunnel.sessions.add(tSession.defaultSession)
    applyProxy()
    sync().catch(() => {})
    tunnel.timer = setInterval(() => checkTunnel().catch(() => {}), POLL_MS)
  })

  tApp.on('before-quit', () => {
    tApp.isQuitting = true
    clearInterval(tunnel.timer)
    stopDaemon()
  })

  global.synapseTunnel = { showWindow, state: publicState, sync }
}
