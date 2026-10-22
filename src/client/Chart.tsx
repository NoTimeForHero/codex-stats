import { useEffect, useRef } from 'react';
import { init, use, type ECharts, type EChartsCoreOption } from 'echarts/core';
import { BarChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, AriaComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { Overview, Totals } from '../shared/types';
import { compact, costNote, costValue, exact, palette, usd } from './format';

use([BarChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, AriaComponent, CanvasRenderer]);
const escape = (text: string) => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export type Metric = 'cost' | 'total' | 'output' | 'uncached' | 'cached' | 'write';
export const metricNames: Record<Metric, string> = { cost: 'Стоимость', total: 'Все токены', output: 'Выход', uncached: 'Обычный вход', cached: 'Чтение кэша', write: 'Запись кэша' };
export function Chart({ overview, metric, onDay }: { overview: Overview; metric: Metric; onDay: (day: string) => void }) {
  const element = useRef<HTMLDivElement>(null);
  const instance = useRef<ECharts | null>(null);
  const onDayRef = useRef(onDay); onDayRef.current = onDay;
  useEffect(() => {
    if (!element.current) return;
    const chart = init(element.current); instance.current = chart;
    const observer = new ResizeObserver(() => chart.resize()); observer.observe(element.current);
    return () => { observer.disconnect(); chart.dispose(); instance.current = null; };
  }, []);
  useEffect(() => {
    const chart = instance.current; if (!chart) return;
    const names = overview.byModel.map(m => m.id);
    const option: EChartsCoreOption = {
      color: palette,
      textStyle: { fontFamily: 'Segoe UI, system-ui, sans-serif', color: '#999aa9' },
      animationDuration: 350,
      aria: { enabled: true, description: 'Расход по моделям. Точные значения доступны в режиме таблицы.' },
      grid: { left: 12, right: 20, top: 65, bottom: overview.series.length > 50 ? 72 : 30, containLabel: true },
      legend: { type: 'scroll', top: 4, left: 0, right: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10, textStyle: { color: '#bbbcca', fontSize: 12 }, pageTextStyle: { color: '#999aa9' }, pageIconColor: '#a79bff', pageIconInactiveColor: '#393945' },
      tooltip: {
        trigger: 'axis', confine: true, backgroundColor: '#20212e', borderColor: '#3c3c50', padding: 14,
        textStyle: { color: '#e9e8f3', fontSize: 12 },
        formatter: (params: unknown) => {
          const list = params as { dataIndex: number; seriesName: string; marker: string }[];
          const point = overview.series[list[0]?.dataIndex]; if (!point) return '';
          return `<strong>${escape(point.label)}</strong><br/>` + list.filter(p => point.models[p.seriesName]).map(p => {
            const t = point.models[p.seriesName];
            return `${p.marker} ${escape(p.seriesName)}<br/><b>${escape(metric === 'cost' ? costValue(t.cost, t.calls) : exact(t[metric]))}</b><br/><span style="color:#aaaabd">Вход: ${exact(t.input)} · выход: ${exact(t.output)}<br/>Кэш: ${exact(t.cached)} · запись: ${exact(t.write)}<br/>${escape(costNote(t))}</span>`;
          }).join('<div style="height:9px"></div>');
        },
      },
      xAxis: { type: 'category', data: overview.series.map(s => s.label), axisLine: { lineStyle: { color: '#30313d' } }, axisTick: { show: false }, axisLabel: { color: '#898b9e', fontSize: 11, hideOverlap: true, margin: 14 } },
      yAxis: { type: 'value', splitNumber: 4, minInterval: metric === 'cost' ? undefined : 1, splitLine: { lineStyle: { color: '#252630' } }, axisLabel: { color: '#898b9e', formatter: (v: number) => metric === 'cost' ? usd(v) : compact(v), fontSize: 11 } },
      dataZoom: overview.series.length > 50 ? [{ type: 'slider', height: 16, bottom: 5, start: 0, end: 100, borderColor: '#30313d', fillerColor: '#a79bff20', backgroundColor: '#191a24', textStyle: { color: '#999aa9' }, brushSelect: false }] : [],
      series: names.map(name => ({ name, type: 'bar', stack: 'usage', barMaxWidth: 38, itemStyle: { borderRadius: [3, 3, 0, 0] }, emphasis: { focus: 'series' }, data: overview.series.map(point => {
        const t: Totals | undefined = point.models[name];
        if (!t) return 0;
        return metric === 'cost' ? (!t.cost.priced && (t.cost.unpriced || t.cost.unpricedCalls) ? null : Number(t.cost.low)) : t[metric];
      }) })),
    };
    chart.setOption(option, true);
    chart.off('click');
    if (overview.bucket === 'day' || overview.bucket === 'hour') chart.on('click', params => { const index = params.dataIndex; if (index !== undefined && overview.series[index]) onDayRef.current(overview.series[index].key.slice(0, 10)); });
  }, [overview, metric]);
  return <div className="chart" ref={element} role="img" aria-label="Столбчатый график расхода по моделям. Переключитесь на таблицу для точных данных." />;
}
