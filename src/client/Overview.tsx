import { useEffect, useState } from 'react';
import { periods, type Breakdown, type Overview as OverviewData, type Period, type Totals } from '../shared/types';
import type { Config } from './api';
import { api, query } from './api';
import { Chart, metricNames, type Metric } from './Chart';
import { compact, costNote, costValue, dateOnly, dateTime, exact, palette, usd } from './format';
import { CostDisplay, Empty, ErrorBox, Loading, Panel } from './ui';

export interface Filters { project: string; model: string; scope: 'user' | 'service' | 'all' }
const periodLabels: Record<Period, string> = { today: 'Сегодня', week: 'Неделя', '7': '7 дней', '30': '30 дней', all: 'Всё время' };
export function FilterSelects({ value, change, config }: { value: Filters; change: (next: Filters) => void; config: Config }) {
  return <div className="filter-selects"><label className="select-label"><span>Проект</span><select aria-label="Фильтр проекта" value={value.project} onChange={e => change({ ...value, project: e.target.value })}><option value="">Все проекты</option>{config.options.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label><label className="select-label"><span>Модель</span><select aria-label="Фильтр модели" value={value.model} onChange={e => change({ ...value, model: e.target.value })}><option value="">Все модели</option>{config.options.models.map(m => <option key={m}>{m}</option>)}</select></label><label className="select-label scope-select"><span>Чаты</span><select aria-label="Тип чатов" value={value.scope} onChange={e => change({ ...value, scope: e.target.value as Filters['scope'] })}><option value="user">Пользовательские</option><option value="service">Служебные</option><option value="all">Все записи</option></select></label></div>;
}
function Sparkline({ values, color = '#a79bff' }: { values: number[]; color?: string }) {
  const max = Math.max(...values, 1), stride = Math.max(1, Math.floor(values.length / 60));
  const sample = values.filter((_, i) => i % stride === 0);
  const points = sample.map((v, i) => `${i / Math.max(1, sample.length - 1) * 240},${40 - v / max * 36}`).join(' ');
  return <svg className="sparkline" viewBox="0 0 240 44" preserveAspectRatio="none" aria-hidden="true"><polyline points={points} stroke={color} strokeWidth="1.7" fill="none" vectorEffect="non-scaling-stroke" /></svg>;
}
function BreakdownPanel({ title, rows, metric, onFilter }: { title: string; rows: Breakdown[]; metric: Metric; onFilter: (id: string) => void }) {
  const value = (t: Totals) => metric === 'cost' ? Number(t.cost.low) : t[metric] || 0;
  const max = Math.max(...rows.map(r => value(r.totals)), 1);
  return <Panel title={title} subtitle={metric === 'cost' ? 'Оценка API за выбранный период' : `${metricNames[metric]} за выбранный период`}>
    {!rows.length ? <p className="muted compact-empty">Нет данных за этот период</p> : <div className="breakdown-list">{rows.slice(0, 8).map((row, index) => <button key={row.id} className="breakdown-item" onClick={() => onFilter(row.id)} title={`Показать ${row.name}`}><div className="breakdown-top"><span className="breakdown-name"><i style={{ backgroundColor: palette[index % palette.length] }} />{row.name}</span><span>{metric === 'cost' ? costValue(row.totals.cost, row.totals.calls) : compact(row.totals[metric])}</span></div><span className="bar-track"><span style={{ width: `${Math.max(1, value(row.totals) / max * 100)}%`, backgroundColor: palette[index % palette.length] }} /></span>{row.totals.cost.unpriced > 0 && metric === 'cost' && <small className="amber">{costNote(row.totals)}</small>}</button>)}</div>}
  </Panel>;
}
export function Overview({ config, filters, setFilters, revision, onDay, onDiscountsSaved, device }: {
  device: string;
  config: Config; filters: Filters; setFilters: (f: Filters) => void; revision: string;
  onDay: (day: string) => void; onDiscountsSaved: (enabled: boolean) => void;
}) {
  const [period, setPeriod] = useState<Period>('7');
  const [metric, setMetric] = useState<Metric>('cost');
  const [table, setTable] = useState(false);
  const [pendingDiscounts, setPendingDiscounts] = useState<boolean | null>(null);
  const [saveError, setSaveError] = useState('');
  const discounts = pendingDiscounts ?? config.settings.showDiscountsOnOverview ?? false;
  const [result, setResult] = useState<{ device: string; period: Period; discounts: boolean; data: OverviewData } | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  async function changeDiscounts(enabled: boolean) {
    setSaveError('');
    setPendingDiscounts(enabled);
    try {
      await api('settings/overview', { showDiscountsOnOverview: enabled });
      onDiscountsSaved(enabled);
    } catch {
      setSaveError('Не удалось сохранить режим скидок. Восстановлен предыдущий выбор.');
    } finally {
      setPendingDiscounts(null);
    }
  }
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError('');
    api<OverviewData>(`overview?${query({ period, ...filters, discounts: String(discounts) })}`, undefined, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult({ device, period, discounts, data }); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [period, filters.project, filters.model, filters.scope, revision, retry, discounts, device]);
  const data = result?.device === device && result.period === period && result.discounts === discounts ? result.data : null;
  const timezone = config.settings.timezone;
  const weeklyDescription = 'Статистика с начала текущего недельного окна лимита Codex';
  const values = (key: keyof Totals | 'cost') => data?.series.map(point => Object.values(point.models).reduce((n, t) => n + (key === 'cost' ? Number(t.cost.low) : typeof t[key] === 'number' ? t[key] as number : 0), 0)) || [];
  const totals = data?.totals;
  const bucketNames = { hour: 'По часам', day: 'По дням', week: 'По неделям', month: 'По месяцам' };
  return <div className="view-content">
    <label className="checkbox-field overview-discounts">
      <input type="checkbox" checked={discounts} disabled={pendingDiscounts !== null}
        onChange={event => void changeDiscounts(event.target.checked)} />
      <span>Выводить с учётом скидок</span>
    </label>
    {saveError && <ErrorBox message={saveError} />}
    <section className="filter-panel"><div className="segmented periods" aria-label="Период">{periods.map(id => <button key={id} className={period === id ? 'selected' : ''} aria-pressed={period === id} onClick={() => setPeriod(id)}>{periodLabels[id]}</button>)}</div><FilterSelects value={filters} change={setFilters} config={config} /></section>
    {error && <ErrorBox message={error} retry={() => setRetry(n => n + 1)} />}
    {!data ? !error && <Loading /> : <div className={loading ? 'data-content updating' : 'data-content'} aria-busy={loading}>
      <div className="section-kicker"><span>{period === 'week'
        ? data.weeklyResetAt === null ? weeklyDescription : `${weeklyDescription} · расчётное начало ${dateTime(data.start, timezone, true)}`
        : `${dateOnly(data.start, timezone)} — ${dateOnly(data.end, timezone)}`}</span>{data.weeklyResetAt !== null && <span>{loading ? 'Обновляем…' : `${exact(totals!.calls)} ответов модели`} <span className="dot-separator">·</span> {timezone}</span>}</div>
      {data.weeklyResetAt === null ? <section className="panel">
        <Empty title="Граница текущего окна пока неизвестна">{config.remote.enabled?'Для общего отчёта время сброса должно совпадать на всех устройствах. Выберите отдельное устройство или период «7 дней».':'Статистика появится, когда в журналах Codex будет время следующего недельного сброса.'}</Empty>
      </section> : <>
      <div className="stats-grid">
        <section className={discounts ? 'stat-card featured with-discounts' : 'stat-card featured'}>
          <div className="stat-label">
            <span>{discounts ? 'Оценка API с учётом скидок' : 'Оценка по тарифам API'}</span>
            <span className="pill">USD · по режимам</span>
          </div>
          <CostDisplay totals={totals!} large />
          <p className="subscription-note">Эквивалент API, а не списание по подписке</p>
          <div className="cost-secondary">
            <div><span>В среднем за день</span><strong>{totals!.cost.priced ? usd(Number(totals!.cost.low) / data.days) : '—'}</strong></div>
            <div><span>Самый дорогой день</span><strong>{data.bestDay && totals!.cost.priced ? usd(data.bestDay.cost) : '—'}{data.bestDay && <small>{data.bestDay.day.split('-').reverse().slice(0, 2).join('.')}</small>}</strong></div>
          </div>
          <Sparkline values={values('cost')} />
        </section>
        {([
          ['Всего токенов', totals!.total, 'total', '#a79bff', 'Вход + выход'],
          ['Выход', totals!.output, 'output', '#47cbb0', 'Включая reasoning'],
          ['Чтение кэша', totals!.cached, 'cached', '#77afe9', 'В составе входных токенов'],
          ['Обычный вход', totals!.uncached, 'uncached', '#e6ab69', 'Без чтения и записи кэша'],
          ['Пользовательские чаты', totals!.chats, 'chats', '#da87ba', 'С событиями за период'],
          ['Запись кэша', totals!.write, 'write', '#a9ce76', 'В составе входных токенов'],
        ] as const).map(([label, number, key, color, hint]) => <section key={key} className="stat-card"><span className="stat-label">{key === 'chats' && filters.scope !== 'user' ? 'Чаты' : label}</span><strong className="stat-number" title={exact(number)}>{compact(number)}</strong><span className="stat-exact">{exact(number)}{key === 'output' && totals!.reasoning !== null && <span> · {compact(totals!.reasoning)} reasoning</span>}</span><span className="stat-hint">{hint}</span><Sparkline values={values(key)} color={color} /></section>)}
      </div>
      {(totals!.cost.unpriced > 0 || totals!.incomplete > 0 || data.coverage.missingUsage > 0) && <div className="notice warning"><span><strong>Есть неполные данные.</strong> {totals!.cost.unpriced > 0 && `${exact(totals!.cost.unpriced)} токенов без оценки API. `}{data.coverage.missingUsage > 0 && `У ${exact(data.coverage.missingUsage)} чатов нет подробного расхода: он не распределён по графику. `}{data.coverage.unmatchedTotals > 0 && `Итоги каталога без событий: ${exact(data.coverage.unmatchedTotals)} токенов. `}Подробности доступны в диагностике.</span></div>}
      <Panel title={`${metricNames[metric]} ${data.bucket === 'hour' ? 'по часам' : data.bucket === 'week' ? 'по неделям' : data.bucket === 'month' ? 'по месяцам' : 'по дням'}`} subtitle={`${bucketNames[data.bucket]} · ${config.settings.timezone}${!table && (data.bucket === 'hour' || data.bucket === 'day') ? ' · нажмите столбец, чтобы открыть чаты дня' : ''}`} actions={<div className="segmented"><button className={!table ? 'selected' : ''} aria-pressed={!table} onClick={() => setTable(false)}>График</button><button className={table ? 'selected' : ''} aria-pressed={table} onClick={() => setTable(true)}>Таблица</button></div>} className="chart-panel">
        <div className="metric-tabs" aria-label="Показатель">{(Object.keys(metricNames) as Metric[]).map(m => <button key={m} className={metric === m ? 'active' : ''} aria-pressed={metric === m} onClick={() => setMetric(m)}>{metricNames[m]}</button>)}</div>
        {!data.totals.calls ? <Empty title="За этот период нет событий расхода">Выберите другой период или фильтры. Если история ещё импортируется, данные появятся автоматически.</Empty> : table ? <div className="table-scroll"><table><thead><tr><th>Интервал</th><th>Модель</th><th>Все токены</th><th>Вход</th><th>Выход</th><th>Чтение кэша</th><th>Запись кэша</th><th>Оценка API</th></tr></thead><tbody>{data.series.flatMap(point => Object.entries(point.models).map(([model, t]) => <tr key={`${point.key}-${model}`}><td>{data.bucket === 'day' || data.bucket === 'hour' ? <button className="text-button" onClick={() => onDay(point.key.slice(0, 10))}>{point.label}</button> : point.label}</td><td className="model-cell">{model}</td><td>{exact(t.total)}</td><td>{exact(t.input)}</td><td>{exact(t.output)}</td><td>{exact(t.cached)}</td><td>{exact(t.write)}</td><td title={costNote(t)}>{costValue(t.cost, t.calls)}{t.cost.unpriced > 0 && <span className="amber"> *</span>}</td></tr>))}</tbody></table></div> : <Chart overview={data} metric={metric} onDay={onDay} />}
        <div className="chart-footnote"><span>{metric === 'cost' ? 'Столбцы показывают нижнюю границу оценки. Диапазон и неполные тарифы — в подсказках.' : 'Кэш входит во вход, reasoning — в выход. Подкатегории не прибавляются повторно.'}</span><span>{config.prices.liteLlmUpdatedAt === undefined ? `Снимок цен от ${config.prices.verifiedAt}` : `Последнее добавление тарифа · ${dateOnly(config.prices.liteLlmUpdatedAt, config.settings.timezone)}`}</span></div>
      </Panel>
      <div className="two-columns"><BreakdownPanel title="По моделям" rows={data.byModel} metric={metric} onFilter={model => setFilters({ ...filters, model })} /><BreakdownPanel title="По проектам" rows={data.byProject} metric={metric} onFilter={project => setFilters({ ...filters, project })} /></div>
      </>}
    </div>}
  </div>;
}
