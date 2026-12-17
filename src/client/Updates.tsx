import { useEffect, useRef, useState } from 'react';
import { ErrorBox, Icon, Panel } from './ui';

type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' |
  'launcher-required' | 'declining' | 'declined' | 'rejected';
type UpdateStatus = {
  type: 'updates-status';
  status: UpdatePhase;
  version: string | null;
  notes: string | null;
  error: string | null;
};
type LogEntry = { at: string; stage: string; detail: string };
type UpdateLog = { type: 'updates-log'; entries?: LogEntry[]; error?: string };
type BridgeMessage = UpdateStatus | UpdateLog;
type UpdateCommand = 'check' | 'install' | 'decline' | 'restart' | 'open-release';
type WebView = {
  postMessage(message: { type: string }): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<BridgeMessage>) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<BridgeMessage>) => void): void;
};

function desktopBridge() {
  return (window as Window & { chrome?: { webview?: WebView } }).chrome?.webview;
}

export function dashboardLoaded() {
  desktopBridge()?.postMessage({ type: 'dashboard-ready' });
}

export function notifyTraySettings() {
  desktopBridge()?.postMessage({ type: 'tray-settings' });
}

export function useDesktopUpdates(dashboardReady: boolean) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [log, setLog] = useState<UpdateLog | null>(null);
  const [connecting, setConnecting] = useState(() => !!desktopBridge());

  useEffect(() => {
    const bridge = desktopBridge();
    if (!dashboardReady || !bridge) return;
    const timeout = window.setTimeout(() => setConnecting(false), 3500);
    function receive({ data }: MessageEvent<BridgeMessage>) {
      if (data?.type === 'updates-status') {
        window.clearTimeout(timeout);
        setConnecting(false);
        setStatus(data);
      } else if (data?.type === 'updates-log') {
        setLog(data);
      }
    }
    bridge.addEventListener('message', receive);
    bridge.postMessage({ type: 'updates-status' });
    return () => {
      window.clearTimeout(timeout);
      bridge.removeEventListener('message', receive);
    };
  }, [dashboardReady]);

  function act(command: UpdateCommand) {
    const phase = { check: 'checking', install: 'downloading', decline: 'declining' } as const;
    if (command in phase) {
      setStatus(previous => previous && { ...previous, error: null, status: phase[command as keyof typeof phase] });
    }
    desktopBridge()?.postMessage({ type: `updates-${command}` });
  }

  return { status, log, connecting, act };
}

export type DesktopUpdates = ReturnType<typeof useDesktopUpdates>;

export function UpdateNotice({ status, openSettings }: {
  status: UpdateStatus | null;
  openSettings: () => void;
}) {
  if (!status || !status.version) return null;
  const message = {
    available: `Доступен выпуск Codex Stats ${status.version} для Windows.`,
    ready: `Выпуск Codex Stats ${status.version} готов. Перезапустите приложение, чтобы применить обновление.`,
    'launcher-required': `Для выпуска Codex Stats ${status.version} нужна новая оболочка.`,
  };
  if (!(status.status in message)) return null;
  return <div className="notice update-notice" role="status">
    <span>{message[status.status as keyof typeof message]}</span>
    <button className="button small" onClick={openSettings}>К обновлению</button>
  </div>;
}

export function UpdateSettings({ updates, appVersion, packageVersion, timezone }: {
  updates: DesktopUpdates;
  appVersion: string;
  packageVersion: string;
  timezone: string;
}) {
  const { status, log, connecting, act } = updates;
  const dialog = useRef<HTMLDialogElement>(null);
  const [logOpen, setLogOpen] = useState(false);
  const active = status?.status;
  const busy = active === 'checking' || active === 'downloading' || active === 'declining';
  const busyText = active === 'downloading' ? 'Скачиваем и проверяем обновление…' :
    active === 'declining' ? 'Сохраняем отказ…' : 'Проверяем GitHub…';

  useEffect(() => {
    if (!logOpen) return;
    const bridge = desktopBridge();
    if (!bridge) return;
    const refresh = () => bridge.postMessage({ type: 'updates-log' });
    refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => window.clearInterval(timer);
  }, [logOpen]);

  function formatTime(at: string) {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return at;
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: timezone, dateStyle: 'short', timeStyle: 'medium',
    }).format(date);
  }

  return <Panel title="Проверить наличие обновлений" subtitle={`Версия приложения ${appVersion} · Пакет Windows ${packageVersion}`}>
    <div className="update-controls">
      <button className="button" type="button" disabled={!status || busy} onClick={() => act('check')}>
        {active === 'checking' ? <><span className="spinner" aria-hidden="true" />Проверяем…</> : 'Проверить'}
      </button>
      <button className="text-button update-log-link" type="button" aria-haspopup="dialog" disabled={!status}
        onClick={() => { dialog.current?.showModal(); setLogOpen(true); }}>Журнал обновлений</button>
    </div>
    {connecting && <p className="fine-print" role="status">Подключаемся к службе обновлений…</p>}
    {!connecting && !status && <p className="fine-print">Проверка и журнал доступны в настольном приложении с новой оболочкой.</p>}
    {busy && <p className="fine-print" role="status">{busyText}</p>}
    {status?.error && !busy && <ErrorBox message={status.error} />}
    {!status?.error && active === 'current' && <p className="fine-print" role="status">У вас установлена последняя версия.</p>}
    {!status?.error && active === 'declined' && <p className="fine-print" role="status">Обновление отклонено. Его можно снова найти ручной проверкой.</p>}
    {status && active === 'rejected' && <p className="fine-print" role="status">Версия {status.version} ранее не запустилась. Подробности в журнале обновлений.</p>}
    {status && (active === 'available' || active === 'ready' || active === 'launcher-required') &&
      <div className="update-result">
        <p role="status"><strong>{active === 'ready' ? `Пакет ${status.version} готов к установке` : `Доступен пакет ${status.version}`}</strong></p>
        {active === 'available' && <>
          {status.notes && <p className="fine-print update-notes">{status.notes}</p>}
          <div className="update-actions">
            <button type="button" className="button primary" onClick={() => act('install')}>Установить</button>
            <button type="button" className="button" onClick={() => act('decline')}>Отказаться</button>
          </div>
        </>}
        {active === 'ready' && <>
          <p className="fine-print">Обновление применится при следующем запуске.</p>
          <button type="button" className="button primary" onClick={() => act('restart')}>Перезапустить</button>
        </>}
        {active === 'launcher-required' && <>
          <p className="fine-print">Для этой версии нужна новая оболочка. Откройте релиз на GitHub, чтобы скачать полный ZIP.</p>
          <button type="button" className="button primary" onClick={() => act('open-release')}>Открыть релиз на GitHub</button>
        </>}
      </div>}
    <dialog ref={dialog} className="update-log-dialog" aria-labelledby="update-log-title" onClose={() => setLogOpen(false)}>
      <div className="update-log-heading">
        <h2 id="update-log-title">Журнал обновлений</h2>
        <form method="dialog"><button className="icon-button" aria-label="Закрыть журнал" autoFocus><Icon name="close" /></button></form>
      </div>
      {!log && <p className="fine-print" role="status">Читаем журнал…</p>}
      {log?.error && <ErrorBox message={`Не удалось прочитать журнал. ${log.error}`} />}
      {log?.entries?.length === 0 && <p className="fine-print">Записей об обновлениях пока нет.</p>}
      {!!log?.entries?.length && <ul className="update-log-entries" tabIndex={0} aria-label="Последние записи">
        {log.entries.map(({ at, stage, detail }, index) => {
          const error = stage.endsWith('-error') || stage === 'update-rollback';
          return <li className={error ? 'update-log-error' : ''} key={`${at}-${stage}-${index}`}>
            <div className="update-log-meta"><time dateTime={at}>{formatTime(at)}</time><code>{stage}</code>{error && <strong>Ошибка</strong>}</div>
            <p>{detail}</p>
          </li>;
        })}
      </ul>}
    </dialog>
  </Panel>;
}
