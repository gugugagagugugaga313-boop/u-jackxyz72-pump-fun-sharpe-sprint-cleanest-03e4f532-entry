// Steady-peak rider for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, in one line: buy only coins that are already climbing on broad,
// real buying, stake a tiny fixed amount, and get out fast — take a
// modest profit, cut a small loss, or trail off a peak. Never pyramid,
// never chase a vertical launch, never hold a coin for hours.
//
// Why this shape: on the dev window most coins pump early and then fall
// below where they started, so holding is what loses money. The coins
// that keep climbing do it in bursts: after crossing a few SOL of real
// reserve their price typically peaks 40%+ above the crossing price and
// then gives most of it back. So the edge, if any, is in the burst, not
// in the coin. Small stakes keep one bad coin from denting the equity
// curve (Sharpe is the score, not raw PnL), and many small round trips
// across many mints keep the curve smooth and clear the guardrail of
// at least 20 distinct mints with round trips of at least 0.01 SOL.
//
// The hello message gives the caps and fees; every batch gives the
// slot, the events for that slot, marks for held coins, and the fills
// of orders decided earlier. Orders decided on a batch fill two slots
// later, so every price used here is already stale by that much —
// another reason to demand a clear, broad move before entering and to
// leave slippage room on both sides.
//
// Determinism: pure function of the hello and batch stream. No clock,
// no environment, no randomness, no network. Iteration order is the
// batch's own event order, then sorted mint order for exits, so two
// executions produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---- sizing and exits (all in SOL unless noted) -------------------------
const STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL per coin, fixed
const MIN_STAKE_LAMPORTS = 15_000_000n; // below this a round trip is too small to bother with
const MIN_REAL_SOL = 1_500_000_000n; // need at least 1.5 SOL of real reserve to be liquid
const MAX_ENTRIES_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10000; // never let a sell be rejected for slippage: a rejected sell leaves the position stuck while the price keeps falling

// Entry needs a real, broad climb, not one wallet pumping a dead coin.
const MIN_TRADES_SEEN = 8;
const MAX_TRADES_SEEN = 40; // early life only: the edge decays as a coin ages
const LOOKBACK_TRADES = 20;
const MIN_DISTINCT_BUYERS = 5;
const MIN_RUNUP = 0.05; // +5% over the lookback window
const MAX_RUNUP = 0.50; // above +50% over the lookback we are chasing the top, skip
const MIN_NEAR_HIGH = 0.92; // price within 8% of its lookback high

// Exits: take profit, stop loss, trailing stop off the peak, stale exit.
const TAKE_PROFIT = 0.20;
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.10; // trailing only arms once the position is +10%
const TRAIL_GIVEBACK = 0.10; // sell when it falls 10 points from its peak gain
const MAX_HOLD_SLOTS = 12000;
const COOLDOWN_SLOTS = 500;

interface Trade {
  slot: number;
  price: number; // virtual SOL per virtual token, post-trade
  isBuy: boolean;
  sol: number; // SOL moved by this trade
  user: string;
  rq: number; // real SOL reserve after this trade
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  trades: Trade[]; // last LOOKBACK_TRADES + a few, in order
  firstPrice: number;
  coolUntil: number;
  entrySlot: number;
  entryPrice: number;
  peakGain: number; // best gain seen since entry, as a fraction
  exiting: boolean; // a sell is already in flight
  tookPartial: boolean; // already sold half at the partial target
}

const coins = new Map<string, Coin>();
const decided = new Set<string>(); // mints we have ever bought: never re-enter a coin

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

// Bonding-curve proceeds for selling `tokens` at current reserves,
// before the curve fees the harness deducts. Used only to decide
// whether a position is up or down, never to size an order.
function sellValue(tokens: bigint, vq: bigint, vt: bigint): number {
  if (vt === 0n || tokens === 0n) return 0;
  const t = Number(tokens);
  const q = Number(vq);
  const v = Number(vt);
  return (t * q) / (v + t);
}

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      creator: "",
      createdSlot: -1,
      trades: [],
      firstPrice: 0,
      coolUntil: 0,
      entrySlot: -1,
      entryPrice: 0,
      peakGain: 0,
      exiting: false,
      tookPartial: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Record this batch's events into each coin's short tape, and note
// fills that change whether a position is exiting.
function observe(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const c = coins.get(f.mint);
    if (c === undefined) continue;
    // A sell that was rejected or failed did NOT close the position:
    // clear the flag so the next batch retries it. A filled sell also
    // clears it; the position is gone either way.
    if (f.side === "sell") c.exiting = false;
    if (f.side === "buy" && f.status === "filled") {
      c.entrySlot = batch.slot;
      c.peakGain = 0;
    }
    if (f.side === "sell" && f.status === "filled") {
      c.coolUntil = batch.slot + COOLDOWN_SLOTS;
      c.entrySlot = -1;
      c.peakGain = 0;
    }
  }
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const c = coinOf(e.mint);
      c.creator = e.creator;
      c.createdSlot = e.slot;
      c.firstPrice = priceOf(
        BigInt(e.virtual_sol_reserves),
        BigInt(e.virtual_token_reserves),
      );
      continue;
    }
    if (e.event !== "TradeEvent") continue;
    const c = coinOf(e.mint);
    const price = priceOf(
      BigInt(e.virtual_sol_reserves),
      BigInt(e.virtual_token_reserves),
    );
    if (price <= 0) continue;
    if (c.firstPrice === 0) c.firstPrice = price;
    c.trades.push({
      slot: e.slot,
      price,
      isBuy: e.is_buy,
      sol: Number(BigInt(e.sol_amount)) / 1e9,
      user: e.user,
      rq: Number(BigInt(e.real_quote_reserves)) / 1e9,
    });
    if (c.trades.length > LOOKBACK_TRADES + 10) {
      c.trades.splice(0, c.trades.length - (LOOKBACK_TRADES + 10));
    }
  }
}

// True when the tape shows a broad, orderly climb worth joining.
function entrySignal(c: Coin, state: BotState): boolean {
  const curve = state.curves.get(c.mint);
  if (curve === undefined || curve.complete) return false;
  if (curve.real_quote_reserves < MIN_REAL_SOL) return false;
  if (c.trades.length < MIN_TRADES_SEEN) return false;
  if (state.positions.has(c.mint)) return false;
  if (state.slot < c.coolUntil) return false;
  for (const p of state.pending.values()) {
    if (p.order.mint === c.mint) return false;
  }
  if (decided.has(c.mint)) return false;
  if (c.trades.length > MAX_TRADES_SEEN) return false;
  // Already up a lot from its first trade, but not absurdly so.
  if (c.firstPrice > 0) {
    const fromStart = c.trades[c.trades.length - 1]!.price / c.firstPrice - 1;
    if (fromStart < 0.25 || fromStart > 1.0) return false;
  }
  // The creator selling into the climb is a rug signal: stay out.
  const recent = c.trades.slice(-10);
  if (c.creator !== "" && recent.some((t) => !t.isBuy && t.user === c.creator)) {
    return false;
  }
  const window = c.trades.slice(-LOOKBACK_TRADES);
  const buyers = new Set<string>();
  let netFlow = 0;
  let high = 0;
  for (const t of window) {
    if (t.isBuy) buyers.add(t.user);
    netFlow += t.isBuy ? t.sol : -t.sol;
    if (t.price > high) high = t.price;
  }
  if (buyers.size < MIN_DISTINCT_BUYERS) return false;
  if (netFlow <= 0) return false;
  // The curve must actually be accumulating real SOL over the window,
  // not just rising in price on thin volume: real reserve up >30%.
  const rqFirst = window[0]!.rq;
  const rqLast = window[window.length - 1]!.rq;
  if (rqFirst <= 0 || rqLast / rqFirst - 1 < 0.30) return false;
  const buyCount = window.filter((t) => t.isBuy).length;
  if (buyCount < Math.ceil(window.length * 0.65)) return false;
  const first = window[0]!.price;
  const last = window[window.length - 1]!.price;
  if (first <= 0 || last <= 0 || high <= 0) return false;
  const runup = last / first - 1;
  if (runup < MIN_RUNUP || runup > MAX_RUNUP) return false;
  if (last < MIN_NEAR_HIGH * high) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    observe(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

    // 1. Exits first, in sorted mint order so the reply is deterministic.
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint)!;
      const c = coins.get(mint);
      if (c === undefined || c.exiting) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mark = marks.get(mint);
      const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
      const price = priceOf(vq, vt);
      if (price <= 0) continue;
      if (c.entrySlot < 0) {
        // Position opened before we tracked an entry price: use cost
        // as the reference and treat the current price as the entry.
        c.entrySlot = batch.slot;
        c.entryPrice = price;
        c.peakGain = 0;
      }
      const value = sellValue(pos.token_amount, vq, vt);
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const gain = value / cost - 1;
      if (gain > c.peakGain) c.peakGain = gain;
      // Bank half at +10% while the rest rides: many coins peak in the
      // low teens and then fall to the stop, so the partial locks in a
      // win that the full exit would give back.
      if (!c.tookPartial && gain >= 0.10 && gain < TAKE_PROFIT) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount / 2n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        c.tookPartial = true;
        c.exiting = true;
        continue;
      }
      const stale = batch.slot - c.entrySlot >= MAX_HOLD_SLOTS;
      const trailing =
        c.peakGain >= TRAIL_ARM && gain <= c.peakGain - TRAIL_GIVEBACK;
      if (gain >= TAKE_PROFIT || gain <= STOP_LOSS || trailing || stale) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        c.exiting = true;
      }
    }

    // 2. Entries, in the batch's own event order.
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let entries = 0;
    for (const e of batch.events) {
      if (entries >= MAX_ENTRIES_PER_BATCH) break;
      if (orders.length >= cap) break;
      if (slots <= 0) break;
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      if (!entrySignal(c, state)) continue;
      const sizeCap = state.maxBuyLamports(e.mint);
      if (sizeCap < MIN_STAKE_LAMPORTS) continue;
      const amount = sizeCap < STAKE_LAMPORTS ? sizeCap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({
        side: "buy",
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      decided.add(e.mint);
      const mark = marks.get(e.mint);
      const curve = state.curves.get(e.mint)!;
      const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
      c.entryPrice = priceOf(vq, vt);
      c.entrySlot = batch.slot;
      c.peakGain = 0;
      free -= amount + tx;
      slots -= 1;
      entries += 1;
    }
    return orders;
  },
});
