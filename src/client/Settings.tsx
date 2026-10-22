import { useState } from 'react';
import type { Settings as UserSettings } from '../shared/types';
import { api, type Config, type Status } from './api';
import { dateTime, duration, exact } from './format';
import { Empty, ErrorBox, Icon, Panel } from './ui';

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
};
const rate = (value: number) => new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value);
export function Settings({ config, status, onSaved, onSync }: { config: Config; status: Status | null; onSaved: (settings: UserSettings) => Promise<void>; onSync: () => Promise<void> }) {
  const [tab, setTab] = useState<'general' | 'prices' | 'diagnostics'>('general');
  const [sourcePath, setSourcePath] = useState(config.settings.sourcePath), [timezone, setTimezone] = useState(config.settings.timezone);
  const [aliases, setAliases] = useState(Object.entries(config.settings.aliases).map(([from, to]) => ({ from, to })));
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState('');
  const [rebuilding, setRebuilding] = useState(false);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const report = status?.report;
  const issueCounts = Object.entries((report?.issues || []).reduce<Record<string, number>>((sum, issue) => {
    sum[issue.code] = (sum[issue.code] || 0) + issue.count; return sum;
  }, {}));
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
    try { new Intl.DateTimeFormat('ru-RU', { timeZone: timezone }).format(); } catch { setError('Укажите существующий часовой пояс IANA, например Europe/Moscow.'); return; }
    setSaving(true);
    try {
      const response = await api<{ settings: UserSettings }>('settings', { sourcePath: sourcePath.trim(), timezone, aliases: normalized });
      await onSaved(response.settings); setSaved('Настройки сохранены. Суммы и календарные границы пересчитаны.');
    } catch (e) { setError((e as Error).message); } finally { setSaving(false); }
  }
  async function rebuild() {
    setRebuilding(true); setError(''); setSaved(''); setConfirmRebuild(false);
    try { const result = await api<{ started: boolean }>('rebuild', {}); setSaved(result.started ? 'Повторный импорт запущен. Прогресс виден в верхней панели.' : 'Импорт уже выполняется.'); await onSync(); }
    catch (e) { setError((e as Error).message); } finally { setRebuilding(false); }
  }
  return <div className="view-content">
    <section className="history-intro"><div><h1>Настройки и данные</h1><p>Локальный источник, прозрачные тарифы и качество импорта.</p></div></section>
    <div className="segmented settings-tabs">{([['general', 'Основное'], ['prices', 'Тарифы API'], ['diagnostics', 'Диагностика']] as const).map(([key, label]) => <button key={key} className={tab === key ? 'selected' : ''} onClick={() => setTab(key)} aria-pressed={tab === key}>{label}{key === 'diagnostics' && report && (report.issues.length > 0 || report.missing > 0) && <span className="warning-dot" />}</button>)}</div>
    {error && <ErrorBox message={error} />}{saved && <div className="notice success" role="status"><Icon name="check" /><span>{saved}</span></div>}
    {tab === 'general' && <form onSubmit={event => void save(event)} className="settings-form">
      <Panel title="Источник данных" subtitle="Чтение локальных данных Codex Desktop в Windows. Полные сообщения в индекс не копируются.">
        <label className="form-field">Папка Codex<input value={sourcePath} onChange={e => setSourcePath(e.target.value)} spellCheck={false} required placeholder="C:\Users\имя\.codex" /><small>Корень CODEX_HOME с локальными базами и папками sessions / archived_sessions. Источник читается без изменений.</small></label>
        <label className="form-field">Часовой пояс<input value={timezone} onChange={e => setTimezone(e.target.value)} list="timezones" spellCheck={false} required /><datalist id="timezones"><option value="Europe/Moscow" /><option value="Europe/London" /><option value="Europe/Berlin" /><option value="Asia/Yekaterinburg" /><option value="Asia/Novosibirsk" /><option value="Asia/Vladivostok" /><option value="UTC" /></datalist><small>Определяет полночь, календарные периоды и даты сообщений. Сегодня + 6 предыдущих дней = период «7 дней».</small></label>
        <div className="notice"><span><strong>Локальная Windows.</strong> WSL, SSH и облачные чаты не входят в расход первой версии. Наличие чата в каталоге GUI не означает, что его usage сохранён на Windows.</span></div>
      </Panel>
      <Panel title="Явные сопоставления моделей" subtitle="Только если вы знаете, какому публичному тарифу соответствует алиас. Неизвестные модели автоматически не сопоставляются." actions={<button className="button small" type="button" onClick={() => setAliases(list => [...list, { from: '', to: '' }])}>+ Добавить</button>}>
        {!aliases.length && <p className="muted compact-empty">Сопоставлений нет. Используются только точные API ID из снимка тарифов.</p>}
        <div className="alias-list">{aliases.map((alias, index) => <div className="alias-row" key={index}><label>Алиас в журнале<input aria-label={`Алиас ${index + 1}`} value={alias.from} list="observed-models" placeholder="Например, внутренний ID" onChange={e => setAliases(list => list.map((a, i) => i === index ? { ...a, from: e.target.value } : a))} /></label><span className="alias-arrow">→</span><label>Публичная тарифная модель<select aria-label={`Тариф для алиаса ${index + 1}`} value={alias.to} onChange={e => setAliases(list => list.map((a, i) => i === index ? { ...a, to: e.target.value } : a))}><option value="">Выберите модель</option>{config.prices.models.map(model => <option key={model.id}>{model.id}</option>)}</select></label><button className="icon-button" type="button" aria-label={`Удалить сопоставление ${index + 1}`} onClick={() => setAliases(list => list.filter((_, i) => i !== index))}><Icon name="close" /></button></div>)}</div><datalist id="observed-models">{config.options.models.map(m => <option key={m} value={m} />)}</datalist>
      </Panel>
      <div className="save-settings"><span className="fine-print">Настройки хранятся на этом компьютере.</span><button className="button primary" type="submit" disabled={saving}>{saving ? 'Сохраняем…' : 'Сохранить настройки'}</button></div>
    </form>}
    {tab === 'prices' && <>
      <Panel title="Снимок тарифов API" subtitle={`${config.prices.scenario} · ${config.prices.currency} за 1 млн токенов · проверено ${config.prices.verifiedAt}`} actions={<a className="button small" href={config.prices.source} target="_blank" rel="noreferrer">Источник тарифов ↗</a>}>
        <div className="notice"><span>Вся выбранная история пересчитывается по одному снимку цен. Это оценка API-эквивалента, а не исторический счёт и не стоимость вашей подписки ChatGPT.</span></div>
        <div className="table-scroll"><table><thead><tr><th>Точная модель</th><th>Вход</th><th>Чтение кэша</th><th>Запись 30 мин</th><th>Запись 12 ч</th><th>Выход</th><th>Порог контекста</th></tr></thead><tbody>{config.prices.models.map(model => <tr key={model.id}><td className="model-cell">{model.id}</td><td>{rate(model.input)}</td><td>{rate(model.cached)}</td><td>{model.write30 === null ? '—' : rate(model.write30)}</td><td>{model.write12 === null ? '—' : rate(model.write12)}</td><td>{rate(model.output)}</td><td>{Number.isFinite(model.threshold) ? exact(model.threshold) : '—'}</td></tr>)}</tbody></table></div>
        <p className="fine-print">{config.prices.note}</p><p className="fine-print">Длинный контекст оценивается по входу отдельного вызова; для GPT-5.5 повышенные ставки применяются к соответствующей сессии. Если срок записи кэша неизвестен, показывается диапазон. Reasoning уже входит в выход.</p><p className="fine-print">Версия: <code>{config.prices.version}</code>. Неизвестный тариф отмечается отдельно; расход не подменяется нулём.</p>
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
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl><div className="source-path"><span>Источник</span><code>{report.sourcePath}</code></div>{(report.missing > 0 || report.issues.length > 0) && <div className="notice warning"><span>В истории есть недоступные журналы или предупреждения. Наличие успешного импорта не гарантирует полноту всех исходных данных.</span></div>}</>}
        {status?.lastError && <ErrorBox message={status.lastError} />}
      </Panel>
      {report && <div className="two-columns"><Panel title="Исключённые удалённые хосты" subtitle="Они могут отображаться в GUI, но их подробный расход отсутствует локально.">{Object.keys(report.remote).length ? <dl className="remote-list">{Object.entries(report.remote).map(([host, count]) => <div key={host}><dt>{host}</dt><dd>{exact(count)} чатов</dd></div>)}</dl> : <p className="muted compact-empty">Удалённые записи не обнаружены.</p>}</Panel><Panel title="Приватность"><ul className="privacy-list"><li>Нет запросов к платному API и сторонней аналитики.</li><li>Шрифты, скрипты и графики обслуживаются локально.</li><li>В индекс входят заголовки, метаданные и счётчики.</li><li>Полные сообщения и вывод инструментов не сохраняются.</li><li>Сервис доступен только на этом компьютере.</li></ul></Panel></div>}
      {report && <Panel title="Предупреждения и сверка" subtitle="Счётчики объединены по типам. Код помогает проверить конкретное ограничение формата.">{issueCounts.length ? <div className="table-scroll"><table><thead><tr><th>Тип</th><th>Код</th><th>Число</th></tr></thead><tbody>{issueCounts.map(([code, count]) => <tr key={code}><td>{issueLabels[code] || 'Особенность исходных данных'}</td><td><code>{code}</code></td><td>{exact(count)}</td></tr>)}</tbody></table></div> : <p className="muted compact-empty">Предупреждений в последнем импорте нет. «Всё время» охватывает только доступную локальную историю.</p>}</Panel>}
      <Panel title="Повторный импорт" subtitle="Полностью перечитывает доступные локальные журналы и сверяет собственный индекс. Исходные файлы Codex не меняются."><p className="fine-print">Обычно достаточно фонового обновления. Повторный импорт нужен после исправления источника или обновления парсера. Сохранённые данные недоступных журналов могут быть удалены при перестроении.</p>{confirmRebuild ? <div className="rebuild-confirm"><span>Перестроить индекс из доступных источников?</span><button className="button danger" onClick={() => void rebuild()} disabled={rebuilding || status?.running}>Перестроить</button><button className="button" onClick={() => setConfirmRebuild(false)}>Отмена</button></div> : <button className="button" onClick={() => setConfirmRebuild(true)} disabled={rebuilding || status?.running}>Перестроить индекс…</button>}</Panel>
    </>}
  </div>;
}
