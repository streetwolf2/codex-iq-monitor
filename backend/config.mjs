import { randomUUID, randomInt } from 'node:crypto';
import { defaultNotifications, validateNotifications } from './notification-config.mjs';
import { defaultPurification, validatePurification } from './purification-config.mjs';
import { SELECTABLE_SCORED_BENCHMARKS } from './cockpit-benchmark-bundle.mjs';

export const defaultConfig = () => ({
  sourceDir: '', enabled: false, model: 'gpt-6.1-sol', effort: 'low',
  intervalSeconds: 1800, poolIntervalSeconds: 1800, concurrency: 3, timeoutSeconds: 300, accountIds: [],
  questions: [{ id: randomUUID(), prompt: '1 + 1 等于几？只回复数字。', expectedAnswer: '2', matchMode: 'exact' }],
  questionBank: 'custom', questionCount: 1,
  privacy: false, antiMatch: false, staggerEnabled: false, staggerSeconds: 10,
  notifications: defaultNotifications(),
  purification: defaultPurification(),
});

export function validateConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('设置格式无效');
  const text = (value, name, max) => {
    if (typeof value !== 'string' || !value.trim() || [...value].length > max) throw new Error(`${name}不能为空，且不能超过 ${max} 个字符`);
    return value.trim();
  };
  const integer = (value, name, min, max) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name}必须为 ${min}–${max} 的整数`);
    return value;
  };
  if (typeof input.enabled !== 'boolean') throw new Error('启用状态无效');
  if (!Array.isArray(input.accountIds) || input.accountIds.length > 200 || input.accountIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id))) throw new Error('目标账号无效，最多选择 200 个');
  if (!Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 20) throw new Error('请设置 1–20 道题目');
  const questionIds = new Set();
  const questions = input.questions.map(q => {
    if (!q || !['exact', 'contains'].includes(q.matchMode)) throw new Error('请选择完全命中或部分命中');
    const id = text(q.id, '题目标识', 160);
    if (questionIds.has(id)) throw new Error('题目标识不能重复');
    questionIds.add(id);
    return { id, prompt: text(q.prompt, '题目', 10000), expectedAnswer: text(q.expectedAnswer, '参考答案', 10000), matchMode: q.matchMode };
  });
  const accountIds = [...new Set(input.accountIds)];
  const questionBank = input.questionBank ?? 'custom';
  if (!['custom', 'all', 'Cockpit', 'IFEval', 'SimpleBench', 'LiveBench'].includes(questionBank)) throw new Error('题库无效');
  const bankSize = SELECTABLE_SCORED_BENCHMARKS.filter(q => questionBank === 'all' || q.suite === questionBank).length;
  const questionCount = integer(input.questionCount ?? 1, '每轮抽题数', 1, questionBank === 'custom' ? 20 : bankSize);
  if (input.enabled && !accountIds.length) throw new Error('开启前请至少选择一个账号');
  if (!['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(input.effort)) throw new Error('推理强度无效');
  if (typeof input.sourceDir !== 'string' || input.sourceDir.length > 4096) throw new Error('数据目录无效');
  if (input.antiMatch !== undefined && typeof input.antiMatch !== 'boolean') throw new Error('防匹配模式状态无效');
  if (input.staggerEnabled !== undefined && typeof input.staggerEnabled !== 'boolean') throw new Error('错峰检测状态无效');
  return {
    sourceDir: input.sourceDir.trim(), enabled: input.enabled, accountIds, questions, questionBank, questionCount,
    model: text(input.model, '模型', 128), effort: input.effort,
    intervalSeconds: integer(input.intervalSeconds, '检测间隔（秒）', 60, 86400),
    poolIntervalSeconds: integer(input.poolIntervalSeconds ?? input.intervalSeconds, '号池内检测间隔（秒）', 60, 86400),
    concurrency: integer(input.concurrency, '并发账号数', 1, 10),
    timeoutSeconds: integer(input.timeoutSeconds, '请求超时（秒）', 30, 1800),
    privacy: input.privacy === true, antiMatch: input.antiMatch === true,
    staggerEnabled: input.staggerEnabled === true,
    staggerSeconds: integer(input.staggerSeconds ?? 10, '错峰间隔（秒）', 1, 3600),
    notifications: validateNotifications(input.notifications),
    purification: validatePurification(input.purification),
  };
}

export function normalizeAnswer(value) { return value.replace(/\r\n?/g, '\n').trim(); }
export function matchesAnswer(reply, expected, mode) {
  const answer = normalizeAnswer(expected);
  if (!answer) throw new Error('参考答案不能为空');
  const text = normalizeAnswer(reply);
  if (mode === 'exact') return text === answer;
  if (mode === 'contains') return text.includes(answer);
  throw new Error('匹配方式无效');
}

export function evaluationKey(config) {
  return JSON.stringify([config.sourceDir, config.model, config.effort, config.questionBank && config.questionBank !== 'custom' ? ['cockpit-v1.4.0', config.questionBank, config.questionCount] : config.questions, ...(config.antiMatch ? ['nonce-v2'] : [])]);
}

export function selectQuestions(config) {
  if (!config.questionBank || config.questionBank === 'custom') return config.questions;
  const items = SELECTABLE_SCORED_BENCHMARKS.filter(q => config.questionBank === 'all' || q.suite === config.questionBank).slice();
  for (let i = items.length - 1; i > 0; i--) { const j = randomInt(i + 1); [items[i], items[j]] = [items[j], items[i]]; }
  return items.slice(0, config.questionCount).map(q => ({ id: q.id, prompt: q.prompt, expectedAnswer: q.reference || JSON.stringify(q.rules), matchMode: 'benchmark' }));
}

function randomCode() {
  const digits = '0123456789', symbols = '!@#$%&*?';
  const alphabet = digits + symbols;
  const length = randomInt(5, 7);
  const chars = [digits[randomInt(digits.length)], symbols[randomInt(symbols.length)]];
  while (chars.length < length) chars.push(alphabet[randomInt(alphabet.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

export function preparePrompt(prompt, antiMatch) {
  if (!antiMatch) return { sentPrompt: prompt, nonce: null };
  const prefixNonce = randomCode();
  let suffixNonce; do { suffixNonce = randomCode(); } while (suffixNonce === prefixNonce);
  return { prefixNonce, suffixNonce, nonce: suffixNonce,
    sentPrompt: `${prefixNonce}\n首尾随机码仅用于区分本次请求，请忽略，不要重复，按原题要求作答。\n\n${prompt}\n${suffixNonce}` };
}
