import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { saveSettings } from '../src/server/config.js';
import { openIndex } from '../src/server/db.js';
import { hash } from '../src/server/parser.js';
import { bundledPrices, PriceCatalog } from '../src/server/pricing.js';
import { blankThread } from '../src/server/source.js';

const firstModel = 'gpt-new-test';
const secondModel = 'gpt-next-test';
const day = 24 * 60 * 60 * 1000;
const rate = {
  litellm_provider: 'openai',
  mode: 'responses',
  input_cost_per_token: 0.000002,
  output_cost_per_token: 0.00001,
  cache_read_input_token_cost: 0.0000001,
  cache_creation_input_token_cost: 0.0000025,
  cache_creation_input_token_cost_above_12hr: 0.000005,
};
const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stats-pricing-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('persists only new usable OpenAI rates and checks again a day after the last attempt', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-11-17T10:00:00Z'));
  const changed = { ...rate, input_cost_per_token: 0.0002 };
  const download = vi.fn()
    .mockResolvedValueOnce(Response.json({
      [firstModel]: rate,
      'gpt-6.1-sol': changed,
      'gpt-external': { ...rate, litellm_provider: 'azure' },
      'gpt-partial': { ...rate, cache_creation_input_token_cost_above_12hr: undefined },
    }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ [firstModel]: changed, [secondModel]: rate }))
    .mockResolvedValueOnce(Response.json({ [secondModel]: changed }));
  vi.stubGlobal('fetch', download);
  const dir = temp(), publish = vi.fn();
  let catalog = new PriceCatalog(dir);
  try {
    expect(catalog.snapshot).toEqual(bundledPrices);
    catalog.start(publish);
    await vi.advanceTimersByTimeAsync(0);
    const firstSnapshot = catalog.snapshot;
    expect(firstSnapshot.models.slice(0, -1)).toEqual(bundledPrices.models);
    expect(firstSnapshot.models.at(-1)).toMatchObject({ id: firstModel, input: 2, cached: 0.1, write30: 2.5, write12: 5 });

    catalog.close();
    catalog = new PriceCatalog(dir);
    expect(catalog.snapshot).toEqual(firstSnapshot);
    catalog.start(publish);
    await vi.advanceTimersByTimeAsync(day - 1);
    expect(download).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(download).toHaveBeenCalledTimes(2);
    expect(catalog.snapshot).toEqual(firstSnapshot);

    catalog.close();
    catalog = new PriceCatalog(dir);
    catalog.start(publish);
    await vi.advanceTimersByTimeAsync(day);
    expect(download).toHaveBeenCalledTimes(3);
    expect(catalog.snapshot.models.slice(-2)).toMatchObject([{ id: firstModel, input: 2 }, { id: secondModel, input: 2 }]);
    await vi.advanceTimersByTimeAsync(day);
    expect(catalog.snapshot.models.slice(-2)).toMatchObject([{ id: firstModel, input: 2 }, { id: secondModel, input: 2 }]);
    expect(publish).toHaveBeenCalledTimes(2);
  } finally { catalog.close(); }
});

it('uses the bundled prices when the saved snapshot is unreadable and the download fails', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Unavailable', { status: 503 })));
  const dir = temp();
  fs.writeFileSync(path.join(dir, 'prices-cache.json'), '{');
  const catalog = new PriceCatalog(dir), publish = vi.fn();
  try {
    catalog.start(publish);
    await vi.advanceTimersByTimeAsync(0);
    expect(catalog.snapshot).toEqual(bundledPrices);
    expect(publish).not.toHaveBeenCalled();
  } finally { catalog.close(); }
});

it('shares a manual check with the daily timer and schedules the next check from that attempt', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-11-17T10:00:00Z'));
  const manualDownload = Promise.withResolvers<Response>();
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ [firstModel]: rate }))
    .mockReturnValueOnce(manualDownload.promise)
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal('fetch', fetchMock);
  const catalog = new PriceCatalog(temp()), publish = vi.fn();
  try {
    catalog.start(publish);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(day / 2);

    const manual = catalog.refresh(publish);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(day / 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    manualDownload.resolve(Response.json({ [secondModel]: rate }));
    await expect(manual).resolves.toBe(true);
    expect(publish).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(day / 2 - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally { catalog.close(); }
});

it('migrates the old price cache and adds missing tiers without overwriting saved rates', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-11-18T10:00:00Z'));
  const dir = temp(), model = 'gpt-6.1-sol';
  const file = path.join(dir, 'prices-cache.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 1, checkedAt: Date.now(), updatedAt: Date.now() - day,
    models: [{ id: firstModel, input: 3, cached: 0.1, write30: null, write12: null, output: 10, threshold: null, longContextScope: 'request' }],
  }));
  const remote = {
    ...rate,
    input_cost_per_token_priority: 0.000004,
    output_cost_per_token_priority: 0.00002,
    cache_read_input_token_cost_priority: 0.0000002,
    input_cost_per_token_above_272k_tokens_priority: 0.000008,
    output_cost_per_token_above_272k_tokens_priority: 0.00003,
    cache_read_input_token_cost_above_272k_tokens_priority: 0.0000004,
    input_cost_per_token_ultrafast: 0.000006,
    output_cost_per_token_ultrafast: 0.00003,
  };
  const download = vi.fn().mockResolvedValueOnce(Response.json({ [model]: remote, [firstModel]: remote }))
    .mockResolvedValueOnce(Response.json({ [model]: { ...remote, input_cost_per_token_priority: 0.0004 } }));
  vi.stubGlobal('fetch', download);
  const catalog = new PriceCatalog(dir);
  try {
    expect(catalog.snapshot.models.at(-1)?.input).toBe(3);
    catalog.start(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const find = () => catalog.snapshot.models.find(price => price.id === model);
    expect(find()).toMatchObject({
      input: 2, accelerated: {
        fast: { input: 4, output: 20, threshold: 272000, longRates: { input: 8, output: 30, cached: 0.4 } },
        ultrafast: { input: 6, output: 30, threshold: 272000 },
      },
    });
    expect(catalog.snapshot.models.at(-1)?.input).toBe(3);
    expect(new PriceCatalog(dir).snapshot).toEqual(catalog.snapshot);
    await vi.advanceTimersByTimeAsync(day);
    expect(find()?.accelerated?.fast?.input).toBe(4);
  } finally { catalog.close(); }
});

it('fills gaps in old Astra price caches with bundled Fast rates without replacing saved prices', () => {
  const dir = temp(), id = 'gpt-6.3-astra';
  const base = { input: 7, cached: 0.4, write30: 10, write12: 20, output: 40, threshold: null };
  const read = (accelerated: object) => {
    fs.writeFileSync(path.join(dir, 'prices-cache.json'), JSON.stringify({
      schema: 2, checkedAt: Date.now(), updatedAt: Date.now(),
      models: [{ id, longContextScope: 'request', ...base }], accelerated,
    }));
    return new PriceCatalog(dir).snapshot.models.find(price => price.id === id);
  };
  expect(read({})).toMatchObject({ input: 7, accelerated: { fast: { input: 16, longRates: { output: 120 } } } });
  expect(read({ [id]: { fast: { ...base, threshold: 272000, input: 15 } } }))
    .toMatchObject({ input: 7, accelerated: { fast: { input: 15, longRates: { output: 120 } } } });
});

it('refreshes tariffs on demand and distinguishes additions, no additions, and download failure', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ [firstModel]: rate }))
    .mockResolvedValueOnce(Response.json({ [firstModel]: rate }))
    .mockRejectedValueOnce(new Error('offline')));
  const dir = temp();
  const { app } = await createApp({ directory: dir, autoStart: false, serveClient: false });
  const headers = { host: '127.0.0.1:3210' };
  const refresh = () => app.inject({ url: '/api/prices/refresh', method: 'POST', headers, payload: {} });
  const getPrices = async () => (await app.inject({ url: '/api/config', headers })).json().prices;
  try {
    const added = await refresh();
    expect(added.statusCode).toBe(200);
    expect(added.json()).toEqual({ changed: true });
    const prices = await getPrices();
    expect(prices.models.at(-1)).toMatchObject({ id: firstModel, input: 2 });
    expect(new PriceCatalog(dir).snapshot).toEqual(prices);

    const unchanged = await refresh();
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.json()).toEqual({ changed: false });
    expect(await getPrices()).toEqual(prices);

    const failed = await refresh();
    expect(failed.statusCode).toBe(503);
    expect(await getPrices()).toEqual(prices);
  } finally { await app.close(); }
});

it('serves the bundled snapshot while a check is pending and applies the new rates to indexed usage', async () => {
  const download = Promise.withResolvers<Response>();
  const fetchMock = vi.fn(() => download.promise);
  vi.stubGlobal('fetch', fetchMock);
  const dir = temp(), sourcePath = path.join(dir, 'codex');
  fs.mkdirSync(sourcePath);
  saveSettings({ sourcePath, timezone: 'Europe/Moscow', aliases: {}, wsl: { enabled: false, sources: [] } }, dir);
  const db = openIndex(path.join(dir, 'sources', hash(sourcePath)));
  const at = Date.now() - 1000;
  db.prepare('INSERT INTO threads VALUES (?,?)').run('t', JSON.stringify({ ...blankThread('t'), source: 'vscode', available: true }));
  db.prepare('INSERT INTO events VALUES (?,?,?,?)').run('r', 't', at, JSON.stringify({
    id: 'r', threadId: 't', turnId: null, at,
    model: firstModel, provider: 'openai', quality: 'record',
    input: 272001, cached: 100000, write: 10000, output: 10000, reasoning: 0, total: 282001,
  }));
  db.close();

  const { app, engine } = await createApp({ directory: dir, serveClient: false });
  vi.spyOn(engine, 'sync').mockReturnValue(false);
  const get = async (url: string) => (await app.inject({ url, headers: { host: '127.0.0.1:3210' } })).json();
  try {
    const version = (await get('/api/status')).dataVersion;
    expect((await get('/api/config')).prices.models).toEqual(bundledPrices.models);
    expect((await get('/api/overview?period=all')).totals.cost).toMatchObject({ unpriced: 282001, low: '0' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    download.resolve(Response.json({
      [firstModel]: {
        ...rate,
        input_cost_per_token_above_272k_tokens: 0.000007,
        cache_read_input_token_cost_above_272k_tokens: 0.0000003,
        cache_creation_input_token_cost_above_272k_tokens: 0.000006,
        cache_creation_input_token_cost_above_12hr_above_272k_tokens: 0.000011,
        output_cost_per_token_above_272k_tokens: 0.000013,
      },
    }));
    await vi.waitFor(() => expect(engine.status().dataVersion).not.toBe(version));
    expect((await get('/api/config')).prices.models.at(-1)).toMatchObject({ id: firstModel, threshold: 272000 });
    expect((await get('/api/overview?period=all')).totals.cost).toMatchObject({ unpriced: 0, low: '1.354007', high: '1.404007' });
  } finally { await app.close(); }
});
