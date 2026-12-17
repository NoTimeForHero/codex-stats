import { useCallback, useEffect, useRef, useState } from 'react';
import type { Settings as UserSettings } from '../shared/types';
import { api, type Config, type Status } from './api';
import { dateTime, exact } from './format';
import { History } from './History';
import { Overview, type Filters } from './Overview';
import { Settings } from './Settings';
import { dashboardLoaded, notifyTraySettings, UpdateNotice, useDesktopUpdates } from './Updates';
import { ErrorBox, Icon, Loading } from './ui';

declare const __PACKAGE_VERSION__: string;
declare const __APP_VERSION__: string;

export function App() {
  const [view, setView] = useState<'overview' | 'history' | 'settings'>('overview');
  const [config, setConfig] = useState<Config | null>(null), [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState(''), [pollError, setPollError] = useState('');
  const [initialRetry, setInitialRetry] = useState(0), [syncing, setSyncing] = useState(false);
  const [filters, setFilters] = useState<Filters>({ project: '', model: '', scope: 'user' });
  const [switching,setSwitching] = useState(false);
  const remote=status?.remote?.enabled?status.remote:null;
  const device=remote?.devices.find(d=>d.id===remote.selected);
  const [activityDay, setActivityDay] = useState('');
  const statusRef = useRef<Status | null>(null), lastVersion = useRef('');
  const dashboardReady = config !== null;
  const updates = useDesktopUpdates(dashboardReady);
  useEffect(() => {
    if (dashboardReady) dashboardLoaded();
  }, [dashboardReady]);
  const refreshConfig = useCallback(async () => { const next = await api<Config>('config'); setConfig(next);
    setFilters(f=>({...f,project:next.options.projects.some(p=>p.id===f.project)?f.project:'',model:next.options.models.includes(f.model)?f.model:''}));
    return next; }, []);
  const poll = useCallback(async (initial = false) => {
    const next = await api<Status>('status');
    setStatus(next); statusRef.current = next; setPollError('');
    if (initial || lastVersion.current !== next.dataVersion) await refreshConfig();
    lastVersion.current = next.dataVersion;
    return next;
  }, [refreshConfig]);
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout>;
    setError('');
    async function cycle(initial = false) {
      try {
        await poll(initial);
      } catch (e) { if (alive) { if (initial) setError((e as Error).message); else setPollError((e as Error).message); } }
      if (alive) timer = setTimeout(() => void cycle(), statusRef.current?.running || statusRef.current?.remote?.busy ? 2000 : 5000);
    }
    void cycle(true);
    return () => { alive = false; clearTimeout(timer); };
  }, [initialRetry, poll, refreshConfig]);
  async function selectDevice(id:string) {
    setSwitching(true);
    try { await api('remote/select',{id});await poll(true); }
    catch (e) { setPollError((e as Error).message); }
    finally { setSwitching(false); }
  }
  async function sync() {
    setSyncing(true); setPollError('');
    try { await api('sync', {}); await poll(); } catch (e) { setPollError((e as Error).message); } finally { setSyncing(false); }
  }
  async function saved(settings: UserSettings) {
    await refreshConfig();
    notifyTraySettings();
    setConfig(c => c ? { ...c, settings } : c);
    await poll();
  }
  function overviewDiscountsSaved(showDiscountsOnOverview: boolean) {
    setConfig(current => current && {
      ...current, settings: { ...current.settings, showDiscountsOnOverview },
    });
  }
  async function refreshPrices() {
    const { changed } = await api<{ changed: boolean }>('prices/refresh', {});
    await poll();
    return changed;
  }
  const hasWarnings = !!status?.lastError || !!status?.report?.missing || !!status?.report?.issues.length || !!status?.report?.sources?.some(source => !source.available);
  const wslEnabled = config?.settings.wsl?.enabled !== false;
  const sourceLabel = wslEnabled ? 'Windows + WSL' : 'Windows';
  const progress = status?.total ? Math.min(100, Math.round(status.completed / status.total * 100)) : 0;
  const phaseLabel: Record<string, string> = { discovering: 'Поиск журналов', discovery: 'Поиск журналов', catalog: 'Чтение каталога', importing: 'Чтение журналов', parsing: 'Чтение журналов', scanning: 'Чтение журналов', finalizing: 'Сверка индекса', complete: 'Готово', idle: 'Ожидание' };
  return <>
    <a href="#main-content" className="skip-link">Перейти к содержимому</a>
    <div className="app-shell">
      <header className="app-header">
        <a className="brand" href="#" onClick={e => { e.preventDefault(); setView('overview'); }} aria-label={`Codex Stats ${__APP_VERSION__} — обзор`}>
          <span className="brand-mark"><img src="/app_logo.png" width={44} height={44} alt="" /></span>
          <span>
            <strong className="brand-title">Codex <span>Stats</span><sup className="brand-version">{__APP_VERSION__}</sup></strong>
            <small>Расход токенов под вашим контролем</small>
          </span>
        </a>
        <div className="header-status"><span className={`sync-state ${status?.running ? 'is-syncing' : hasWarnings ? 'has-warnings' : ''}`} title={status?.report ? `Последний импорт: ${dateTime(status.report.completedAt, config?.settings.timezone || 'Europe/Moscow')}` : 'Ожидаем первый импорт'}><i />{status?.running ? `${phaseLabel[status.phase] || status.phase}${status.total ? ` · ${progress}%` : ''}` : status?.report ? `Обновлено в ${new Intl.DateTimeFormat('ru-RU', { timeZone: config?.settings.timezone || 'Europe/Moscow', hour: '2-digit', minute: '2-digit' }).format(status.report.completedAt)}` : 'Ожидаем импорт'}</span><button className={`icon-button refresh-button ${status?.running ? 'running' : ''}`} aria-label="Обновить данные" onClick={() => void sync()} disabled={status?.running || syncing} title="Обновить данные"><Icon name="refresh" /></button></div>
      </header>
      <div className="navigation-row"><nav className="main-nav" aria-label="Основная навигация">{([['overview', 'Обзор', 'chart'], ['history', 'История', 'history'], ['settings', 'Настройки', 'settings']] as const).map(([key, name, icon]) => <button key={key} aria-current={view === key ? 'page' : undefined} className={view === key ? 'active' : ''} onClick={() => setView(key)}><Icon name={icon} size={17} />{name}</button>)}</nav>{!remote&&<div className="local-badge" title={wslEnabled ? 'Windows и работающие дистрибутивы WSL. Состояние каждого источника — в диагностике.' : 'WSL отключён в настройках. Учитывается Windows.'}><span className="windows-icon" aria-hidden="true">⊞</span>{sourceLabel}<span className="local-only"> · без API-ключа</span></div>}</div>
      {status?.running && <div className="sync-progress" role="status"><div><span>{phaseLabel[status.phase] || status.phase || 'Импорт данных'}</span><span>{status.total ? `${exact(status.completed)} / ${exact(status.total)} журналов` : 'Подготовка источника…'}</span></div><progress max={100} value={status.total ? progress : undefined} aria-label="Прогресс импорта" /><small>Страница использует последнюю завершённую ревизию. Новые данные появятся после окончания импорта.</small></div>}
      <main id="main-content" tabIndex={-1}>
        {view!=='settings'&&remote&&<div className="device-controls">
          <label>Устройство<select value={remote.selected} disabled={switching} onChange={e=>void selectDevice(e.target.value)}>
            <option value="all">Общая статистика</option>
            {remote.devices.map(d=><option key={d.id} value={d.id}>{d.name}{d.id===remote.id?' (текущая)':''}</option>)}
          </select></label>
          <small className={remote.error||remote.incomplete?'amber':''} role="status">
            {remote.error?'Ошибка обмена · ':remote.busy?'Синхронизация… ':''}
            {remote.selected===remote.id?'Локальная статистика':remote.incomplete?'Загружены не все устройства':
              device?.updated?'Данные устройства от '+dateTime(device.updated,config?.settings.timezone||'Europe/Moscow'):
              remote.lastSync?'Обмен от '+dateTime(remote.lastSync,config?.settings.timezone||'Europe/Moscow'):'Ожидание синхронизации'}
          </small>
        </div>}
        {view !== 'settings' && <UpdateNotice status={updates.status} openSettings={() => setView('settings')} />}
        {error && <ErrorBox message={`Не удалось подключиться к локальному серверу: ${error}`} retry={() => setInitialRetry(n => n + 1)} />}
        {pollError && <ErrorBox message={`Данные не обновлены: ${pollError}`} retry={() => void sync()} />}
        {status?.lastError && !pollError && <ErrorBox message={`Последний импорт не завершён: ${status.lastError}`} retry={() => void sync()} />}
        {!config ? !error && <Loading label="Подключаем локальную статистику…" /> : <>
          {view === 'overview' && <Overview device={remote?.selected||'local'} config={config} filters={filters} setFilters={setFilters} revision={`${status?.dataVersion || ''}:${status?.report?.completedAt || 0}`} onDiscountsSaved={overviewDiscountsSaved} onDay={day => { setActivityDay(day); setView('history'); }} />}
          {view === 'history' && <History device={remote?.selected||'local'} config={config} filters={filters} setFilters={setFilters} revision={status?.dataVersion || ''} activityDay={activityDay} clearDay={() => setActivityDay('')} />}
          {view === 'settings' && <Settings config={config} status={status} onSaved={saved} onSync={sync} onRefreshPrices={refreshPrices} updates={updates} appVersion={__APP_VERSION__} packageVersion={__PACKAGE_VERSION__} />}
        </>}
      </main>
      <footer className="app-footer"><div className="footer-status"><span><span className="footer-dot" />{!remote?'Данные остаются на этом компьютере':remote.error?'Ошибка обмена · данные сохранены локально':remote.lastSync?'Последний обмен '+dateTime(remote.lastSync,config?.settings.timezone||'Europe/Moscow'):'Ожидание синхронизации'}</span><span>{hasWarnings ? <button className="text-button amber" onClick={() => setView('settings')}>Покрытие с предупреждениями</button> : remote?'Всё время = доступная история':'Всё время = доступная локальная история'}<span className="dot-separator">·</span>Версия пакета {__PACKAGE_VERSION__}</span></div><a className="icon-attribution" href="https://icons8.ru/" target="_blank" rel="noreferrer">Иконка приложения — Icons8</a></footer>
    </div>
  </>;
}
