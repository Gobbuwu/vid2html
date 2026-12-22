/** One resource measured over time, for example the handle count after iterations 10, 15, 20... */
export interface LeakSeries {
  iterations: number[];
  values: number[];
}

export interface LeakVerdict {
  /** Median of the last third minus median of the first third of the samples. */
  growth: number;
  /** Least-squares slope per iteration. */
  perIteration: number;
  leaked: boolean;
}

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/**
 * Tells a leak from noise. Something lost on every reload grows in step with the iterations, so a
 * series leaks when both its trend and its overall growth stand for at least `unitsPerIteration`
 * (half of the smallest leak to catch: 0.5 finds one handle lost per reload).
 */
export function judgeLeak({ iterations, values }: LeakSeries, unitsPerIteration: number): LeakVerdict {
  const n = values.length;
  if (n < 6 || iterations.length !== n) throw new Error('judgeLeak needs at least 6 samples');
  const third = Math.floor(n / 3);
  const growth = median(values.slice(-third)) - median(values.slice(0, third));
  const span = median(iterations.slice(-third)) - median(iterations.slice(0, third));
  const mx = iterations.reduce((a, b) => a + b, 0) / n;
  const my = values.reduce((a, b) => a + b, 0) / n;
  const sxx = iterations.reduce((a, x) => a + (x - mx) ** 2, 0);
  const sxy = iterations.reduce((a, x, i) => a + (x - mx) * (values[i]! - my), 0);
  const perIteration = sxy / sxx;
  return { growth, perIteration, leaked: perIteration >= unitsPerIteration && growth >= unitsPerIteration * span };
}
