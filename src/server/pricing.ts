import fs from 'node:fs';
import path from 'node:path';
import { Decimal } from 'decimal.js';
import type { Price, PriceRates, PriceSnapshot } from '../shared/types.js';
import bundled from './prices.json' with { type: 'json' };

const catalogUrl = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const refreshInterval = 24 * 60 * 60 * 1000;
const maxCatalogBytes = 16 * 1024 * 1024;
const modelId = /^[a-z0-9][a-z0-9._-]{0,149}$/;
const contextRate = /^(?:input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost(?:_above_12hr)?)_above_(\d+)k_tokens$/;

export const bundledPrices = bundled as PriceSnapshot;

interface PriceCache {
  schema: 1;
  checkedAt: number;
  updatedAt: number;
  models: Price[];
}

const emptyCache: PriceCache = { schema: 1, checkedAt: 0, updatedAt: 0, models: [] };
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const validRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;

function validRates(value: unknown): value is PriceRates {
  if (!record(value) || !validRate(value.input) || !validRate(value.output)) return false;
  if (value.cached !== null && !validRate(value.cached)) return false;
  return (value.write30 === null && value.write12 === null) ||
    (validRate(value.write30) && validRate(value.write12) && value.write30 <= value.write12);
}

function validPrice(value: unknown): value is Price {
  if (!record(value) || typeof value.id !== 'string' || !modelId.test(value.id)) return false;
  if (value.longContextScope !== 'request' || !validRates(value)) return false;
  if (value.threshold === null) return value.longRates === undefined;
  return typeof value.threshold === 'number' && Number.isSafeInteger(value.threshold) && value.threshold > 0 &&
    validRates(value.longRates) &&
    (value.cached === null) === (value.longRates.cached === null) &&
    (value.write30 === null) === (value.longRates.write30 === null);
}

function readCache(file: string): PriceCache {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record(value) && value.schema === 1 && validTime(value.checkedAt) && validTime(value.updatedAt) &&
        Array.isArray(value.models) && value.models.every(validPrice)) {
      return { schema: 1, checkedAt: value.checkedAt, updatedAt: value.updatedAt, models: value.models };
    }
  } catch {
    // Missing or damaged cache falls back to the bundled snapshot.
  }
  return emptyCache;
}

function liteLlmRates(entry: Record<string, unknown>, suffix = '') {
  const rate = (key: string) => {
    const value = entry[key + suffix];
    if (value == null) return null;
    return validRate(value) ? new Decimal(value).mul(1_000_000).toNumber() : undefined;
  };
  return {
    input: rate('input_cost_per_token'),
    cached: rate('cache_read_input_token_cost'),
    write30: rate('cache_creation_input_token_cost'),
    write12: rate('cache_creation_input_token_cost_above_12hr'),
    output: rate('output_cost_per_token'),
  };
}

function importPrices(catalog: unknown, existing: Price[]): Price[] {
  if (!record(catalog)) throw new Error('Invalid LiteLLM catalog');
  const known = new Set(existing.map(price => price.id));
  const additions: Price[] = [];
  for (const [id, entry] of Object.entries(catalog)) {
    if (known.has(id) || !modelId.test(id) || !record(entry) || entry.litellm_provider !== 'openai' ||
        (entry.mode !== 'chat' && entry.mode !== 'responses')) continue;
    const thresholds = new Set(Object.keys(entry).flatMap(key => key.match(contextRate)?.[1] ?? []));
    if (thresholds.size > 1) continue;
    const [thousands] = thresholds;
    const price = {
      id,
      ...liteLlmRates(entry),
      threshold: thousands === undefined ? null : Number(thousands) * 1000,
      longContextScope: 'request',
      longRates: thousands === undefined ? undefined : liteLlmRates(entry, `_above_${thousands}k_tokens`),
    };
    if (validPrice(price)) additions.push(price);
  }
  return additions;
}

async function fetchCatalog(signal: AbortSignal): Promise<unknown> {
  const response = await fetch(catalogUrl, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('LiteLLM unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let data = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxCatalogBytes) throw new Error('LiteLLM catalog is too large');
      data += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(data + decoder.decode());
}

export class PriceCatalog {
  private readonly file: string;
  private readonly stop = new AbortController();
  private cache: PriceCache;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(directory: string) {
    this.file = path.join(directory, 'prices-cache.json');
    this.cache = readCache(this.file);
  }

  get snapshot(): PriceSnapshot {
    const models = new Map(bundledPrices.models.map(price => [price.id, price]));
    // Keep the earliest saved record for an ID. A new bundled release fills
    // gaps left by existing installations without repricing their models.
    for (const price of this.cache.models) models.set(price.id, price);
    if (!this.cache.models.length) return bundledPrices;
    return {
      ...bundledPrices,
      version: `${bundledPrices.version}+litellm-${this.cache.updatedAt}`,
      liteLlmUpdatedAt: this.cache.updatedAt,
      models: [...models.values()],
    };
  }

  start(publish: (snapshot: PriceSnapshot) => void) {
    if (this.timer || this.stop.signal.aborted) return;
    const schedule = () => {
      if (this.stop.signal.aborted) return;
      const now = Date.now();
      const checkedAt = this.cache.checkedAt;
      const delay = checkedAt && checkedAt <= now ? Math.max(0, checkedAt + refreshInterval - now) : 0;
      this.timer = setTimeout(() => {
        void this.refresh(publish).catch(() => {
          console.warn('Не удалось применить сохранённые тарифы LiteLLM.');
        }).finally(schedule);
      }, delay);
      this.timer.unref();
    };
    schedule();
  }

  private async refresh(publish: (snapshot: PriceSnapshot) => void) {
    const checkedAt = Date.now();
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(10_000)]);
    let additions: Price[] = [];
    try {
      additions = importPrices(await fetchCatalog(signal), this.snapshot.models);
    } catch {
      // Keep the last usable prices and record the attempt for the daily schedule.
    }
    if (this.stop.signal.aborted) return;
    const next: PriceCache = {
      schema: 1, checkedAt,
      updatedAt: additions.length ? checkedAt : this.cache.updatedAt,
      models: [...this.cache.models, ...additions],
    };
    const temp = this.file + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch {
      try { fs.rmSync(temp, { force: true }); } catch {}
      this.cache = { ...this.cache, checkedAt };
      return;
    }
    this.cache = next;
    if (additions.length) publish(this.snapshot);
  }

  close() {
    clearTimeout(this.timer);
    this.stop.abort();
  }
}
