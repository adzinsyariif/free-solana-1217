// Free Solana Hourly Bars Sprint entry.
//
// Idea: the scored window is 72 hourly bars with no warm-up, so the bot must
// earn its information inside the window. It starts with a modest equal
// basket (so a straight rally is not missed entirely), then every 8 hours
// rotates toward the assets whose multi-horizon trend is strongest after
// adjusting for their own volatility, buying short dips inside longer
// uptrends rather than chasing the last few hours. Overall exposure follows
// the median asset's 24h trend, so a broad sell-off parks capital in cash
// instead of riding every asset down. Turnover is deliberately low: fees
// and slippage on hourly crypto bars punish churn.
//
// Deterministic: no clock, no environment, no randomness. Orders are sized
// from account state only, and every tie is broken by symbol name.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_WEIGHT = 0.06; // per symbol at the first bar (42% invested total)
const REBALANCE_EVERY = 8; // hours between rotations
const FIRST_REBALANCE = 8; // first rotation once 8 closes exist
const LAST_REBALANCE = 64; // no fresh rotation in the final hours
const TOP_K = 4;
const MAX_WEIGHT = 0.24; // stay under the 25% cap
const BAND = 0.05; // only trade when target differs by >5% of equity
const SLIPPAGE_BPS = 250;

const closes = new Map<string, number[]>();
const stoppedOut = new Set<string>(); // symbols cut by the trailing stop, until next rotation
let peakEquity = 0;
let filledTrades = 0;
let pendingWeights: Map<string, number> | null = null; // rotation targets not yet funded

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function momentum(history: number[], hours: number): number {
  const back = Math.min(hours, history.length - 1);
  if (back <= 0) return 0;
  return history[history.length - 1] / history[history.length - 1 - back] - 1;
}

function hourlyVol(history: number[]): number {
  const window = history.slice(-25);
  if (window.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = 1; i < window.length; i++) rets.push(Math.log(window[i] / window[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Longer trend counts most; the last 6h enters with a negative sign so the
// bot prefers assets that pulled back inside an uptrend over ones that just
// spiked. Dividing by sqrt(vol) keeps wild memecoins from dominating on
// raw return alone.
function score(history: number[]): number {
  const raw = 0.6 * momentum(history, 24) + 0.25 * momentum(history, 12) - 0.4 * momentum(history, 6);
  return raw / Math.sqrt(Math.max(hourlyVol(history), 0.002));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function positionValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

function targetWeights(state: BarsState, symbols: string[]): Map<string, number> {
  const scored = symbols
    .map((symbol) => ({ symbol, value: score(closes.get(symbol) ?? []) }))
    .sort((a, b) => b.value - a.value || a.symbol.localeCompare(b.symbol));
  const regime = median(symbols.map((s) => momentum(closes.get(s) ?? [], 24)));
  let exposure = regime > 0.01 ? 0.96 : regime > -0.02 ? 0.8 : 0.5;
  const equity = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > 0.16) exposure = Math.min(exposure, 0.3);
  else if (drawdown > 0.1) exposure = Math.min(exposure, 0.55);

  const selected = scored.slice(0, TOP_K).filter((s) => s.value > 0);
  const weights = new Map<string, number>();
  for (const s of selected) weights.set(s.symbol, Math.min(MAX_WEIGHT, exposure / selected.length));
  return weights;
}

function ordersToward(state: BarsState, weights: Map<string, number>, band: number): OrderInput[] {
  const scale = 10 ** state.hello.capital.quote_scale;
  const equity = Number(state.equity) / scale;
  let cash = Number(state.cash) / scale;
  const orders: OrderInput[] = [];
  const symbols = [...state.symbols.keys()].sort();

  // Sells first; their proceeds do not fund buys in the same reply, so buys
  // below are capped by the cash already on hand.
  for (const symbol of symbols) {
    const current = positionValue(state, symbol);
    const target = (weights.get(symbol) ?? 0) * equity;
    const pos = state.positions.get(symbol);
    if (pos && current - target > band * equity && current > 0) {
      const fraction = Math.min(1, (current - target) / current);
      const qty = (pos.qty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  for (const symbol of symbols) {
    const current = positionValue(state, symbol);
    const target = (weights.get(symbol) ?? 0) * equity;
    const room = Number(state.weightRoom(symbol)) / scale;
    const spend = Math.min(target - current, cash * 0.98, room);
    if (target - current > band * equity && spend > 1) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend * scale)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= spend;
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const symbols = [...state.symbols.keys()].sort();
    for (const symbol of symbols) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      const history = closes.get(symbol) ?? [];
      history.push(price);
      closes.set(symbol, history);
    }
    const scale = 10 ** state.hello.capital.quote_scale;
    peakEquity = Math.max(peakEquity, Number(state.equity) / scale);
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    if (batch.seq === state.warmupBars) {
      const weights = new Map(symbols.map((s) => [s, INIT_WEIGHT]));
      return ordersToward(state, weights, 0);
    }
    const tradedBars = batch.seq - state.warmupBars;
    if (
      tradedBars >= FIRST_REBALANCE &&
      tradedBars <= LAST_REBALANCE &&
      (tradedBars - FIRST_REBALANCE) % REBALANCE_EVERY === 0
    ) {
      stoppedOut.clear();
      pendingWeights = targetWeights(state, symbols);
      return ordersToward(state, pendingWeights, BAND);
    }

    // Sell proceeds land a bar after a rotation's sells, so the buys they
    // fund are placed on the following bars until the targets are reached
    // (skipping anything the trailing stop has since cut).
    if (pendingWeights && tradedBars < 68) {
      const weights = new Map([...pendingWeights].filter(([s]) => !stoppedOut.has(s)));
      const topUp = ordersToward(state, weights, 0.03).filter((o) => o.side === 'buy');
      if (topUp.length > 0) return topUp;
      pendingWeights = null;
    }

    // Between rotations, a position that falls 9% below its highest close
    // of the last day is cut in full. Hourly crypto trends reverse hard;
    // waiting up to 8 hours for the next rotation to notice is how a small
    // loss becomes the drawdown that fails the guardrail.
    if (tradedBars >= 6 && tradedBars < 70) {
      const exits: OrderInput[] = [];
      for (const symbol of symbols) {
        const pos = state.positions.get(symbol);
        const history = closes.get(symbol) ?? [];
        if (!pos || pos.qty === 0n || history.length < 6) continue;
        const recentPeak = Math.max(...history.slice(-24));
        if (history[history.length - 1] < recentPeak * 0.91) {
          exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
          stoppedOut.add(symbol);
        }
      }
      if (exits.length > 0) return exits;
    }

    // Guardrail insurance: the entry needs at least 8 filled trades. The
    // opening basket plus rotations clear that in any normal window, but if
    // fills were rejected along the way, force small rotations late rather
    // than rank below every qualifying entry.
    if (tradedBars >= 52 && tradedBars < 68 && filledTrades < 8 && tradedBars % 2 === 0) {
      const weights = targetWeights(state, symbols);
      if (weights.size === 0) weights.set(symbols[0], 0.1);
      const forced = ordersToward(state, weights, 0.01);
      if (forced.length > 0) return forced;
      const held = symbols.find((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
      if (held) {
        const qty = state.positions.get(held)!.qty / 4n;
        if (qty > 0n) return [{ side: 'sell', symbol: held, qty, max_slippage_bps: SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
