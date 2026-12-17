import { useEffect, useRef, useState } from 'react';
import { DateTime } from 'luxon';
import type { HistoryPage, HistoryRow, ModelModes, ThreadDetail, Totals } from '../shared/types';
import { ApiError, api, query, type Config } from './api';
import { costNote, costValue, dateTime, duration, exact, speedLabels, speedPresentation, warningLabels } from './format';
import { FilterSelects, type Filters } from './Overview';
import { CostDisplay, Empty, ErrorBox, Icon, Loading, Origins, Panel, TokenTable } from './ui';

function ModelNames({ models, modes, fallback, separator = ', ' }: {
  models: string[]; modes: ModelModes; fallback: string; separator?: string;
}) {
  if (!models.length) return fallback;
  return models.map((model, index) => {
    const { badge, tooltip } = speedPresentation(Object.hasOwn(modes, model) ? modes[model] : undefined);
    return <span key={model}>{index > 0 && separator}<span className={tooltip ? 'model-with-mode-help' : undefined} title={tooltip}>
      {model}{badge && <span className={`model-speed-badge ${badge}`}>{speedLabels[badge]}</span>}
    </span></span>;
  });
}

function CostHeaders({ showOriginal }: { showOriginal: boolean }) {
  return <><th>Оценка API</th>{showOriginal && <th>Оценка API без скидки</th>}</>;
}

function CostCells({ totals, showOriginal }: { totals: Totals; showOriginal: boolean }) {
  const note = costNote(totals);
  const warning = totals.cost.unpriced > 0 && <span className="amber"> *</span>;
  return <>
    <td title={note}>{costValue(totals.discountedCost ?? totals.cost, totals.calls)}{warning}</td>
    {showOriginal && <td className="original-cost" title={note}>{costValue(totals.cost, totals.calls)}{warning}</td>}
  </>;
}

function Row({ row, timezone, onOpen }: { row: HistoryRow; timezone: string; onOpen: () => void }) {
  return <button className="history-row" onClick={onOpen} aria-label={`Детали: ${row.thread.title}`}>
    <span className="history-main"><span className="history-title">{row.thread.title || 'Без названия'}{row.active && <span className="pill live">Выполняется</span>}</span><span className="history-meta"><span className="project-name" title={row.thread.cwd}>{row.thread.project}</span><span>·</span><span>{dateTime(row.thread.lastMessageAt ?? row.thread.catalogAt, timezone, true)}</span>{row.thread.lastMessageAt === null && <span className="amber">по каталогу</span>}{row.thread.archived && <span className="tag">Архив</span>}{row.children > 0 && <span className="tag">{row.children} подаг.</span>}<Origins origins={row.thread.origins} /></span><span className="history-models"><ModelNames models={row.totals.models} modes={row.modelModes} fallback={row.thread.model || "Модель неизвестна"} separator=" · " />{row.warnings.length > 0 && <span className="warning-dot" title={row.warnings.map(w => warningLabels[w] || w).join(' · ')} aria-label="Неполные данные" />}</span><span className="history-mobile-tokens">{exact(row.totals.total)} токенов за чат</span></span>
    <span className="history-duration"><strong>{duration(row.duration)}</strong><small>{row.unknownDuration ? 'Есть ходы без времени' : 'Время ходов'}</small></span>
    <span className="history-tokens"><strong>{exact(row.totals.total)}</strong><small>токенов за чат</small></span>
    <span className="history-cost"><CostDisplay totals={row.totals} /></span><span className="row-chevron"><Icon name="arrow" size={16} /></span>
  </button>;
}
function Detail({ id, timezone, revision, close }: { id: string; timezone: string; revision: string; close: () => void }) {
  const [data, setData] = useState<ThreadDetail | null>(null);
  const showOriginal = !!data?.row.totals.discountedCost;
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [tab, setTab] = useState<'turns' | 'models' | 'agents'>('turns');
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    const overflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      if (event.key === 'Tab') {
        const items = dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input, select, textarea, [tabindex="0"]');
        if (!items?.length) return;
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', key);
    return () => { document.body.style.overflow = overflow; window.removeEventListener('keydown', key); previous?.focus(); };
  }, [close]);
  useEffect(() => {
    const controller = new AbortController(); setError('');
    api<ThreadDetail>(`thread/${encodeURIComponent(id)}`, undefined, controller.signal).then(setData).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [id, retry, revision]);
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}><div className="detail-modal" role="dialog" aria-modal="true" aria-labelledby="detail-title" ref={dialogRef}>
    <div className="modal-heading"><div><span className="eyebrow">Локальные данные · за весь чат</span><h2 id="detail-title">{data?.row.thread.title || 'Детали чата'}</h2></div><button ref={closeRef} className="icon-button" onClick={close} aria-label="Закрыть детали"><Icon name="close" /></button></div>
    {error ? <ErrorBox message={error} retry={() => setRetry(n => n + 1)} /> : !data ? <Loading /> : <div className="modal-content">
      <div className="detail-summary"><div><span>Оценка API</span><CostDisplay totals={data.row.totals} /></div><div><span>Время выполнения ходов</span><strong>{duration(data.row.duration)}</strong><small>{data.row.active ? 'Есть выполняющийся ход' : data.row.unknownDuration ? 'Часть длительностей неизвестна' : 'Без пауз между сообщениями'}</small></div><div><span>{data.row.thread.lastMessageAt === null ? 'Активность по каталогу' : 'Последнее сообщение'}</span><strong>{dateTime(data.row.thread.lastMessageAt ?? data.row.thread.catalogAt, timezone)}</strong><small>{timezone}</small></div></div>
      <div className="detail-project"><span className="pill">{data.row.thread.project}</span><Origins origins={data.row.thread.origins} /><code>{data.row.thread.cwd}</code></div>
      {data.row.warnings.length > 0 && <div className="notice warning"><span>{data.row.warnings.map(w => warningLabels[w] || w).join(' · ')}</span></div>}
      <TokenTable totals={data.row.totals} />
      <p className="fine-print">Время родительских ходов уже включает ожидание подагентов; длительности агентов повторно не прибавлены. Ожидание инструментов и подтверждений внутри хода может входить в измерение.</p>
      <div className="detail-tabs segmented">{([['turns', `Ходы · ${data.turns.length}`], ['models', `Модели · ${data.byModel.length}`], ['agents', `Подагенты · ${data.agents.length}`]] as const).map(([key, label]) => <button key={key} className={tab === key ? 'selected' : ''} aria-pressed={tab === key} onClick={() => setTab(key)}>{label}</button>)}</div>
      {tab === 'turns' && (data.turns.length ? <div className="table-scroll"><table>
        <thead><tr><th>Начало хода</th><th>Состояние</th><th>Длительность</th><th>Токены</th><th>Модели</th><CostHeaders showOriginal={showOriginal} /></tr></thead>
        <tbody>{data.turns.map(turn => <tr key={turn.id}>
          <td>{dateTime(turn.start, timezone, true)}</td>
          <td>{({ inProgress: 'Выполняется', completed: 'Завершён', interrupted: 'Прерван', failed: 'Ошибка' } as Record<string, string>)[turn.status] || turn.status || 'Неизвестно'}</td>
          <td>{duration(turn.duration)}</td><td>{exact(turn.totals.total)}</td>
          <td className="model-cell"><ModelNames models={turn.totals.models} modes={turn.modelModes} fallback="—" /></td>
          <CostCells totals={turn.totals} showOriginal={showOriginal} />
        </tr>)}</tbody>
      </table></div> : <Empty title="Нет данных о ходах">Общий расход может быть известен без детализации длительности.</Empty>)}
      {tab === 'models' && (data.byModel.length ? <div className="table-scroll"><table>
        <thead><tr><th>Модель</th><th>Все токены</th><th>Вход</th><th>Выход</th><th>Чтение кэша</th><th>Запись кэша</th><CostHeaders showOriginal={showOriginal} /></tr></thead>
        <tbody>{data.byModel.map(row => <tr key={row.id}>
          <td className="model-cell"><ModelNames models={[row.name]} modes={data.row.modelModes} fallback="—" /></td>
          <td>{exact(row.totals.total)}</td><td>{exact(row.totals.input)}</td><td>{exact(row.totals.output)}</td>
          <td>{exact(row.totals.cached)}</td><td>{exact(row.totals.write)}</td>
          <CostCells totals={row.totals} showOriginal={showOriginal} />
        </tr>)}</tbody>
      </table></div> : <Empty title="Модели не определены">В журнале нет подробных событий расхода.</Empty>)}
      {tab === 'agents' && (data.agents.length ? <div className="agent-list">
        {data.agents.map(agent => <details className="agent-detail" key={agent.thread.id}>
          <summary>
            <span>{agent.thread.title || 'Подагент'}<small><ModelNames models={agent.totals.models} modes={agent.modelModes} fallback="Модель неизвестна" /></small></span>
            {showOriginal ? <span className="agent-costs">
              <span><small>Оценка API</small>{costValue(agent.totals.discountedCost ?? agent.totals.cost, agent.totals.calls)}</span>
              <span className="original-cost"><small>Оценка API без скидки</small>{costValue(agent.totals.cost, agent.totals.calls)}</span>
            </span> : <span>{costValue(agent.totals.cost, agent.totals.calls)}</span>}
          </summary>
          <Origins origins={agent.thread.origins} /><TokenTable totals={agent.totals} />
          <p className="fine-print">Собственный расход подагента · время: {duration(agent.duration)} · {costNote(agent.totals)}</p>
        </details>)}
      </div> : <Empty title="Подагентов нет">В выбранных данных не обнаружены дочерние чаты.</Empty>)}
      <p className="fine-print">ID чата: <code>{data.row.thread.id}</code> · Полные сообщения и вывод инструментов не сохраняются в индексе статистики.</p>
    </div>}
  </div></div>;
}
export function History({ config, filters, setFilters, revision, activityDay, clearDay, device }: { device:string; config: Config; filters: Filters; setFilters: (f: Filters) => void; revision: string; activityDay: string; clearDay: () => void }) {
  const [search, setSearch] = useState(''), [debounced, setDebounced] = useState('');
  const [archived, setArchived] = useState('all'), [from, setFrom] = useState(''), [to, setTo] = useState('');
  const [page, setPage] = useState<HistoryPage | null>(null), [error, setError] = useState('');
  const [loading, setLoading] = useState(false), [expired, setExpired] = useState(false), [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState(revision), [selected, setSelected] = useState<string | null>(null);
  const generation = useRef(0);
  const moreController = useRef<AbortController | null>(null);
  const closeDetail = useRef(() => setSelected(null)).current;
  useEffect(() => { const timer = setTimeout(() => setDebounced(search), 300); return () => clearTimeout(timer); }, [search]);
  const fromMs = from ? DateTime.fromISO(from, { zone: config.settings.timezone }).startOf('day').toMillis() : undefined;
  const toMs = to ? DateTime.fromISO(to, { zone: config.settings.timezone }).endOf('day').toMillis() : undefined;
  const params = query({ ...filters, search: debounced, archived, from: fromMs, to: toMs, activityDay });
  useEffect(()=>setSelected(null),[device]);
  const invalidRange = !!from && !!to && from > to;
  useEffect(() => {
    const controller = new AbortController(); moreController.current?.abort(); const current = ++generation.current;
    setPage(null); setError(''); setExpired(false); setSnapshot(revision);
    if (invalidRange) { setLoading(false); return; }
    setLoading(true);
    api<HistoryPage>(`history?${params}`, undefined, controller.signal).then(setPage).catch(e => { if (!controller.signal.aborted) setError(e.message); }).finally(() => { if (current === generation.current && !controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); moreController.current?.abort(); };
    // The list keeps a snapshot when dataVersion changes; only explicit refresh loads it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, refresh, invalidRange, device]);
  async function loadMore() {
    if (!page?.nextCursor || loading) return;
    const current = generation.current, controller = new AbortController(); moreController.current = controller;
    setLoading(true); setError('');
    try {
      const next = await api<HistoryPage>(`history?${params}&${query({ cursor: page.nextCursor })}`, undefined, controller.signal);
      if (current !== generation.current) return;
      setPage(previous => previous ? { ...next, items: [...previous.items, ...next.items] } : next);
    } catch (e) {
      if (!controller.signal.aborted && current === generation.current) { setError((e as Error).message); if (e instanceof ApiError && e.status === 410) setExpired(true); }
    } finally { if (current === generation.current) setLoading(false); }
  }
  return <div className="view-content">
    <section className="history-intro"><div><h1>История чатов</h1><p>Последние сообщения сверху. Токены, время и стоимость — за весь чат.</p></div><span className="pill">{page ? `${exact(page.total)} чатов` : config.settings.wsl?.enabled !== false ? 'Windows + WSL' : 'Windows'}</span></section>
    <section className="filter-panel history-filters"><label className="search-field"><Icon name="search" /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Поиск по названию чата" aria-label="Поиск по названию чата" />{search && <button className="clear-search" onClick={() => setSearch('')} aria-label="Очистить поиск"><Icon name="close" size={14} /></button>}</label><FilterSelects value={filters} change={setFilters} config={config} /><div className="date-filters"><label>Последнее сообщение с<input aria-label="Последнее сообщение с даты" type="date" value={from} onChange={e => setFrom(e.target.value)} /></label><label>по<input aria-label="Последнее сообщение по дату" type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} /></label><label>Архив<select aria-label="Архивные чаты" value={archived} onChange={e => setArchived(e.target.value)}><option value="all">Включая архив</option><option value="yes">Только архив</option><option value="no">Без архива</option></select></label>{(from || to) && <button className="text-button" onClick={() => { setFrom(''); setTo(''); }}>Сбросить даты</button>}</div></section>
    {activityDay && <div className="notice"><span>Чаты с расходом за <strong>{activityDay.split('-').reverse().join('.')}</strong>. Показатели строк — за весь чат.</span><button className="text-button" onClick={clearDay}>Убрать фильтр</button></div>}
    {invalidRange && <ErrorBox message="Дата начала должна быть раньше даты окончания." />}
    {(snapshot !== revision || expired) && <div className="notice new-data"><span>{expired ? 'Срок снимка списка истёк. Обновите его, чтобы продолжить.' : 'Есть обновления. Порядок уже загруженных чатов сохранён.'}</span><button className="button small primary" onClick={() => setRefresh(n => n + 1)}>Обновить список</button></div>}
    {error && <ErrorBox message={expired ? 'Список больше нельзя дополнить по старому снимку.' : error} retry={expired ? undefined : () => page?.nextCursor ? void loadMore() : setRefresh(n => n + 1)} />}
    {!page ? !invalidRange && loading && <Loading /> : <Panel title="Последние чаты" subtitle="Время выполнения ходов исключает паузы между сообщениями; дата из каталога помечена отдельно." className="history-panel">
      {!page.items.length ? <Empty title="Чаты не найдены">Измените поиск, период или фильтры. Проверьте источник данных в настройках, если импорт уже завершён.</Empty> : <div className="history-list">{page.items.map(row => <Row key={row.thread.id} row={row} timezone={config.settings.timezone} onOpen={() => setSelected(row.thread.id)} />)}</div>}
      <div className="history-pagination">{page.nextCursor ? <button className="button load-more" onClick={() => void loadMore()} disabled={loading || expired}>{loading ? <><span className="spinner" />Загрузка…</> : 'Загрузить ещё'}{!loading && <span>+30</span>}</button> : page.items.length > 0 && <span className="end-list"><Icon name="check" size={16} />Все чаты по фильтрам загружены</span>}<span className="fine-print">Показано {exact(page.items.length)} из {exact(page.total)} · {config.settings.timezone}</span></div>
    </Panel>}
    {selected && <Detail key={selected} id={selected} timezone={config.settings.timezone} revision={revision} close={closeDetail} />}
  </div>;
}
