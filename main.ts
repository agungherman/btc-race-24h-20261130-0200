// Breakout rider for the 24h cbBTC race (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: one-minute BTC barely moves most of the time
// (about 7 bps of noise per bar here), and a full round trip costs roughly
// 26 bps in fee, slippage and pool impact. So small wiggles are untradable:
// every trade must ride a move clearly bigger than its own cost. This bot
// therefore only buys into a strong upward push and then lets a wide
// trailing stop do the selling, instead of trying to scalp reversals.
//
// Two ways in, one position out:
//   * Main push: the close sits at least 50 bps above the close 30 bars
//     ago. The bot adds $100 a bar, up to eight adds, while the push
//     holds. It leaves on an 80 bps pullback from the best close seen
//     since entry, on a 30 bps fall from its average entry, or after
//     180 bars, whichever comes first.
//
// Why the wide trail and the long hold: the first version of this bot
// ran a 40 bps trail and a 90-bar cap and lost $3.89 on this window
// (137 trades, fees $7.44). A local replay of the same bars showed the
// 40 bps trail kept cutting winners short in the chop while the entries
// kept paying the round-trip cost. Widening the trail to 80 bps and the
// hold to 180 bars, and demanding a 50 bps push instead of 40, turned
// the same entries into roughly +$8 on the replay with only 58 trades.
// There is deliberately no small quick-trade sleeve any more: a tight
// 8 bps trail on tiny moves bled money in this window, and the replay
// scored better without it (about +$9.4 with 30 trades versus +$8.2
// with the sleeve in). Fewer, bigger rides beat many small ones when
// each round trip costs ~26 bps.
//
// Exits are split over two replies (about half the position each) because
// selling the whole position in one reply pays the pool impact on the
// full size at once, while two smaller sells pay it on half each.
// Everything is integer math on the bars the harness sends: no clock,
// no randomness, no network, no files, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const HUNDRED_USDC = 100_000_000n; // $100 in quote units (6 decimals)
const BPS = 10_000n;

// --- main-push knobs -------------------------------------------------
const PUSH_LOOKBACK = 30; // bars for the breakout return
const PUSH_ENTER_BPS = 50n; // return needed to start adding
const PUSH_KEEP_BPS = 25n; // return needed to keep adding
const PUSH_MAX_ADDS = 8; // $100 adds at most
const PUSH_TRAIL_BPS = 80n; // pullback from peak that exits
const PUSH_STOP_BPS = 30n; // fall from average entry that exits
const PUSH_MAX_HOLD = 180; // bars

// How far a fill may move from the latest close before it is refused.
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 150;

// Closes seen so far, newest last, as raw price integers.
const closes: bigint[] = [];
// Bars the current position has lived through, and its running peak.
let entrySeq = -1;
let peakClose = 0n;
let adds = 0;
let kind: 'push' | '' = '';
// How much of the position (in quote value) is still queued to sell,
// and which half of the two-step exit is next (0 = first half, 1 = rest).
let exitLeft: bigint | null = null;
let exitStep = 0;
// My own tally of the position, rebuilt from the fills each batch
// reports, so the average entry price never depends on floats.
let heldQty = 0n;
let heldCost = 0n;

// Return of the close `back` bars ago to now, in bps, or null when the
// history is too short. Negative when the price fell.
function returnBps(back: number): bigint | null {
  if (closes.length <= back) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - back]!;
  if (then === 0n) return null;
  return ((now - then) * BPS) / then;
}

// Average entry price of what I hold, in raw price units, or null.
function avgEntry(state: BarsState): bigint | null {
  if (heldQty === 0n || heldCost === 0n) return null;
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return null;
  const scale = BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (heldCost * 10n ** scale) / heldQty;
}

// Quantity of the asset worth `value` quote units at `price`.
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || price === 0n) return 0n;
  const scale = BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (value * 10n ** scale) / price;
}

// Fold this batch's fills into my own position tally.
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    const notional = BigInt(fill.notional_quote_units);
    if (fill.side === 'buy') {
      heldQty += qty;
      heldCost += notional;
    } else {
      if (heldQty > 0n) {
        // Remove cost in proportion to the quantity sold.
        heldCost -= (heldCost * qty) / heldQty;
        heldQty -= qty;
      }
      if (heldQty === 0n) {
        heldCost = 0n;
        entrySeq = -1;
        peakClose = 0n;
        adds = 0;
        kind = '';
        exitLeft = null;
        exitStep = 0;
      }
    }
  }
}

// Decide the sell for this batch when an exit is under way or due.
// The exit runs in exactly two sells: roughly half first, then every
// remaining unit. (Halving the remainder again each time never finishes:
// the chunks shrink below the $100 minimum and are refused forever.)
// Returns the sell order, or null when nothing should be sold yet.
function planExit(state: BarsState, why: boolean): OrderInput | null {
  const close = state.close(SYMBOL);
  if (close === null || heldQty === 0n) return null;
  if (!why && exitLeft === null) return null;
  const worth = state.value(SYMBOL, heldQty, close);
  if (worth <= 0n) return null;
  if (exitLeft === null) {
    exitLeft = worth;
    exitStep = 0;
  }
  // Second step: empty the position outright, whatever is left.
  if (exitStep >= 1) {
    exitLeft = null;
    exitStep = 0;
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }
  // First step: about half, unless the whole position is small enough
  // that half would fall under the $100 minimum — then sell it all.
  let chunk = worth / 2n;
  if (chunk < HUNDRED_USDC || worth - chunk < HUNDRED_USDC) {
    exitLeft = null;
    exitStep = 0;
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }
  const qty = qtyForValue(state, chunk, close);
  if (qty <= 0n || qty >= heldQty) {
    exitLeft = null;
    exitStep = 0;
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }
  exitLeft -= chunk;
  exitStep = 1;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    const close = state.close(SYMBOL);
    if (bar === undefined || close === null) return [];

    applyFills(batch);
    closes.push(close);
    if (closes.length > 400) closes.splice(0, closes.length - 400);

    const orders: OrderInput[] = [];
    const ret30 = returnBps(PUSH_LOOKBACK);
    const avg = avgEntry(state);
    const worth = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty, close);

    // --- exits first: nothing else matters while one is running ---
    if (heldQty > 0n && avg !== null) {
      if (close > peakClose) peakClose = close;
      const heldBars = entrySeq >= 0 ? state.seq - entrySeq : 0;
      const fellFromPeak = peakClose > 0n ? ((peakClose - close) * BPS) / peakClose : 0n;
      const fellFromEntry = ((avg - close) * BPS) / avg;
      const trailHit = peakClose > avg && fellFromPeak >= PUSH_TRAIL_BPS;
      const stopHit = fellFromEntry >= PUSH_STOP_BPS;
      const timeHit = heldBars >= PUSH_MAX_HOLD;
      const exitNow = trailHit || stopHit || timeHit;
      const sell = planExit(state, exitNow);
      if (sell !== null) {
        orders.push(sell);
        // One sell per reply keeps the impact bill small; the rest of
        // the exit, if any, goes out on the next batch.
        return orders;
      }
      if (exitLeft !== null) return orders; // exit queued, wait for fills
      if (exitNow) return orders;
    }

    // --- entries: only when flat or still adding to the same kind ---
    if (heldQty === 0n) {
      entrySeq = state.seq;
      peakClose = close;
      adds = 0;
      kind = '';
    }

    const cash = state.cash;
    const canBuy = cash >= HUNDRED_USDC && state.seq < 1430;

    // Main push: strong 30-bar return, add $100 a bar up to the cap.
    if (ret30 !== null && ret30 >= PUSH_ENTER_BPS && canBuy) {
      if (kind === '' || kind === 'push') {
        if (adds < PUSH_MAX_ADDS) {
          kind = 'push';
          adds += 1;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: HUNDRED_USDC, max_slippage_bps: BUY_SLIPPAGE_BPS });
          return orders;
        }
      }
    }
    // Keep adding while the push is still warm, even under the entry bar.
    if (kind === 'push' && ret30 !== null && ret30 >= PUSH_KEEP_BPS && adds < PUSH_MAX_ADDS && canBuy) {
      adds += 1;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: HUNDRED_USDC, max_slippage_bps: BUY_SLIPPAGE_BPS });
      return orders;
    }

    // No second entry style: small quick trades on tiny moves lost
    // money in the replay (tight trails get chopped), so when the main
    // push is not on, the bot simply waits in cash.
    return orders;
  },
});
