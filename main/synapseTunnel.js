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
/* global AbortSignal */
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
  // Office control: the admin marks one American PC with ACTIVE_TAG (from the Network window or the
  // Tailscale admin console) and every browser that follows the admin moves to it by itself.
  const ACTIVE_TAG = 'tag:synapse-exit-active'
  const EXIT_TAG = 'tag:synapse-exit'
  const BROWSER_TAG = 'tag:synapse-browser'
  const TS_API = 'https://api.tailscale.com/api/v2'
  const NODE_ID = /^[A-Za-z0-9]{1,64}$/
  const SET_RETRY_MS = 15000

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
    failures: { count: 0, until: 0 },
    desired: null, // the American PC this browser should use right now (see desiredExit)
    lastSet: 0,
    exitError: ''
  }

  // --- which American PC to use (pure functions; scripts/testExitChoice.js checks them) ---
  // exit-choice:start
  function peerTags (peer) {
    return Array.isArray(peer && peer.Tags) ? peer.Tags : []
  }

  function peerName (peer) {
    return peer.HostName || String(peer.DNSName || '').split('.')[0] || peer.ID || ''
  }

  function peerIp (peer) {
    const ips = peer.TailscaleIPs || []
    return ips.find((ip) => ip.includes('.')) || ips[0] || ''
  }

  function findPeer (status, nameOrIp) {
    const want = String(nameOrIp || '').toLowerCase()
    if (!want || !status) return null
    return Object.values(status.Peer || {}).find((p) => {
      const dns = String(p.DNSName || '').toLowerCase().replace(/\.$/, '')
      return String(p.HostName || '').toLowerCase() === want || dns === want || dns.split('.')[0] === want || (p.TailscaleIPs || []).includes(want)
    }) || null
  }

  // The American PC the admin marked for everyone: online ones first, then by name.
  function adminChoice (status) {
    const peers = Object.values((status && status.Peer) || {}).filter((p) => p.ExitNodeOption && peerTags(p).includes(ACTIVE_TAG))
    peers.sort((a, b) => (b.Online === true) - (a.Online === true) || peerName(a).localeCompare(peerName(b)))
    return peers[0] || null
  }

  // Following the admin wins; the American PC typed on this PC is the fallback.
  function desiredExit (status, config) {
    if (config.followAdmin !== false) {
      const peer = adminChoice(status)
      if (peer && peerIp(peer)) return { arg: peerIp(peer), id: peer.ID, label: peerName(peer), source: 'admin' }
    }
    if (config.exitNode) {
      const peer = findPeer(status, config.exitNode)
      return { arg: config.exitNode, id: peer ? peer.ID : '', label: config.exitNode, source: 'manual' }
    }
    return null
  }

  function isExitRoute (route) {
    return route === '0.0.0.0/0' || route === '::/0'
  }

  // The first public IPv4 Tailscale saw for a machine: the address websites see.
  function publicIpv4 (endpoints) {
    for (const ep of endpoints || []) {
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):\d+$/.exec(String(ep))
      if (!m) continue
      const a = Number(m[1])
      const b = Number(m[2])
      if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) continue
      return m.slice(1, 5).join('.')
    }
    return ''
  }

  // What the admin's Office control list shows, from the Tailscale API's device list.
  function officeView (devices) {
    const short = (d) => d.hostname || String(d.name || '').split('.')[0]
    const exits = devices
      .filter((d) => (d.enabledRoutes || []).some(isExitRoute))
      .map((d) => ({
        nodeId: d.nodeId || d.id,
        name: short(d),
        online: Boolean(d.connectedToControl),
        lastSeen: d.lastSeen || '',
        publicIp: publicIpv4(d.clientConnectivity && d.clientConnectivity.endpoints),
        active: (d.tags || []).includes(ACTIVE_TAG)
      }))
      .sort((a, b) => (b.active - a.active) || (b.online - a.online) || a.name.localeCompare(b.name))
    const pending = devices
      .filter((d) => (d.advertisedRoutes || []).some(isExitRoute) && !(d.enabledRoutes || []).some(isExitRoute))
      .map(short)
    const browsers = devices
      .filter((d) => (d.tags || []).includes(BROWSER_TAG))
      .map((d) => ({ name: short(d), online: Boolean(d.connectedToControl), lastSeen: d.lastSeen || '' }))
      .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name))
    return { exits, pending, browsers }
  }

  // New tag lists: the chosen PC gets the active tag, every other American PC loses it.
  function assignTags (devices, nodeId) {
    const uniq = (list) => [...new Set(list)]
    const target = devices.find((d) => (d.nodeId || d.id) === nodeId)
    if (!target) throw new Error('That American PC is no longer on Tailscale. Press Refresh.')
    if (!(target.enabledRoutes || []).some(isExitRoute)) throw new Error('That PC is not approved as an exit node in Tailscale.')
    const changes = [{ nodeId, tags: uniq([...(target.tags || []), EXIT_TAG, ACTIVE_TAG]) }]
    for (const d of devices) {
      const id = d.nodeId || d.id
      if (id === nodeId || !(d.tags || []).includes(ACTIVE_TAG)) continue
      changes.push({ nodeId: id, tags: uniq([...d.tags.filter((t) => t !== ACTIVE_TAG), EXIT_TAG]) })
    }
    return changes
  }
  // exit-choice:end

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

  const lastLine = (r, fallback) => (r.stderr || r.stdout).trim().split('\n').pop() || fallback

  // Signs in with the saved key when needed; the American PC is then chosen by chooseExit.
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
      // A fixed American PC can be set at once; the admin's choice is known only after sign-in.
      const exitArgs = config.followAdmin === false && config.exitNode ? ['--exit-node=' + config.exitNode] : []
      try {
        const r = await ts(['up', '--reset', '--auth-key=file:' + keyFile, '--hostname=' + hostname, ...exitArgs, '--exit-node-allow-lan-access=false', '--timeout=60s'], 75000)
        if (!r.ok) throw new Error(lastLine(r, 'Could not sign in to Tailscale.'))
      } finally {
        try { tFs.unlinkSync(keyFile) } catch (e) {}
      }
    } else {
      const r = await ts(['set', '--hostname=' + hostname, '--exit-node-allow-lan-access=false'], 20000)
      if (!r.ok) throw new Error(lastLine(r, 'Could not update Tailscale.'))
    }
    tunnel.lastSet = 0
    await chooseExit(config, await tsStatus(), true)
  }

  function closeConnections () {
    for (const ses of tunnel.sessions) {
      try { ses.closeAllConnections && ses.closeAllConnections() } catch (e) {}
    }
  }

  // Points Tailscale at the American PC this browser should use. Returns true when it switched.
  async function chooseExit (config, status, force) {
    const want = desiredExit(status, config)
    tunnel.desired = want
    if (!want || !status || status.BackendState !== 'Running') return false
    const current = status.ExitNodeStatus ? status.ExitNodeStatus.ID : ''
    if (want.id && want.id === current) {
      tunnel.exitError = ''
      return false
    }
    // A typed name Tailscale has not listed yet: keep what Tailscale already uses.
    if (!want.id && current && !force) return false
    if (!force && Date.now() - tunnel.lastSet < SET_RETRY_MS) return false
    tunnel.lastSet = Date.now()
    const r = await ts(['set', '--exit-node=' + want.arg, '--exit-node-allow-lan-access=false'], 20000)
    if (!r.ok) {
      tunnel.exitError = lastLine(r, 'Could not use the American PC.')
      return false
    }
    tunnel.exitError = ''
    // Open pages keep no connection through the old American PC.
    if (current) closeConnections()
    return true
  }

  // Connected only when Tailscale runs and the chosen American PC answers as the exit node.
  async function checkTunnel () {
    if (tunnel.mode === 'direct' || tunnel.busy) return
    const config = readConfig()
    let status = await tsStatus()
    if (status && status.BackendState === 'Running') {
      tunnel.busy = true
      try {
        if (await chooseExit(config, status, false)) status = await tsStatus()
      } catch (e) {
        tunnel.exitError = e.message
      } finally {
        tunnel.busy = false
      }
    }
    const want = tunnel.desired
    const name = want ? want.label : ''
    const by = want && want.source === 'admin' ? ', chosen by the admin' : ''
    const running = status && status.BackendState === 'Running'
    const onWanted = running && status.ExitNodeStatus && (!want || !want.id || status.ExitNodeStatus.ID === want.id)
    if (running && !want) setMode('blocked', 'No American PC is chosen yet. The admin has to choose one in Office control, or type one on this PC.')
    else if (onWanted && status.ExitNodeStatus.Online) setMode('connected', 'Connected through the American PC (' + name + by + ').')
    else if (running && status.ExitNodeStatus && !onWanted) setMode('connecting', 'Moving to the American PC ' + name + by + '...')
    else if (running && !status.ExitNodeStatus) setMode('blocked', 'The American PC (' + name + ') is not working as an exit node. Check it is online and approved as an exit node in Tailscale.' + (tunnel.exitError ? ' (' + tunnel.exitError + ')' : ''))
    else if (running) setMode('blocked', 'The American PC (' + name + ') is offline.')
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
      followAdmin: config.followAdmin !== false,
      using: tunnel.desired ? tunnel.desired.label : '',
      hostname: config.hostname || defaultHostname(),
      hasAuthKey: Boolean(config.authKeyEnc),
      hasApiToken: Boolean(config.apiTokenEnc)
    }
  }

  // --- Office control: the Tailscale API, used only from the admin's PC ---
  // Called with Node's own fetch, so it works even while this PC's browsing is stopped.
  async function tsApi (method, path, body) {
    const token = unseal(readConfig().apiTokenEnc)
    if (!token) throw new Error('Save a Tailscale API access token first.')
    let res
    try {
      res = await fetch(TS_API + path, {
        method,
        headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000)
      })
    } catch (e) {
      throw new Error('Could not reach Tailscale. Check this PC\'s internet.')
    }
    const text = await res.text()
    if (!res.ok) {
      let detail = ''
      try { detail = JSON.parse(text).message || '' } catch (e) {}
      if (res.status === 401) throw new Error('Tailscale did not accept the API access token (wrong or expired). Create a new one and save it.')
      if (res.status === 403) throw new Error('This API access token is not allowed to do that' + (detail ? ': ' + detail : '.'))
      if (/tag/i.test(detail)) throw new Error('Tailscale refused the tags: ' + detail + ' Check that ' + EXIT_TAG + ' and ' + ACTIVE_TAG + ' are in tagOwners in the access rules.')
      throw new Error('Tailscale said: ' + (detail || 'HTTP ' + res.status))
    }
    return text ? JSON.parse(text) : {}
  }

  async function officeDevices () {
    const data = await tsApi('GET', '/tailnet/-/devices?fields=all')
    return Array.isArray(data.devices) ? data.devices : []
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
      width: 520,
      height: 720,
      minWidth: 460,
      minHeight: 480,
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
    save: async ({ ticket, enabled, followAdmin, exitNode, hostname, authKey, clearAuthKey }) => {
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
      next.followAdmin = followAdmin !== false
      if (next.enabled && !next.exitNode && !next.followAdmin) throw new Error('Type the American PC, or tick "Follow the admin\'s choice", before turning it on.')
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
    },
    // Office control (admin's PC only).
    saveApiToken: async ({ ticket, token, clear }) => {
      checkTicket(ticket)
      const config = readConfig()
      if (clear) {
        config.apiTokenEnc = ''
      } else {
        const value = String(token || '').trim()
        if (!value.startsWith('tskey-api-')) throw new Error('A Tailscale API access token starts with "tskey-api-".')
        config.apiTokenEnc = seal(value)
      }
      writeConfig(config)
      return { state: publicState() }
    },
    officeList: async ({ ticket }) => {
      checkTicket(ticket)
      return { office: officeView(await officeDevices()) }
    },
    officeAssign: async ({ ticket, nodeId }) => {
      checkTicket(ticket)
      if (!NODE_ID.test(String(nodeId || ''))) throw new Error('Unknown American PC.')
      const changes = assignTags(await officeDevices(), nodeId)
      // The new PC first, so there is never a moment with no American PC chosen.
      for (const change of changes) {
        await tsApi('POST', '/device/' + change.nodeId + '/tags', { tags: change.tags })
      }
      setTimeout(() => checkTunnel().catch(() => {}), 3000)
      return { office: officeView(await officeDevices()) }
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
