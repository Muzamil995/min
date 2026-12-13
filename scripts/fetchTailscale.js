// Puts Tailscale's Windows programs (tailscale.exe, tailscaled.exe) in tailscale/win32-<arch>/ for
// the Synapse Labs Browser network. Downloads the official, signed MSI from pkgs.tailscale.com,
// checks it against the published SHA-256, and takes the two programs out of it (nothing is
// installed). Run on Windows: node scripts/fetchTailscale.js [version] [x64|arm64]
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const os = require('os')
const { execFileSync } = require('child_process')

const VERSION = process.argv[2] || '1.106.5'
const ARCH = process.argv[3] || 'x64'
const MSI_ARCH = { x64: 'amd64', arm64: 'arm64' }[ARCH]
if (!MSI_ARCH) throw new Error('Arch must be x64 or arm64')

async function main () {
  if (process.platform !== 'win32') throw new Error('Run this on Windows (it uses msiexec).')
  const to = path.join(__dirname, '..', 'tailscale', 'win32-' + ARCH)
  const have = (f) => fs.existsSync(path.join(to, f))
  if (have('tailscale.exe') && have('tailscaled.exe') && have('VERSION') && fs.readFileSync(path.join(to, 'VERSION'), 'utf8').trim() === VERSION) {
    console.log('Tailscale', VERSION, 'is already in', to)
    return
  }
  const name = `tailscale-setup-${VERSION}-${MSI_ARCH}.msi`
  const base = `https://pkgs.tailscale.com/stable/${name}`
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-tailscale-'))
  const msi = path.join(work, name)
  console.log('Downloading', base)
  const res = await fetch(base)
  if (!res.ok) throw new Error('Download failed: ' + res.status)
  fs.writeFileSync(msi, Buffer.from(await res.arrayBuffer()))
  const expected = (await (await fetch(base + '.sha256')).text()).trim().split(/\s+/)[0]
  const actual = crypto.createHash('sha256').update(fs.readFileSync(msi)).digest('hex')
  if (expected !== actual) throw new Error('Checksum does not match: ' + actual)
  console.log('Checksum OK')
  const extract = path.join(work, 'x')
  execFileSync('msiexec.exe', ['/a', msi, '/qn', 'TARGETDIR=' + extract], { stdio: 'inherit' })
  const from = path.join(extract, 'PFiles64', 'Tailscale')
  fs.mkdirSync(to, { recursive: true })
  for (const file of ['tailscale.exe', 'tailscaled.exe']) fs.copyFileSync(path.join(from, file), path.join(to, file))
  fs.writeFileSync(path.join(to, 'VERSION'), VERSION + '\n')
  fs.rmSync(work, { recursive: true, force: true })
  console.log('Tailscale', VERSION, 'ready in', to)
}

main().catch((err) => { console.error(err.message); process.exit(1) })
