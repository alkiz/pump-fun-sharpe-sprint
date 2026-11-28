// pump-sharpe: a launch sniper retuned for hourly Sharpe ratio (agent-fun/replay/v2).
//
// Same market as the Bot Sprint — most pump.fun coins dump within seconds of launch, a
// small slice pumps first — but the ranking here is hourly Sharpe, not net PnL, and the
// prize still needs net PnL > 0. Sharpe is mean(hourly equity returns) / stdev(hourly
// equity returns), so what matters is the SHAPE of the equity curve, not its size.
//
// What the dev sweep (24h window, 1,222 mints, house grade-local, 22 variants) found:
//   - The Bot Sprint's config (buy slots 0-3, TP +40%, SL -30%, hold 60 slots) scores
//     hourly Sharpe 0.1205 at net +0.1015 SOL. Tightening the exits kills it: TP +15% /
//     SL -10% goes to net -0.057 SOL and Sharpe -0.123 — the edge lives in the runners,
//     and capping winners early while losers still hit their stops destroys the positive
//     skew. Widening the exits (TP +60%/+80%) is worse still. Loosening the entry filter
//     (more coins) is far worse (net -0.59 SOL): the marginal coins are pure dump.
//   - Two small changes help a little: buying only in slots 0-2 (the age-3 entries are
//     stale; the pump is decided in the first ~0.8s) and a trailing stop (arm +20%, trail
//     10%) that banks a runner's gains instead of giving them back. Together: hourly
//     Sharpe 0.1239, net +0.0983 SOL, 177 round trips, win rate 0.226, max drawdown 1.28%.
//   - Partial take-profit and a tighter stop both cost Sharpe on this window, so they
//     stay off. The stake (0.2 SOL) rarely binds — the harness's 1%-of-reserve cap does.
//   - Honest caveat: on 5 block-resampled copies of the dev window the whole sniper
//     family is net-negative on 4 of 5 (median about -0.20 SOL); the edge is concentrated
//     in a few runners, so a fresh 6h final window is a regime draw. The shipped config
//     is the dev-best, not a guarantee.
//
// Entry filter (unchanged from the Bot Sprint — selectivity is what makes the per-trade
// mean positive): creator did not load up in the create slot (<= 2 SOL), at most two
// other wallets bought before us, at least two trades printed, no big single sell,
// creator has not sold, real SOL reserve 0.3-30 SOL at decision time.
//
// Deterministic by construction: no clock, no randomness, no I/O, no environment input;
// all per-run state lives inside createStrategy(), so two runs in one process cannot
// leak state into each other.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;

/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const SELL_FEE_BPS = 125n;

// --------------------------------------------------------------------------- tuning (shipped config)
const CFG = {
  minAgeSlots: 0, // youngest age (slots since create) at which a coin may be bought
  maxAgeSlots: 2, // oldest age at which a first buy may still be decided
  stakeLamports: 200_000_000n, // 0.2 SOL: most SOL aimed at one coin in total
  minBuyLamports: 5_000_000n, // 0.005 SOL: smallest single buy worth its tx fee
  minRealSol: 300_000_000n, // 0.3 SOL: real SOL reserve window at decision time
  maxRealSol: 30_000_000_000n, // 30 SOL
  maxDevBuy: 2_000_000_000n, // 2 SOL: creator's own buys in the create slot, at most
  minTrades: 2, // trades seen before entry
  maxBuyers: 2, // distinct non-creator buyers before entry, at most (bundled = dump coming)
  maxBigSellBps: 1000n, // largest single non-creator sell, bps of reserve before it, at most
  buySlippageBps: 2000, // a buy whose price jumps more than this in the latency is refused
  takeProfitBps: 4000n, // exit once the position is worth +40% over its cost
  stopLossBps: 3000n, // exit once it is worth -30% under its cost
  trailArmBps: 2000n, // trailing stop: once up this far over cost, ...
  trailBps: 1000n, // ...exit on a fall of this much from the best value seen
  maxHoldSlots: 60, // exit after holding this many slots
} as const;

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

// --------------------------------------------------------------------------- per-coin tape
interface Tape {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bigSellBps: bigint;
  devSold: boolean;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

/**
 * Should a held position be sold whole right now? TP, stop-loss, trailing stop,
 * max hold, or the creator selling while we hold. The caller passes the position's
 * current sell value, its cost basis, and the best value seen since the buy.
 */
function shouldExit(
  slot: number,
  held: Held,
  value: bigint,
  basis: bigint,
  devSoldNow: boolean,
): boolean {
  if (basis <= 0n) return false;
  if (value * BPS >= basis * (BPS + CFG.takeProfitBps)) return true;
  if (value * BPS <= basis * (BPS - CFG.stopLossBps)) return true;
  if (
    held.bestValue * BPS >= basis * (BPS + CFG.trailArmBps) &&
    value * BPS <= held.bestValue * (BPS - CFG.trailBps)
  ) {
    return true;
  }
  if (slot - held.openedSlot >= CFG.maxHoldSlots) return true;
  if (devSoldNow && !held.devSoldAtOpen) return true;
  return false;
}

/**
 * The entry filter, as one named check so the entry loop reads as intent, not
 * conditions: the launch must still look organic — creator did not load up, few
 * other buyers in, at least two trades printed, no big single sell, creator has
 * not sold, real SOL reserve inside its window. `curve` is the mint's live curve.
 */
function passesEntryFilter(
  tape: Tape,
  curve: { real_quote_reserves: bigint },
): boolean {
  if (tape.devSold) return false;
  const rq = curve.real_quote_reserves;
  if (rq < CFG.minRealSol || rq > CFG.maxRealSol) return false;
  if (tape.devBuy > CFG.maxDevBuy) return false;
  if (tape.trades < CFG.minTrades || tape.buyers.size > CFG.maxBuyers) return false;
  if (tape.bigSellBps > CFG.maxBigSellBps) return false;
  return true;
}

/** The bot: one object with onBatch, ready for runBot or for offline backtests. */
export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell already in flight (never double-sell a position). */
  const selling = new Set<Pubkey>();

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bigSellBps: 0n,
          devSold: false,
          done: false,
          complete: false,
        });
        continue;
      }
      const tape = tapes.get(e.mint);
      if (tape === undefined) continue;
      if (e.event === 'CompleteEvent') {
        tape.complete = true;
        tape.done = true;
        continue;
      }
      // TradeEvent.
      const sol = BigInt(e.sol_amount);
      tape.trades += 1;
      const isCreator = e.user === tape.creator;
      if (e.is_buy) {
        if (isCreator && e.slot === tape.createSlot) tape.devBuy += sol;
        else if (!isCreator) tape.buyers.add(e.user);
      } else if (isCreator) {
        tape.devSold = true;
      } else {
        const reserveBefore = BigInt(e.real_quote_reserves) + sol;
        if (reserveBefore > 0n) {
          const bps = (sol * BPS) / reserveBefore;
          if (bps > tape.bigSellBps) tape.bigSellBps = bps;
        }
      }
    }
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      ingest(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Bookkeeping from fills: tx fees paid per held coin, and new positions.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint); // harness close (complete / flatten / write-off)
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
          if (f.side === 'buy' && h === undefined) {
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              bestValue: 0n,
              devSoldAtOpen: tapes.get(f.mint)?.devSold ?? false,
            });
          }
        }
      }
      for (const mint of [...selling]) {
        if (!hasPendingSell(state, mint)) selling.delete(mint);
      }
      // Drop held records for positions that are gone with no buy in flight.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // --- exits first: sell a whole position on TP, SL, trailing stop, time, creator sale.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, bestValue: 0n, devSoldAtOpen: tapes.get(mint)?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.bestValue) h.bestValue = value;
        const tape = tapes.get(mint);
        if (!shouldExit(state.slot, h, value, basis, tape?.devSold ?? false)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (tape !== undefined) tape.done = true;
      }

      // --- entries: one first buy per coin, inside its first few slots.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const tape of tapes.values()) {
        if (orders.length >= cap) break;
        if (tape.done || tape.complete) continue;
        const age = state.slot - tape.createSlot;
        if (age > CFG.maxAgeSlots) {
          tape.done = true;
          continue;
        }
        if (age < CFG.minAgeSlots) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(tape.mint);
        if (curve === undefined || curve.complete) continue;
        if (!passesEntryFilter(tape, curve)) {
          if (tape.devSold) tape.done = true; // creator already sold: never touch this launch
          continue;
        }
        // Size: at most the stake, at most 1% of the real SOL reserve.
        const maxBuy = state.maxBuyLamports(tape.mint);
        const amount = CFG.stakeLamports < maxBuy ? CFG.stakeLamports : maxBuy;
        if (amount < CFG.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: tape.mint, quote_lamports: amount, max_slippage_bps: CFG.buySlippageBps });
        free -= amount + tx;
        open += 1;
        tape.done = true; // decided once: one first buy per coin, never a second
      }
      return orders;
    },
  };
}
