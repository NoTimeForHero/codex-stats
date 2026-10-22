import type { Settings, SyncStatus } from '../shared/types';

export interface Price {
  id: string; input: number; cached: number; write30: number | null;
  write12: number | null; output: number; threshold: number;
}
export interface Config {
  settings: Settings;
  prices: { version: string; verifiedAt: string; currency: string; scenario: string; source: string; note: string; models: Price[] };
  options: { projects: { id: string; name: string }[]; models: string[] };
}
export type Status = SyncStatus & { dataVersion: string };
export interface WslDiscovery { distros: { distro: string; running: boolean }[] }
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}
export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    signal,
    ...(body !== undefined ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.error || `Ошибка запроса (${response.status})`, response.status);
  return data as T;
}
export function query(values: Record<string, string | number | undefined>) {
  return new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== '').map(([k, v]) => [k, String(v)])).toString();
}
