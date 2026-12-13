var regedit = require('regedit')

var installPath = process.execPath

var keysToCreate = [
  'HKCU\\Software\\Classes\\SynapseLabsBrowser',
  'HKCU\\Software\\Classes\\SynapseLabsBrowser\\Application',
  'HKCU\\Software\\Classes\\SynapseLabsBrowser\\DefaulIcon',
  'HKCU\\Software\\Classes\\SynapseLabsBrowser\\shell\\open\\command',
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities\\FileAssociations',
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities\\StartMenu',
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities\\URLAssociations',
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\DefaultIcon',
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\InstallInfo',
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\shell\\open\\command'
]

var registryConfig = {
  'HKCU\\Software\\RegisteredApplications': {
    SynapseLabsBrowser: {
      value: 'Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Classes\\SynapseLabsBrowser': {
    default: {
      value: 'Synapse Labs Browser Document',
      type: 'REG_DEFAULT'
    }
  },
  'HKCU\\Software\\Classes\\SynapseLabsBrowser\\Application': {
    ApplicationIcon: {
      value: installPath + ',0',
      type: 'REG_SZ'
    },
    ApplicationName: {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    },
    AppUserModelId: {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Classes\\SynapseLabsBrowser\\DefaulIcon': {
    ApplicationIcon: {
      value: installPath + ',0',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Classes\\SynapseLabsBrowser\\shell\\open\\command': {
    default: {
      value: '"' + installPath + '" "%1"',
      type: 'REG_DEFAULT'
    }
  },
  'HKCU\\Software\\Classes\\.htm\\OpenWithProgIds': {
    SynapseLabsBrowser: {
      value: 'Empty',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Classes\\.html\\OpenWithProgIds': {
    SynapseLabsBrowser: {
      value: 'Empty',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities\\FileAssociations': {
    '.htm': {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    },
    '.html': {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities\\StartMenu': {
    StartMenuInternet: {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\Capabilities\\URLAssociations': {
    http: {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    },
    https: {
      value: 'Synapse Labs Browser',
      type: 'REG_SZ'
    }
  },
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\DefaultIcon': {
    default: {
      value: installPath + ',0',
      type: 'REG_DEFAULT'
    }
  },
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\InstallInfo': {
    IconsVisible: {
      value: 1,
      type: 'REG_DWORD'
    }
  },
  'HKCU\\Software\\Clients\\StartMenuInternet\\SynapseLabsBrowser\\shell\\open\\command': {
    default: {
      value: installPath,
      type: 'REG_DEFAULT'
    }
  }
}

var registryInstaller = {
  install: function () {
    return new Promise(function (resolve, reject) {
      regedit.createKey(keysToCreate, function (err) {
        regedit.putValue(registryConfig, function (err) {
          if (err) {
            reject()
          } else {
            resolve()
          }
        })
      })
    })
  },
  uninstall: function () {
    return new Promise(function (resolve, reject) {
      regedit.deleteKey(keysToCreate, function (err) {
        if (err) {
          reject()
        } else {
          resolve()
        }
      })
    })
  }
}
