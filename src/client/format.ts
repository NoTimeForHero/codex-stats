import { speedModes, type Cost, type ModelModes, type SpeedMode, type Totals } from '../shared/types';

export const speedLabels: Record<SpeedMode, string> = {
  standard: 'Standard', fast: 'Fast', ultrafast: 'Ultra-Fast', other: 'Другой режим',
};
const percentFormat = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 2 });
export function speedPresentation(counts: ModelModes[string] | undefined) {
  if (!counts) return {};
  const used = speedModes.filter(mode => counts[mode] > 0);
  const total = used.reduce((sum, mode) => sum + counts[mode], 0);
  const badge = counts.fast * 2 > total ? 'fast' : counts.ultrafast * 2 > total ? 'ultrafast' : undefined;
  const tooltip = used.length > 1 ? used.map(mode => `${speedLabels[mode]} ${percentFormat.format(counts[mode] / total)}`).join(' · ') : undefined;
  return { badge, tooltip } as const;
}

export const exact = (value: number | null) => value === null ? '—' : new Intl.NumberFormat('ru-RU').format(value);
export const compact = (value: number | null) => value === null ? '—' : new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
export const usd = (value: string | number) => new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: Number(value) > 0 && Number(value) < .01 ? 5 : 2 }).format(Number(value));
export function costValue(cost: Cost, calls = 1) {
  if (!calls || (!cost.priced && (cost.unpriced > 0 || cost.unpricedCalls > 0))) return '—';
  return Number(cost.low) !== Number(cost.high) ? `${usd(cost.low)} – ${usd(cost.high)}` : usd(cost.low);
}
export function costNote(totals: Totals) {
  if (!totals.calls) return 'Нет событий расхода';
  if (totals.cost.unpriced || totals.cost.unpricedCalls) {
    if (totals.total === null || !totals.cost.unpriced) return totals.cost.priced ? 'Частичная оценка · есть ответы без тарифа или данных' : 'Недостаточно данных для оценки';
    const total = totals.cost.unpriced + totals.cost.priced;
    const percent = total ? totals.cost.unpriced / total * 100 : 0;
    const share = percent > 0 && percent < 0.1 ? '<0,1' : new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(percent);
    return totals.cost.priced ? `Частичная оценка · без тарифа ${share}% токенов` : 'Тариф неизвестен';
  }
  if (totals.cost.ranged) return 'Диапазон: срок записи кэша неизвестен';
  return 'Оценка по тарифам API';
}
export function dateTime(ms: number | null, timezone: string, short = false) {
  if (ms === null) return '—';
  return new Intl.DateTimeFormat('ru-RU', { timeZone: timezone, day: 'numeric', month: short ? 'short' : 'long', ...(short ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' }).format(ms);
}
export function dateOnly(ms: number, timezone: string) {
  return new Intl.DateTimeFormat('ru-RU', { timeZone: timezone, day: 'numeric', month: 'short', year: 'numeric' }).format(ms);
}
export function duration(ms: number | null) {
  if (ms === null) return '—';
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин ${seconds % 60} с`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ч ${minutes % 60} мин`;
}
export const warningLabels: Record<string, string> = {
  source_unavailable: 'Источник недоступен', origin_unknown: 'Происхождение не подтверждено',
  no_usage: 'Нет подробных событий расхода', unpriced: 'Часть расхода без тарифа',
  cache_range: 'Стоимость в диапазоне', catalog_date: 'Дата из каталога',
  partial_usage: 'Подробный расход известен только для части чата',
};
export const palette = ['#a79bff', '#47cbb0', '#e6ab69', '#77afe9', '#da87ba', '#a9ce76', '#b0a598', '#d0b8f1'];
