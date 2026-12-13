// Network window: only these calls reach the browser (sandboxed page, no Node).
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('network', {
  call: (action, payload) => ipcRenderer.invoke('synapse-network', action, payload),
  onState: (fn) => ipcRenderer.on('synapse-network:state', (e, state) => fn(state))
})
