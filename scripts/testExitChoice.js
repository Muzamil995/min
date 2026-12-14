// Checks how the browser picks its American PC (Office control). Run: node scripts/testExitChoice.js
// The functions live between the exit-choice markers in main/synapseTunnel.js.
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const assert = require('assert')

const source = fs.readFileSync(path.join(__dirname, '../main/synapseTunnel.js'), 'utf8')
const block = source.split('// exit-choice:start')[1].split('// exit-choice:end')[0]
const consts = source.match(/const (ACTIVE_TAG|EXIT_TAG|BROWSER_TAG) = '[^']+'/g).join('\n')
const ctx = {}
vm.runInNewContext(consts + '\n' + block + '\nObject.assign(out, { desiredExit, adminChoice, publicIpv4, officeView, assignTags })', Object.assign(ctx, { out: ctx }))

const peer = (id, host, ip, opts = {}) => Object.assign({ ID: id, HostName: host, DNSName: host + '.tail1.ts.net.', TailscaleIPs: [ip, 'fd7a::' + id], Online: true, ExitNodeOption: true, Tags: null }, opts)
const status = (...peers) => ({ BackendState: 'Running', Peer: Object.fromEntries(peers.map((p) => [p.ID, p])) })
let passed = 0
function test (name, fn) {
  fn()
  passed++
  console.log('ok -', name)
}

const usA = peer('nA', 'us-exit-a', '100.64.0.1', { Tags: ['tag:synapse-exit'] })
const usB = peer('nB', 'us-exit-b', '100.64.0.2', { Tags: ['tag:synapse-exit', 'tag:synapse-exit-active'] })

test('follows the admin-marked American PC', () => {
  const want = ctx.desiredExit(status(usA, usB), { exitNode: 'us-exit-a' })
  assert.deepStrictEqual([want.arg, want.id, want.label, want.source], ['100.64.0.2', 'nB', 'us-exit-b', 'admin'])
})

test('falls back to the typed American PC when the admin chose none', () => {
  const want = ctx.desiredExit(status(usA), { exitNode: 'us-exit-a' })
  assert.deepStrictEqual([want.arg, want.id, want.source], ['us-exit-a', 'nA', 'manual'])
})

test('typed name matches by MagicDNS name and by IP too', () => {
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: 'us-exit-a.tail1.ts.net' }).id, 'nA')
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: '100.64.0.1' }).id, 'nA')
  assert.strictEqual(ctx.desiredExit(status(usA), { exitNode: 'not-there' }).id, '')
})

test('a PC set to its own American PC ignores the admin', () => {
  const want = ctx.desiredExit(status(usA, usB), { exitNode: 'us-exit-a', followAdmin: false })
  assert.strictEqual(want.id, 'nA')
})

test('nothing chosen and nothing typed: no American PC', () => {
  assert.strictEqual(ctx.desiredExit(status(usA), {}), null)
  assert.strictEqual(ctx.desiredExit(null, {}), null)
})

test('an active-tagged PC that is not an exit node is ignored', () => {
  const notExit = peer('nC', 'office-pc', '100.64.0.3', { ExitNodeOption: false, Tags: ['tag:synapse-exit-active'] })
  assert.strictEqual(ctx.desiredExit(status(notExit), {}), null)
})

test('two marked PCs (mid-switch): the online one wins', () => {
  const offline = peer('nD', 'aaa-exit', '100.64.0.4', { Online: false, Tags: ['tag:synapse-exit-active'] })
  assert.strictEqual(ctx.adminChoice(status(offline, usB)).ID, 'nB')
})

test('public IPv4 skips private, CGNAT and IPv6 endpoints', () => {
  assert.strictEqual(ctx.publicIpv4(['192.168.1.5:41641', '[2001:db8::1]:41641', '100.100.1.1:1', '172.20.0.1:5', '203.0.113.7:41641']), '203.0.113.7')
  assert.strictEqual(ctx.publicIpv4(['10.0.0.2:41641']), '')
  assert.strictEqual(ctx.publicIpv4(undefined), '')
})

const devices = [
  { nodeId: 'nA', hostname: 'us-exit-a', enabledRoutes: ['0.0.0.0/0', '::/0'], tags: [], connectedToControl: true, clientConnectivity: { endpoints: ['198.51.100.9:41641'] } },
  { nodeId: 'nB', hostname: 'us-exit-b', enabledRoutes: ['0.0.0.0/0', '::/0'], tags: ['tag:synapse-exit', 'tag:synapse-exit-active'], connectedToControl: false },
  { nodeId: 'nP', hostname: 'us-new', advertisedRoutes: ['0.0.0.0/0', '::/0'], enabledRoutes: [], tags: [] },
  { nodeId: 'b1', name: 'synapse-pc1.tail1.ts.net', tags: ['tag:synapse-browser'], connectedToControl: true },
  { nodeId: 'b2', hostname: 'synapse-pc2', tags: ['tag:synapse-browser'], connectedToControl: false, lastSeen: '2026-12-14T08:00:00Z' }
]

test('office list: exit nodes, waiting approval, browsers', () => {
  const v = ctx.officeView(devices)
  assert.deepStrictEqual(v.exits.map((e) => [e.name, e.active, e.online, e.publicIp]), [['us-exit-b', true, false, ''], ['us-exit-a', false, true, '198.51.100.9']])
  assert.deepStrictEqual(v.pending, ['us-new'])
  assert.deepStrictEqual(v.browsers.map((b) => [b.name, b.online]), [['synapse-pc1', true], ['synapse-pc2', false]])
})

test('assign: new PC gets both tags first, old PC keeps only the base tag', () => {
  const changes = ctx.assignTags(devices, 'nA')
  assert.deepStrictEqual(JSON.parse(JSON.stringify(changes)), [
    { nodeId: 'nA', tags: ['tag:synapse-exit', 'tag:synapse-exit-active'] },
    { nodeId: 'nB', tags: ['tag:synapse-exit'] }
  ])
})

test('assign refuses unknown or unapproved PCs', () => {
  assert.throws(() => ctx.assignTags(devices, 'zzz'), /no longer on Tailscale/)
  assert.throws(() => ctx.assignTags(devices, 'nP'), /not approved as an exit node/)
})

console.log(passed + ' passed')
