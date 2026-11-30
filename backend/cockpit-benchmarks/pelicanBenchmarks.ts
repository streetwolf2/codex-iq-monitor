import { SCORED_BENCHMARKS } from './benchmarks/benchmarkCases.ts';
export function scoredPelicanBenchmark(prompt: string) { return SCORED_BENCHMARKS.find((entry) => entry.prompt === prompt); }
