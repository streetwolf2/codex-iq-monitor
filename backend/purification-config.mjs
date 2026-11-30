export const defaultPurification = () => ({ enabled: false, autoReconnect: false, passCycles: 3, observationSeconds: 3600, observationIntervalSeconds: 300, debugPort: 9223, executable: '' });
export function validatePurification(value) {
  if (value === undefined) return defaultPurification();
  if (!value || typeof value.enabled !== 'boolean') throw new Error('号池提纯设置无效');
  if (value.autoReconnect !== undefined && typeof value.autoReconnect !== 'boolean') throw new Error('自动重连设置无效');
  const integer = (key, min, max) => { if (!Number.isSafeInteger(value[key]) || value[key] < min || value[key] > max) throw new Error(`号池参数 ${key} 范围为 ${min}–${max}`); return value[key]; };
  if (typeof value.executable !== 'string' || value.executable.length > 4096 || /[\r\n]/.test(value.executable) || value.executable && !/cockpit-tools\.exe$/i.test(value.executable)) throw new Error('请选择 Cockpit 的 cockpit-tools.exe');
  return { enabled: value.enabled, autoReconnect: value.autoReconnect === true, passCycles: integer('passCycles', 1, 100), observationSeconds: integer('observationSeconds', 0, 604800), observationIntervalSeconds: integer('observationIntervalSeconds', 60, 86400), debugPort: integer('debugPort', 1024, 65535), executable: value.executable.trim() };
}
