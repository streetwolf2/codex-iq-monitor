import type { TokenUsage } from '../src/types';
export function emptyUsage(): TokenUsage;
export function mergeUsage(first: TokenUsage, second: TokenUsage): TokenUsage;
export function questionUsage(usage: unknown): TokenUsage;
export function runUsage(run: { questions?: { usage?: unknown }[] }): TokenUsage;
