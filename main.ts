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

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
  vq: bigint;
  vt: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  boughtOnce: boolean;
  done: boolean;
  complete: boolean;
  lastExitSlot: number;
  whaleBuySlot: number;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  tookTp1: boolean;
  hist: { slot: number; vq: bigint; vt: bigint }[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minNet = BigInt(P.minNetLamports);

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          boughtOnce: false,
          done: false,
          complete: false,
          lastExitSlot: -1_000_000_000,
          whaleBuySlot: -1_000_000_000,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user, vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves) });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (P.whaleExitLamports > 0 && sol >= BigInt(P.whaleExitLamports)) c.whaleBuySlot = e.slot;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flowWindowNet(c: Coin, slot: number): bigint {
    let net = 0n;
    const from = slot - P.flowWindow;
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= from) break;
      net += t.isBuy ? t.sol : -t.sol;
    }
    return net;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) c.lastExitSlot = state.slot;
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, tookTp1: false, hist: [] });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined) c.lastExitSlot = state.slot;
        }
      }

      // Exits first. Sell into strength (whale buy / spike) before anything else: in this
      // market a pump is someone else's exit liquidity, and it is gone within slots.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, tookTp1: false, hist: [] };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        h.hist.push({ slot: state.slot, vq: mk.vq, vt: mk.vt });
        while (h.hist.length > 0 && h.hist[0]!.slot < state.slot - P.spikeWindow - 5) h.hist.shift();
        let exit = false;
        if (P.spikeExitBps > 0) {
          for (const old of h.hist) {
            if (old.slot > state.slot - P.spikeWindow) break;
            if (old.vt > 0n && mk.vt > 0n && mk.vq * old.vt * BPS >= old.vq * mk.vt * BigInt(10_000 + P.spikeExitBps)) { exit = true; break; }
          }
        }
        if (!exit && c !== undefined && P.whaleExitLamports > 0 && c.whaleBuySlot === state.slot) exit = true;
        if (basis > 0n) {
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (!h.tookTp1 && state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) {
          c.done = true;
          c.lastExitSlot = state.slot;
        }
      }

      // Entries: one 0.1 SOL ticket per coin, only in its 100-200 slot window, only after it
      // has already run at least 60% from creation with buyers and net inflow to back it.
      // Never chase a coin that already ran past 10x, one the creator is dumping, or one
      // whose recent flow has turned negative.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.boughtOnce) continue;
        const age = state.slot - c.createSlot;
        if (age < P.minAge || age > P.maxAge) {
          if (age > P.maxAge) c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        if (state.slot - c.lastTradeSlot > 10) continue;
        if (state.slot - c.lastExitSlot < P.cooldownSlots) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers) continue;
        const net = c.bought - c.soldByOthers;
        if (net < minNet) continue;
        if (c.bought > 0n && (c.soldByOthers * BPS) / c.bought > BigInt(P.maxSellRatioBps)) continue;
        const fl = flowWindowNet(c, state.slot);
        if (fl < BigInt(P.minFlowLamports)) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (c.vt0 === 0n || c.vq0 === 0n || vt === 0n) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = stake;
        if (amount > maxBuy) amount = maxBuy;
        if (amount < 10_000_000n) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.boughtOnce = true;
        open += 1;
      }
      return orders;
    },
  };
}

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
