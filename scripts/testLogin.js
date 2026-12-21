// Runs the real browser against a stand-in CRM on this PC and checks the sign-in and the network:
//   - nobody signed in: only the Sign in window opens, no browser window
//   - a wrong code keeps it locked; the right code opens the browser; the sign-in lasts 7 days
//   - signed out from the CRM: the browser hides itself and asks to sign in again
//   - closing and opening the browser keeps the sign-in; a sign-in that ran out asks again
//   - network turned on in the CRM: Tailscale starts inside the browser and, while it has no tunnel,
//     no website loads (never this PC's own internet); turned off: normal internet again
//
// Run: node scripts/testLogin.js            (add --keep to leave the test profile folder)
// Needs the CRM backend code beside this folder (../SynapselabsCRMBackend): the stand-in CRM uses its
// real check-in and sign-in rules (lib/modules/synapseBrowser/core.js) on a store in memory. Only the
// email + code check is a stand-in (the code is always 123456). No real CRM, database or Tailscale
// account is used. The Tailscale step sends a made-up key to Tailscale, which refuses it.
/* global WebSocket */
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const assert = require('assert')
const { spawn, execFileSync } = require('child_process')
const { pathToFileURL } = require('url')

const root = path.resolve(__dirname, '..')
const corePath = path.resolve(root, '../SynapselabsCRMBackend/lib/modules/synapseBrowser/core.js')
const electronExe = require(path.join(root, 'node_modules/electron'))
const keep = process.argv.includes('--keep')
const DAY = 24 * 60 * 60 * 1000
const CODE = '123456'
const USER = { _id: 'u1', name: 'Sara Agent', email: 'sara@synapselabs.us', isActive: true }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let passed = 0
function ok (name) {
  passed++
  console.log('ok -', name)
}

function freePort () {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function waitFor (what, fn, timeout = 30000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) {
      last = e.message
    }
    await sleep(300)
  }
  throw new Error('Timed out waiting for: ' + what + (last ? ' (last: ' + JSON.stringify(last) + ')' : ''))
}

// --- the stand-in CRM ---
function memoryStore () {
  const s = { settings: { enabled: false, exitNode: null, authKey: '', keyId: '', exitNodes: [], updatedByName: '' }, devices: new Map(), logins: new Map(), users: new Map([[USER._id, USER]]) }
  const copy = (v) => structuredClone(v)
  return {
    s,
    getSettings: async () => copy(s.settings),
    saveSettings: async (patch) => { Object.assign(s.settings, copy(patch)) },
    getDevice: async (id) => (s.devices.has(id) ? copy(s.devices.get(id)) : null),
    listDevices: async () => [...s.devices.values()].map(copy),
    countDevices: async () => s.devices.size,
    createDevice: async (doc) => { s.devices.set(doc.deviceId, Object.assign(copy(doc), { createdAt: new Date() })) },
    updateDevice: async (id, set) => { if (s.devices.has(id)) Object.assign(s.devices.get(id), copy(set)) },
    updateDevices: async (ids, set) => { for (const id of ids) if (s.devices.has(id)) Object.assign(s.devices.get(id), copy(set)) },
    deleteDevices: async (ids) => { for (const id of ids) s.devices.delete(id) },
    resetOverrides: async () => {},
    latestRelease: async () => null,
    createLogin: async (doc) => { s.logins.set(doc.tokenHash, copy(doc)) },
    getLogin: async (hash) => (s.logins.has(hash) ? copy(s.logins.get(hash)) : null),
    listLogins: async () => [...s.logins.values()].map(copy),
    deleteLogin: async (hash) => { s.logins.delete(hash) },
    deleteLoginsOfDevices: async (ids) => { for (const [k, l] of s.logins) if (ids.includes(l.deviceId)) s.logins.delete(k) },
    userOf: async (id) => (s.users.has(id) ? copy(s.users.get(id)) : null)
  }
}

async function startCrm () {
  if (!fs.existsSync(corePath)) throw new Error('The CRM backend code was not found at ' + corePath)
  const core = await import(pathToFileURL(corePath).href)
  const store = memoryStore()
  const sb = core.createSynapseBrowser(store)
  const seen = { otpRequests: [], logins: 0, wrongCodes: 0, checkIns: 0 }
  const fail = (message, status, code) => Object.assign(new Error(message), { status, code })
  const emailOf = (raw) => {
    const email = String(raw || '').trim().toLowerCase()
    return email.includes('@') ? email : email + '@synapselabs.us'
  }
  const routes = {
    '/api/auth/check-email': async (body) => {
      if (emailOf(body.email) !== USER.email) throw fail('No account was found with this email.', 404)
      return { email: USER.email, authenticator: false }
    },
    '/api/auth/request-otp': async (body) => {
      seen.otpRequests.push(emailOf(body.email))
      return { message: 'OTP sent to email', retryAfter: 30 }
    },
    '/api/synapse-browser/agent/register': (body) => sb.register(body, '127.0.0.1'),
    '/api/synapse-browser/agent/checkin': async (body, auth) => {
      seen.checkIns++
      return Object.assign(await sb.checkIn(auth, body, '127.0.0.1'), { pollSeconds: 5 })
    },
    '/api/synapse-browser/agent/login': async (body, auth) => {
      await sb.authDevice(auth)
      if (emailOf(body.email) !== USER.email || String(body.otp) !== CODE) {
        seen.wrongCodes++
        throw fail('Invalid verification code. 2 attempts remaining.', 401)
      }
      seen.logins++
      const out = await sb.signIn(auth, USER)
      return { token: out.token, expiresAt: out.expiresAt, user: out.user }
    },
    '/api/synapse-browser/agent/logout': async (body, auth) => {
      await sb.signOut(auth, body.session)
      return {}
    }
  }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(data))
      }
      const route = routes[req.url.split('?')[0]]
      if (req.method !== 'POST' || !route) return send(404, { message: 'Not found' })
      try {
        let body = {}
        try { body = JSON.parse(raw || '{}') } catch (e) {}
        send(200, Object.assign({ success: true }, await route(body, req.headers.authorization)))
      } catch (e) {
        send(e.status || 500, Object.assign({ success: false, message: e.message }, e.code ? { code: e.code } : {}))
      }
    })
  })
  const port = await freePort()
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + port, sb, store, seen, close: () => new Promise((resolve) => server.close(resolve)) }
}

// --- the browser, driven through Chromium's debugging port ---
function cdp (wsUrl, method, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { ws.close(); reject(new Error(method + ' timed out')) }, 20000)
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params: params || {} }))
    ws.onerror = () => { clearTimeout(timer); reject(new Error('Could not reach the browser')) }
    ws.onmessage = (m) => {
      const data = JSON.parse(m.data)
      if (data.id !== 1) return
      clearTimeout(timer)
      ws.close()
      if (data.error) reject(new Error(data.error.message))
      else resolve(data.result)
    }
  })
}

function launch (crmUrl, profile, debugPort) {
  const env = Object.assign({}, process.env, { SYNAPSE_CRM_URL: crmUrl })
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electronExe, ['.', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profile], { cwd: root, env, stdio: 'ignore' })
  const base = 'http://127.0.0.1:' + debugPort
  const app = {
    child,
    targets: async () => (await fetch(base + '/json/list')).json(),
    loginPage: async () => (await app.targets()).find((t) => /pages\/login\/index\.html$/.test(t.url)),
    browserPage: async () => (await app.targets()).find((t) => t.url.startsWith('synapse://app/index.html')),
    run: async (target, expression) => {
      const r = await cdp(target.webSocketDebuggerUrl, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text)
      return r.result.value
    },
    // Closes the browser the way the person does, so it saves and stops Tailscale.
    quit: async () => {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      try {
        const version = await (await fetch(base + '/json/version')).json()
        await cdp(version.webSocketDebuggerUrl, 'Browser.close')
      } catch (e) {}
      const done = await Promise.race([exited.then(() => true), sleep(15000).then(() => false)])
      if (!done) {
        try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch (e) { child.kill() }
        await Promise.race([exited, sleep(5000)])
      }
    }
  }
  return app
}

const visible = (app, target) => app.run(target, 'document.visibilityState')
const loads = (app, target) => app.run(target, "fetch('https://example.com/', { cache: 'no-store' }).then(() => 'loaded', () => 'refused')")

async function signIn (app, code) {
  const page = await waitFor('the Sign in window', app.loginPage)
  await waitFor('the Sign in page to be ready', () => app.run(page, "Boolean(window.login && document.getElementById('continue'))"))
  if (await app.run(page, "!document.getElementById('email-form').hidden")) {
    await app.run(page, "document.getElementById('email').value = 'sara'; document.getElementById('continue').click()")
  }
  await waitFor('the code step', () => app.run(page, "!document.getElementById('code-form').hidden && !document.getElementById('code-box').hidden && !document.getElementById('sign-in').disabled"))
  await app.run(page, "document.getElementById('code').value = '" + code + "'; document.getElementById('sign-in').click()")
  return page
}

async function main () {
  const crm = await startCrm()
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-browser-test-'))
  const configFile = path.join(profile, 'synapse-network', 'config.json')
  const readConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'))
  const device = () => [...crm.store.s.devices.values()][0]
  let app = null
  try {
    // 1. Nobody signed in.
    app = launch(crm.url, profile, await freePort())
    let page = await waitFor('the Sign in window', app.loginPage)
    await sleep(3000)
    assert.strictEqual(await app.browserPage(), undefined, 'a browser window opened before signing in')
    ok('nobody signed in: only the Sign in window opens, no browser window')

    // 2. A wrong code.
    page = await signIn(app, '000000')
    const wrong = await waitFor('the wrong-code message', () => app.run(page, "document.getElementById('error').hidden ? '' : document.getElementById('error').textContent"))
    assert.match(wrong, /Invalid verification code/)
    assert.deepStrictEqual(crm.seen.otpRequests, [USER.email])
    assert.strictEqual(await app.browserPage(), undefined)
    assert.strictEqual(crm.store.s.logins.size, 0)
    ok('the email code is asked from the CRM; a wrong code shows the CRM\'s message and stays locked')

    // 3. The right code.
    await signIn(app, CODE)
    let browser = await waitFor('the browser window', app.browserPage)
    await waitFor('the Sign in window to close', async () => !(await app.loginPage()))
    const saved = readConfig().login
    assert.ok(saved.tokenEnc && !saved.tokenPlain, 'the sign-in is not kept encrypted')
    assert.ok(Math.abs(saved.expiresAt - Date.now() - 7 * DAY) < 60000, 'the sign-in is not for 7 days')
    assert.strictEqual(saved.email, USER.email)
    assert.ok(!fs.readFileSync(configFile, 'utf8').includes([...crm.store.s.logins.keys()][0]))
    ok('the right code opens the browser; the sign-in is kept encrypted, for 7 days')

    // 4. The CRM sees who is signed in.
    await waitFor('a check-in with the sign-in', async () => ((await crm.sb.state()).devices[0] || {}).user)
    const listed = (await crm.sb.state()).devices[0]
    assert.strictEqual(listed.user.email, USER.email)
    assert.strictEqual(listed.pcName, os.hostname())
    ok('the CRM lists this PC with the person signed in (' + listed.pcName + ', ' + listed.user.name + ')')

    // 5. Signed out from the CRM.
    assert.strictEqual(await visible(app, browser), 'visible')
    await crm.sb.act('signOut', { ids: [device().deviceId] }, { name: 'Manager' })
    page = await waitFor('the Sign in window to come back', app.loginPage, 40000)
    await waitFor('the browser window to be hidden', async () => (await visible(app, browser)) === 'hidden')
    const notice = await waitFor('the notice', () => app.run(page, "document.getElementById('notice').textContent"))
    assert.match(notice, /sign-in has ended/i)
    assert.strictEqual(readConfig().login, undefined)
    ok('signed out from the CRM: the browser window is hidden and the Sign in window comes back')

    // 6. Signing in again shows the same window.
    await signIn(app, CODE)
    await waitFor('the browser window to be shown again', async () => (await visible(app, browser)) === 'visible')
    assert.strictEqual((await app.browserPage()).id, browser.id)
    ok('signing in again shows the same browser window, as it was')

    // 7. Closing and opening keeps the sign-in.
    await app.quit()
    app = launch(crm.url, profile, await freePort())
    browser = await waitFor('the browser window after a restart', app.browserPage)
    await sleep(2000)
    assert.strictEqual(await app.loginPage(), undefined, 'asked to sign in again after a restart')
    ok('closing and opening the browser keeps the sign-in (no Sign in window)')

    // 8. Network: off = normal internet; on with no tunnel = no website loads.
    assert.strictEqual(await loads(app, browser), 'loaded', 'no internet on this PC? example.com did not load')
    const id = device().deviceId
    await crm.sb.act('approve', { ids: [id] }, { name: 'Manager' })
    await crm.sb.act('saveAuthKey', { authKey: 'tskey-auth-kTESTnotrealCNTRL-thiskeydoesnotexist0000' }, { name: 'Manager' })
    await crm.sb.act('configureAll', { enabled: true, exitNode: { id: 'nTEST1CNTRL', name: 'us-test-pc' } }, { name: 'Manager' })
    const blocked = await waitFor('Tailscale to start and report it cannot connect', () => {
      const r = device().report || {}
      return r.mode === 'blocked' && r.applyError ? r : null
    }, 150000)
    assert.ok(['NeedsLogin', 'NoState', 'Stopped'].includes(blocked.backendState), 'Tailscale did not answer inside the browser: ' + blocked.backendState)
    assert.strictEqual(await loads(app, browser), 'refused', 'a website loaded over this PC\'s own internet while the network was on without a tunnel')
    ok('network on: Tailscale runs inside the browser (' + blocked.backendState + '), the made-up key is refused ("' + blocked.applyError + '") and no website loads')

    await crm.sb.act('configureAll', { enabled: false, exitNode: null }, { name: 'Manager' })
    await waitFor('the network to be turned off', () => (device().report || {}).mode === 'direct', 60000)
    await waitFor('websites to load again', async () => (await loads(app, browser)) === 'loaded', 30000)
    ok('network off in the CRM: normal internet again')

    // 9. A sign-in that ran out while the browser was closed.
    await app.quit()
    const config = readConfig()
    config.login.expiresAt = Date.now() - 1000
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2))
    app = launch(crm.url, profile, await freePort())
    await waitFor('the Sign in window', app.loginPage)
    await sleep(3000)
    assert.strictEqual(await app.browserPage(), undefined)
    ok('a sign-in that ran out: the browser asks to sign in again')

    console.log('\n' + passed + ' passed')
  } finally {
    if (app) await app.quit()
    await crm.close()
    if (keep) console.log('Test profile kept at ' + profile)
    else {
      await sleep(1000)
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) } catch (e) {}
    }
  }
}

main().then(() => process.exit(0), (e) => {
  console.error('\nFAILED: ' + e.message)
  process.exit(1)
})
