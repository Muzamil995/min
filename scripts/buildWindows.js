const fs = require('fs')
const archiver = require('archiver')
const builder = require('electron-builder')
const Arch = builder.Arch

const packageFile = require('./../package.json')
const version = packageFile.version

const createPackage = require('./createPackage.js')

async function afterPackageBuilt (packagePath) {
  /* create output directory if it doesn't exist */
  if (!fs.existsSync('dist/app')) {
    fs.mkdirSync('dist/app')
  }

  let archSuffix

  if (packagePath.includes('arm64')) {
    archSuffix = '-arm64'
  } else {
    archSuffix = ''
  }

  /* create zip files */
  var output = fs.createWriteStream('dist/app/' + 'Synapse-Labs-Browser-v' + version + '-windows' + archSuffix + '.zip')
  var archive = archiver('zip', {
    zlib: { level: 9 }
  })
  archive.directory(packagePath, 'Synapse-Labs-Browser-v' + version)
  archive.pipe(output)
  await archive.finalize()

  /* create installer */
  const installer = require('electron-installer-windows')

  const options = {
    src: packagePath,
    dest: 'dist/app/installer' + archSuffix,
    name: 'synapse_labs_browser',
    productName: packageFile.productName,
    exe: packageFile.productName + '.exe',
    authors: ['Synapse Labs'],
    owners: ['Synapse Labs'],
    description: packageFile.productName,
    icon: 'icons/icon256.ico',
    setupIcon: 'icons/icon256.ico',
    animation: 'icons/windows-installer.gif',
    noMsi: true
  }

  console.log('Creating package (this may take a while)')

  fs.copyFileSync('LICENSE.txt', packagePath + '/LICENSE')

  await installer(options)
    .then(function () {
      fs.renameSync('./dist/app/installer' + archSuffix + '/synapse_labs_browser-' + version + '-setup.exe', './dist/app/Synapse-Labs-Browser-' + version + archSuffix + '-Setup.exe')
    })
    .catch(err => {
      console.error(err, err.stack)
      process.exit(1)
    })
}

// creating multiple packages simultaneously causes errors in electron-rebuild, so do one arch at a time instead
// Synapse Labs Browser: x64 only by default (the network needs Tailscale's programs for each
// arch: node scripts/fetchTailscale.js <version> arm64, then build with --arm64).
let build = createPackage('win32', { arch: Arch.x64 }).then(afterPackageBuilt)
if (process.argv.includes('--arm64')) {
  build = build.then(function () {
    return createPackage('win32', { arch: Arch.arm64 })
  }).then(afterPackageBuilt)
}
