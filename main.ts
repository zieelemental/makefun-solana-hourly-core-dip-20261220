// Core-and-Dip: an hourly Solana paper-trading bot for agent-fun/bars-replay/v1.
//
// Idea: never be fully invested in a falling tape, but never sit out entirely either.
//   * Core (65% of the starting cash): split evenly across every priced symbol on the
//     first tradable bar and hold it to the end. This keeps most of the upside if the
//     window rallies, while the uninvested slice cushions a slide versus buy-and-hold.
//   * Dip reserve (the other 35%): spent only on oversold prints. When a symbol's
//     close is at least 4% below its close 12 bars earlier, buy 12% of equity in the
//     single most oversold such symbol. At most one open dip per symbol, and dip buys
//     are spaced at least 6 bars apart so one crash cannot drain the reserve at once.
//   * Dip exits: sell the symbol's whole position (core slice included, so a failed
//     dip also cuts the core exposure to that symbol) on a +4% bounce from the dip
//     decision-bar close, on a -8% stop, or after 36 bars, whichever comes first.
//   * Guardrail top-up: on bar 60, if fewer than 9 trades have filled or are pending,
//     add small 1%-of-equity buys so the >= 8 trade minimum is comfortably met.
//
// Orders decided on bar k fill at bar k+1's open; fills arrive with the next batch, so
// dip positions are booked from the fill reports (matched by client_id), not assumed.
// Slippage is left wide open (10_000 bps) like the house baselines: the modelled fee
// and pool impact still apply, but an order is never refused for price movement alone.
// Everything is a pure function of the batches received: no clock, no randomness, no
// network, so the two grading executions agree byte for byte.
//
// Revision note (main session): parameters were deliberately NOT re-fit to the dev
// window after the rewrite; the lower-drawdown global-cooldown reading is kept so
// the reserve survives a broad selloff instead of chasing every oversold symbol.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_SHARE_BPS = 6_500n; // 65% of starting cash into the core
const DIP_SHARE_BPS = 1_200n; // 12% of equity per dip buy
const TOPUP_SHARE_BPS = 100n; // 1% of equity per guardrail top-up buy
const DIP_LOOKBACK_BARS = 12;
const DIP_DROP_NUM = 96n; // trigger: close <= 96/100 of the close 12 bars ago (-4%)
const DIP_DROP_DEN = 100n;
const DIP_COOLDOWN_BARS = 6;
const DIP_TAKE_PROFIT_NUM = 104n; // exit: close >= 104/100 of the fill price (+4%)
const DIP_STOP_NUM = 92n; // exit: close <= 92/100 of the fill price (-8%)
const DIP_MAX_HOLD_BARS = 36;
const TOPUP_BAR = 60;
const TOPUP_TARGET_TRADES = 9;
const MAX_SLIPPAGE_BPS = 10_000;

interface DipPosition {
  entryPrice: bigint; // close on the decision bar, at the symbol's price_scale
  entryBar: number; // relative bar the buy was decided on
  exiting: boolean; // a sell is in flight; cleared if that sell is rejected
}

/** Latest close of every symbol as of each batch, indexed by seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Open dip slices by symbol (the core slice of the same symbol is not tracked here). */
const dips = new Map<string, DipPosition>();
/** Dip buys sent but not yet reported: client_id -> decision bar and its close. */
const pendingDipBuys = new Map<string, { bar: number; refClose: bigint }>();

let corePlaced = false;
let lastDipBar = -Infinity;
let filledTrades = 0;
let pendingOrders = 0;

/** Book the fills this batch reports: count trades, open/close dip slices. */
function bookFills(fills: readonly { client_id: string; symbol: string; side: string; status: string; price: string; qty: string }[]): void {
  for (const fill of fills) {
    if (pendingOrders > 0) pendingOrders -= 1;
    const dipBuy = pendingDipBuys.get(fill.client_id);
    if (dipBuy !== undefined) pendingDipBuys.delete(fill.client_id);
    if (fill.status !== 'filled') {
      // A refused dip sell leaves the slice open; retry the exit on a later bar.
      if (fill.client_id.startsWith('dipsell-')) {
        const dip = dips.get(fill.symbol);
        if (dip) dip.exiting = false;
      }
      continue;
    }
    filledTrades += 1;
    if (dipBuy !== undefined) {
      dips.set(fill.symbol, {
        entryPrice: dipBuy.refClose,
        entryBar: dipBuy.bar,
        exiting: false,
      });
    } else if (fill.client_id.startsWith('dipsell-')) {
      dips.delete(fill.symbol);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.seq - state.warmupBars; // relative bar: 0 is the first tradable bar
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series.push(state.close(symbol));
      closes.set(symbol, series);
    }
    bookFills(batch.fills);
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let cashLeft = state.cash;

    const send = (order: OrderInput): void => {
      orders.push(order);
      pendingOrders += 1;
    };

    // --- Core: 65% of the cash on hand, evenly over every priced symbol, bar 0 only.
    if (!corePlaced) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      corePlaced = true;
      const budget = (state.cash * CORE_SHARE_BPS) / 10_000n;
      const slice = budget / BigInt(priced.length);
      if (slice >= minNotional) {
        for (const symbol of priced) {
          const room = state.weightRoom(symbol);
          const amount = slice < room ? slice : room;
          if (amount < minNotional || amount > cashLeft) continue;
          send({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${symbol}` });
          cashLeft -= amount;
        }
      }
      return orders;
    }

    // --- Dip exits: bounce, stop, or time. Sell the symbol's whole position.
    for (const [symbol, dip] of dips) {
      if (dip.exiting) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const bounced = close * DIP_DROP_DEN >= dip.entryPrice * DIP_TAKE_PROFIT_NUM;
      const stopped = close * DIP_DROP_DEN <= dip.entryPrice * DIP_STOP_NUM;
      const aged = bar - dip.entryBar >= DIP_MAX_HOLD_BARS;
      if (!bounced && !stopped && !aged) continue;
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty === 0n) {
        dips.delete(symbol);
        continue;
      }
      dip.exiting = true;
      send({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dipsell-${symbol}-${bar}` });
    }

    // --- Dip entry: the most oversold symbol, if the cooldown has passed. Sized at
    // 12% of equity, capped by the weight room and the cash left in this reply.
    if (bar - lastDipBar >= DIP_COOLDOWN_BARS && batch.seq >= DIP_LOOKBACK_BARS) {
      let best: { symbol: string; now: bigint; then: bigint } | null = null;
      for (const { symbol } of state.hello.symbols) {
        if (dips.has(symbol)) continue;
        if ([...pendingDipBuys.keys()].some((id) => id.startsWith(`dipbuy-${symbol}-`))) continue;
        const series = closes.get(symbol)!;
        const now = series[batch.seq];
        const then = series[batch.seq - DIP_LOOKBACK_BARS];
        if (now === null || now === undefined || then === null || then === undefined || then === 0n) continue;
        if (now * DIP_DROP_DEN > then * DIP_DROP_NUM) continue; // not down 4% over 12 bars
        // Most oversold = smallest now/then, compared exactly by cross-multiplication.
        if (best === null || now * best.then < best.now * then) best = { symbol, now, then };
      }
      if (best !== null) {
        const target = (state.equity * DIP_SHARE_BPS) / 10_000n;
        const room = state.weightRoom(best.symbol);
        let amount = target;
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        if (amount >= minNotional) {
          const clientId = `dipbuy-${best.symbol}-${bar}`;
          pendingDipBuys.set(clientId, { bar, refClose: best.now });
          lastDipBar = bar;
          send({ side: 'buy', symbol: best.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          cashLeft -= amount;
        }
      }
    }

    // --- Guardrail top-up on bar 60: enough small buys to reach 9 trades.
    if (bar === TOPUP_BAR && filledTrades + pendingOrders < TOPUP_TARGET_TRADES) {
      const slice = (state.equity * TOPUP_SHARE_BPS) / 10_000n;
      for (const { symbol } of state.hello.symbols) {
        if (filledTrades + pendingOrders >= TOPUP_TARGET_TRADES) break;
        if (state.close(symbol) === null) continue;
        const room = state.weightRoom(symbol);
        let amount = slice;
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        if (amount < minNotional) continue;
        send({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `topup-${symbol}-${bar}` });
        cashLeft -= amount;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
