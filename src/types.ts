export interface Question { id: string; prompt: string; expectedAnswer: string; matchMode: 'exact' | 'contains' | 'benchmark' }
export interface NotificationConfig {
  enabled: boolean; smtpHost: string; smtpPort: number; security: 'tls' | 'starttls'; sender: string; recipient: string; username: string;
  onDegraded: boolean; onRecovered: boolean; onPoolAdded: boolean; onPoolRemoved: boolean; onReauthFailed: boolean;
}
export interface PurificationConfig {enabled:boolean;autoReconnect:boolean;passCycles:number;observationSeconds:number;observationIntervalSeconds:number;debugPort:number;executable:string}
export interface PoolAccountStatus {passes?:number;desired?:'add'|'remove'|null;manualHold?:boolean;observationUntil?:number|null;enteredAt?:number;error?:string|null}
export interface Config {
  sourceDir: string; enabled: boolean; model: string; effort: string; intervalSeconds: number; poolIntervalSeconds: number;
  timeoutSeconds: number; concurrency: number; accountIds: string[]; questions: Question[]; privacy: boolean; antiMatch: boolean;
  questionBank: 'custom' | 'all' | 'Cockpit' | 'IFEval' | 'SimpleBench' | 'LiveBench'; questionCount: number;
  staggerEnabled: boolean; staggerSeconds: number;
  notifications: NotificationConfig;
  purification: PurificationConfig;
}
export interface Balance { value?: number | null; unit?: string; display?: string; error?: string | null; updatedAt?: number | null }
export interface Account {
  id: string; name: string; email: string; plan: string; planLabel: string; kind: string; tags: string[]; current: boolean; balance: Balance | null;
  hourlyRemaining: number | null; weeklyRemaining: number | null; quotaUpdatedAt: number | null; available: boolean; unavailable: string | null;
  quotaAllowed?: boolean; quotaSource?: string; quotaError?: string | null;
}
export interface AccountStatus {
  accountId: string; phase: string; verdict?: 'normal' | 'degraded'; error?: string | null; errorCode?: string | null;
  matchedCount?: number; totalCount?: number; lastCheckedAt?: number; lastSuccessfulAt?: number; nextRunAt?: number; scheduledAt?: number | null; evaluationKey?: string;
  scheduleModel?: string; scheduleEffort?: string; scheduleLastCheckedAt?: number | null;
}
export interface TokenUsage {
  inputTokens: number | null; outputTokens: number | null; totalTokens: number | null;
  cachedTokens: number | null; reasoningTokens: number | null; requests: number; reportedRequests: number; unreportedRequests: number;
}
export interface AccountTokenUsage { total: TokenUsage; last: { runId: string; finishedAt: number; usage: TokenUsage } | null }
export interface ProviderUsage {
  input_tokens?: number; output_tokens?: number; total_tokens?: number; prompt_tokens?: number; completion_tokens?: number;
  input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number };
}
export interface Snapshot {
  config: Config; accounts: Account[]; sourceDir: string; sourceError: string | null; statuses: Record<string, AccountStatus>;
  revision: number; runningCount: number; queuedCount: number;
  tokenUsage: Record<string, AccountTokenUsage>;
  poolStatus:{members:string[];states:Record<string,PoolAccountStatus>;error:string|null;connected:boolean;updatedAt:number|null};
  notificationStatus: { hasPassword: boolean; secretAvailable: boolean; error: string | null; lastSentAt: number | null; lastAttemptAt: number | null };
}
export interface Run {
  id: string; accountId: string; accountName: string; model: string; effort: string; startedAt: number; finishedAt: number;
  totalCount: number; matchedCount: number; verdict: 'normal' | 'degraded' | null; error: string | null;
  antiMatch?: boolean;
  tokenUsage?: TokenUsage;
  questions?: (Question & { reply: string; matched: boolean | null; responseModel?: string; responseId?: string; sentPrompt?: string; nonce?: string | null; prefixNonce?: string; suffixNonce?: string; usage?: ProviderUsage })[];
}
export interface AutoLoginStep { phase: string; message: string; at: number }
export interface AutoLoginResult {
  accountId: string; email: string; plan: string; hourlyRemaining: number | null;
  weeklyRemaining: number | null; quotaUpdatedAt: number | null; subscriptionActiveUntil: string | null;
}
export interface AutoLoginSettings { autoReauth: boolean; concurrency: number; cooldownMinutes: number; retryLimit: number }
export interface AutoLoginJob {
  id: string; email: string; reason: 'manual' | 'reauth'; status: 'queued' | 'running' | 'pending' | 'success' | 'failed';
  phase: string; message: string; error: string | null; errorCode: string | null;
  account: AutoLoginResult | null; startedAt: number | null; finishedAt: number | null;
}
export interface PendingEmailRequest { jobId: string; email: string; hasPickupUrl: boolean; reason: string; requestedAt: number }
export interface AutoLoginState { running: boolean; settings: AutoLoginSettings; jobs: AutoLoginJob[]; pending: PendingEmailRequest[] }
export interface SavedLoginRow {
  email: string; accountId: string | null; enabled: boolean; hasPickupUrl: boolean;
  createdAt: number; updatedAt: number; lastLoginAt: number | null; lastError: string | null;
  errorCode: string | null; failCount: number; nextAttemptAt: number | null;
}
export interface AutoLoginBatchResult { queued: number; errors: { index: number; line: string; error: string }[]; duplicates: { index: number; email: string }[] }
export interface Bridge {
  state(): Promise<Snapshot>; saveConfig(config: Config & { smtpPassword?: string }): Promise<Snapshot>; setEnabled(enabled: boolean): Promise<Snapshot>;
  runNow(ids?: string[]): Promise<{ queued: number }>; history(id: string, offset: number): Promise<{ items: Run[]; hasMore: boolean }>;
  getRun(id: string): Promise<Run | null>; chooseSource(): Promise<string | null>; openData(): Promise<string>;
  subscribe(callback: (state: Snapshot) => void): () => void;
  refreshBalances(): Promise<Snapshot>;
  testNotification(): Promise<Snapshot>;
  checkPool():Promise<Snapshot>;launchCockpit():Promise<Snapshot>;resumePool(id:string):Promise<Snapshot>;chooseCockpit():Promise<string|null>;
  includeAccount(id: string): Promise<Snapshot>;
  autoLoginState(): Promise<AutoLoginState>;
  autoLoginBatch(text: string, save: boolean): Promise<AutoLoginBatchResult>;
  autoLoginSavedList(): Promise<SavedLoginRow[]>;
  autoLoginReauth(email: string): Promise<AutoLoginState>;
  autoLoginStartSaved(email: string): Promise<AutoLoginState>;
  autoLoginProvideCode(payload: { email: string; url?: string; code?: string }): Promise<AutoLoginState>;
  autoLoginCancel(): Promise<AutoLoginState>;
  autoLoginRemove(email: string): Promise<SavedLoginRow[]>;
  autoLoginSetEnabled(email: string, enabled: boolean): Promise<SavedLoginRow[]>;
  autoLoginSettings(): Promise<AutoLoginSettings>;
  autoLoginSaveSettings(settings: Partial<AutoLoginSettings>): Promise<AutoLoginState>;
  subscribeAutoLogin(callback: (state: AutoLoginState) => void): () => void;
  subscribeAutoLoginOpen(callback: () => void): () => void;
}
declare global { interface Window { iq?: Bridge } }
