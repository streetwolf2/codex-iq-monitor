export function finiteNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function planLabel(value) {
  const plan = String(value || '').trim();
  const labels = { free: 'Free 账号', plus: 'Plus 账号', chatgptplusplan: 'Plus 账号', pro: 'Pro 账号', pro_lite: 'Pro Lite 账号', prolite: 'Pro Lite 账号', pro_max: 'Pro Max 账号', promax: 'Pro Max 账号', team: 'Team 账号', enterprise: 'Enterprise 账号', business: 'Business 账号' };
  return labels[plan.toLowerCase()] || (plan && plan !== '未知套餐' ? `${plan} 账号` : '套餐未知');
}

// Only explicitly identified balances, not arbitrary token quota counters.
export function cachedBalance(detail) {
  const raw = detail.quota?.raw_data;
  const usage = raw?.usage || raw?.profile?.usage;
  const records = [usage, usage?.stats?.total, raw?.profile, raw?.balance_summary].filter(Boolean);
  for (const record of records) {
    for (const field of ['balance_display', 'account_balance_display', 'wallet_balance_display']) {
      if (typeof record[field] === 'string' && record[field].trim()) return { display: record[field].slice(0, 100), value: null, unit: '', updatedAt: detail.usage_updated_at ? detail.usage_updated_at * 1000 : null, error: null };
    }
    for (const field of ['balance', 'account_balance', 'wallet_balance']) {
      const value = finiteNumber(record[field]);
      const unit = typeof (record.unit || record.currency) === 'string' ? (record.unit || record.currency).slice(0, 16) : '';
      if (['%', 'percent', 'percentage'].includes(unit.trim().toLowerCase())) continue;
      if (value !== null) return { value, unit, updatedAt: detail.usage_updated_at ? detail.usage_updated_at * 1000 : null, error: null };
    }
  }
  return null;
}
