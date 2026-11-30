// Vol-Scaled True-Anchor Washout Sniper — V10-24h
// BTC race 24h (btc-race-24h-20261130-0200), trial account b22.
// Five layers, fresh from the user's bedah spec. Arming is identical to the
// base spec; only the entry window is narrowed (scored bars 60..1200).
// Long only, deterministic (float64 + bigint, no clock/env/random/network).
import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const K_VOL = 4.1;
const MIN_DIP_BPS = 130;
const ANCHOR_OFF_BPS = 95;
const ENTRY_LO = 60;
const ENTRY_HI = 1200;
const MAX_SHOTS = 2;
const COOLDOWN = 120;
const TROUGH_HOLD = 8;
const REBOUND_BPS = 20;
const STOP_BPS = 180;
const TP_BPS = 280;
const TRAIL_ARM_BPS = 130;
const TRAIL_DROP_BPS = 80;
const STAGES = 3;
const ENTRY_TARGET = 1_000_000_000n; // $1,000 in quote units (quote_scale 6)
const MICRO_BAR = 1436;
const MICRO_AMT = 1_500_000n; // $1.50
const BUY_SLIP = 15;
const SELL_SLIP = 100;
const MIN_NOTIONAL = 1_000_000n; // $1

// ---- series state (every bar seen, warm-up included, for indicators) ----
const closes: number[] = [];
const absRets: number[] = [];
let open0: number | null = null; // open of the first scored bar (session open)

// ---- strategy state ----
let scored = -1; // scored-bar index of the batch being answered
let armed = false;
let trough = 0;
let troughBar = -1;
let shots = 0;
let lastExitBar = -100000;
let entering = false;
let shotId = 0;
let entryTarget = 0n;
let spentEntry = 0n;
let exitPending = false;
let exitBar = -1;
let posPeakBps = 0;
let trades = 0;
let microSent = false;

function pushClose(c: number): void {
  const prev = closes.length > 0 ? closes[closes.length - 1]! : null;
  closes.push(c);
  if (prev !== null && prev > 0) absRets.push((Math.abs(c - prev) / prev) * 10000);
}

/** 60-minute volatility in bps: RMS of the last 120 1m abs returns x sqrt(60). */
function vol60Bps(): number {
  const n = Math.min(120, absRets.length);
  if (n === 0) return 0;
  let s = 0;
  for (let k = absRets.length - n; k < absRets.length; k++) {
    const r = absRets[k]!;
    s += r * r;
  }
  return Math.sqrt(s / n) * Math.sqrt(60);
}

/** Drop from the rolling 480-bar high close, in bps. */
function dropHiBps(c: number): number {
  const n = Math.min(480, closes.length);
  let hi = 0;
  for (let k = closes.length - n; k < closes.length; k++) if (closes[k]! > hi) hi = closes[k]!;
  if (hi <= 0) return 0;
  return (1 - c / hi) * 10000;
}

/** True anchor: min(session open, SMA360). Null until the first scored bar. */
function anchorPrice(): number | null {
  if (open0 === null) return null;
  const n = Math.min(360, closes.length);
  let s = 0;
  for (let k = closes.length - n; k < closes.length; k++) s += closes[k]!;
  return Math.min(open0, s / n);
}

/** Return over the last `span` bars, in bps; null without enough history. */
function retBps(span: number): number | null {
  if (closes.length <= span) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - span]!;
  return (now / then - 1) * 10000;
}

/** Gain of the held position vs its cost, in bps (truncated, <1 bps error). */
function gainBps(state: BarsState, held: { qty: bigint; cost: bigint }): number {
  if (held.cost <= 0n) return 0;
  const val = state.value(SYM, held.qty);
  return Number(((val - held.cost) * 10000n) / held.cost);
}

/** One staged entry chunk (~$333 of the $1,000 target), capped by remaining
 *  target, cash and weight room; null when below the $1 minimum notional. */
function stageBuyOrder(state: BarsState, i: number): BuyInput | null {
  const remaining = entryTarget - spentEntry;
  if (remaining < MIN_NOTIONAL) return null;
  const stageAmt = entryTarget / BigInt(STAGES);
  let amt = remaining < stageAmt ? remaining : stageAmt;
  if (amt > state.cash) amt = state.cash;
  const room = state.weightRoom(SYM);
  if (amt > room) amt = room;
  if (amt < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol: SYM, notional_quote_units: amt, max_slippage_bps: BUY_SLIP, client_id: `e${shotId}s${i}` };
}

function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  const orders: (BuyInput | SellInput)[] = [];

  // 1. Fold fills first: they report the orders decided on the previous batch.
  for (const f of batch.fills) {
    if (f.status === 'filled') {
      trades++;
      if (f.side === 'buy' && f.client_id.startsWith('e')) spentEntry += BigInt(f.notional_quote_units);
      if (f.side === 'sell' && f.client_id.startsWith('x')) {
        exitPending = false;
        armed = false;
        lastExitBar = exitBar;
        posPeakBps = 0;
      }
    } else if (f.side === 'sell' && f.client_id.startsWith('x')) {
      exitPending = false; // rejected exit: retry next bar while the exit holds
    }
  }

  // 2. History building (warm-up bars included); no orders while warming up.
  const bar = batch.bars.find((b) => b.symbol === SYM);
  if (bar !== undefined) pushClose(Number(bar.c));
  if (state.warmingUp) return [];
  scored++;
  const i = scored;
  if (bar === undefined) return orders; // gap minute: no new close, no decisions
  if (open0 === null) open0 = Number(bar.o);
  if (i >= 1439) return orders; // last bar: orders would be rejected (after_end)
  const c = Number(bar.c);

  // 3. Entry completion: the staged buys all filled.
  if (entering && entryTarget - spentEntry < MIN_NOTIONAL) {
    entering = false;
    shots++;
  }

  const held = state.positions.get(SYM);
  const holding = held !== undefined && held.qty > 0n;

  // 4. L5: insurance micro-buy so the guardrail (>=1 trade) is met.
  if (i === MICRO_BAR && trades === 0 && !microSent && state.cash >= 2_000_000n) {
    microSent = true;
    return [{ side: 'buy', symbol: SYM, notional_quote_units: MICRO_AMT, max_slippage_bps: BUY_SLIP, client_id: 'm0' }];
  }

  // 5. L4 exit: hard stop / take-profit / trailing stop, full position, one sell.
  if (holding && !entering) {
    const gain = gainBps(state, held);
    if (gain > posPeakBps) posPeakBps = gain;
    const exit = gain <= -STOP_BPS || gain >= TP_BPS || (posPeakBps >= TRAIL_ARM_BPS && gain <= posPeakBps - TRAIL_DROP_BPS);
    if (exit && !exitPending) {
      exitPending = true;
      exitBar = i;
      return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: `x${shotId}b${i}` }];
    }
    return orders;
  }

  // 6. L4 staged entry: one ~$333 chunk per bar until the $1,000 target is spent.
  if (entering) {
    const order = stageBuyOrder(state, i);
    if (order !== null) orders.push(order);
    return orders;
  }

  // 7. L1 + L2 arming, L3 stabilisation trigger.
  if (armed && i > ENTRY_HI) armed = false;
  if (shots < MAX_SHOTS && i >= ENTRY_LO && i <= ENTRY_HI && i - lastExitBar >= COOLDOWN) {
    const dynDip = Math.max(MIN_DIP_BPS, K_VOL * vol60Bps());
    const dropHi = dropHiBps(c);
    const anchor = anchorPrice();
    if (!armed) {
      if (anchor !== null && dropHi >= dynDip && c <= anchor * (1 - ANCHOR_OFF_BPS / 10000)) {
        armed = true;
        trough = c;
        troughBar = i;
      }
    } else {
      if (c < trough) {
        trough = c;
        troughBar = i;
      }
      if (i - troughBar >= TROUGH_HOLD) {
        const rebound = ((c - trough) / trough) * 10000;
        const r5 = retBps(5);
        const r30 = retBps(30);
        if (rebound >= REBOUND_BPS && r5 !== null && r5 > 0 && r30 !== null && r30 >= -40) {
          armed = false;
          entering = true;
          shotId++;
          entryTarget = state.cash < ENTRY_TARGET ? state.cash : ENTRY_TARGET;
          spentEntry = 0n;
          posPeakBps = 0;
          const order = stageBuyOrder(state, i);
          if (order !== null) orders.push(order);
        }
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
