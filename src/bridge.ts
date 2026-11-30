import type { Bridge, Snapshot } from './types';

export function getBridge(): Bridge | null {
  if (window.iq) return window.iq;
  if (!import.meta.env.DEV || import.meta.env.VITE_UI_FIXTURE !== '1') return null;
  const call = async (command: string, ...args: unknown[]) => {
    const response = await fetch('/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, args }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '操作失败');
    return result;
  };
  return {
    state: () => call('state'), saveConfig: config => call('saveConfig', config), setEnabled: enabled => call('setEnabled', enabled),
    runNow: ids => ids ? call('runNow', ids) : call('runNow'), history: (id, offset) => call('history', id, offset), getRun: id => call('getRun', id),
    chooseSource: () => call('chooseSource'), openData: () => call('openData'),
    refreshBalances: () => call('refreshBalances'),
    testNotification: () => call('testNotification'),
    checkPool:()=>call('checkPool'),launchCockpit:()=>call('launchCockpit'),resumePool:id=>call('resumePool',id),chooseCockpit:()=>call('chooseCockpit'),
    includeAccount:id=>call('includeAccount',id),
    autoLoginState:()=>call('autoLoginState'),autoLoginBatch:(text,save)=>call('autoLoginBatch',text,save),
    autoLoginSavedList:()=>call('autoLoginSavedList'),autoLoginReauth:email=>call('autoLoginReauth',email),
    autoLoginStartSaved:email=>call('autoLoginStartSaved',email),autoLoginProvideCode:payload=>call('autoLoginProvideCode',payload),
    autoLoginCancel:()=>call('autoLoginCancel'),autoLoginRemove:email=>call('autoLoginRemove',email),
    autoLoginSetEnabled:(email,enabled)=>call('autoLoginSetEnabled',email,enabled),
    autoLoginSettings:()=>call('autoLoginSettings'),autoLoginSaveSettings:settings=>call('autoLoginSaveSettings',settings),
    subscribeAutoLogin:()=>()=>{},subscribeAutoLoginOpen:()=>()=>{},
    subscribe: handler => {
      let disposed = false, fetching = false;
      const timer = setInterval(() => {
        if (fetching) return; fetching = true;
        void call('state').then((state: Snapshot) => { if (!disposed) handler(state); }).catch(() => {}).finally(() => { fetching = false; });
      }, 1000);
      return () => { disposed = true; clearInterval(timer); };
    },
  };
}
