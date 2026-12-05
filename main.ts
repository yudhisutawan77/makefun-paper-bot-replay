// wren-scalp v2: an early-launch scalper for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, "Two Dollars, One Replay: Paper Bots, Thirty Minutes").
//
// v1 chased breakouts after an 8% rise and lost 1.52 SOL on the dev window:
// buying after the move means buying the top of a micro-pump that then reverts
// (23.8% win rate against a 40% take-profit / 12% stop-loss). v2 flips the
// timing: it buys launches in their first few slots, at the curve's starting
// price, before any run-up — the only moment a small stake can catch a runner
// from the bottom — and gets out within a dozen slots.
//
// Entry filter (a launch is either clean or it is not; there is no middle):
// the creator must have skin in the game but not a whale-sized buy, must not
// have sold, only a handful of distinct wallets may have piled in yet (a
// launch crowded in its first slot is usually the creator's own cluster about
// to dump), and the curve must already hold some real SOL. One fixed 0.1 SOL
// buy per coin, never added to, never averaged down.
//
// Exits are fast on purpose: take profit +25%, stop loss -10%, a hard 15-slot
// hold limit, an immediate exit when the creator sells (the rug signal), and
// an exit on sudden SOL outflow. Most trades therefore end near flat minus
// fees; the winners are the few launches that run +25% in their first minute.
// No leverage, no shorts, at most 5 open positions, at most 1 SOL at cost,
// and a peak-equity guard that halts new entries after a 30% drawdown from
// the run's peak equity.
//
// Guardrail pacing: the run must end with a round trip of >= 0.01 SOL on at
// least 20 coins. Early-launch entries usually cover that many times over, but
// if the coin count lags, the bot opens tiny 0.02 SOL probe round trips on
// liquid curves it does not already hold, spread out over the run.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream, and the
// only numbers that change between runs are the ones the harness sends.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Curve + protocol + creator fees charged on a trade, as a share of size. */
const TRADE_FEE = 0.0125;

interface Knobs {
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxEntryAgeSlots: number;
  /** SOL staked per launch. */
  stakeSol: number;
  /** Smallest buy worth sending (also the guardrail's round-trip floor). */
  minBuySol: number;
  /** Slippage allowed on buys, in bps (sells always go out at 10000). */
  buySlipBps: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buy in the create slot: must be inside this window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry: at least this many... */
  minEarlyBuyers: number;
  /** ...and at most this many (a crowded first slot smells like a bundle). */
  maxEarlyBuyers: number;
  /** Take profit, as a share of cost. */
  takeProfit: number;
  /** Stop loss, as a share of cost. */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when net SOL over fadeSlots falls below -fadeOutSol. */
  fadeSlots: number;
  fadeOutSol: number;
  /** Most SOL at cost across all open positions at once. */
  maxExposureSol: number;
  /** Halt new entries once equity falls this far below its peak. */
  haltDrawdown: number;
  /** Probe round trips for the guardrail: size, target coins, spacing in batches. */
  probeSol: number;
  targetCoins: number;
  probeGapBatches: number;
  maxProbes: number;
}

const KNOBS: Knobs = {
  maxEntryAgeSlots: 5,
  stakeSol: 0.1,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  minRealSol: 0.3,
  maxRealSol: 30,
  minDevBuySol: 0.05,
  maxDevBuySol: 2.0,
  minEarlyBuyers: 2,
  maxEarlyBuyers: 4,
  takeProfit: 0.25,
  stopLoss: 0.1,
  maxHoldSlots: 15,
  fadeSlots: 10,
  fadeOutSol: 0.5,
  maxExposureSol: 1.0,
  haltDrawdown: 0.3,
  probeSol: 0.02,
  targetCoins: 24,
  probeGapBatches: 100,
  maxProbes: 30,
};

/** One recorded trade on a curve, kept only as long as the fade lookback needs it. */
interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  buyer: string;
}

/** Everything the bot knows about one launch, from its CreateEvent onward. */
interface LaunchTape {
  createdSlot: number | null;
  creator: string;
  /** Creator's own buys in the create slot, in SOL. */
  devBuySol: number;
  /** The creator has sold at least once. */
  devSold: boolean;
  /** Distinct non-creator buyers seen so far. */
  earlyBuyers: Set<string>;
  /** Recent trades, for the outflow exit. */
  trades: TapeTrade[];
  /** True once the coin was bought or ruled out for good. */
  done: boolean;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  /** A buy of this position has filled, so cost_lamports is real. */
  filled: boolean;
  /** True once an exit was decided; the sell order is then in flight. */
  exiting: boolean;
}

function newTape(): LaunchTape {
  return {
    createdSlot: null,
    creator: '',
    devBuySol: 0,
    devSold: false,
    earlyBuyers: new Set<string>(),
    trades: [],
    done: false,
  };
}

/** What the held tokens would sell for now, in SOL, after curve fee and one tx fee. */
function closeValueSol(tokens: bigint, virtualQuote: bigint, virtualTokens: bigint, txFeeSol: number): number {
  if (tokens === 0n || virtualTokens === 0n) return 0;
  const gross = (Number(tokens) * Number(virtualQuote)) / (Number(virtualTokens) + Number(tokens)) / LAMPORTS;
  return gross * (1 - TRADE_FEE) - txFeeSol;
}

/** Net SOL (buys minus sells) on a tape over the last `slots` slots. */
function recentFlow(tape: LaunchTape, nowSlot: number, slots: number): number {
  let net = 0;
  for (let i = tape.trades.length - 1; i >= 0; i--) {
    const tr = tape.trades[i]!;
    if (tr.slot <= nowSlot - slots) break;
    net += tr.isBuy ? tr.sol : -tr.sol;
  }
  return net;
}

/** True when a fresh launch passes every cleanliness check. */
function launchClean(tape: LaunchTape, realSol: number, k: Knobs): boolean {
  if (tape.createdSlot === null || tape.done) return false;
  if (tape.devSold) return false;
  if (tape.devBuySol < k.minDevBuySol || tape.devBuySol > k.maxDevBuySol) return false;
  if (tape.earlyBuyers.size < k.minEarlyBuyers || tape.earlyBuyers.size > k.maxEarlyBuyers) return false;
  if (realSol < k.minRealSol || realSol > k.maxRealSol) return false;
  return true;
}

function createBot(k: Knobs = KNOBS): Bot {
  const tapes = new Map<Pubkey, LaunchTape>();
  const open = new Map<Pubkey, OpenTrade>();
  /** Probe round trips in flight: false while the buy is pending, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const tradedCoins = new Set<Pubkey>();
  let probeCount = 0;
  let lastProbeBatch = -1e9;
  let batchNo = 0;
  let peakEquitySol = 0;
  const keepSlots = k.fadeSlots + 5;

  const tapeOf = (mint: Pubkey): LaunchTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = newTape();
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      batchNo++;
      const nowSlot = batch.slot;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
      const touched = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) tradedCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const tape = tapeOf(e.mint);
          tape.createdSlot = e.slot;
          tape.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const tape = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          tape.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, buyer: e.user });
          if (tape.createdSlot !== null && e.slot === tape.createdSlot && e.is_buy && e.user === tape.creator) {
            tape.devBuySol += sol;
          } else if (e.is_buy && e.user !== tape.creator) {
            tape.earlyBuyers.add(e.user);
          } else if (!e.is_buy && e.user === tape.creator) {
            tape.devSold = true;
          }
          touched.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          // Curve migrated: the harness closes any position in it; forget the tape.
          open.delete(e.mint);
          probes.delete(e.mint);
          const tape = tapes.get(e.mint);
          if (tape !== undefined) tape.done = true;
        }
      }
      for (const mint of touched) {
        const tape = tapes.get(mint)!;
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= nowSlot - keepSlots) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      // Equity and the drawdown halt: cash plus what every position would sell for.
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        equitySol += closeValueSol(pos.token_amount, vq, vt, txFeeSol);
      }
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const halted = peakEquitySol > 0 && equitySol < peakEquitySol * (1 - k.haltDrawdown);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // --- Exits first: take profit, stop loss, creator sold, fade-out, time limit.
      for (const [mint, trade] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            const tape = tapeOf(mint);
            if (trade.filled) tape.done = true;
          }
          continue;
        }
        trade.filled = true;
        if (curve === undefined || curve.complete) continue;
        const tape = tapeOf(mint);
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const valueSol = closeValueSol(pos.token_amount, vq, vt, txFeeSol);
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        if (valueSol > trade.peakValueSol) trade.peakValueSol = valueSol;
        let exit = trade.exiting;
        if (!exit && valueSol >= costSol * (1 + k.takeProfit)) exit = true;
        if (!exit && valueSol <= costSol * (1 - k.stopLoss)) exit = true;
        if (!exit && tape.devSold) exit = true;
        if (!exit && recentFlow(tape, nowSlot, k.fadeSlots) < -k.fadeOutSol) exit = true;
        if (!exit && nowSlot - trade.openedSlot > k.maxHoldSlots) exit = true;
        if (!exit) continue;
        trade.exiting = true;
        if (pendingSell.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries: one fixed stake per clean launch, capped by the 1% reserve rule.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, pos] of state.positions) {
        exposureSol += Number(pos.cost_lamports) / LAMPORTS;
      }
      if (!halted) {
        for (const mint of touched) {
          if (orders.length >= cap) break;
          if (openSlots <= 0) break;
          if (open.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const tape = tapes.get(mint)!;
          if (tape.createdSlot === null) continue;
          const age = nowSlot - tape.createdSlot;
          if (age > k.maxEntryAgeSlots) {
            tape.done = true;
            continue;
          }
          if (!launchClean(tape, Number(curve.real_quote_reserves) / LAMPORTS, k)) continue;
          const reserveCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amountSol = Math.min(k.stakeSol, reserveCapSol, k.maxExposureSol - exposureSol);
          if (amountSol > freeSol - txFeeSol) amountSol = freeSol - txFeeSol;
          if (amountSol < k.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
            max_slippage_bps: k.buySlipBps,
          });
          freeSol -= amountSol + txFeeSol;
          exposureSol += amountSol;
          openSlots--;
          open.set(mint, { openedSlot: nowSlot, peakValueSol: 0, filled: false, exiting: false });
          tape.done = true;
        }
      }

      // --- Guardrail pacing: keep the coin count on track with tiny probe round trips.
      if (
        probes.size === 0 &&
        probeCount < k.maxProbes &&
        tradedCoins.size < k.targetCoins &&
        batchNo - lastProbeBatch >= k.probeGapBatches &&
        openSlots > 0 &&
        freeSol > k.probeSol + 2 * txFeeSol
      ) {
        const minRealSol = (k.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of touched) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (tradedCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRealSol * 1.5) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(k.probeSol * LAMPORTS)),
            max_slippage_bps: k.buySlipBps,
          });
          probes.set(mint, false);
          probeCount++;
          lastProbeBatch = batchNo;
          freeSol -= k.probeSol + txFeeSol;
          break;
        }
      }

      return orders;
    },
  };
}

await runBot(createBot());
