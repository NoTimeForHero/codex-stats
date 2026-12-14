import fs from 'node:fs';
import path from 'node:path';
import { Decimal } from 'decimal.js';
import type { AcceleratedMode, AcceleratedPrices, Price, PriceRates, PriceSnapshot, TierPrice } from '../shared/types.js';
import bundled from './prices.json' with { type: 'json' };

const catalogUrl = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const refreshInterval = 24 * 60 * 60 * 1000;
const maxCatalogBytes = 16 * 1024 * 1024;
const modelId = /^[a-z0-9][a-z0-9._-]{0,149}$/;
const contextRate = /^(?:input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost(?:_above_12hr)?)_above_(\d+)k_tokens$/;
const speedSuffixes = { fast: '_priority', ultrafast: '_ultrafast' } as const;
const acceleratedModes = Object.keys(speedSuffixes) as AcceleratedMode[];

export const bundledPrices = bundled as PriceSnapshot;

interface PriceCache {
  schema: 2;
  checkedAt: number;
  updatedAt: number;
  models: Price[];
  accelerated: Record<string, AcceleratedPrices>;
}

const emptyCache: PriceCache = { schema: 2, checkedAt: 0, updatedAt: 0, models: [], accelerated: {} };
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

function validTier(value: unknown): value is TierPrice {
  if (!record(value) || !validRates(value)) return false;
  if (value.threshold === null) return value.longRates === undefined;
  return typeof value.threshold === 'number' && Number.isSafeInteger(value.threshold) && value.threshold > 0 &&
    (value.longRates === undefined || validRates(value.longRates));
}

function validPrice(value: unknown): value is Price {
  return record(value) && typeof value.id === 'string' && modelId.test(value.id) &&
    value.longContextScope === 'request' && validTier(value) &&
    (value.threshold === null || (value.longRates !== undefined &&
      (value.cached === null) === (value.longRates.cached === null) &&
      (value.write30 === null) === (value.longRates.write30 === null)));
}

function validAccelerated(value: unknown): value is Record<string, AcceleratedPrices> {
  return record(value) && Object.entries(value).every(([id, prices]) =>
    modelId.test(id) && record(prices) && Object.entries(prices).every(([mode, tier]) =>
      Object.hasOwn(speedSuffixes, mode) && validTier(tier)));
}

function readCache(file: string): PriceCache {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record(value) && validTime(value.checkedAt) && validTime(value.updatedAt) &&
        Array.isArray(value.models) && value.models.every(validPrice)) {
      if (value.schema === 1) return { ...emptyCache, updatedAt: value.updatedAt, models: value.models };
      if (value.schema === 2 && validAccelerated(value.accelerated)) {
        return { schema: 2, checkedAt: value.checkedAt, updatedAt: value.updatedAt, models: value.models, accelerated: value.accelerated };
      }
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

function tierFromLiteLlm(entry: Record<string, unknown>, suffix: string, defaultThreshold: number | null) {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    if (!key.endsWith(suffix)) continue;
    const match = (suffix ? key.slice(0, -suffix.length) : key).match(contextRate);
    if (match) thresholds.add(match[1]);
  }
  if (thresholds.size > 1) return;
  const [thousands] = thresholds;
  const longRates = thousands === undefined ? undefined : liteLlmRates(entry, `_above_${thousands}k_tokens${suffix}`);
  const tier = {
    ...liteLlmRates(entry, suffix),
    threshold: thousands === undefined ? defaultThreshold : Number(thousands) * 1000,
    longRates: validRates(longRates) ? longRates : undefined,
  };
  if (validTier(tier)) return tier;
}

function importPrices(catalog: unknown, existing: Price[], cache: PriceCache): Partial<PriceCache> {
  if (!record(catalog)) throw new Error('Invalid LiteLLM catalog');
  const known = new Map(existing.map(price => [price.id, price]));
  const models = [...cache.models];
  const accelerated = { ...cache.accelerated };
  let changed = false;
  for (const [id, entry] of Object.entries(catalog)) {
    if (!modelId.test(id) || !record(entry) || entry.litellm_provider !== 'openai' ||
        (entry.mode !== 'chat' && entry.mode !== 'responses')) continue;
    let base = known.get(id);
    if (!base) {
      const tier = tierFromLiteLlm(entry, '', null);
      const price = { ...tier, id, longContextScope: 'request' };
      if (!validPrice(price)) continue;
      models.push(price);
      base = price;
      changed = true;
    }
    const saved = { ...base.accelerated };
    for (const mode of acceleratedModes) {
      const previous = saved[mode];
      if (previous && (previous.threshold === null || previous.longRates)) continue;
      const tier = tierFromLiteLlm(entry, speedSuffixes[mode], base.threshold);
      if (!tier) continue;
      if (!previous) saved[mode] = tier;
      else if (previous.threshold === tier.threshold && tier.longRates) saved[mode] = { ...previous, longRates: tier.longRates };
      else continue;
      accelerated[id] = saved;
      changed = true;
    }
  }
  return changed ? { models, accelerated } : {};
}

async function fetchCatalog(signal: AbortSignal): Promise<unknown> {
  const response = await fetch(catalogUrl, { signal, redirect: 'error', cache: 'no-store' });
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
  private pending: Promise<boolean> | undefined;

  constructor(directory: string) {
    this.file = path.join(directory, 'prices-cache.json');
    this.cache = readCache(this.file);
  }

  get snapshot(): PriceSnapshot {
    if (!this.cache.models.length && !Object.keys(this.cache.accelerated).length) return bundledPrices;
    const models = new Map(bundledPrices.models.map(price => [price.id, price]));
    // Keep the earliest saved record for an ID. A new bundled release fills
    // gaps left by existing installations without repricing their models.
    for (const price of this.cache.models) {
      const accelerated = models.get(price.id)?.accelerated;
      models.set(price.id, accelerated ? { ...price, accelerated } : price);
    }
    return {
      ...bundledPrices,
      version: `${bundledPrices.version}+litellm-${this.cache.updatedAt}`,
      liteLlmUpdatedAt: this.cache.updatedAt,
      models: [...models.values()].map(price => {
        if (!Object.hasOwn(this.cache.accelerated, price.id)) return price;
        const accelerated = { ...price.accelerated };
        for (const mode of acceleratedModes) {
          const saved = this.cache.accelerated[price.id][mode], fallback = accelerated[mode];
          if (!saved) continue;
          accelerated[mode] = !saved.longRates && fallback?.longRates && saved.threshold === fallback.threshold
            ? { ...saved, longRates: fallback.longRates } : saved;
        }
        return { ...price, accelerated };
      }),
    };
  }

  start(publish: (snapshot: PriceSnapshot) => void) {
    if (this.timer || this.stop.signal.aborted) return;
    this.schedule(publish);
  }

  private schedule(publish: (snapshot: PriceSnapshot) => void) {
    if (this.stop.signal.aborted) return;
    clearTimeout(this.timer);
    const now = Date.now();
    const checkedAt = this.cache.checkedAt;
    const delay = checkedAt && checkedAt <= now ? Math.max(0, checkedAt + refreshInterval - now) : 0;
    this.timer = setTimeout(() => {
      void this.refresh(publish).catch(() => {
        if (!this.stop.signal.aborted) console.warn('Не удалось обновить тарифы из LiteLLM.');
      });
    }, delay);
    this.timer.unref();
  }

  refresh(publish: (snapshot: PriceSnapshot) => void): Promise<boolean> {
    this.pending ??= this.check(publish).finally(() => {
      this.pending = undefined;
      if (this.timer) this.schedule(publish);
    });
    return this.pending;
  }

  private async check(publish: (snapshot: PriceSnapshot) => void) {
    this.stop.signal.throwIfAborted();
    const checkedAt = Date.now();
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(10_000)]);
    let additions: Partial<PriceCache> | undefined;
    try {
      additions = importPrices(await fetchCatalog(signal), this.snapshot.models, this.cache);
    } catch {
      // Keep the last usable prices and record the attempt for the daily schedule.
    }
    this.stop.signal.throwIfAborted();
    const changed = additions?.models !== undefined;
    const updatedAt = changed ? Math.max(Date.now(), this.cache.updatedAt + 1) : this.cache.updatedAt;
    const next: PriceCache = { ...this.cache, ...additions, checkedAt, updatedAt };
    const temp = this.file + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch {}
      this.cache = { ...this.cache, checkedAt };
      throw error;
    }
    this.cache = next;
    if (!additions) throw new Error('Unable to load the LiteLLM catalog');
    if (changed) publish(this.snapshot);
    return changed;
  }

  close() {
    clearTimeout(this.timer);
    this.stop.abort();
  }
}
