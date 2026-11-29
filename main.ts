// BTC scalp race bot — 1-minute cbBTC tranche oscillator (agent-fun/bars-replay/v1).
//
// What the dev tape actually does: 1-minute cbBTC is quiet (typical |move| ~6 bps,
// ~30% of bars flat) with a small positive lag-1 autocorrelation, slow multi-hour
// drifts, and occasional sharp bursts. A plain momentum scalper loses: each round trip
// costs ~15 bps at minimum size while the 1-minute edge is only a few bps. So this bot
// works in $100 tranches (the minimum buy) around a trend-set target position:
//
//   * Target: $750 of BTC in an uptrend (EMA13 above EMA30), $550 when flat, $100 in
//     a downtrend. The position rides the drift; the tranches do the trading.
//   * Signal buys: price dips 3+ bps below its 5-bar EMA (deeper, 10+ bps, in a
//     downtrend, where sharp drops mean-revert); signal sells: price rises 6+ bps
//     above it. One $100 tranche per signal, at most one trade every 2 bars.
//   * Pace guard: the race needs >= 20 trades per 240 bars, and quiet stretches
//     produce almost no signals. The bot counts its own trades against elapsed bars
//     and, when behind a pace of one trade per 9 bars, trades a $100 tranche back
//     toward its target (buying only at or below the EMA, selling only at or above
//     it). That keeps the trade count up in any regime for ~$0.15 per round trip.
//
// Everything is deterministic: no clock, no network, no Math.random, no environment.
// All decisions derive from the bars the harness sends and the bot's own trade count.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// --- tunable strategy parameters (swept locally against the dev window) ---
const P = {
  EMA_FAST: 5, // bars: reference for dip/rise signals
  EMA_MID: 13, // bars: trend filter
  EMA_SLOW: 30, // bars: trend filter
  DIP_BPS: 3, // buy a tranche when price sits this far below EMA_FAST
  DEEP_DIP_BPS: 10, // ...or this far, the only buys allowed in a downtrend
  RISE_BPS: 6, // sell a tranche when price sits this far above EMA_FAST
  TRANCHE_USDC: 100, // every trade moves about this much ($100 = minimum buy)
  SELL_USDC: 105, // sells target this much (buffer above the $100 minimum)
  COOLDOWN_BARS: 2, // minimum bars between two trades
  PACE_BARS: 9, // one trade per this many bars is the pace the guardrail needs
  PACE_BUFFER: 1, // tolerate being this many trades behind the pace line
  TARGET_UP_USDC: 750, // target position value in an uptrend
  TARGET_FLAT_USDC: 550, // target position value with no trend
  TARGET_DOWN_USDC: 100, // target position value in a downtrend
  CAP_USDC: 980, // never hold more than this much BTC (keeps cash for the next buy)
  FLOOR_UP_USDC: 200, // never trim below this in an uptrend
  FLOOR_DOWN_USDC: 150, // never trim below this otherwise
  WARMUP_BARS: 20, // bars of history before the first entry
  MAX_SLIPPAGE_BPS: 300, // cap on fill vs latest close (fills move ~2-20 bps)
};

const SYMBOL = 'CBBTC';
const U = 1_000_000n; // micro-USDC per USDC
const TRANCHE = BigInt(P.TRANCHE_USDC) * U;
const SELL_TARGET = BigInt(P.SELL_USDC) * U;

// --- running state (all derived from the bars seen, so deterministic) ---
const closes: number[] = []; // closes in USDC (float), one per batch
let emaFast: number | null = null;
let emaMid: number | null = null;
let emaSlow: number | null = null;
let tradesSent = 0; // orders this run has sent (pace accounting)
let lastTradeSeq = -1_000_000; // seq of the last batch on which a trade was sent

function emaUpdate(prev: number | null, price: number, period: number): number {
  const k = 2 / (period + 1);
  return prev === null ? price : price * k + prev * (1 - k);
}

/** Quantity of CBBTC worth `valueQuote` micro-USDC at `price` (price_scale 5). */
function qtyForValue(valueQuote: bigint, price: bigint): bigint {
  // qty = value * 10^(qty_scale + price_scale) / (price * 10^quote_scale)
  return (valueQuote * 10n ** 13n) / (price * 10n ** 6n);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const price = Number(close) / 100000; // price_scale 5 -> USDC
    closes.push(price);
    emaFast = emaUpdate(emaFast, price, P.EMA_FAST);
    emaMid = emaUpdate(emaMid, price, P.EMA_MID);
    emaSlow = emaUpdate(emaSlow, price, P.EMA_SLOW);
    if (closes.length < P.WARMUP_BARS) return [];
    if (emaFast === null || emaMid === null || emaSlow === null) return [];
    if (state.seq - lastTradeSeq < P.COOLDOWN_BARS) return [];

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const val = qty > 0n ? state.value(SYMBOL, qty) : 0n;
    const dipBps = ((price / emaFast) - 1) * 10000;
    const up = emaMid > emaSlow;
    const down = emaMid < emaSlow;
    const targetUsdc = up ? P.TARGET_UP_USDC : down ? P.TARGET_DOWN_USDC : P.TARGET_FLAT_USDC;
    const target = BigInt(targetUsdc) * U;
    const floor = BigInt(up ? P.FLOOR_UP_USDC : P.FLOOR_DOWN_USDC) * U;
    const cap = BigInt(P.CAP_USDC) * U;

    // Pace: are we behind one trade per PACE_BARS since warm-up?
    const expected = (state.seq - P.WARMUP_BARS) / P.PACE_BARS;
    const behind = tradesSent < expected - P.PACE_BUFFER;

    const sendBuy = (amount: bigint) => {
      lastTradeSeq = state.seq;
      tradesSent++;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: P.MAX_SLIPPAGE_BPS }];
    };
    const sendSell = (sellQty: bigint) => {
      lastTradeSeq = state.seq;
      tradesSent++;
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: P.MAX_SLIPPAGE_BPS }];
    };
    // Quantity that sells about SELL_USDC at the latest close (whole position if smaller).
    const sellQty = (): bigint | null => {
      if (qty === 0n) return null;
      const q = qtyForValue(SELL_TARGET, close);
      if (q >= qty) return qty; // emptying the position is exempt from the minimum
      if (state.value(SYMBOL, q) < 100_000_000n) return null; // never send a below-minimum sell
      return q;
    };

    // --- flat: build the first tranche on an uptrend, a dip, or the pace ---
    if (qty === 0n) {
      if ((up && dipBps > -15) || dipBps < -P.DIP_BPS || behind) {
        const amount = TRANCHE < state.cash ? TRANCHE : state.cash;
        if (amount >= 100_000_000n) return sendBuy(amount);
      }
      return [];
    }

    // --- signal buy: a dip below the fast EMA (deep only in a downtrend) ---
    const buyThr = down ? P.DEEP_DIP_BPS : P.DIP_BPS;
    if (dipBps < -buyThr && val < cap) {
      const room = cap - val;
      const amount = TRANCHE < room ? TRANCHE : room;
      if (amount >= 100_000_000n && amount <= state.cash) return sendBuy(amount);
    }

    // --- signal sell: a rise above the fast EMA, down toward the floor ---
    if (dipBps > P.RISE_BPS && val > floor) {
      const q = sellQty();
      if (q !== null) return sendSell(q);
    }

    // --- pace trade: a $100 tranche back toward the target, sign-gated ---
    // The cap applies here as well as to signal buys: never spend the last cash,
    // so a later dip always finds at least $100 to trade with.
    if (behind) {
      if (val <= target && dipBps <= 0) {
        const room = cap - val;
        const amount = TRANCHE < room ? TRANCHE : room;
        if (amount >= 100_000_000n && amount <= state.cash) return sendBuy(amount);
      } else if (val > target && dipBps >= 0) {
        const q = sellQty();
        if (q !== null) return sendSell(q);
      }
    }
    return [];
  },
});
