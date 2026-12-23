import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

// Clean hourly dip rotation: rank every symbol by how oversold its
// volatility-scaled 6h/24h fall is, require a two-hour bounce before
// buying, hold at most two, and leave on stop, rotation, or trailing exit.
const FAST_HOURS = 6;
const SLOW_HOURS = 24;
const VOL_HOURS = 24;
const MAX_HOLDINGS = 2;
const WEIGHT = 0.12;
const MIN_SCORE = 1.3;
const MIN_BREADTH = 0;
const HARD_STOP = -0.025;
const TRAIL_ARM = 0.018;
const TRAIL_GIVEBACK = 0.012;
const MAX_IMPACT_BPS = 45n;
const SLIPPAGE_BPS = 60;

const closes = new Map<string, number[]>();
const peakPnl = new Map<string, number>();
const enteredAt = new Map<string, number>();

function history(symbol: string): number[] {
  let rows = closes.get(symbol);
  if (!rows) {
    rows = [];
    closes.set(symbol, rows);
  }
  return rows;
}

function ret(rows: number[], hours: number): number | null {
  if (rows.length <= hours) return null;
  const then = rows[rows.length - 1 - hours]!;
  const now = rows[rows.length - 1]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function hourlyVol(rows: number[]): number {
  const tail = rows.slice(-(VOL_HOURS + 1));
  if (tail.length < 8) return 0.02;
  const moves: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    moves.push(Math.log(tail[i]! / tail[i - 1]!));
  }
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  const variance = moves.reduce((a, b) => a + (b - mean) ** 2, 0) / moves.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function scoreOf(symbol: string): number | null {
  const rows = history(symbol);
  const fast = ret(rows, FAST_HOURS);
  const slow = ret(rows, SLOW_HOURS);
  if (fast === null || slow === null) return null;
  const vol = hourlyVol(rows);
  const fastZ = fast / (vol * Math.sqrt(FAST_HOURS));
  const slowZ = slow / (vol * Math.sqrt(SLOW_HOURS));
  const bounce = ret(rows, 2) ?? 0;
  const bounceZ = bounce / (vol * Math.sqrt(2));
  if (bounce <= 0) return -2;
  return -0.58 * fastZ - 0.22 * slowZ + 0.45 * bounceZ;
}

function positionPnl(state: BarsState, symbol: string): number | null {
  const held = state.positions.get(symbol);
  if (!held || held.cost <= 0n) return null;
  const worth = state.value(symbol, held.qty);
  return Number(worth) / Number(held.cost) - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 6;
      history(bar.symbol).push(Number(bar.c) / 10 ** scale);
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const scores = new Map<string, number>();
    for (const symbol of state.symbols.keys()) {
      const value = scoreOf(symbol);
      if (value !== null) scores.set(symbol, value);
    }
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
    const breadthRows = [...state.symbols.keys()]
      .map((symbol) => ret(history(symbol), 12))
      .filter((value): value is number => value !== null);
    const breadth = breadthRows.length
      ? breadthRows.filter((value) => value > 0).length / breadthRows.length
      : 0;
    const keep = new Set(ranked.slice(0, MAX_HOLDINGS).map(([symbol]) => symbol));
    for (const [symbol, held] of state.positions) {
      const pnl = positionPnl(state, symbol);
      if (pnl === null) continue;
      const peak = Math.max(peakPnl.get(symbol) ?? pnl, pnl);
      peakPnl.set(symbol, peak);
      const heldHours = state.seq - (enteredAt.get(symbol) ?? state.seq);
      const trendGone = heldHours >= 10 && (scores.get(symbol) ?? -1) < -0.15;
      const rotatedOut = !keep.has(symbol) && heldHours >= 18;
      const trailed = peak >= TRAIL_ARM && pnl <= peak - TRAIL_GIVEBACK;
      if (pnl <= HARD_STOP || trendGone || rotatedOut || trailed) {
        orders.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
        peakPnl.delete(symbol);
        enteredAt.delete(symbol);
      }
    }
    const selling = new Set(orders.map((order) => order.symbol));
    const openAfter = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    let slots = Math.min(MAX_HOLDINGS, state.hello.caps.max_open_positions) - openAfter;
    if (breadth < MIN_BREADTH) slots = 0;
    for (const [symbol, value] of ranked) {
      if (slots <= 0) break;
      if (value < MIN_SCORE) break;
      if (state.positions.has(symbol) && !selling.has(symbol)) continue;
      if (selling.has(symbol)) continue;
      const equity = Number(state.equity);
      const wanted = BigInt(Math.floor(equity * WEIGHT * Math.min(1.25, 0.7 + value * 0.25)));
      const room = state.weightRoom(symbol);
      const notional = wanted < room ? wanted : room;
      if (notional <= 0n) continue;
      if (notional > state.cash) continue;
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      enteredAt.set(symbol, state.seq);
      peakPnl.set(symbol, 0);
      slots -= 1;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
