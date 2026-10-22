import { describe,it,expect } from 'vitest';
import { costNote,costValue } from '../src/client/format';
import { emptyTotals } from '../src/server/analytics.js';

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
