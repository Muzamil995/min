// Sign in window: only these calls reach the browser (sandboxed page, no Node).
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('login', {
  call: (action, payload) => ipcRenderer.invoke('synapse-login', action, payload),
  onState: (fn) => ipcRenderer.on('synapse-login:state', (e, state) => fn(state))
})
