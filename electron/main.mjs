import { app, BrowserWindow, ipcMain, dialog, Menu, Tray, nativeImage, shell, safeStorage, net } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MonitorStore } from '../backend/store.mjs';
import { Monitor } from '../backend/monitor.mjs';
import { NotificationSecrets } from '../backend/notification-secrets.mjs';
import { LoginSecrets } from '../backend/login-secrets.mjs';
import { AutoLoginManager } from './auto-login-manager.mjs';
import { LoginBrowser } from './login-browser.mjs';
import { CockpitOAuth } from '../backend/cockpit-oauth.mjs';
import { monitorProfilePath, migrateMonitorProfile, legacyMonitorProfiles } from '../backend/profile.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let monitor, window, tray, loginSecrets, loginManager; let quitting = false;
const devUrl = process.env.IQ_DEV_URL;
const userProfile=process.env.USERPROFILE || app.getPath('home');
const profile=monitorProfilePath(userProfile);
await migrateMonitorProfile(profile,legacyMonitorProfiles(userProfile,app.getPath('appData')));
app.setPath('userData',profile);
const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect x="1" y="1" width="30" height="30" rx="8" fill="#267254"/><path d="M9 12l6-5 8 7-8 4v8l-6-4z" fill="white"/></svg>';

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { window?.show(); window?.focus(); });
  app.whenReady().then(async () => {
    try {
      const store = new MonitorStore(process.env.IQ_DATA_DIR || app.getPath('userData'));
      monitor = new Monitor(store, { notificationSecrets: new NotificationSecrets(store.db, safeStorage) });
      loginSecrets = new LoginSecrets(store.db, safeStorage);
      window = new BrowserWindow({ width: 1180, height: 820, minWidth: 760, minHeight: 560, title: 'Codex 智测', backgroundColor: '#f5f6f5',
        webPreferences: { preload: path.join(root, 'electron/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
      Menu.setApplicationMenu(null);
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event, url) => { if (!url.startsWith('file:') && !(devUrl && url.startsWith(devUrl))) event.preventDefault(); });
      const trayIcon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(iconSvg).toString('base64')}`);
      tray = new Tray(trayIcon.isEmpty() ? nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4, 100), { width: 16, height: 16 }) : trayIcon);
      tray.setToolTip('Codex 智测');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开智测', click: () => window.show() },
        { label: '停止自动检测', click: () => void monitor.setEnabled(false).catch(e => dialog.showErrorBox('停止失败', e.message)) },
        { type: 'separator' }, { label: '退出', click: () => app.quit() },
      ]));
      tray.on('double-click', () => window.show());
      window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });

      let reconnect = null;
      const reconnectCockpit = () => {
        if (!reconnect) reconnect = monitor.launchCockpit().finally(() => { reconnect = null; });
        return reconnect;
      };
      if (!store.getMeta('oauth-stable-id')) store.setMeta('oauth-stable-id', randomUUID());
      loginManager = new AutoLoginManager({
        store: loginSecrets, monitor,
        settings: store.getMeta('auto-login-settings') || {},
        saveSettings: settings => store.setMeta('auto-login-settings', settings),
        onState: state => { if (window && !window.isDestroyed()) window.webContents.send('iq:auto-login', state); },
        onPending: request => {
          try { tray?.displayBalloon({ iconType: 'info', title: '需要邮箱验证码', content: `${request.email}：${request.reason}` }); } catch { /* tray may not support balloons */ }
          if (window && !window.isDestroyed()) { window.webContents.send('iq:auto-login-open'); window.show(); window.focus(); }
        },
        cockpitPort: () => monitor.config.purification.debugPort,
        netFetch: (url, options) => net.fetch(url, options),
        stableId: store.getMeta('oauth-stable-id'),
        reconnectCockpit,
        createCockpit: port => new CockpitOAuth(port),
        createBrowser: () => new LoginBrowser(),
      });

      // Explicit allowlist: renderer gets summaries and detection data, never credentials or filesystem access.
      const commands = {
        state: () => monitor.getState(),
        saveConfig: config => monitor.saveConfig(config),
        setEnabled: enabled => monitor.setEnabled(enabled),
        runNow: ids => monitor.runNow(ids),
        history: (id, offset) => monitor.history(id, offset),
        getRun: id => monitor.getRun(id),
        refreshBalances: () => monitor.refreshBalances(),
        testNotification: () => monitor.testNotification(),
        checkPool:()=>monitor.checkPool(),launchCockpit:()=>monitor.launchCockpit(),resumePool:id=>monitor.resumePool(id),
        includeAccount: id => monitor.includeAccount(id),
        chooseCockpit:async()=>{const result=await dialog.showOpenDialog(window,{title:'选择 Cockpit Tools 程序',properties:['openFile'],filters:[{name:'Cockpit Tools',extensions:['exe']}]});return result.canceled?null:result.filePaths[0];},
        chooseSource: async () => {
          const result = await dialog.showOpenDialog(window, { title: '选择 Cockpit 数据目录', properties: ['openDirectory'] });
          return result.canceled ? null : result.filePaths[0];
        },
        openData: () => shell.openPath(app.getPath('userData')),
        autoLoginState: () => loginManager.state(),
        autoLoginBatch: (text, save) => {
          if (typeof text !== 'string' || text.length > 20000) throw new Error('密钥账号串格式无效');
          return loginManager.startBatch(text, save !== false);
        },
        autoLoginSavedList: () => loginSecrets.list(),
        autoLoginReauth: email => loginManager.reauth(email),
        autoLoginStartSaved: email => loginManager.startSaved(email),
        autoLoginProvideCode: payload => loginManager.provideEmailCode(payload || {}),
        autoLoginCancel: () => { loginManager.cancelAll(); return loginManager.state(); },
        autoLoginRemove: email => {
          if (loginManager.hasActive(email)) throw new Error('该账号正在登录，请先取消');
          loginSecrets.remove(email);
          return loginSecrets.list();
        },
        autoLoginSetEnabled: (email, enabled) => {
          loginSecrets.setEnabled(email, enabled !== false);
          return loginSecrets.list();
        },
        autoLoginSettings: () => loginManager.settings,
        autoLoginSaveSettings: settings => loginManager.setSettings(settings),
      };
      const trustedSender = event => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
      for (const [name, handler] of Object.entries(commands)) ipcMain.handle(`iq:${name}`, (event, ...args) => {
        if (!trustedSender(event)) throw new Error('调用来源无效');
        return handler(...args);
      });
      monitor.on('state', state => { if (!window.isDestroyed()) window.webContents.send('iq:state', state); });
      if (devUrl) await window.loadURL(devUrl); else await window.loadFile(path.join(root, 'dist/index.html'));
      await monitor.start();
      const scanTimer = setInterval(() => {
        try { loginManager.scan(monitor.accounts); } catch { /* scan is best effort */ }
      }, 30000);
      scanTimer.unref?.();
    } catch (error) { dialog.showErrorBox('Codex 智测启动失败', error.message); app.quit(); }
  });
  app.on('before-quit', event => {
    if (!quitting && monitor) {
      event.preventDefault(); quitting = true;
      void Promise.allSettled([loginManager?.shutdown(), monitor.shutdown()]).finally(() => { tray?.destroy(); app.quit(); });
    }
  });
}
