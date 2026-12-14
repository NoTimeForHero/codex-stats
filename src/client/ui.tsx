import type { PropsWithChildren, ReactNode } from 'react';
import type { Totals } from '../shared/types';
import { costNote, costValue, exact } from './format';

export function Icon({ name, size = 18 }: { name: 'chart' | 'history' | 'settings' | 'refresh' | 'arrow' | 'close' | 'search' | 'check' | 'alert'; size?: number }) {
  const paths = {
    chart: <><path d="M5 17v-5m7 5V7m7 10V3" /><path d="M3 21h18" /></>,
    history: <><path d="M3 11a9 9 0 1 1 2.5 7M3 4v7h7" /><path d="M12 7v5l3 2" /></>,
    settings: <><path d="m9 3-.7 2.2-2 .9-2.1-.5-2 3.4 1.6 1.7v2.5L2.2 15l2 3.4 2.1-.5 2 .9L9 21h4l.7-2.2 2-.9 2.1.5 2-3.4-1.6-1.8v-2.5l1.6-1.7-2-3.4-2.1.5-2-.9L13 3Z" /><circle cx="11" cy="12" r="3" /></>,
    refresh: <><path d="M20 7a8 8 0 0 0-13-3L3 8m0-5v5h5M4 17a8 8 0 0 0 13 3l4-4m0 5v-5h-5" /></>,
    arrow: <path d="m9 5 7 7-7 7" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    alert: <><path d="m12 3 10 18H2Z" /><path d="M12 9v5m0 3h.01" /></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
export function ErrorBox({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="notice error" role="alert"><Icon name="alert" /><span>{message}</span>{retry && <button className="button small" onClick={retry}>Повторить</button>}</div>;
}
export function Empty({ title, children }: PropsWithChildren<{ title: string }>) {
  return <div className="empty"><span className="empty-icon"><Icon name="chart" size={28} /></span><h3>{title}</h3><p>{children}</p></div>;
}
export function Loading({ label = 'Загрузка данных…' }: { label?: string }) {
  return <div className="loading" role="status"><span className="spinner" />{label}</div>;
}
export function CostDisplay({ totals, large = false }: { totals: Totals; large?: boolean }) {
  const original = costValue(totals.cost, totals.calls);
  return <>
    {totals.discountedCost ? <span className="cost-pair">
      <strong className="money" title="Оценка API со скидкой">{costValue(totals.discountedCost, totals.calls)}</strong>
      <s title="Оценка API без скидки">{original}</s>
    </span> : <strong className={large ? 'cost-large' : 'money'}>{original}</strong>}
    <span className={`cost-note ${totals.cost.unpriced ? 'amber' : ''}`}>{costNote(totals)}</span>
  </>;
}
export function Panel({ title, subtitle, actions, children, className = '' }: PropsWithChildren<{ title: string; subtitle?: string; actions?: ReactNode; className?: string }>) {
  return <section className={`panel ${className}`}><div className="panel-heading"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>{actions}</div>{children}</section>;
}
export function TokenTable({ totals }: { totals: Totals }) {
  return <dl className="token-grid">{[['Всего токенов', totals.total], ['Обычный вход', totals.uncached], ['Выход', totals.output], ['Чтение кэша', totals.cached], ['Запись кэша', totals.write], ['Reasoning (в составе выхода)', totals.reasoning]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{exact(value as number | null)}</dd></div>)}</dl>;
}
export function Origins({ origins }: { origins?: string[] }) {
  return <span className="origin-badges" aria-label="Источники данных">{(origins?.length ? origins : ['Windows']).map(origin => <span className={`origin-badge ${origin.startsWith('WSL') ? 'wsl' : ''}`} key={origin}>{origin}</span>)}</span>;
}
