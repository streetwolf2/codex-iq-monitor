export const SELECTABLE_SCORED_BENCHMARKS: readonly { id: string; suite: string; prompt: string }[];
export function gradePelicanReply(prompt: string, reply: string): { status: string } | null;
