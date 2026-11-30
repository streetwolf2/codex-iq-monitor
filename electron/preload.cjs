const { contextBridge, ipcRenderer } = require('electron');
const methods = ['state', 'saveConfig', 'setEnabled', 'runNow', 'history', 'getRun', 'chooseSource', 'openData', 'refreshBalances', 'testNotification', 'checkPool', 'launchCockpit', 'resumePool', 'chooseCockpit', 'includeAccount',
  'autoLoginState', 'autoLoginBatch', 'autoLoginSavedList', 'autoLoginReauth', 'autoLoginStartSaved', 'autoLoginProvideCode', 'autoLoginCancel', 'autoLoginRemove', 'autoLoginSetEnabled', 'autoLoginSettings', 'autoLoginSaveSettings'];
contextBridge.exposeInMainWorld('iq', Object.fromEntries([
  ...methods.map(name => [name, (...args) => ipcRenderer.invoke(`iq:${name}`, ...args)]),
  ['subscribe', handler => { const listener = (_event, state) => handler(state); ipcRenderer.on('iq:state', listener); return () => ipcRenderer.removeListener('iq:state', listener); }],
  ['subscribeAutoLogin', handler => { const listener = (_event, state) => handler(state); ipcRenderer.on('iq:auto-login', listener); return () => ipcRenderer.removeListener('iq:auto-login', listener); }],
  ['subscribeAutoLoginOpen', handler => { const listener = () => handler(); ipcRenderer.on('iq:auto-login-open', listener); return () => ipcRenderer.removeListener('iq:auto-login-open', listener); }],
]));
