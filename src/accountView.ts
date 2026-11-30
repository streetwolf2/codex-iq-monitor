import type { Account, Balance } from './types';

export function selectedAccounts(accounts: Account[], ids: string[]) {
  const selected = new Set(ids);
  return accounts.filter(account => selected.has(account.id));
}

export function usedPercent(remaining: number | null) {
  return remaining === null ? null : Math.max(0, Math.min(100, 100 - remaining));
}

export function quotaExhausted(account: Pick<Account, 'kind' | 'hourlyRemaining'> & Partial<Pick<Account, 'weeklyRemaining' | 'quotaAllowed'>>) {
  return account.kind === 'OAuth' && (account.quotaAllowed === false || account.hourlyRemaining === 0 || account.weeklyRemaining === 0);
}

export function canDetect(account: Pick<Account, 'available' | 'kind' | 'hourlyRemaining'> & Partial<Pick<Account, 'weeklyRemaining' | 'quotaAllowed'>>) {
  return account.available && !quotaExhausted(account);
}

export function balanceText(balance: Balance | null) {
  if (balance?.display) return balance.display;
  if (typeof balance?.value !== 'number' || !Number.isFinite(balance.value)) return '未知';
  const value = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 }).format(balance.value);
  return `${value}${balance.unit ? ` ${balance.unit}` : '（单位未提供）'}`;
}
