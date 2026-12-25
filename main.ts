// Tidepool Reversion — a deterministic paper-trading bot for the
// hourly SOL/USDC paper challenge. Paper money only; no real funds.
//
// Idea: on hourly bars a sharp dip below a coin's own recent average
// is usually a tide going out, not the sea draining. The bot waits
// until a name sits well under its 30-bar mean (a z-score below
// -1.0) with momentum already washed out, then buys the pool while
// it is still low. It sells when the tide comes back — price near
// the mean again — or when the pool turns out to be a hole: 5%
// under cost, or a full day held with nothing to show. At most
// three pools at once, each a modest slice, checked every three
// bars so the bot is patient without being asleep. If the window
// runs late with too few trades for the guardrail, the entry line
// rises a little rather than leaving the book empty.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const WINDOW = 30;
const CHECK_EVERY = 3;
const HOLD = 3;
const ENTRY_Z = -1.0;
const LATE_Z = -0.45;
const EXIT_Z = -0.2;
const TAKE = 1.05;
const STOP = 0.95;
const MAX_HOLD_BARS = 24;
const SLICE_BPS = 1400n;
const SLIPPAGE = 10_000;

interface Track {
  closes: number[];
  boughtAtSeq: number;
}

const tracks = new Map<string, Track>();
let nextCheck = WINDOW;
let entering: string[] | null = null;
let opened = 0;
let lastSeq = 0;
let totalBars = 0;

function stats(symbol: string): { z: number; rsi: number; now: number } | null {
  const t = tracks.get(symbol);
  if (!t || t.closes.length < WINDOW) return null;
  const slice = t.closes.slice(-WINDOW);
  const now = slice[slice.length - 1];
  if (!(now > 0)) return null;
  const mean = slice.reduce((a, b) => a + b, 0) / WINDOW;
  const variance = slice.reduce((a, b) => a + (b - mean) * (b - mean), 0) / WINDOW;
  const sd = Math.sqrt(variance);
  if (!(sd > 0) || !(mean > 0)) return null;
  let gains = 0;
  let losses = 0;
  for (let i = slice.length - 14; i < slice.length; i++) {
    const d = slice[i] - slice[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  return { z: (now - mean) / sd, rsi, now };
}

function wanted(state: BarsState): string[] {
  const late = opened < 6 && lastSeq > totalBars - 48;
  const line = late ? LATE_Z : ENTRY_Z;
  const ranked: { symbol: string; z: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const s = stats(symbol);
    if (s && s.z < line && s.rsi < 52) ranked.push({ symbol, z: s.z });
  }
  ranked.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
  const slots = Math.min(HOLD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return ranked.slice(0, Math.max(0, slots - state.positions.size)).map((r) => r.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const weightCap = BigInt(caps.max_weight_bps) < SLICE_BPS ? BigInt(caps.max_weight_bps) : SLICE_BPS;
  const byWeight = (weightCap * state.equity) / BPS;
  const buffered = (even * 98n) / 100n;
  const slice = buffered < byWeight ? buffered : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  opened += coming.length;
  for (const s of coming) {
    const t = tracks.get(s);
    if (t) t.boughtAtSeq = lastSeq;
  }
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE }));
}

await runBars({
  onHello(state) {
    totalBars = state.warmupBars + 72;
    nextCheck = Math.max(WINDOW, state.warmupBars);
    for (const { symbol } of state.hello.symbols) tracks.set(symbol, { closes: [], boughtAtSeq: -1 });
  },
  onBatch(state, batch) {
    lastSeq = batch.seq;
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol);
      if (!t) continue;
      const close = Number(bar.c);
      if (close > 0) t.closes.push(close);
    }
    if (state.warmingUp) return [];

    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const close = state.close(symbol);
      const t = tracks.get(symbol);
      if (close === null || p.qty === 0n || !t) continue;
      const value = state.value(symbol, p.qty, close);
      const ratio = p.cost > 0n ? Number(value) / Number(p.cost) : 1;
      const s = stats(symbol);
      const tideBack = s !== null && s.z > EXIT_Z && ratio > 1.005;
      const held = t.boughtAtSeq >= 0 ? batch.seq - t.boughtAtSeq : 0;
      if (ratio >= TAKE || ratio <= STOP || tideBack || held >= MAX_HOLD_BARS) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE });
        t.boughtAtSeq = -1;
      }
    }
    if (exits.length > 0) {
      entering = null;
      return exits;
    }
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextCheck) return [];
    nextCheck = batch.seq + CHECK_EVERY;
    if (totalBars > 0 && batch.seq > totalBars - 12) return [];
    const want = wanted(state);
    if (want.length === 0) return [];
    entering = want;
    return buys(state, want);
  },
});

console.error(`tidepool-reversion finished after seq ${lastSeq}, opened ${opened}`);
