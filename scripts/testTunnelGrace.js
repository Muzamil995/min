// Checks that a connected browser rides out a short hiccup of Tailscale's status without blocking
// (blocking cuts open connections and stops a playing video), that it still blocks at once when the
// exit node is gone, and that no page can load while Tailscale is signed in again.
// main/synapseTunnel.js runs here with stand-ins for Electron and for the tailscale programs, and
// with its waiting times made short. Run: node scripts/testTunnelGrace.js
const fs = require('fs')
const os = require('os')
const path = require('path')
const assert = require('assert')

const root = path.join(__dirname, '..')
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-grace-test-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// What the stand-in `tailscale status --json` answers: ok / silent / offline / noexit.
let answer = 'ok'
const calls = [] // every tailscale call: { cmd, proxy } (the browser's proxy at that moment)
const session = { proxy: null, setProxy: async (cfg) => { session.proxy = cfg }, closeAllConnections: () => {} }
const isTunnel = () => /^socks5:\/\/127\.0\.0\.1:(?!9$)\d+$/.test((session.proxy && session.proxy.proxyRules) || '')
const isBlocked = () => (session.proxy && session.proxy.proxyRules) === 'socks5://127.0.0.1:9'

function status () {
  const exit = { ID: 'nUS', HostName: 'us-pc', TailscaleIPs: ['100.64.0.1'], Online: true, ExitNodeOption: true }
  const s = { BackendState: 'Running', Self: { HostName: 'synapse-test', TailscaleIPs: ['100.64.0.9'] }, Peer: { k: exit } }
  if (answer !== 'noexit') s.ExitNodeStatus = { ID: 'nUS', Online: answer !== 'offline' }
  return JSON.stringify(s)
}

const childProcess = {
  spawn: () => ({ exitCode: null, on: () => {}, kill: () => {}, unref: () => {} }),
  execFile: (file, args, opts, cb) => {
    const cmd = args.filter((a) => !a.startsWith('--socket=')).join(' ')
    calls.push({ cmd: cmd.split(' ')[0], proxy: session.proxy && session.proxy.proxyRules })
    setTimeout(() => {
      if (cmd.startsWith('status')) return answer === 'silent' ? cb(new Error('timed out'), '', '') : cb(null, status(), '')
      cb(null, '', '')
    }, 5)
  }
}
const handlers = {}
const electron = {
  app: { getPath: () => userData, getVersion: () => '0.0.0', isReady: () => true, isPackaged: false, on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn) }, quit: () => {} },
  BrowserWindow: class { constructor () { this.webContents = { send () {} } } loadFile () {} on () {} isDestroyed () { return false } show () {} focus () {} },
  ipcMain: { handle: () => {} },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('x' + s), decryptString: (b) => b.toString().slice(1) },
  session: { defaultSession: session },
  dialog: { showMessageBox: async () => ({ response: 1 }) }
}

let src = fs.readFileSync(path.join(root, 'main/synapseTunnel.js'), 'utf8')
const shorten = (name, from, to) => {
  const line = 'const ' + name + ' = ' + from
  assert.ok(src.includes(line), name + ' not found')
  src = src.replace(line, 'const ' + name + ' = ' + to)
}
shorten('POLL_MS', '5000', '100')
shorten('GRACE_MS', '15000', '1200')
shorten('HEAL_MS', '20000', '300')
shorten('CHECKIN_MS', '15000', '3600000')
const GRACE = 1200

fs.mkdirSync(path.join(userData, 'synapse-network'), { recursive: true })
fs.writeFileSync(path.join(userData, 'synapse-network', 'config.json'), JSON.stringify({
  managed: { enabled: true, exitNode: { id: 'nUS', name: 'us-pc' }, hostname: '', relogin: 0 },
  authKeyEnc: Buffer.from('xtskey-auth-test').toString('base64'),
  deviceId: 'a'.repeat(24),
  secretPlain: 'b'.repeat(24)
}))
process.env.SYNAPSE_CRM_URL = 'http://127.0.0.1:9'
global.isInstallerRunning = false
global.isFirstInstance = true
const req = (name) => (name === 'electron' ? electron : name === 'child_process' ? childProcess : require(name))
new Function('require', '__dirname', src)(req, root) // eslint-disable-line no-new-func
for (const fn of handlers.ready || []) fn()

async function until (what, fn, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await sleep(20)
  }
  assert.fail('timed out: ' + what + ' (mode ' + global.synapseTunnel.state().mode + ')')
}
const ups = () => calls.filter((c) => c.cmd === 'up')
let passed = 0
async function test (name, fn) {
  await fn()
  passed++
  console.log('ok -', name)
}

async function main () {
  await test('starts blocked, then connected through the tunnel', async () => {
    await until('connected', isTunnel, 3000)
    assert.strictEqual(ups().length, 0, 'already signed in: no new sign-in')
  })

  await test('Tailscale silent for a moment: stays connected, no new sign-in', async () => {
    answer = 'silent'
    await sleep(GRACE * 0.5)
    assert.ok(isTunnel(), 'still on the tunnel')
    assert.strictEqual(ups().length, 0)
    answer = 'ok'
    await sleep(300)
    assert.ok(isTunnel())
  })

  await test('Tailscale silent for long: blocked, and signed in again only while blocked', async () => {
    answer = 'silent'
    await until('blocked', isBlocked, GRACE * 4)
    await until('a new sign-in', () => ups().length > 0, GRACE * 4)
    for (const up of ups()) assert.strictEqual(up.proxy, 'socks5://127.0.0.1:9', 'no page may load during the sign-in')
    answer = 'ok'
    await until('connected again', isTunnel, 3000)
  })

  await test('American PC offline for a moment: stays connected', async () => {
    answer = 'offline'
    await sleep(GRACE * 0.5)
    assert.ok(isTunnel())
    answer = 'ok'
    await sleep(300)
    assert.ok(isTunnel())
  })

  await test('American PC offline for long: blocked, back online: connected', async () => {
    answer = 'offline'
    await until('blocked', isBlocked, GRACE * 4)
    answer = 'ok'
    await until('connected again', isTunnel, 3000)
  })

  await test('exit node gone from Tailscale: blocked at once, no waiting', async () => {
    answer = 'noexit'
    await until('blocked', isBlocked, GRACE * 0.6)
  })
}

main().then(() => {
  console.log(passed + ' passed')
  process.exit(0)
}).catch((err) => {
  console.error('FAILED -', err.message)
  process.exit(1)
})
