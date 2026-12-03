// Dip-rotation bot for make.fun stocks-race-24h-20261202-0400.
//
// Idea, in one paragraph: on one-minute bars of four tokenized stocks the tape
// is mostly noise and every round trip costs ~30-40 bps, so the bot only holds
// assets with a genuine four-hour uptrend and otherwise sits in cash. A slow
// core rotates hourly into the three assets with the best trailing 240-bar
// return (25% of equity each, only when that return is positive). A small
// satellite sleeve (10% of equity) buys a fresh dip -- price crossing below
// its 30-bar EMA by 40 bps while the 240-bar trend is still up -- and exits
// on recovery to the EMA, an 80 bps gain, a 120 bps stop, or after 120 bars,
// with a 60-bar cooldown so a stopped-out dip is never rebought immediately.
// Everything is deterministic: integer money, float signals from bar closes
// only, no clock, no network, no randomness.
//
// Entry/exit accounting: the bot tracks a core lot and a satellite lot per
// symbol from the fills the harness reports, so a sell always names the lot
// it closes.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 240; // bars behind the 4-hour trend
const REBALANCE_EVERY = 60; // bars between core rotations
const CORE_TOP_N = 3; // assets held by the core
const CORE_WEIGHT_BPS = 2500; // 25% of equity per core holding
const SAT_WEIGHT_BPS = 1000; // 10% of equity per satellite dip-buy
const SAT_DIP_BPS = 40; // dip below the 30-bar EMA that arms a buy
const SAT_TAKE_BPS = 80; // satellite take-profit, bps above its fill
const SAT_STOP_BPS = 120; // satellite stop-loss, bps below its fill
const SAT_MAX_HOLD = 120; // bars before a satellite position is closed
const SAT_COOLDOWN = 60; // bars after a satellite exit before re-entry
const MAX_SLIPPAGE_BPS = 300; // headroom over the largest 1-minute move seen
const MIN_NOTIONAL = 1000000n; // 1 USDC, in quote units
const BPS = 10000n;

interface SymState {
  closes: number[]; // USD closes, oldest first
  ema30: number | null;
  coreQty: bigint; // raw units held by the core lot
  satQty: bigint; // raw units held by the satellite lot
  satEntryPrice: number; // USD fill price of the satellite lot
  satEntrySeq: number; // batch seq of the satellite fill
  lastSatExitSeq: number; // batch seq of the last emptied satellite lot
  prevDip: boolean; // was the previous bar already below the dip line
}

const per: Map<string, SymState> = new Map();

function symState(sym: string): SymState {
  let s = per.get(sym);
  if (s === undefined) {
    s = {
      closes: [],
      ema30: null,
      coreQty: 0n,
      satQty: 0n,
      satEntryPrice: 0,
      satEntrySeq: 0,
      lastSatExitSeq: -1000000,
      prevDip: false,
    };
    per.set(sym, s);
  }
  return s;
}

function priceUsd(raw: bigint): number {
  return Number(raw) / 1e8;
}

/** Raw-unit quantity worth `quoteUnits` at `priceRaw` (price scale 8). */
function qtyForValue(state: BarsState, sym: string, quoteUnits: bigint): bigint {
  const meta = state.symbols.get(sym);
  const price = state.close(sym);
  if (meta === undefined || price === null || price === 0n) return 0n;
  const num =
    quoteUnits * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // --- fold the fills of the previous batch into the lot bookkeeping ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const s = symState(f.symbol);
      const qty = BigInt(f.qty);
      if (f.client_id.startsWith('c')) {
        s.coreQty += f.side === 'buy' ? qty : -qty;
        if (s.coreQty < 0n) s.coreQty = 0n;
      } else if (f.client_id.startsWith('s')) {
        if (f.side === 'buy') {
          s.satQty += qty;
          s.satEntryPrice = priceUsd(BigInt(f.price));
          s.satEntrySeq = state.seq;
        } else {
          s.satQty -= qty;
          if (s.satQty <= 0n) {
            s.satQty = 0n;
            s.lastSatExitSeq = state.seq;
          }
        }
      }
    }
    // Reconcile against the authoritative account: lots must sum to holdings.
    for (const [sym, held] of state.positions) {
      const s = symState(sym);
      const total = s.coreQty + s.satQty;
      if (total !== held.qty) {
        s.coreQty = held.qty - s.satQty;
        if (s.coreQty < 0n) {
          s.coreQty = 0n;
          s.satQty = held.qty;
        }
      }
    }

    if (state.warmingUp) return [];

    // --- update signals from this batch's bars ---
    const present = new Set<string>();
    for (const b of batch.bars) {
      present.add(b.symbol);
      const s = symState(b.symbol);
      const c = priceUsd(BigInt(b.c));
      s.closes.push(c);
      if (s.closes.length > 320) s.closes.splice(0, s.closes.length - 320);
      const a = 2 / 31;
      s.ema30 = s.ema30 === null ? c : c * a + s.ema30 * (1 - a);
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const equity = state.equity;

    const pushBuy = (sym: string, amount: bigint, kind: 'c' | 's'): void => {
      if (amount < MIN_NOTIONAL) return;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < MIN_NOTIONAL) return;
      const room = state.weightRoom(sym);
      if (amount > room) amount = room;
      if (amount < MIN_NOTIONAL) return;
      if (orders.length >= 16) return;
      orders.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `${kind}${state.seq}${sym}`,
      });
      cashLeft -= amount;
    };

    const pushSell = (sym: string, qty: bigint, kind: 'c' | 's'): void => {
      if (qty <= 0n) return;
      const lotQty = kind === 'c' ? symState(sym).coreQty : symState(sym).satQty;
      if (qty > lotQty) qty = lotQty;
      if (qty <= 0n) return;
      const wholeLot = qty >= lotQty;
      const value = state.value(sym, qty);
      if (!wholeLot && value < MIN_NOTIONAL) return;
      if (orders.length >= 16) return;
      orders.push({
        side: 'sell',
        symbol: sym,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `${kind}${state.seq}${sym}`,
      });
    };

    const ready = (sym: string): boolean => {
      const s = symState(sym);
      return (
        present.has(sym) &&
        s.ema30 !== null &&
        s.closes.length > LOOKBACK &&
        state.close(sym) !== null
      );
    };

    const trend240 = (sym: string): number => {
      const s = symState(sym);
      const n = s.closes.length;
      return s.closes[n - 1]! / s.closes[n - 1 - LOOKBACK]! - 1;
    };

    // --- satellite exits, then entries (fresh cross-down only, with cooldown) ---
    for (const sym of state.symbols.keys()) {
      if (!ready(sym)) continue;
      const s = symState(sym);
      const close = priceUsd(state.close(sym)!);
      if (s.satQty > 0n) {
        const gainBps = ((close / s.satEntryPrice - 1) * 10000) | 0;
        const held = state.seq - s.satEntrySeq;
        if (
          close >= s.ema30! ||
          gainBps >= SAT_TAKE_BPS ||
          gainBps <= -SAT_STOP_BPS ||
          held >= SAT_MAX_HOLD
        ) {
          pushSell(sym, s.satQty, 's');
        }
      }
    }
    for (const sym of state.symbols.keys()) {
      if (!ready(sym)) continue;
      const s = symState(sym);
      const close = priceUsd(state.close(sym)!);
      const isDip = close < s.ema30! * (1 - SAT_DIP_BPS / 10000);
      const exitedThisBar = orders.some(
        (o) => o.side === 'sell' && o.symbol === sym,
      );
      if (
        s.satQty === 0n &&
        isDip &&
        !s.prevDip &&
        !exitedThisBar &&
        state.seq - s.lastSatExitSeq >= SAT_COOLDOWN &&
        trend240(sym) > 0
      ) {
        pushBuy(sym, (equity * BigInt(SAT_WEIGHT_BPS)) / BPS, 's');
      }
      s.prevDip = isDip;
    }

    // --- core rotation, hourly: top 3 by 240-bar return, 25% of equity each ---
    if (state.seq % REBALANCE_EVERY === 0) {
      const ranked = [...state.symbols.keys()]
        .filter(ready)
        .map((sym) => ({ sym, r: trend240(sym) }))
        .sort((a, b) => b.r - a.r);
      const targets = new Map<string, bigint>();
      for (const { sym, r } of ranked.slice(0, CORE_TOP_N)) {
        if (r >= 0) targets.set(sym, (equity * BigInt(CORE_WEIGHT_BPS)) / BPS);
      }
      for (const sym of state.symbols.keys()) {
        if (!ready(sym)) continue;
        const s = symState(sym);
        const target = targets.get(sym) ?? 0n;
        const curValue = state.value(sym, s.coreQty);
        if (curValue > target + MIN_NOTIONAL) {
          pushSell(sym, qtyForValue(state, sym, curValue - target), 'c');
        }
      }
      for (const [sym, target] of targets) {
        const s = symState(sym);
        const curValue = state.value(sym, s.coreQty);
        if (target > curValue + MIN_NOTIONAL) {
          pushBuy(sym, target - curValue, 'c');
        }
      }
    }

    return orders;
  },
});
