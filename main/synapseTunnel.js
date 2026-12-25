/* Synapse Labs Browser network: all browsing through an American PC over Tailscale, run from the CRM.
 *
 * Managed from the CRM (Synapse Labs Browser page); nothing is set on the PC itself.
 * - Every few seconds the browser checks in with the CRM: it reports this PC's name, its version and
 *   its network state, and is told how its network must be set up (on/off, the exit node, its name
 *   on Tailscale). The first time, it registers and waits until a manager approves the PC.
 * - Off (or not approved yet): the browser uses this PC's normal internet.
 * - On: every website goes through Tailscale's exit node (the American PC). Tailscale runs inside the
 *   browser (userspace: no install, no admin rights on the PC) and the browser's sessions use its
 *   local SOCKS5 proxy. If the tunnel is down the browser is blocked - it never falls back to this
 *   PC's own internet - and the Network window says why.
 * - The CRM names the exit node by its Tailscale node id and name, never by its 100.x address (that
 *   changes when an exit PC is set up again): the browser finds the address on Tailscale itself.
 * - The last settings from the CRM are kept on disk, so the browser works the same while the CRM
 *   cannot be reached.
 * - The Tailscale auth key and the browser's CRM secret are kept encrypted with the operating
 *   system's key (safeStorage).
 * - Updates: when the CRM has a newer installer, the browser downloads it, checks its size and
 *   sha512, and asks to restart; if the agent chooses Later it is installed when the browser closes.
 *
 * main/ files are concatenated into one script, so everything here stays inside this block.
 */
/* global AbortSignal, isInstallerRunning, isFirstInstance */
{
  const { app: tApp, BrowserWindow: TWindow, ipcMain: tIpc, safeStorage: tSafe, session: tSession, dialog: tDialog } = require('electron')
  const tPath = require('path')
  const tFs = require('fs')
  const tNet = require('net')
  const tOs = require('os')
  const tCrypto = require('crypto')
  const { spawn: tSpawn, execFile: tExecFile } = require('child_process')

  const POLL_MS = 5000
  const CHECKIN_MS = 15000
  const CRM_TIMEOUT_MS = 20000
  const RETRY_APPLY_MS = 60 * 1000
  const ASK_UPDATE_MS = 2 * 60 * 60 * 1000
  const RETRY_DOWNLOAD_MS = 10 * 60 * 1000
  // A proxy nobody listens on: while the tunnel is down every request fails instead of leaving
  // through this PC's own internet.
  const BLOCKED_PROXY = { proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' }
  const HOSTNAME = /^[a-z0-9][a-z0-9-]{0,62}$/
  const SET_RETRY_MS = 15000
  // How long a connected browser rides out a status check that fails or says the American PC is
  // offline, before it blocks (see settle).
  const GRACE_MS = 15000
  const HEAL_MS = 20000

  const dataDir = () => tPath.join(tApp.getPath('userData'), 'synapse-network')
  const configFile = () => tPath.join(dataDir(), 'config.json')
  const tsStateDir = () => tPath.join(dataDir(), 'tailscale')
  const updateDir = () => tPath.join(dataDir(), 'update')
  const binDir = tPath.join(__dirname, 'tailscale', process.platform + '-' + process.arch)
  const exe = (name) => tPath.join(binDir, name + (process.platform === 'win32' ? '.exe' : ''))
  // Windows: one pipe per copy of the browser (its own data folder), not one per Windows user: with a
  // shared name a second copy on the same PC (a test or development copy) talked to the first copy's
  // Tailscale and took its connection over.
  const socketPath = () => process.platform === 'win32'
    ? '\\\\.\\pipe\\synapse-browser-' + String(tOs.userInfo().username || 'user').replace(/[^A-Za-z0-9_-]/g, '') + '-' +
      tCrypto.createHash('sha256').update(dataDir().toLowerCase()).digest('hex').slice(0, 10)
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
    desired: null, // the American PC this browser should use right now (see desiredExit)
    lastSet: 0,
    lastHeal: 0,
    badSince: 0,
    silentSince: 0,
    exitError: ''
  }

  // The CRM connection. status: starting / pending (waiting for approval) / ok / offline.
  const crm = { status: 'starting', message: '', lastContact: 0, timer: null, busy: false, pollMs: CHECKIN_MS, lastApply: 0, started: false }

  // The self-update. state: idle / downloading / ready / installing / failed.
  const updater = { state: 'idle', version: '', error: '', file: '', asked: 0, failedAt: 0 }

  // --- which American PC to use, and what this PC sees (pure functions; scripts/testExitChoice.js checks them) ---
  // exit-choice:start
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

  // The exit node the CRM chose ({ id, name }): found by its node id first (stable), else by name.
  // arg is what `tailscale set --exit-node=` gets: the node's current address when it is listed.
  function desiredExit (status, managed) {
    const want = managed && managed.exitNode
    if (!want || (!want.id && !want.name)) return null
    const peers = Object.values((status && status.Peer) || {})
    const peer = (want.id && peers.find((p) => p.ID === want.id)) || (want.name && findPeer(status, want.name)) || null
    if (peer && peerIp(peer)) return { arg: peerIp(peer), id: peer.ID, label: peerName(peer) }
    return { arg: want.name || '', id: want.id || '', label: want.name || want.id }
  }

  // The exit nodes this PC sees on Tailscale, as the CRM lists them for the managers.
  function exitNodesSeen (status) {
    return Object.values((status && status.Peer) || {})
      .filter((p) => p.ExitNodeOption && p.ID)
      .map((p) => ({ id: p.ID, name: peerName(p), ip: peerIp(p), online: p.Online === true }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  // 1.2.3 vs 1.2.10; a pre-release (1.2.3-beta) is older than its release.
  function compareVersions (a, b) {
    const split = (v) => {
      const parts = String(v || '').split('-')
      return { nums: parts[0].split('.').map((n) => Number(n) || 0), pre: parts.slice(1).join('-') }
    }
    const x = split(a)
    const y = split(b)
    for (let i = 0; i < 3; i++) {
      const d = (x.nums[i] || 0) - (y.nums[i] || 0)
      if (d) return d > 0 ? 1 : -1
    }
    if (x.pre === y.pre) return 0
    if (!x.pre) return 1
    if (!y.pre) return -1
    return x.pre > y.pre ? 1 : -1
  }
  // exit-choice:end

  // --- settings file ---
  // { crmUrl, deviceId, secretEnc, authKeyEnc, keyId, managed: { enabled, exitNode, hostname, relogin },
  //   configId, appliedConfigId, applyError, reloginDone }
  function readConfig () {
    try {
      return migrate(JSON.parse(tFs.readFileSync(configFile(), 'utf8')))
    } catch (e) {
      return {}
    }
  }

  function writeConfig (config) {
    tFs.mkdirSync(dataDir(), { recursive: true })
    const tmp = configFile() + '.tmp'
    tFs.writeFileSync(tmp, JSON.stringify(config, null, 2))
    tFs.renameSync(tmp, configFile())
  }

  function updateConfig (change) {
    const config = readConfig()
    change(config)
    writeConfig(config)
    return config
  }

  // Settings saved by the old Network window (admin password) are used until the CRM sends its own.
  function migrate (config) {
    if (!config.managed && (config.enabled !== undefined || config.admin)) {
      config.managed = {
        enabled: Boolean(config.enabled && config.exitNode),
        exitNode: config.exitNode ? { id: '', name: String(config.exitNode) } : null,
        hostname: HOSTNAME.test(String(config.hostname || '')) ? config.hostname : '',
        relogin: 0
      }
      for (const old of ['enabled', 'exitNode', 'followAdmin', 'hostname', 'admin', 'apiTokenEnc']) delete config[old]
    }
    return config
  }

  function seal (text) {
    if (!tSafe.isEncryptionAvailable()) throw new Error('This computer cannot keep the key encrypted.')
    return tSafe.encryptString(text).toString('base64')
  }

  function unseal (text) {
    try { return text ? tSafe.decryptString(Buffer.from(text, 'base64')) : '' } catch (e) { return '' }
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
      if (tunnel.mode !== 'direct' && !tApp.isQuitting) setMode('blocked', 'The network stopped. It starts again by itself in a few seconds.')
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

  // Windows: without Unattended Mode tailscaled ties itself to the user of the client that talks to
  // it, and every new `tailscale` call ("client connected ...: disconnecting Tailscale") signs it out
  // again, so it never stays Running. Unattended keeps it running, also after a restart.
  const UNATTENDED = process.platform === 'win32' ? ['--unattended'] : []

  // Signs in with the office key when needed (or when the CRM asked to sign in again); the American
  // PC is then chosen by chooseExit.
  async function bringUp (config) {
    const managed = config.managed || {}
    await startDaemon()
    if (managed.relogin && managed.relogin !== config.reloginDone) {
      await ts(['logout'], 20000)
      updateConfig((c) => { c.reloginDone = managed.relogin })
    }
    const status = await tsStatus()
    const needsLogin = !status || ['NeedsLogin', 'NoState', 'Stopped'].includes(status.BackendState)
    const hostname = HOSTNAME.test(String(managed.hostname || '')) ? managed.hostname : defaultHostname()
    if (needsLogin) {
      const key = unseal(config.authKeyEnc)
      if (!key) throw new Error('Waiting for the Tailscale key from the CRM.')
      // Signing in again (--reset) takes the exit node off until chooseExit sets it: no page may load
      // meanwhile, it would leave through this PC's own internet.
      if (tunnel.mode === 'connected') setMode('connecting', 'Signing in to Tailscale again...')
      const keyFile = tPath.join(dataDir(), 'key.tmp')
      tFs.writeFileSync(keyFile, key, { mode: 0o600 })
      try {
        const r = await ts(['up', '--reset', ...UNATTENDED, '--auth-key=file:' + keyFile, '--hostname=' + hostname, '--exit-node-allow-lan-access=false', '--timeout=60s'], 75000)
        if (!r.ok) throw new Error(lastLine(r, 'Could not sign in to Tailscale.'))
      } finally {
        try { tFs.unlinkSync(keyFile) } catch (e) {}
      }
    } else {
      const r = await ts(['set', ...UNATTENDED, '--hostname=' + hostname, '--exit-node-allow-lan-access=false'], 20000)
      if (!r.ok) throw new Error(lastLine(r, 'Could not update Tailscale.'))
    }
    tunnel.lastSet = 0
    await chooseExit(managed, await tsStatus(), true)
  }

  function closeConnections () {
    for (const ses of tunnel.sessions) {
      try { ses.closeAllConnections && ses.closeAllConnections() } catch (e) {}
    }
  }

  // Points Tailscale at the American PC this browser should use. Returns true when it switched.
  async function chooseExit (managed, status, force) {
    const want = desiredExit(status, managed)
    tunnel.desired = want
    if (!want || !status || status.BackendState !== 'Running') return false
    const current = status.ExitNodeStatus ? status.ExitNodeStatus.ID : ''
    if (want.id && want.id === current) {
      tunnel.exitError = ''
      return false
    }
    if (!want.arg) {
      tunnel.exitError = 'The exit node chosen in the CRM is not on Tailscale.'
      return false
    }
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

  // A connected browser is not blocked by one bad check. Blocking cuts every open connection, so a
  // single status call that timed out on a busy PC, or a moment of "offline", stopped a playing video
  // ("Something went wrong" on YouTube). Only two cases wait, and in both Tailscale still has the
  // American PC set, so nothing can leave through this PC's own internet meanwhile: no answer from
  // Tailscale while its process runs, and the American PC reported offline. Everything else (no exit
  // node set, signed out, stopped, moving to another American PC) takes effect at once.
  function settle (mode, message, mayWait) {
    if (mode === 'connected' || tunnel.mode !== 'connected' || !mayWait) {
      tunnel.badSince = 0
      return setMode(mode, message)
    }
    if (!tunnel.badSince) tunnel.badSince = Date.now()
    if (Date.now() - tunnel.badSince < GRACE_MS) return
    tunnel.badSince = 0
    setMode(mode, message)
  }

  // Connected only when Tailscale runs and the chosen American PC answers as the exit node.
  async function checkTunnel () {
    if (tunnel.mode === 'direct' || tunnel.busy) return
    const config = readConfig()
    const managed = config.managed || {}
    let status = await tsStatus()
    // Heals itself: Tailscale stopped (its process ended, or it is Stopped / signed out while the
    // last sign-in worked) -> start it and sign in again, at most every HEAL_MS. The result goes to
    // the CRM like any apply, so the page shows Failed with the reason instead of an old "Applied".
    const state = status ? status.BackendState : ''
    // No answer while the process runs: one slow status call on a busy PC is not "stopped". It is
    // only healed (signed in again) when Tailscale stays silent for GRACE_MS.
    if (!status && tunnel.child) tunnel.silentSince = tunnel.silentSince || Date.now()
    else tunnel.silentSince = 0
    const silent = Boolean(tunnel.silentSince) && Date.now() - tunnel.silentSince < GRACE_MS
    const down = !tunnel.child || (!status && !silent) || state === 'Stopped' || state === 'NoState' || (state === 'NeedsLogin' && !config.applyError)
    if (managed.enabled && down && Date.now() - tunnel.lastHeal > HEAL_MS) {
      tunnel.lastHeal = Date.now()
      await applyManaged()
      return
    }
    if (status && status.BackendState === 'Running') {
      tunnel.busy = true
      try {
        if (await chooseExit(managed, status, false)) status = await tsStatus()
      } catch (e) {
        tunnel.exitError = e.message
      } finally {
        tunnel.busy = false
      }
    }
    const want = tunnel.desired
    const name = want ? want.label : ''
    const running = status && status.BackendState === 'Running'
    const onWanted = running && status.ExitNodeStatus && (!want || !want.id || status.ExitNodeStatus.ID === want.id)
    if (running && !want) settle('blocked', 'No American PC is chosen yet. A manager has to choose one in the CRM (Synapse Labs Browser page).')
    else if (onWanted && status.ExitNodeStatus.Online) settle('connected', 'Connected through the American PC (' + name + ').')
    else if (running && status.ExitNodeStatus && !onWanted) settle('connecting', 'Moving to the American PC ' + name + '...')
    else if (running && !status.ExitNodeStatus) settle('blocked', 'The American PC (' + name + ') is not working as an exit node. Check it is online and approved as an exit node in Tailscale.' + (tunnel.exitError ? ' (' + tunnel.exitError + ')' : ''))
    else if (running) settle('blocked', 'The American PC (' + name + ') is offline.', true)
    else if (status && status.BackendState === 'NeedsLogin' && config.applyError) settle('blocked', 'Could not sign in to Tailscale (' + config.applyError + '). A manager has to check the Tailscale key in the CRM.')
    else if (status && status.BackendState === 'NeedsLogin') settle('blocked', 'Tailscale signed this PC out. A manager can press "Sign in to Tailscale again" for this PC in the CRM.')
    else settle('blocked', 'Not connected yet.', !status && Boolean(tunnel.child))
  }

  // Applies the settings saved from the CRM. Called at start, when the CRM sends new settings and on
  // Try again. Returns the error that stopped it, or ''.
  async function sync () {
    if (tunnel.busy) return null // another apply runs: its result counts, not this one
    tunnel.busy = true
    let error = ''
    try {
      const config = readConfig()
      const managed = config.managed || {}
      if (!managed.enabled) {
        stopDaemon()
        setMode('direct', crmDirectMessage())
        return ''
      }
      if (tunnel.mode === 'direct') setMode('connecting', 'Connecting to the American PC...')
      try {
        await bringUp(config)
      } catch (err) {
        error = err.message
        setMode('blocked', err.message)
        return error
      }
    } finally {
      tunnel.busy = false
    }
    await checkTunnel()
    return error
  }

  function crmDirectMessage () {
    if (crm.status === 'pending') return 'Normal internet: this PC is waiting for a manager to approve it in the CRM.'
    return 'Normal internet: the network is turned off for this PC in the CRM.'
  }

  // Applies what the CRM sent and remembers the result, which goes back at the next check-in.
  async function applyManaged () {
    crm.lastApply = Date.now()
    const configId = readConfig().configId || ''
    const error = await sync()
    if (error === null) return
    updateConfig((c) => { c.appliedConfigId = configId; c.applyError = error })
  }

  // --- the CRM ---
  // Addresses from package.json (synapseCrm.urls); SYNAPSE_CRM_URL replaces them (testing). The one
  // that answered last is tried first, so a move to a new address only needs it in the list.
  function crmUrls () {
    if (process.env.SYNAPSE_CRM_URL) return [process.env.SYNAPSE_CRM_URL.replace(/\/+$/, '')]
    let urls = []
    try {
      const pkg = JSON.parse(tFs.readFileSync(tPath.join(__dirname, 'package.json'), 'utf8'))
      urls = ((pkg.synapseCrm && pkg.synapseCrm.urls) || []).map((u) => String(u).replace(/\/+$/, '')).filter((u) => /^https?:\/\//.test(u))
    } catch (e) {}
    const last = readConfig().crmUrl
    return last && urls.includes(last) ? [last, ...urls.filter((u) => u !== last)] : urls
  }

  function deviceAuth () {
    const config = readConfig()
    const secret = config.secretEnc ? unseal(config.secretEnc) : (config.secretPlain || '')
    return config.deviceId && secret ? 'Bearer ' + config.deviceId + '.' + secret : ''
  }

  // A request to the CRM. The next address is tried when one cannot be reached, or answers with a
  // server error (an old address behind Cloudflare answers 502 / 530 once nothing runs there).
  async function crmFetch (path, init = {}) {
    const urls = crmUrls()
    if (!urls.length) throw new Error('No CRM address is set in this installation.')
    let lastError = null
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i]
      try {
        const res = await fetch(url + path, Object.assign({ signal: AbortSignal.timeout(init.timeout || CRM_TIMEOUT_MS) }, init))
        if (res.status >= 500 && i < urls.length - 1) {
          lastError = new Error('HTTP ' + res.status)
          continue
        }
        if (res.status < 500 && readConfig().crmUrl !== url) updateConfig((c) => { c.crmUrl = url })
        return res
      } catch (e) {
        lastError = e
      }
    }
    throw new Error('Cannot reach the CRM' + (lastError && lastError.cause && lastError.cause.code ? ' (' + lastError.cause.code + ')' : '') + '.')
  }

  async function crmJson (path, body, auth) {
    const headers = { 'Content-Type': 'application/json' }
    if (auth) headers.Authorization = auth
    const res = await crmFetch(path, { method: 'POST', headers, body: JSON.stringify(body || {}) })
    let data = {}
    try { data = await res.json() } catch (e) {}
    if (!res.ok || data.success === false) throw Object.assign(new Error(data.message || 'The CRM answered ' + res.status + '.'), { status: res.status, code: data.code })
    return data
  }

  function identity () {
    let windowsUser = ''
    try { windowsUser = tOs.userInfo().username } catch (e) {}
    return { pcName: tOs.hostname(), windowsUser, osVersion: tOs.type() + ' ' + tOs.release(), appVersion: tApp.getVersion() }
  }

  async function register () {
    const r = await crmJson('/api/synapse-browser/agent/register', identity())
    updateConfig((c) => {
      c.deviceId = r.deviceId
      try {
        c.secretEnc = seal(r.secret)
        delete c.secretPlain
      } catch (e) {
        c.secretPlain = r.secret
      }
    })
  }

  async function report () {
    const config = readConfig()
    const status = await tsStatus()
    const exit = status && status.ExitNodeStatus
    const exitPeer = exit && Object.values(status.Peer || {}).find((p) => p.ID === exit.ID)
    return {
      body: Object.assign(identity(), {
        keyId: config.keyId || '',
        report: {
          mode: tunnel.mode,
          message: tunnel.message,
          backendState: status ? status.BackendState || '' : '',
          tailscaleIp: status && status.Self ? peerIp(status.Self) : '',
          tailscaleName: status && status.Self ? status.Self.HostName || '' : '',
          exitNodeInUse: exit ? { id: exit.ID || '', name: exitPeer ? peerName(exitPeer) : '', online: exit.Online === true } : null,
          appliedConfigId: config.appliedConfigId || '',
          applyError: config.applyError || '',
          update: { state: updater.state, version: updater.version, error: updater.error }
        },
        exitNodes: exitNodesSeen(status)
      })
    }
  }

  async function checkIn () {
    if (crm.busy) return
    crm.busy = true
    try {
      if (!readConfig().deviceId) await register()
      let r
      try {
        r = await crmJson('/api/synapse-browser/agent/checkin', (await report()).body, deviceAuth())
      } catch (e) {
        if (e.code !== 'unknown_device') throw e
        // Removed in the CRM (or its record was lost): listed again as a new PC to approve.
        updateConfig((c) => { delete c.deviceId; delete c.secretEnc; delete c.secretPlain })
        await register()
        r = await crmJson('/api/synapse-browser/agent/checkin', (await report()).body, deviceAuth())
      }
      const wasPending = crm.status === 'pending'
      crm.status = r.approved ? 'ok' : 'pending'
      crm.message = ''
      crm.lastContact = Date.now()
      crm.pollMs = Math.min(Math.max((Number(r.pollSeconds) || 15) * 1000, 5000), 120000)

      let newKey = false
      if (r.authKey && r.keyId) {
        updateConfig((c) => { c.authKeyEnc = seal(r.authKey); c.keyId = r.keyId })
        newKey = true
      }
      const config = readConfig()
      if (r.configId && r.configId !== config.configId) {
        updateConfig((c) => { c.managed = r.config; c.configId = r.configId })
        await applyManaged()
      } else if ((config.applyError && Date.now() - crm.lastApply > RETRY_APPLY_MS) || (newKey && config.applyError)) {
        await applyManaged()
      } else if (wasPending !== (crm.status === 'pending') && tunnel.mode === 'direct') {
        setMode('direct', crmDirectMessage())
      }
      handleRelease(r.release).catch(() => {})
    } catch (e) {
      crm.status = e.status === 401 || e.status === 403 ? 'error' : 'offline'
      crm.message = e.message
    } finally {
      crm.busy = false
      sendState()
    }
  }

  function scheduleCheckIn (ms) {
    clearTimeout(crm.timer)
    crm.timer = setTimeout(async () => {
      await checkIn().catch(() => {})
      if (!tApp.isQuitting) scheduleCheckIn(crm.pollMs)
    }, ms)
  }

  // --- updates (Windows, installed with the Setup.exe) ---
  const updateExe = () => tPath.resolve(process.execPath, '..', '..', 'Update.exe')
  const canSelfUpdate = () => process.platform === 'win32' && tApp.isPackaged && tFs.existsSync(updateExe())

  function clearUpdates (keep) {
    try {
      for (const name of tFs.readdirSync(updateDir())) {
        if (tPath.join(updateDir(), name) !== keep) tFs.rmSync(tPath.join(updateDir(), name), { force: true })
      }
    } catch (e) {}
  }

  async function handleRelease (release) {
    if (!release || !canSelfUpdate() || compareVersions(release.version, tApp.getVersion()) <= 0) return
    if (updater.state === 'downloading' || updater.state === 'installing') return
    if (updater.state === 'ready' && updater.version === release.version) return askToRestart()
    if (updater.state === 'failed' && updater.version === release.version && Date.now() - updater.failedAt < RETRY_DOWNLOAD_MS) return
    await download(release)
  }

  // The installer from the CRM, checked against the size and sha512 the CRM gave at check-in.
  async function download (release) {
    Object.assign(updater, { state: 'downloading', version: release.version, error: '', file: '' })
    sendState()
    tFs.mkdirSync(updateDir(), { recursive: true })
    const file = tPath.join(updateDir(), 'Synapse-Labs-Browser-' + release.version.replace(/[^0-9A-Za-z.-]/g, '') + '-Setup.exe')
    const part = file + '.part'
    let handle = null
    try {
      const res = await crmFetch('/api/synapse-browser/agent/installer', { headers: { Authorization: deviceAuth() }, timeout: 30 * 60 * 1000 })
      if (!res.ok || !res.body) throw new Error('The CRM answered ' + res.status + '.')
      const hash = tCrypto.createHash('sha512')
      let size = 0
      handle = await tFs.promises.open(part, 'w')
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk)
        hash.update(buf)
        size += buf.length
        await handle.write(buf)
      }
      await handle.close()
      handle = null
      if (size !== release.size || hash.digest('hex') !== release.sha512) throw new Error('The download does not match the installer in the CRM. It is tried again later.')
      tFs.renameSync(part, file)
      clearUpdates(file)
      Object.assign(updater, { state: 'ready', file })
      sendState()
      askToRestart()
    } catch (e) {
      if (handle) await handle.close().catch(() => {})
      try { tFs.rmSync(part, { force: true }) } catch (err) {}
      Object.assign(updater, { state: 'failed', error: e.message, failedAt: Date.now() })
      sendState()
    }
  }

  function askToRestart () {
    if (updater.state !== 'ready' || Date.now() - updater.asked < ASK_UPDATE_MS) return
    updater.asked = Date.now()
    tDialog.showMessageBox({
      type: 'info',
      title: 'Synapse Labs Browser',
      message: 'A new version of Synapse Labs Browser (' + updater.version + ') is ready.',
      detail: 'Restart now to update: the browser closes and opens again by itself in about a minute.\n\nIf you choose Later, the update is installed when you close the browser.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    }).then(({ response }) => { if (response === 0) installUpdate(false) }).catch(() => {})
  }

  // Runs the Setup.exe (it replaces this version and, unless silent, opens the new one) and closes.
  function installUpdate (silent) {
    if (updater.state !== 'ready' || !tFs.existsSync(updater.file)) return false
    updater.state = 'installing'
    try {
      tSpawn(updater.file, silent ? ['--silent'] : [], { detached: true, stdio: 'ignore' }).unref()
    } catch (e) {
      Object.assign(updater, { state: 'failed', error: e.message, failedAt: Date.now() })
      return false
    }
    if (!silent) tApp.quit()
    return true
  }

  // --- Network window ---
  function publicState () {
    const config = readConfig()
    const managed = config.managed || {}
    return {
      mode: tunnel.mode,
      message: tunnel.message,
      enabled: Boolean(managed.enabled),
      using: tunnel.desired ? tunnel.desired.label : '',
      hostname: HOSTNAME.test(String(managed.hostname || '')) ? managed.hostname : defaultHostname(),
      pcName: tOs.hostname(),
      version: tApp.getVersion(),
      crm: { status: crm.status, message: crm.message, lastContact: crm.lastContact, url: config.crmUrl || '' },
      applyError: config.applyError || '',
      update: { state: updater.state, version: updater.version, error: updater.error }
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
      width: 480,
      height: 560,
      minWidth: 420,
      minHeight: 420,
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

  // What the Network window can do: everything else is set in the CRM.
  const handlers = {
    get: () => publicState(),
    retry: async () => {
      await sync()
      await checkIn()
      return publicState()
    },
    installUpdate: async () => {
      if (!installUpdate(false)) throw new Error('The update is not ready yet.')
      return publicState()
    }
  }

  tIpc.handle('synapse-network', async (e, action, payload) => {
    if (!tunnel.window || e.sender !== tunnel.window.webContents) return { ok: false, message: 'Not allowed.' }
    try {
      if (!Object.prototype.hasOwnProperty.call(handlers, action)) throw new Error('Unknown action.')
      return Object.assign({ ok: true }, await handlers[action](payload || {}))
    } catch (err) {
      return { ok: false, message: err.message }
    }
  })

  // A PC that is turned on starts blocked until the tunnel is up (decided before any page loads).
  try { if ((readConfig().managed || {}).enabled) tunnel.mode = 'connecting' } catch (e) {}

  // Not while Squirrel runs the app for a moment during install / update / uninstall, and not in a
  // second copy that only hands over to the first.
  const isMainCopy = () => (typeof isInstallerRunning === 'undefined' || !isInstallerRunning) && (typeof isFirstInstance === 'undefined' || isFirstInstance)

  tApp.on('ready', () => {
    tunnel.sessions.add(tSession.defaultSession)
    applyProxy()
    if (!isMainCopy()) return
    // The browser no longer has a sign-in: one saved by versions 1.37.0 - 1.37.2 is removed from disk.
    try {
      const saved = readConfig()
      if (saved.login || saved.lastEmail) updateConfig((c) => { delete c.login; delete c.lastEmail })
    } catch (e) {}
    // An update that was installed: its download is no longer needed.
    clearUpdates('')
    crm.started = true
    sync().catch(() => {})
    tunnel.timer = setInterval(() => checkTunnel().catch(() => {}), POLL_MS)
    scheduleCheckIn(2000)
  })

  tApp.on('before-quit', () => {
    tApp.isQuitting = true
    clearInterval(tunnel.timer)
    clearTimeout(crm.timer)
    stopDaemon()
    // Agent chose Later: the update is installed now, without opening the browser again.
    if (updater.state === 'ready') installUpdate(true)
  })

  global.synapseTunnel = { showWindow, state: publicState, sync }
}
