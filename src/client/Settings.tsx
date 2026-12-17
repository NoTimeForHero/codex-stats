import { useState } from 'react';
import { RemoteSettings } from './RemoteSettings';
import { discounts, type DiscountOverrides } from '../shared/discounts';
import type { Settings as UserSettings } from '../shared/types';
import { api, type Config, type Status, type WslDiscovery } from './api';
import { dateTime, duration, exact, speedLabels } from './format';
import { Empty, ErrorBox, Icon, Panel } from './ui';
import { UpdateSettings, type DesktopUpdates } from './Updates';

const issueLabels: Record<string, string> = {
  no_usage: 'Нет подробных событий расхода', unknown_tokens: 'Неизвестное число токенов',
  invalid_cache: 'Категории кэша не сходятся со входом', unknown_format: 'Неизвестный формат записи',
  missing_timestamp: 'Нет времени события', counter_reset: 'Сброс накопительного счётчика',
  checkpoint_conflict: 'Расхождение контрольных счётчиков', source_folder_read_error: 'Не удалось прочитать папку источника',
  file_read_error: 'Не удалось прочитать журнал', source_replaced: 'Журнал был заменён или усечён',
  duplicate_conflict: 'Повторный ответ с разными счётчиками', invalid_json: 'Повреждённая JSON-строка',
  line_too_large: 'Пропущена слишком большая строка', origin_unknown: 'Неизвестное происхождение чата',
  source_unavailable: 'Исходные данные недоступны', usage_mismatch: 'Расход не совпал с контрольным итогом',
  thread_total_mismatch: 'Расхождение с итогом чата', turn_total_mismatch: 'Расхождение с итогом хода',
  catalog_read_error: 'Не удалось прочитать каталог', unsupported_schema: 'Неизвестная схема базы',
  state_schema_unsupported: 'Неизвестная схема базы Codex', gui_counter_lag: 'Счётчик GUI отстаёт от согласованных событий расхода',
  fork_counter_baseline: 'Унаследованный счётчик форка использован как исходная граница', legacy_unverified: 'Старый формат: контрольный итог не подтверждён',
  incomplete_zstd: 'Сжатый журнал не дописан или повреждён', reconciliation_mismatch: 'Сумма событий не совпала с контрольным счётчиком',
  state_db_missing: 'База каталога Codex не найдена', history_schema_unsupported: 'Не удалось прочитать схему истории ходов',
  gui_catalog_unsupported: 'Не удалось прочитать каталог хостов GUI',
  wsl_discovery_error: 'Не удалось обнаружить дистрибутивы WSL', wsl_source_unavailable: 'Источник WSL недоступен',
  wsl_stopped: 'Дистрибутив WSL остановлен', source_conflict: 'Расхождение между копиями источников',
  wsl_path_unsupported: 'Не удалось сопоставить путь журнала WSL',
  cross_source_usage_conflict: 'Копии ответа содержат разные счётчики', cross_source_account_conflict: 'Копии чата содержат разные аккаунты',
  cross_source_owner_conflict: 'Разные владельцы одного ответа',
  cross_source_overlap_unverified: 'Неподтверждённое пересечение старых счётчиков; оставлена частичная оценка',
};
const rate = (value: number) => new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value);
export function Settings({ config, status, onSaved, onSync, onRefreshPrices, updates, appVersion, packageVersion }: {
  config: Config; status: Status | null; onSaved: (settings: UserSettings) => Promise<void>;
  onSync: () => Promise<void>; onRefreshPrices: () => Promise<boolean>;
  updates: DesktopUpdates; appVersion: string; packageVersion: string;
}) {
  const [tab, setTab] = useState<'general' | 'remote' | 'prices' | 'diagnostics'>('general');
  const [discountEdits, setDiscountEdits] = useState<DiscountOverrides>({});
  const overrides = { ...config.settings.discounts, ...discountEdits };
  const discountsChanged = discounts.some(({ id }) => overrides[id] !== config.settings.discounts?.[id]);
  const [sourcePath, setSourcePath] = useState(config.settings.sourcePath), [timezone, setTimezone] = useState(config.settings.timezone);
  const [aliases, setAliases] = useState(Object.entries(config.settings.aliases).map(([from, to]) => ({ from, to })));
  const [includeCli, setIncludeCli] = useState(config.settings.includeCli !== false);
  const [wslEnabled, setWslEnabled] = useState(config.settings.wsl?.enabled !== false);
  const [manualWsl, setManualWsl] = useState(!!config.settings.wsl?.sources.length);
  const [wslSources, setWslSources] = useState(config.settings.wsl?.sources || []);
  const [distros, setDistros] = useState<WslDiscovery['distros'] | null>(null);
  const [discovering, setDiscovering] = useState(false), [wslError, setWslError] = useState('');
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState('');
  const [refreshingPrices, setRefreshingPrices] = useState(false);
  const [priceRefresh, setPriceRefresh] = useState<{ message: string; error?: boolean } | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const report = status?.report;
  const issueCounts = Object.entries((report?.issues || []).reduce<Record<string, number>>((sum, issue) => {
    sum[issue.code] = (sum[issue.code] || 0) + issue.count; return sum;
  }, {}));
  async function discoverWsl() {
    setDiscovering(true); setWslError('');
    try { setDistros((await api<WslDiscovery>('wsl')).distros); }
    catch (e) { setWslError((e as Error).message); }
    finally { setDiscovering(false); }
  }
  async function persist(settings: UserSettings, message: string) {
    setSaving(true); setError(''); setSaved('');
    try {
      const response = await api<{ settings: UserSettings }>('settings', settings);
      await onSaved(response.settings);
      setSaved(message);
    } catch (e) { setError((e as Error).message); } finally { setSaving(false); }
  }
  async function save(event: React.FormEvent) {
    event.preventDefault(); setError(''); setSaved('');
    const normalized: Record<string, string> = {};
    for (const alias of aliases) {
      if (!alias.from.trim() && !alias.to) continue;
      if (!alias.from.trim() || !alias.to) { setError('Для каждого сопоставления укажите алиас и тарифную модель.'); return; }
      if (Object.hasOwn(normalized, alias.from.trim())) { setError(`Алиас «${alias.from.trim()}» указан дважды.`); return; }
      normalized[alias.from.trim()] = alias.to;
    }
    if (!sourcePath.trim()) { setError('Укажите папку источника Codex.'); return; }
    const sources = manualWsl ? wslSources.map(source => ({ distro: source.distro.trim(), path: source.path.trim() })) : [];
    if (wslEnabled && manualWsl && !sources.length) { setError('Добавьте дистрибутив WSL или выберите автоматическое обнаружение.'); return; }
    if (sources.some(source => !source.distro)) { setError('Укажите имя каждого дистрибутива WSL.'); return; }
    if (new Set(sources.map(source => `${source.distro.toLowerCase()}\0${source.path}`)).size !== sources.length) { setError('Один источник WSL указан несколько раз.'); return; }
    try { new Intl.DateTimeFormat('ru-RU', { timeZone: timezone }).format(); } catch { setError('Укажите существующий часовой пояс IANA, например Europe/Moscow.'); return; }
    await persist({ ...config.settings, sourcePath: sourcePath.trim(), timezone, aliases: normalized, includeCli, wsl: { enabled: wslEnabled, sources } },
      'Настройки сохранены. Показатели пересчитаны. Источники обновятся при следующем импорте.');
  }
  async function rebuild() {
    setRebuilding(true); setError(''); setSaved(''); setConfirmRebuild(false);
    try { const result = await api<{ started: boolean }>('rebuild', {}); setSaved(result.started ? 'Повторный импорт запущен. Прогресс виден в верхней панели.' : 'Импорт уже выполняется.'); await onSync(); }
    catch (e) { setError((e as Error).message); } finally { setRebuilding(false); }
  }
  async function refreshPrices() {
    setRefreshingPrices(true);
    setPriceRefresh(null);
    try {
      const changed = await onRefreshPrices();
      setPriceRefresh({ message: changed ? 'Новые тарифы добавлены. Оценки стоимости пересчитаны.' : 'Каталог LiteLLM проверен. Новых тарифов нет.' });
    } catch (e) {
      setPriceRefresh({ message: (e as Error).message, error: true });
    } finally {
      setRefreshingPrices(false);
    }
  }
  return <div className="view-content">
    <section className="history-intro"><div><h1>Настройки и данные</h1><p>Источники Windows и WSL, прозрачные тарифы и качество импорта.</p></div></section>
    <div className="segmented settings-tabs">{([['general', 'Основное'], ['remote', 'Удалённый сервер'], ['prices', 'Тарифы API'], ['diagnostics', 'Диагностика']] as const).map(([key, label]) => <button key={key} className={tab === key ? 'selected' : ''} onClick={() => setTab(key)} aria-pressed={tab === key}>{label}{key === 'diagnostics' && report && (report.issues.length > 0 || report.missing > 0) && <span className="warning-dot" />}</button>)}</div>
    {error && <ErrorBox message={error} />}{saved && <div className="notice success" role="status"><Icon name="check" /><span>{saved}</span></div>}
    {tab === 'remote' && <RemoteSettings config={config} status={status} refresh={()=>onSaved(config.settings)} sync={onSync}/>}
    {tab === 'general' && <UpdateSettings updates={updates} appVersion={appVersion} packageVersion={packageVersion} timezone={config.settings.timezone} />}
    {tab === 'general' && <form onSubmit={event => void save(event)} className="settings-form">
      <Panel title="Windows и календарь" subtitle="Источники читаются без изменений. Полные сообщения в индекс не копируются.">
        <label className="form-field">Папка Codex в Windows<input value={sourcePath} onChange={e => setSourcePath(e.target.value)} spellCheck={false} required placeholder="C:\Users\имя\.codex" /><small>Корень CODEX_HOME с локальными базами и папками sessions / archived_sessions.</small></label>
        <label className="form-field">Часовой пояс<input value={timezone} onChange={e => setTimezone(e.target.value)} list="timezones" spellCheck={false} required /><datalist id="timezones"><option value="Europe/Moscow" /><option value="Europe/London" /><option value="Europe/Berlin" /><option value="Asia/Yekaterinburg" /><option value="Asia/Novosibirsk" /><option value="Asia/Vladivostok" /><option value="UTC" /></datalist><small>Определяет полночь, календарные периоды и даты сообщений. Сегодня + 6 предыдущих дней = период «7 дней».</small></label>
      </Panel>
      <Panel title="Codex CLI">
        <label className="checkbox-field"><input type="checkbox" checked={includeCli} onChange={e => setIncludeCli(e.target.checked)} /><span>Учитывать Codex CLI</span></label>
        <p className="fine-print">Добавляет в обзор и историю сессии терминала и codex exec из подключённых папок Windows и WSL.</p>
      </Panel>
      <Panel title="WSL" subtitle="Локальные журналы Codex в дистрибутивах WSL на этом компьютере." actions={<button className="button small" type="button" onClick={() => void discoverWsl()} disabled={discovering}>{discovering ? <><span className="spinner" />Поиск…</> : 'Найти дистрибутивы'}</button>}>
        <label className="checkbox-field"><input type="checkbox" checked={wslEnabled} onChange={e => setWslEnabled(e.target.checked)} /><span>Учитывать расход из WSL</span></label>
        <p className="fine-print wsl-help">Читаются только работающие пользовательские дистрибутивы. Остановленные дистрибутивы автоматически не запускаются.</p>
        {wslError && <ErrorBox message={`Не удалось получить список WSL: ${wslError}`} retry={() => void discoverWsl()} />}
        {distros !== null && <div className="wsl-discovery" aria-live="polite">{distros.length ? distros.map(distro => <div className="wsl-distro" key={distro.distro}><span>{distro.distro}</span><span className={`source-state ${distro.running ? 'available' : 'unavailable'}`}><i />{distro.running ? 'Работает' : 'Остановлен'}</span>{manualWsl && <button className="text-button" type="button" onClick={() => setWslSources(list => [...list, { distro: distro.distro, path: '' }])} disabled={!wslEnabled || wslSources.some(source => source.distro === distro.distro && !source.path)}>Добавить</button>}</div>) : <p className="fine-print">Пользовательские дистрибутивы WSL не обнаружены.</p>}</div>}
        <fieldset className="wsl-mode" disabled={!wslEnabled}><legend>Выбор источников</legend><label className="checkbox-field"><input type="radio" name="wsl-mode" checked={!manualWsl} onChange={() => setManualWsl(false)} /><span>Автоматически — работающие дистрибутивы, папка ~/.codex</span></label><label className="checkbox-field"><input type="radio" name="wsl-mode" checked={manualWsl} onChange={() => setManualWsl(true)} /><span>Указать дистрибутивы и папки вручную</span></label>
          {manualWsl && <><div className="alias-list wsl-source-list">{wslSources.map((source, index) => <div className="alias-row" key={index}><label>Дистрибутив<input aria-label={`Дистрибутив WSL ${index + 1}`} value={source.distro} list="wsl-distros" placeholder="Ubuntu" onChange={e => setWslSources(list => list.map((item, i) => i === index ? { ...item, distro: e.target.value } : item))} spellCheck={false} /></label><label>Папка Codex в Linux<input aria-label={`Папка Codex WSL ${index + 1}`} value={source.path} placeholder="~/.codex (по умолчанию)" onChange={e => setWslSources(list => list.map((item, i) => i === index ? { ...item, path: e.target.value } : item))} spellCheck={false} /></label><button className="icon-button" type="button" aria-label={`Удалить источник WSL ${index + 1}`} onClick={() => setWslSources(list => list.filter((_, i) => i !== index))}><Icon name="close" /></button></div>)}</div><datalist id="wsl-distros">{distros?.map(distro => <option key={distro.distro} value={distro.distro} />)}</datalist><button className="button small wsl-add" type="button" onClick={() => setWslSources(list => [...list, { distro: '', path: '' }])}>+ Добавить источник</button><p className="fine-print">Оставьте путь пустым для ~/.codex пользователя дистрибутива или укажите абсолютный Linux-путь к своему CODEX_HOME.</p></>}
        </fieldset>
        <div className="notice"><span>Общие ответы, чаты и ходы из Windows и WSL учитываются один раз. Облачные задачи и другие SSH-хосты без локального источника остаются вне покрытия.</span></div>
      </Panel>
      <Panel title="Явные сопоставления моделей" subtitle="Только если вы знаете, какому публичному тарифу соответствует алиас. Неизвестные модели автоматически не сопоставляются." actions={<button className="button small" type="button" onClick={() => setAliases(list => [...list, { from: '', to: '' }])}>+ Добавить</button>}>
        {!aliases.length && <p className="muted compact-empty">Сопоставлений нет. Используются только точные API ID из снимка тарифов.</p>}
        <div className="alias-list">{aliases.map((alias, index) => <div className="alias-row" key={index}><label>Алиас в журнале<input aria-label={`Алиас ${index + 1}`} value={alias.from} list="observed-models" placeholder="Например, внутренний ID" onChange={e => setAliases(list => list.map((a, i) => i === index ? { ...a, from: e.target.value } : a))} /></label><span className="alias-arrow">→</span><label>Публичная тарифная модель<select aria-label={`Тариф для алиаса ${index + 1}`} value={alias.to} onChange={e => setAliases(list => list.map((a, i) => i === index ? { ...a, to: e.target.value } : a))}><option value="">Выберите модель</option>{config.prices.models.map(model => <option key={model.id}>{model.id}</option>)}</select></label><button className="icon-button" type="button" aria-label={`Удалить сопоставление ${index + 1}`} onClick={() => setAliases(list => list.filter((_, i) => i !== index))}><Icon name="close" /></button></div>)}</div><datalist id="observed-models">{config.options.models.map(m => <option key={m} value={m} />)}</datalist>
      </Panel>
      <div className="save-settings"><span className="fine-print">Настройки хранятся на этом компьютере.</span><button className="button primary" type="submit" disabled={saving}>{saving ? 'Сохраняем…' : 'Сохранить настройки'}</button></div>
    </form>}
    {tab === 'prices' && <>
      <Panel title="Скидки подписки ChatGPT" subtitle="Скидки действуют на всю историю чатов. Чтобы применить их на странице «Обзор», включите «Выводить с учётом скидок».">
        <div className="discount-settings">
          <div className="discount-options">
            {discounts.map(rule => {
              const state = overrides[rule.id] ?? null;
              const label = state === null
                ? (rule.enabledByDefault ? 'Не задана · По умолчанию включена' : 'Не задана · По умолчанию выключена')
                : (state ? 'Включена' : 'Выключена');
              return <label className="checkbox-field discount-option" key={rule.id}>
                <input type="checkbox" checked={state === true} disabled={saving}
                  ref={input => { if (input) input.indeterminate = state === null; }}
                  onChange={() => {
                    setSaved('');
                    setDiscountEdits(previous => ({ ...previous, [rule.id]: state === null ? true : state ? false : null }));
                  }} />
                <span><strong>{rule.name}</strong> <span className="pill">Тариф API ÷ {rule.divisor}</span>
                  <small aria-live="polite">{label}</small>
                </span>
              </label>;
            })}
          </div>
          <button type="button" className="button primary" disabled={!discountsChanged || saving}
            onClick={() => void persist({ ...config.settings, discounts: overrides }, 'Скидки сохранены. Стоимость в истории чатов пересчитана.')}>
            {saving ? 'Сохраняем…' : 'Сохранить скидки'}
          </button>
        </div>
      </Panel>
      <Panel title="Снимок тарифов API" subtitle={`${config.prices.scenario} · ${config.prices.currency} за 1 млн токенов`} actions={<div className="price-actions">
        <button className="button small" type="button" onClick={() => void refreshPrices()} disabled={refreshingPrices}>
          {refreshingPrices ? <><span className="spinner" aria-hidden="true" />Проверяем LiteLLM…</> : <><Icon name="refresh" size={15} />Обновить тарифы</>}
        </button>
        <a className="button small" href={config.prices.source} target="_blank" rel="noreferrer">Прайс OpenAI ↗</a>
      </div>}>
        {priceRefresh && (priceRefresh.error ? <ErrorBox message={priceRefresh.message} /> :
          <div className="notice success" role="status"><Icon name="check" /><span>{priceRefresh.message}</span></div>)}
        <div className="notice"><span>Вся выбранная история пересчитывается по одному снимку цен. Это оценка API-эквивалента, а не исторический счёт и не стоимость вашей подписки ChatGPT.</span></div>
        <div className="table-scroll"><table><thead><tr><th>Точная модель</th><th>Режим</th><th>Вход</th><th>Чтение кэша</th><th>Запись 30 мин</th><th>Запись 12 ч</th><th>Выход</th><th>Порог контекста</th></tr></thead>
          <tbody>{config.prices.models.flatMap(model => (['standard', 'fast', 'ultrafast'] as const).map(mode => {
            const tariff = mode === 'standard' ? model : model.accelerated?.[mode];
            if (!tariff) return null;
            return <tr key={model.id + ':' + mode}><td className="model-cell">{model.id}</td><td>{speedLabels[mode]}</td><td>{rate(tariff.input)}</td><td>{tariff.cached === null ? '—' : rate(tariff.cached)}</td><td>{tariff.write30 === null ? '—' : rate(tariff.write30)}</td><td>{tariff.write12 === null ? '—' : rate(tariff.write12)}</td><td>{rate(tariff.output)}</td><td>{tariff.threshold === null ? '—' : exact(tariff.threshold)}</td></tr>;
          }))}</tbody></table></div>
        {config.prices.liteLlmUpdatedAt !== undefined && <p className="fine-print">Последнее добавление тарифов из <a href="https://models.litellm.ai/" target="_blank" rel="noreferrer">LiteLLM</a> · {dateTime(config.prices.liteLlmUpdatedAt, config.settings.timezone)}</p>}
        <p className="fine-print">{config.prices.note}</p><p className="fine-print">Длинный контекст оценивается по входу отдельного вызова; для Standard у GPT-5.5 повышенные ставки применяются ко всей сессии. Если срок записи кэша неизвестен, показывается диапазон. Reasoning уже входит в выход.</p><p className="fine-print">Версия: <code>{config.prices.version}</code>. Неизвестный тариф отмечается отдельно; расход не подменяется нулём.</p>
      </Panel>
      <Panel title="Как считается стоимость"><div className="formula">(обычный вход × ставка входа + чтение кэша × ставка чтения + запись кэша × ставка записи + выход × ставка выхода) / 1 000 000</div><p className="fine-print">Обычный вход = весь вход − чтение кэша − отдельно учтённая запись кэша. Для полностью известных категорий используется точная сумма. Встроенные инструменты, изображения, внешние сервисы и налоги в токенную оценку не входят.</p></Panel>
    </>}
    {tab === 'diagnostics' && <>
      <Panel title="Состояние импорта" subtitle="Неполное покрытие и предупреждения показаны явно." actions={<button className="button small" onClick={() => void onSync()} disabled={status?.running}><Icon name="refresh" size={15} />Обновить</button>}>
        {!report ? <Empty title="Импорт ещё не завершён">{status?.running ? `Этап: ${status.phase}. Прогресс виден в верхней панели.` : 'Проверьте путь источника и запустите обновление.'}</Empty> : <><dl className="diagnostics-grid">{[
          ['Последний импорт', dateTime(report.completedAt, config.settings.timezone)], ['Длительность импорта', report.durationMs < 1000 ? `${exact(report.durationMs)} мс` : duration(report.durationMs)],
          ['Журналы', exact(report.files)], ['Прочитано в этом цикле', exact(report.scanned)], ['Без изменений', exact(report.skipped)],
          ['Сжатые журналы', exact(report.compressed)], ['Недоступные журналы', exact(report.missing)], ['Чаты в индексе', exact(report.threads)],
          ['События расхода', exact(report.events)], ['Первое событие', dateTime(report.firstEvent, config.settings.timezone)],
          ['Последнее событие', dateTime(report.lastEvent, config.settings.timezone)], ['Ревизия', String(report.revision)],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl><div className="source-path"><span>Windows</span><code>{report.sourcePath}</code></div>{(report.missing > 0 || report.issues.length > 0 || report.sources?.some(source => !source.available)) && <div className="notice warning"><span>Есть недоступные источники, журналы или предупреждения. Наличие успешного импорта не гарантирует полноту всех исходных данных.</span></div>}</>}
        {status?.lastError && <ErrorBox message={status.lastError} />}
      </Panel>
      {report?.sources && <Panel title="Источники Windows и WSL" subtitle="Статус и покрытие каждого источника. Количества в источниках могут пересекаться; общая статистика очищена от дублей."><div className="source-cards">{report.sources.map(source => <article className="source-card" key={source.id}><div className="source-card-heading"><strong>{source.label}</strong><span className={`source-state ${source.available ? 'available' : 'unavailable'}`}><i />{source.available ? 'Доступен' : 'Недоступен'}</span></div><code>{source.path || 'Папка не определена'}</code><div className="source-counts"><span>{exact(source.files)} журналов</span><span>{exact(source.events)} событий</span><span>{exact(source.threads)} чатов</span>{source.missing > 0 && <span className="amber">{exact(source.missing)} недоступных журналов</span>}</div>{source.error && <p className="source-error">{source.error}</p>}<p className="fine-print">{source.completedAt === null ? 'Нет завершённого импорта' : `Последний импорт: ${dateTime(source.completedAt, config.settings.timezone)}`}</p></article>)}</div>{report.duplicates && <div className="dedup-summary"><strong>Общие записи учтены один раз</strong><span>События: {exact(report.duplicates.events)}</span><span>Чаты: {exact(report.duplicates.threads)}</span><span>Ходы: {exact(report.duplicates.turns)}</span></div>}</Panel>}
      {report && <div className="two-columns"><Panel title="Удалённые чаты вне покрытия" subtitle="Облако и SSH-хосты, для которых нет подключённого локального источника Windows или WSL.">{Object.keys(report.remote).length ? <dl className="remote-list">{Object.entries(report.remote).map(([host, count]) => <div key={host}><dt>{host}</dt><dd>{exact(count)} чатов</dd></div>)}</dl> : <p className="muted compact-empty">В каталоге нет удалённых чатов без локального источника.</p>}</Panel><Panel title="Приватность"><ul className="privacy-list"><li>Нет запросов к платному API и сторонней аналитики.</li><li>Шрифты, скрипты и графики обслуживаются локально.</li><li>В индекс входят заголовки, метаданные и счётчики.</li><li>Полные сообщения и вывод инструментов не сохраняются.</li><li>Сервис доступен только на этом компьютере.</li></ul></Panel></div>}
      {report && <Panel title="Предупреждения и сверка" subtitle="Счётчики объединены по типам. Код помогает проверить конкретное ограничение формата.">{issueCounts.length ? <div className="table-scroll"><table><thead><tr><th>Тип</th><th>Код</th><th>Число</th></tr></thead><tbody>{issueCounts.map(([code, count]) => <tr key={code}><td>{issueLabels[code] || 'Особенность исходных данных'}</td><td><code>{code}</code></td><td>{exact(count)}</td></tr>)}</tbody></table></div> : <p className="muted compact-empty">Предупреждений в последнем импорте нет. «Всё время» охватывает только доступную локальную историю.</p>}</Panel>}
      <Panel title="Повторный импорт" subtitle="Полностью перечитывает доступные локальные журналы и сверяет собственный индекс. Исходные файлы Codex не меняются."><p className="fine-print">Обычно достаточно фонового обновления. Повторный импорт нужен после исправления источника или обновления парсера. Сохранённые данные недоступных журналов могут быть удалены при перестроении.</p>{confirmRebuild ? <div className="rebuild-confirm"><span>Перестроить индекс из доступных источников?</span><button className="button danger" onClick={() => void rebuild()} disabled={rebuilding || status?.running}>Перестроить</button><button className="button" onClick={() => setConfirmRebuild(false)}>Отмена</button></div> : <button className="button" onClick={() => setConfirmRebuild(true)} disabled={rebuilding || status?.running}>Перестроить индекс…</button>}</Panel>
    </>}
  </div>;
}
