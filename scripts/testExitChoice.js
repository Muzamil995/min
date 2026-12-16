// Checks how the browser finds the American PC the CRM chose, what it reports to the CRM, and how it
// compares versions for updates. Run: node scripts/testExitChoice.js
// The functions live between the exit-choice markers in main/synapseTunnel.js.
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const assert = require('assert')

const source = fs.readFileSync(path.join(__dirname, '../main/synapseTunnel.js'), 'utf8')
const block = source.split('// exit-choice:start')[1].split('// exit-choice:end')[0]
const ctx = {}
vm.runInNewContext(block + '\nObject.assign(out, { desiredExit, exitNodesSeen, compareVersions })', Object.assign(ctx, { out: ctx }))

const peer = (id, host, ip, opts = {}) => Object.assign({ ID: id, HostName: host, DNSName: host + '.tail1.ts.net.', TailscaleIPs: [ip, 'fd7a::' + id], Online: true, ExitNodeOption: true }, opts)
const status = (...peers) => ({ BackendState: 'Running', Peer: Object.fromEntries(peers.map((p) => ['key-' + p.ID, p])) })
// Values made inside the vm have their own Object / Array: compare them as plain data.
const plain = (v) => JSON.parse(JSON.stringify(v))
let passed = 0
function test (name, fn) {
  fn()
  passed++
  console.log('ok -', name)
}

const usA = peer('nA', 'us-exit-a', '100.64.0.1')
const usB = peer('nB', 'us-exit-b', '100.64.0.2')

test('finds the chosen exit node by its node id, at its current address', () => {
  const want = ctx.desiredExit(status(usA, usB), { exitNode: { id: 'nB', name: 'old-name' } })
  assert.deepStrictEqual([want.arg, want.id, want.label], ['100.64.0.2', 'nB', 'us-exit-b'])
})

test('the exit PC got a new address: still found by id', () => {
  const moved = peer('nB', 'us-exit-b', '100.99.9.9')
  assert.strictEqual(ctx.desiredExit(status(usA, moved), { exitNode: { id: 'nB', name: 'us-exit-b' } }).arg, '100.99.9.9')
})

test('set up again (new node id), same name: found by name', () => {
  const again = peer('nNEW', 'us-exit-b', '100.64.0.9')
  const want = ctx.desiredExit(status(usA, again), { exitNode: { id: 'nB', name: 'us-exit-b' } })
  assert.deepStrictEqual([want.arg, want.id], ['100.64.0.9', 'nNEW'])
})

test('a name alone matches the MagicDNS name and the IP too', () => {
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: { id: '', name: 'us-exit-a.tail1.ts.net' } }).id, 'nA')
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: { id: '', name: '100.64.0.1' } }).id, 'nA')
})

test('not on Tailscale (yet): the name is passed on, an id alone gives nothing to set', () => {
  assert.deepStrictEqual(plain(ctx.desiredExit(status(usA), { exitNode: { id: '', name: 'not-there' } })), { arg: 'not-there', id: '', label: 'not-there' })
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: { id: 'nZ', name: '' } }).arg, '')
})

test('nothing chosen: no American PC', () => {
  assert.strictEqual(ctx.desiredExit(status(usA), {}), null)
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: null }), null)
  assert.strictEqual(ctx.desiredExit(null, undefined), null)
})

test('reports only the exit nodes, with their state', () => {
  const pc = peer('nC', 'synapse-pc1', '100.64.0.3', { ExitNodeOption: false })
  const off = peer('nD', 'aaa-exit', '100.64.0.4', { Online: false })
  assert.deepStrictEqual(plain(ctx.exitNodesSeen(status(usB, pc, off, usA)).map((n) => [n.name, n.id, n.ip, n.online])), [
    ['aaa-exit', 'nD', '100.64.0.4', false], ['us-exit-a', 'nA', '100.64.0.1', true], ['us-exit-b', 'nB', '100.64.0.2', true]
  ])
  assert.deepStrictEqual(plain(ctx.exitNodesSeen(null)), [])
})

test('versions: an update only when the CRM has a newer one', () => {
  assert.strictEqual(ctx.compareVersions('1.36.0', '1.35.8'), 1)
  assert.strictEqual(ctx.compareVersions('1.35.10', '1.35.9'), 1)
  assert.strictEqual(ctx.compareVersions('1.35.8', '1.35.8'), 0)
  assert.strictEqual(ctx.compareVersions('1.35.8', '1.36.0'), -1)
  assert.strictEqual(ctx.compareVersions('1.36.0-beta', '1.36.0'), -1)
})

console.log(passed + ' passed')
