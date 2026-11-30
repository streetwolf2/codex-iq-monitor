import type { TokenUsage } from './types';

export const duration = (seconds: number) => seconds % 3600 === 0 ? `${seconds / 3600} 小时` : seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
export const tokenCount = (value: number | null | undefined) => value == null ? '未上报' : value.toLocaleString('zh-CN');
export function tokenAmount(usage?: TokenUsage | null) {
  if (!usage) return '尚无检测';
  if (!usage.requests) return '未发出请求';
  if (usage.totalTokens === null) return '未上报';
  return `${tokenCount(usage.totalTokens)} Tokens`;
}
export function usageNote(usage?: TokenUsage | null) {
  if (!usage?.requests) return '完成检测后统计';
  if (usage.unreportedRequests) return `${usage.unreportedRequests} 次请求未上报用量`;
  return `输入 ${tokenCount(usage.inputTokens)} · 输出 ${tokenCount(usage.outputTokens)}`;
}
