export interface ModelDiscount {
  id: string;
  model: string;
  name: string;
  divisor: number;
  enabledByDefault: boolean;
}

export type DiscountOverrides = Record<string, boolean | null>;

// One rule per exact model ID in the usage log. Tariff aliases only affect base rates.
export const discounts: readonly ModelDiscount[] = [
  { id: 'astra-6.3', model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', divisor: 3, enabledByDefault: true },
];

export function activeDiscounts(overrides: DiscountOverrides = {}): ReadonlyMap<string, number> {
  return new Map(discounts
    .filter(rule => overrides[rule.id] ?? rule.enabledByDefault)
    .map(rule => [rule.model, rule.divisor]));
}
