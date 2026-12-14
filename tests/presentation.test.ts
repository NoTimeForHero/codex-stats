import { describe,it,expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { costNote,costValue,speedPresentation } from '../src/client/format';
import { CostDisplay } from '../src/client/ui';
import { emptyTotals } from '../src/server/analytics.js';

it('shows only a strict speed majority and reports the shares of mixed requests',()=>{
  const equal=speedPresentation({standard:1,fast:1,ultrafast:0,other:0});
  expect(equal.badge).toBeUndefined();
  expect(equal.tooltip?.replace(/\s+/g,' ')).toBe('Standard 50 % · Fast 50 %');
  expect(speedPresentation({standard:2,fast:4,ultrafast:4,other:0}).badge).toBeUndefined();
  expect(speedPresentation({standard:1,fast:3,ultrafast:1,other:0}).badge).toBe('fast');
  expect(speedPresentation({standard:1,fast:0,ultrafast:2,other:0}).badge).toBe('ultrafast');
});

it('shows the discounted estimate before the struck original only when a discount applies', () => {
  const totals = emptyTotals();
  totals.calls = 3;
  totals.cost = { ...totals.cost, low: '0.5556784', high: '0.5556784', priced: 556543 };
  const render = () => renderToStaticMarkup(createElement(CostDisplay, { totals })).replace(/\s+/g, ' ');
  expect(render()).toContain('>0,56 $</strong>');
  expect(render()).not.toContain('<s ');
  totals.discountedCost = { ...totals.cost, low: '0.185226133333', high: '0.185226133333' };
  expect(render()).toMatch(/>0,19 \$<\/strong><s [^>]+>0,56 \$<\/s>/);
  expect(render()).toContain('Оценка по тарифам API');
});

describe('unknown API estimates in the UI',()=>{
  it('does not render unknown-volume calls as zero dollars',()=>{
    const t=emptyTotals();t.calls=1;t.total=null;t.cost.unpricedCalls=1;
    expect(costValue(t.cost,t.calls)).toBe('—');expect(costNote(t)).toBe('Недостаточно данных для оценки');
  });
  it('labels a priced subtotal when other calls have unknown volume',()=>{
    const t=emptyTotals();t.calls=2;t.total=null;t.cost={...t.cost,low:'1',high:'1',priced:1000,unpricedCalls:1};
    expect(costValue(t.cost,t.calls)).not.toBe('—');expect(costNote(t)).toContain('Частичная оценка');
  });
  it('does not round a small unpriced share down to zero percent',()=>{
    const t=emptyTotals();t.calls=2;t.total=1000000;t.cost={...t.cost,priced:999999,unpriced:1,unpricedCalls:1};
    expect(costNote(t)).toContain('<0,1%');
  });
});
