// Runup Rider: a selective pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Strategy, in one paragraph: on this dev window almost every fresh coin flatlines or
// dumps, and the only bucket with a real forward edge is the coins that already ran hard.
// A dataset study (625 coins reaching age 100 slots) showed coins up 1.6-2.5x from their
// create price go on to print +50% again about 17% of the time, and coins up more than
// 2.5x do so 19% of the time with a crude +10% expected value at take-profit +100% /
// stop-loss -10% — while coins up only 0-30% almost never run again (6% reach +20%) and
// just stagnate. A local sweep on the dev window (kit sim, 4 fail keys) then showed the
// 1.6-2.1x bucket is where the losses live: raising the bar to 2.1x, sizing 0.3 SOL,
// judging flow over 50 slots and admitting real reserves to 100 SOL flips the dev grade
// from -0.0718 SOL to +0.1221 SOL (21 coins, 14/21 wins, worst fail key +0.1091).
// So this bot does the opposite of the usual dip-buy: it buys strength.
// It enters only at age 100-200 slots, only coins already up 110% or more from creation
// with at least 10 trades, 5 distinct non-creator buyers and 0.5 SOL of net inflow, and
// only while fresh flow is still positive. It buys one 0.3 SOL ticket per coin, banks
// half at +20%, lets the rest run to +100%, cuts losers fast at -10%, trails winners
// once they are up 30%, and sells into strength whenever a whale buys or the price
// spikes 15% in 10 slots. It exits when the creator sells, when the coin goes quiet,
// or after 200 slots. No adds, no pyramiding, one ticket per coin, at most 5 open
// positions, at least 20 distinct coins for the guardrail.
//
// Deterministic by construction: no clock, no randomness, no I/O; every decision is a
// pure function of the batches seen so far, iterated in insertion order.

import { BPS, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: number;
  minRealSol: number;
  maxRealSol: number;
  minTrades: number;
  minBuyers: number;
  minNetLamports: number;
  maxDevBuy: number;
  maxSellRatioBps: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  buySlippageBps: number;
  tp1Bps: number;
  tp1PartBps: number;
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  spikeWindow: number;
  spikeExitBps: number;
  whaleExitLamports: number;
  cooldownSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 100,
  maxAge: 200,
  stakeLamports: 300_000_000,
  minRealSol: 300_000_000,
  maxRealSol: 100_000_000_000,
  minTrades: 10,
  minBuyers: 5,
  minNetLamports: 500_000_000,
  maxDevBuy: 1_000_000_000,
  maxSellRatioBps: 5_000,
  minRunupBps: 21_000,
  maxRunupBps: 100_000,
  flowWindow: 50,
  minFlowLamports: 0,
  buySlippageBps: 10_000,
  tp1Bps: 2_000,
  tp1PartBps: 5_000,
  tpBps: 10_000,
  slBps: 1_000,
  trailArmBps: 3_000,
  trailBps: 2_000,
  maxHold: 200,
  exitOnDevSell: true,
  staleSlots: 300,
  spikeWindow: 10,
  spikeExitBps: 1_500,
  whaleExitLamports: 300_000_000,
  cooldownSlots: 1_000_000,
};

interface SeenTrade {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
  wallet: Pubkey;
  vQuote: bigint;
  vToken: bigint;
}

interface Watched {
  mint: Pubkey;
  bornSlot: number;
  maker: Pubkey;
  openQuote: bigint;
  openTokens: bigint;
  makerBuy: bigint;
  nTrades: number;
  wallets: Set<Pubkey>;
  inFlow: bigint;
  outFlow: bigint;
  makerDumped: boolean;
  lastActive: number;
  tape: SeenTrade[];
  tried: boolean;
  finished: boolean;
  gone: boolean;
  lastClosed: number;
  bigBuySlot: number;
}

interface Position {
  startSlot: number;
  feesPaid: bigint;
  peak: bigint;
  halfTaken: boolean;
  prices: { slot: number; vQuote: bigint; vToken: bigint }[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vQuote, vToken) would pay after curve fees (95 + 30 bps). */
function cashOut(tokens: bigint, vQuote: bigint, vToken: bigint): bigint {
  if (tokens <= 0n || vToken <= 0n) return 0n;
  const q = (tokens * vQuote) / (vToken + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const watch = new Map<Pubkey, Watched>();
  const live = new Map<Pubkey, Position>();
  const closing = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minNet = BigInt(P.minNetLamports);

  function noteBatch(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watch.set(e.mint, {
          mint: e.mint,
          bornSlot: e.slot,
          maker: e.creator,
          openQuote: BigInt(e.virtual_quote_reserves),
          openTokens: BigInt(e.virtual_token_reserves),
          makerBuy: 0n,
          nTrades: 0,
          wallets: new Set(),
          inFlow: 0n,
          outFlow: 0n,
          makerDumped: false,
          lastActive: e.slot,
          tape: [],
          tried: false,
          finished: false,
          gone: false,
          lastClosed: -1_000_000_000,
          bigBuySlot: -1_000_000_000,
        });
      } else if (e.event === 'TradeEvent') {
        const w = watch.get(e.mint);
        if (w === undefined) continue;
        const lamports = BigInt(e.sol_amount);
        w.nTrades += 1;
        w.lastActive = e.slot;
        w.tape.push({ slot: e.slot, isBuy: e.is_buy, lamports, wallet: e.user, vQuote: BigInt(e.virtual_quote_reserves), vToken: BigInt(e.virtual_token_reserves) });
        const byMaker = e.user === w.maker;
        if (e.is_buy) {
          w.inFlow += lamports;
          if (P.whaleExitLamports > 0 && lamports >= BigInt(P.whaleExitLamports)) w.bigBuySlot = e.slot;
          if (byMaker && e.slot === w.bornSlot) w.makerBuy += lamports;
          else if (!byMaker) w.wallets.add(e.user);
        } else if (byMaker) {
          w.makerDumped = true;
        } else {
          w.outFlow += lamports;
        }
      } else {
        const w = watch.get(e.mint);
        if (w !== undefined) {
          w.gone = true;
          w.finished = true;
        }
      }
    }
  }

  function orderOpen(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function recentFlow(w: Watched, slot: number): bigint {
    let net = 0n;
    const from = slot - P.flowWindow;
    for (let i = w.tape.length - 1; i >= 0; i--) {
      const t = w.tape[i]!;
      if (t.slot <= from) break;
      net += t.isBuy ? t.lamports : -t.lamports;
    }
    return net;
  }

  // Half-take first: when the +20% step is crossed we bank half and wait; a full close is judged on the same marks but only acts when no half-take fires.
  function decideClose(
    state: BotState,
    mint: Pubkey,
    held: { token_amount: bigint; cost_lamports: bigint },
    p: Position,
    w: Watched | undefined,
    px: { vQuote: bigint; vToken: bigint },
    fee: bigint,
  ): { close: boolean; takeHalf: boolean } {
    const now = cashOut(held.token_amount, px.vQuote, px.vToken) - fee;
    const spent = held.cost_lamports + p.feesPaid;
    if (now > p.peak) p.peak = now;
    p.prices.push({ slot: state.slot, vQuote: px.vQuote, vToken: px.vToken });
    while (p.prices.length > 0 && p.prices[0]!.slot < state.slot - P.spikeWindow - 5) p.prices.shift();
    let close = false;
    if (P.spikeExitBps > 0) {
      for (const prior of p.prices) {
        if (prior.slot > state.slot - P.spikeWindow) break;
        if (prior.vToken > 0n && px.vToken > 0n && px.vQuote * prior.vToken * BPS >= prior.vQuote * px.vToken * BigInt(10_000 + P.spikeExitBps)) { close = true; break; }
      }
    }
    if (!close && w !== undefined && P.whaleExitLamports > 0 && w.bigBuySlot === state.slot) close = true;
    let takeHalf = false;
    if (spent > 0n) {
      if (!p.halfTaken && now * BPS >= spent * (BPS + BigInt(P.tp1Bps))) takeHalf = true;
      if (now * BPS >= spent * (BPS + BigInt(P.tpBps))) close = true;
      if (now * BPS <= spent * (BPS - BigInt(P.slBps))) close = true;
      if (p.peak * BPS >= spent * (BPS + BigInt(P.trailArmBps)) && now * BPS <= p.peak * (BPS - BigInt(P.trailBps))) close = true;
    }
    if (!p.halfTaken && state.slot - p.startSlot >= P.maxHold) close = true;
    if (w !== undefined) {
      if (P.exitOnDevSell && w.makerDumped) close = true;
      if (state.slot - w.lastActive >= P.staleSlots) close = true;
    }
    return { close, takeHalf };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      noteBatch(batch);
      const acts: OrderInput[] = [];
      const limit = state.hello.caps.max_orders_per_batch;
      const fee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vQuote: bigint; vToken: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vQuote: BigInt(m.virtual_quote_reserves), vToken: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          live.delete(f.mint);
          closing.delete(f.mint);
          const w = watch.get(f.mint);
          if (w !== undefined) w.lastClosed = state.slot;
          continue;
        }
        const p = live.get(f.mint);
        if (p !== undefined && f.status !== 'rejected') p.feesPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && p === undefined) {
          live.set(f.mint, { startSlot: f.slot, feesPaid: BigInt(f.tx_fee_lamports), peak: 0n, halfTaken: false, prices: [] });
        }
      }
      for (const mint of [...closing]) if (!orderOpen(state, mint, 'sell')) closing.delete(mint);
      for (const mint of [...live.keys()]) {
        if (!state.positions.has(mint) && !closing.has(mint) && !orderOpen(state, mint, 'buy')) {
          live.delete(mint);
          const w = watch.get(mint);
          if (w !== undefined) w.lastClosed = state.slot;
        }
      }

      // Exits first. Sell into strength (whale buy / spike) before anything else: in this
      // market a pump is someone else's exit liquidity, and it is gone within slots.
      for (const [mint, held] of state.positions) {
        if (acts.length >= limit) break;
        if (closing.has(mint)) continue;
        const w = watch.get(mint);
        let p = live.get(mint);
        if (p === undefined) {
          p = { startSlot: state.slot, feesPaid: fee, peak: 0n, halfTaken: false, prices: [] };
          live.set(mint, p);
        }
        let px = marks.get(mint);
        if (px === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          px = { vQuote: cv.virtual_quote_reserves, vToken: cv.virtual_token_reserves };
        }
        const { close, takeHalf } = decideClose(state, mint, held, p, w, px, fee);
        if (takeHalf) {
          const half = (held.token_amount * BigInt(P.tp1PartBps)) / BPS;
          if (half > 0n && half < held.token_amount) {
            acts.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            closing.add(mint);
            p.halfTaken = true;
            p.peak = 0n;
            continue;
          }
        }
        if (!close) continue;
        acts.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
        closing.add(mint);
        if (w !== undefined) {
          w.finished = true;
          w.lastClosed = state.slot;
        }
      }

      // Entries: one 0.3 SOL ticket per coin, only in its 100-200 slot window, only after it
      // has already run at least 110% from creation with buyers and net inflow to back it.
      // Never chase a coin that already ran past 10x, one the creator is dumping, or one
      // whose recent flow has turned negative.
      let spare = state.freeCashLamports() - fee * BigInt(acts.length);
      let nOpen = state.committedPositionCount();
      for (const w of watch.values()) {
        if (acts.length >= limit) break;
        if (w.finished || w.gone || w.tried) continue;
        const age = state.slot - w.bornSlot;
        if (age < P.minAge || age > P.maxAge) {
          if (age > P.maxAge) w.finished = true;
          continue;
        }
        if (nOpen >= state.hello.caps.max_open_positions) continue;
        if (state.slot - w.lastActive > 10) continue;
        if (state.slot - w.lastClosed < P.cooldownSlots) continue;
        const cv = state.curves.get(w.mint);
        if (cv === undefined || cv.complete) continue;
        if (w.makerDumped) {
          w.finished = true;
          continue;
        }
        const real = cv.real_quote_reserves;
        if (real < BigInt(P.minRealSol) || real > BigInt(P.maxRealSol)) continue;
        if (w.makerBuy > BigInt(P.maxDevBuy)) continue;
        if (w.nTrades < P.minTrades || w.wallets.size < P.minBuyers) continue;
        const netIn = w.inFlow - w.outFlow;
        if (netIn < minNet) continue;
        if (w.inFlow > 0n && (w.outFlow * BPS) / w.inFlow > BigInt(P.maxSellRatioBps)) continue;
        const flow = recentFlow(w, state.slot);
        if (flow < BigInt(P.minFlowLamports)) continue;
        const qv = cv.virtual_quote_reserves;
        const tv = cv.virtual_token_reserves;
        if (w.openTokens === 0n || w.openQuote === 0n || tv === 0n) continue;
        const mult = (qv * w.openTokens * BPS) / (tv * w.openQuote);
        if (mult > BigInt(P.maxRunupBps) || mult < BigInt(P.minRunupBps)) continue;
        const maxIn = state.maxBuyLamports(w.mint);
        let qty = stake;
        if (qty > maxIn) qty = maxIn;
        if (qty < 10_000_000n) continue;
        if (spare < qty + fee) continue;
        acts.push({ side: 'buy', mint: w.mint, quote_lamports: qty, max_slippage_bps: P.buySlippageBps });
        spare -= qty + fee;
        w.tried = true;
        nOpen += 1;
      }
      return acts;
    },
  };
}

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
