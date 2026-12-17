import type { PriceSnapshot, Settings, SyncStatus, RemoteConfig } from '../shared/types';

export interface Config {
  settings: Settings;
  prices: PriceSnapshot;
  remote: RemoteConfig;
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
