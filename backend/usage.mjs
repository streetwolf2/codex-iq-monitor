// Provider-reported usage only. Cached input and reasoning output are subsets.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
export const emptyUsage = () => ({ inputTokens: null, outputTokens: null, totalTokens: null, cachedTokens: null,
  reasoningTokens: null, reportedRequests: 0, unreportedRequests: 0, requests: 0 });
export function mergeUsage(first, second) {
  const result = {};
  for (const field of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'reasoningTokens']) {
    const a = count(first?.[field]), b = count(second?.[field]);
    result[field] = a === null && b === null ? null : (a ?? 0) + (b ?? 0);
  }
  for (const field of ['reportedRequests', 'unreportedRequests', 'requests']) result[field] = (count(first?.[field]) ?? 0) + (count(second?.[field]) ?? 0);
  return result;
}
export function questionUsage(usage) {
  const inputTokens = count(usage?.input_tokens) ?? count(usage?.prompt_tokens);
  const outputTokens = count(usage?.output_tokens) ?? count(usage?.completion_tokens);
  const totalTokens = count(usage?.total_tokens) ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  const cachedTokens = count(usage?.input_tokens_details?.cached_tokens) ?? count(usage?.prompt_tokens_details?.cached_tokens);
  const reasoningTokens = count(usage?.output_tokens_details?.reasoning_tokens) ?? count(usage?.completion_tokens_details?.reasoning_tokens);
  return { inputTokens, outputTokens, totalTokens, cachedTokens, reasoningTokens,
    requests: 1, reportedRequests: totalTokens === null ? 0 : 1, unreportedRequests: totalTokens === null ? 1 : 0 };
}
export function runUsage(run) {
  return (run.questions || []).reduce((total, question) => mergeUsage(total, questionUsage(question.usage)), emptyUsage());
}
