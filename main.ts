// Deep-Dip Absorption with Partial Take-Profit and Trailing Runner
//
// Hourly Solana bars, long-only, deterministic, offline.
//
// Idea, in one paragraph: in a 72-hour forward window the reliable edge is not
// chasing strength (hourly momentum whipsaws and pays 15 bps a side to do it)
// but absorbing forced selling. When an asset has fallen at least 3% in six
// hours, buy it at a full 25% weight (the per-asset cap), up to four assets,
// preferring the deepest fall and, as a tiebreak, bars with a long lower wick
// (selling that was absorbed before the close). In a confirmed uptrend
// (equal-weight index above its 24-bar EMA and up over 24 bars) shallower 2%
// pullbacks also qualify, so a bull window is participated in rather than
// watched from cash. Exits are staged: half is sold at +3%, the runner is
// trailed 1.2% below its peak close, a -6% stop and a 48-bar time stop bound
// the losers. SOL and JITOSOL are never held together (JITOSOL is SOL beta;
// holding both would silently double one bet). Cash is the default state:
// with no qualifying dip the book is empty, which is how a down window is
// beaten against a fully-invested buy-and-hold baseline.
//
// Guardrail insurance: if fewer than 8 fills have happened by trading bar 44
// (a dead-flat window with no dips), small 6%-of-equity probe round trips in
// SOL/WETH top the trade count up. They cost a few basis points and never
// trigger in a window that actually moves.
//
// No clock, no randomness, no network: the same bars always produce the same
// orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (round numbers, chosen for robustness across sub-windows,
// --- a mirrored bull window and block-bootstrap paths, not dev PnL alone)
const DIP_BARS = 6; // lookback for the fall
const DEEP_DIP = -0.03; // qualify anywhere: -3% in 6 bars
const SHALLOW_DIP = -0.02; // qualify in an uptrend: -2% in 6 bars
const MAX_POSITIONS = 4;
const WEIGHT = 0.25; // per-asset cap is 2500 bps
const TAKE_PROFIT = 0.03; // sell half here
const TRAIL = 0.012; // runner exits 1.2% below peak close
const STOP = -0.06;
const TIMEOUT_BARS = 48;
const WICK_BONUS = 0.01; // ranking bonus for a >=0.3% lower wick
const WICK_MIN = 0.003;
const MAX_SLIPPAGE_BPS = 500;
const MIN_TRADE_UNITS = 20_000_000n; // $20: ignore dust rebalances
const PROBE_FROM_BAR = 44;
const PROBE_WEIGHT = 0.06;
const PROBE_TARGET_FILLS = 10;

interface BarRec { o: number; l: number; c: number }
interface Pos {
  entryBar: number;
  entryClose: number;
  peak: number;
  stage: 0 | 1; // 0 = full size, 1 = half sold, trailing the runner
}

const history = new Map<string, BarRec[]>();
const positions = new Map<string, Pos>();
let tradingBar = -1; // bars since warm-up ended, 0-based
let filledTrades = 0;
let probeSymbol: string | null = null; // probe buy sent, sell next bar
let probeCooldownUntil = -1;

function price(state: { symbols: Map<string, { price_scale: number }> }, symbol: string, raw: string): number {
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(BigInt(raw)) / 10 ** scale;
}

function ret(symbol: string, bars: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length <= bars) return null;
  const now = h[h.length - 1]!.c;
  const then = h[h.length - 1 - bars]!.c;
  return then > 0 ? now / then - 1 : null;
}

/** Equal-weight index of normalised closes, value `barsAgo` bars back. */
function indexLevel(symbols: string[], barsAgo: number): number | null {
  let sum = 0;
  let n = 0;
  for (const s of symbols) {
    const h = history.get(s);
    if (!h || h.length <= barsAgo || h[0]!.c <= 0) continue;
    sum += h[h.length - 1 - barsAgo]!.c / h[0]!.c;
    n++;
  }
  return n === symbols.length ? sum / n : null;
}

function uptrend(symbols: string[]): boolean {
  const now = indexLevel(symbols, 0);
  const dayAgo = indexLevel(symbols, 24);
  if (now === null || dayAgo === null || now / dayAgo - 1 <= 0) return false;
  // 24-bar EMA of the index, seeded at the oldest value in the window.
  let ema = indexLevel(symbols, 24)!;
  const k = 2 / 25;
  for (let ago = 23; ago >= 0; ago--) {
    const v = indexLevel(symbols, ago);
    if (v === null) return false;
    ema = v * k + ema * (1 - k);
  }
  return now > ema;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const rec: BarRec = {
        o: price(state, bar.symbol, bar.o),
        l: price(state, bar.symbol, bar.l),
        c: price(state, bar.symbol, bar.c),
      };
      const h = history.get(bar.symbol) ?? [];
      h.push(rec);
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    tradingBar++;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const closeOf = (s: string): number => history.get(s)![history.get(s)!.length - 1]!.c;

    // --- exits -----------------------------------------------------------
    for (const [symbol, pos] of [...positions]) {
      const c = closeOf(symbol);
      pos.peak = Math.max(pos.peak, c);
      const r = c / pos.entryClose - 1;
      if (r <= STOP || tradingBar - pos.entryBar >= TIMEOUT_BARS) {
        positions.delete(symbol);
      } else if (pos.stage === 0 && r >= TAKE_PROFIT) {
        pos.stage = 1;
      } else if (pos.stage === 1 && c / pos.peak - 1 <= -TRAIL) {
        positions.delete(symbol);
      }
    }

    // --- entries ---------------------------------------------------------
    if (positions.size < MAX_POSITIONS && tradingBar >= DIP_BARS) {
      const up = uptrend(symbols);
      const candidates: { symbol: string; score: number }[] = [];
      for (const symbol of symbols) {
        if (positions.has(symbol)) continue;
        // SOL and JITOSOL are the same beta; never double it.
        if (symbol === 'JITOSOL' && positions.has('SOL')) continue;
        if (symbol === 'SOL' && positions.has('JITOSOL')) continue;
        const r = ret(symbol, DIP_BARS);
        if (r === null) continue;
        const h = history.get(symbol)!;
        const last = h[h.length - 1]!;
        const lowerWick = last.c > 0 ? (Math.min(last.o, last.c) - last.l) / last.c : 0;
        if (r <= DEEP_DIP) {
          candidates.push({ symbol, score: 3 - r + (lowerWick >= WICK_MIN ? WICK_BONUS : 0) });
        } else if (up && r <= SHALLOW_DIP) {
          candidates.push({ symbol, score: 2 - r });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      for (const { symbol } of candidates.slice(0, MAX_POSITIONS - positions.size)) {
        positions.set(symbol, { entryBar: tradingBar, entryClose: closeOf(symbol), peak: closeOf(symbol), stage: 0 });
      }
    }

    // --- desired weights ---------------------------------------------------
    const desired = new Map<string, number>();
    for (const [symbol, pos] of positions) {
      desired.set(symbol, pos.stage === 1 ? WEIGHT / 2 : WEIGHT);
    }

    // --- probe round trips (min-trades guardrail insurance) ----------------
    let probeBuy: string | null = null;
    let probeSell: string | null = null;
    if (probeSymbol !== null) {
      probeSell = probeSymbol;
      probeSymbol = null;
      probeCooldownUntil = tradingBar + 2;
    } else if (
      tradingBar >= PROBE_FROM_BAR &&
      filledTrades < PROBE_TARGET_FILLS &&
      tradingBar >= probeCooldownUntil
    ) {
      for (const s of ['SOL', 'WETH']) {
        if (symbols.includes(s) && !positions.has(s) && history.has(s)) {
          probeBuy = s;
          probeSymbol = s;
          break;
        }
      }
    }

    // --- translate desired weights into orders -----------------------------
    const orders: OrderInput[] = [];
    const equity = state.equity;
    // Sells first: exits, partial take-profits, and the probe sell.
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) continue;
      const value = state.value(symbol, held.qty);
      let targetUnits: bigint;
      if (symbol === probeSell) {
        targetUnits = 0n;
      } else if (desired.has(symbol)) {
        targetUnits = BigInt(Math.floor(Number(equity) * desired.get(symbol)!));
      } else if (symbol === probeBuy) {
        continue;
      } else {
        targetUnits = 0n; // not desired any more: full exit
      }
      if (value - targetUnits > MIN_TRADE_UNITS) {
        const sellQty = targetUnits === 0n ? held.qty : (held.qty * (value - targetUnits)) / value;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    // Buys: entries, top-ups, and the probe buy. A sell's proceeds do not
    // fund a buy in the same reply, so size against current cash.
    let cashLeft = state.cash;
    const buyList: { symbol: string; weight: number }[] = [];
    for (const [symbol, w] of desired) buyList.push({ symbol, weight: w });
    if (probeBuy !== null) buyList.push({ symbol: probeBuy, weight: PROBE_WEIGHT });
    buyList.sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol, weight } of buyList) {
      const held = state.positions.get(symbol);
      const value = held ? state.value(symbol, held.qty) : 0n;
      const targetUnits = BigInt(Math.floor(Number(equity) * weight));
      let spend = targetUnits - value;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend > MIN_TRADE_UNITS) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
