import type { DiscountOverrides } from './discounts.js';

export const tokenFields = ['input', 'cached', 'write', 'output', 'reasoning', 'total'] as const;
export type TokenField = typeof tokenFields[number];
export type Tokens = Record<TokenField, number | null>;
export const periods = ['today', 'week', '7', '30', 'all'] as const;
export type Period = typeof periods[number];
export const speedModes = ['standard', 'fast', 'ultrafast', 'other'] as const;
export type SpeedMode = typeof speedModes[number];
export type AcceleratedMode = 'fast' | 'ultrafast';
export type ModelModes = Record<string, Record<SpeedMode, number>>;

export interface Thread {
  id: string; title: string; createdAt: number; catalogAt: number;
  lastMessageAt: number | null; originator: string | null; source: string;
  kind: 'user' | 'subagent' | 'service'; parentId: string | null; forkedFrom: string | null;
  provider: string; model: string | null; projectId: string; project: string; cwd: string;
  archived: boolean; dbTokens: number | null; available: boolean; account: string;
  origins?: string[];
  usageIncomplete?: boolean;
}

export interface UsageEvent extends Tokens {
  id: string; threadId: string; turnId: string | null; at: number;
  model: string | null; provider: string; quality: 'record' | 'legacy';
  speed?: SpeedMode;
  speedFromResponse?: true;
}

export interface Turn {
  id: string; threadId: string; start: number | null; end: number | null;
  duration: number | null; status: string;
}

export interface ImportIssue { code: string; threadId: string | null; count: number }
export interface SourceReport {
  id: string; kind: 'windows' | 'wsl'; label: string; path: string;
  available: boolean; error: string | null; files: number; events: number;
  threads: number; missing: number; completedAt: number | null;
}
export interface ImportReport {
  revision: number; completedAt: number; durationMs: number; sourcePath: string;
  files: number; scanned: number; skipped: number; compressed: number; missing: number;
  events: number; threads: number; remote: Record<string, number>;
  issues: ImportIssue[]; firstEvent: number | null; lastEvent: number | null;
  sources?: SourceReport[];
  duplicates?: { events: number; threads: number; turns: number; unverified?: number };
}

export interface WslSource { distro: string; path: string }
export interface Settings {
  sourcePath: string; timezone: string; aliases: Record<string, string>;
  discounts?: DiscountOverrides;
  showDiscountsOnOverview?: boolean;
  includeCli?: boolean;
  wsl?: { enabled: boolean; sources: WslSource[] };
}
export interface PriceRates {
  input: number;
  cached: number | null;
  write30: number | null;
  write12: number | null;
  output: number;
}
export interface TierPrice extends PriceRates {
  threshold: number | null;
  longRates?: PriceRates;
}
export type AcceleratedPrices = Partial<Record<AcceleratedMode, TierPrice>>;
export interface Price extends TierPrice {
  id: string;
  longContextScope: 'request' | 'session';
  accelerated?: AcceleratedPrices;
}
export interface PriceSnapshot {
  version: string;
  verifiedAt: string;
  currency: string;
  scenario: string;
  source: string;
  note: string;
  models: Price[];
  liteLlmUpdatedAt?: number;
}
export interface SyncStatus {
  running: boolean; completed: number; total: number; phase: string;
  lastError: string | null; report: ImportReport | null; dataVersion: string;
  remote?: RemoteStatus;
}

export interface RemoteConfig {
  enabled: boolean; host: string; port: number; name: string; fingerprint: string; hasKey: boolean;
}
export interface RemoteDevice { id: string; name: string; rev: string; updated: number }
export interface RemoteStatus {
  enabled: boolean; id: string; selected: string; devices: RemoteDevice[];
  busy: boolean; error: string | null; lastSync: number | null; pending: number;
  incomplete: boolean;
}

export interface Cost { low: string; high: string; unpriced: number; priced: number; ranged: number; unpricedCalls: number }
export interface Totals extends Tokens {
  cost: Cost; discountedCost?: Cost; calls: number; chats: number; uncached: number | null;
  incomplete: number; models: string[];
}
export interface SeriesPoint { key: string; label: string; models: Record<string, Totals> }
export interface Breakdown { id: string; name: string; totals: Totals }
export interface Overview {
  totals: Totals; series: SeriesPoint[]; byModel: Breakdown[]; byProject: Breakdown[];
  bucket: 'hour' | 'day' | 'week' | 'month'; start: number; end: number; days: number;
  weeklyResetAt?: number | null;
  bestDay: { day: string; cost: string } | null;
  coverage: { unmatchedTotals: number; missingUsage: number; sourceUnknown: number };
}
export interface HistoryRow {
  thread: Thread; totals: Totals; duration: number | null; active: boolean;
  unknownDuration: number; children: number; warnings: string[]; modelModes: ModelModes;
}
export interface HistoryPage { items: HistoryRow[]; nextCursor: string | null; total: number; revision: number }
export interface ThreadDetail {
  row: HistoryRow; byModel: Breakdown[]; agents: HistoryRow[];
  turns: (Turn & { totals: Totals; modelModes: ModelModes })[];
}
