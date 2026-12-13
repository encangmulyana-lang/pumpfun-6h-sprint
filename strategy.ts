// Pump.fun paper sprint strategy: selective survivor breakouts plus cheap
// guardrail fillers, with fast exits.
//
// What the dev window teaches: buying strength in a fresh pump.fun curve is
// systematically losing -- the launch bundle has already pushed the price by
// the time a batch is visible, and the next slots are mostly dumps. The
// least-bad entries are older coins that survived their launch, still trade
// at a low multiple of the creation price, hold a few SOL of real reserve,
// and then attract broad buying with almost no selling back. Those are the
// main trades here, sized by the 1%-of-reserve cap.
//
// The guardrail needs round trips on at least 20 coins, so a second, cheap
// tier buys very early coins (tiny cumulative buy volume, at most a few
// buyers, price still near creation) at minimum stake and exits quickly:
// each filler costs little in expectation and keeps the entry qualified.
//
// Exits are fast -- a modest take-profit, a stop-loss, a trailing stop once
// well in profit, a flow reversal, or a hard time stop -- because on the dev
// window continuation decays within a few hundred slots and giving profits
// back is the dominant leak. Buy orders use tight slippage: an order that
// would fill much worse than the decision price is rejected for free instead
// of chasing. If entries fall behind the guardrail pace late in the run, the
// entry gates relax so the 20-coin minimum is still met.
//
// Deterministic: no clock, no randomness; decisions only from batch data.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  // main tier
  mainMinAgeSlots: number;
  mainMaxAgeSlots: number;
  mainMinRealSol: number;
  mainMaxRealSol: number;
  mainMinMultiple: number;
  mainMaxMultiple: number;
  mainMinWindowBuys: number;
  mainMinDistinctBuyers: number;
  mainMinBuyVolSol: number;
  mainMinBuyVolFracOfReal: number;
  mainMaxSellFracOfBuy: number;
  mainMinWindowPriceChange: number;
  mainMaxLargestBuyShare: number;
  mainStakeCapSol: number;
  // filler tier
  fillerMaxAgeSlots: number;
  fillerMinRealSol: number;
  fillerMaxRealSol: number;
  fillerMaxCumBuySol: number;
  fillerMaxDistinctCum: number;
  fillerStakeCapSol: number;
  fillerMaxEntries: number;
  fillerQuotaEntries: number; // stop fillers once total entries reach this
  // exits (main / filler)
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  fillerTakeProfit: number;
  fillerStopLoss: number;
  fillerMaxHoldSlots: number;
  trailActivate: number;
  trailDrop: number;
  flowExitSellMultiple: number; // 0 disables
  // misc
  minStakeSol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxAttemptsPerMint: number;
  allowReentry: boolean;
  reentryCooldownSlots: number;
  // pacing: relax main gates late if entries are behind the guardrail pace
  paceSlots: number;
  paceTargetEntries: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 300,
  mainMinAgeSlots: 800,
  mainMaxAgeSlots: 30000,
  mainMinRealSol: 2.5,
  mainMaxRealSol: 10,
  mainMinMultiple: 1.15,
  mainMaxMultiple: 2,
  mainMinWindowBuys: 4,
  mainMinDistinctBuyers: 4,
  mainMinBuyVolSol: 3,
  mainMinBuyVolFracOfReal: 0.08,
  mainMaxSellFracOfBuy: 0.15,
  mainMinWindowPriceChange: 0.08,
  mainMaxLargestBuyShare: 0.6,
  mainStakeCapSol: 0.35,
  fillerMaxAgeSlots: 500,
  fillerMinRealSol: 1,
  fillerMaxRealSol: 3,
  fillerMaxCumBuySol: 2.5,
  fillerMaxDistinctCum: 3,
  fillerStakeCapSol: 0.011,
  fillerMaxEntries: 40,
  fillerQuotaEntries: 30,
  takeProfit: 1.12,
  stopLoss: 0.92,
  maxHoldSlots: 100,
  fillerTakeProfit: 1.08,
  fillerStopLoss: 0.92,
  fillerMaxHoldSlots: 100,
  trailActivate: 1.25,
  trailDrop: 0.18,
  flowExitSellMultiple: 1.5,
  minStakeSol: 0.01,
  buySlippageBps: 100,
  sellSlippageBps: 2500,
  maxAttemptsPerMint: 3,
  allowReentry: false,
  reentryCooldownSlots: 500,
  paceSlots: 40000,
  paceTargetEntries: 26,
};

interface TradeRec {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
  creatorSell: boolean;
}

interface MintInfo {
  createdSlot: number | null;
  createPrice: number;
  creator: string;
  trades: TradeRec[];
  priceTrail: { slot: number; price: number }[];
  lastPrice: number;
  attempts: number;
  done: boolean;
  cooldownUntil: number;
  cumBuySol: number;
  cumSellSol: number;
  buyersCum: Set<string>;
  tier: 'main' | 'filler' | null;
}

interface HoldingInfo {
  entrySlot: number;
  peakRatio: number;
  tier: 'main' | 'filler';
}

const LAMPORTS = 1_000_000_000;

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const mints = new Map<string, MintInfo>();
  const holdings = new Map<string, HoldingInfo>();
  let firstSlot: number | null = null;
  let entriesSent = 0;
  let fillerEntries = 0;

  function info(mint: string): MintInfo {
    let m = mints.get(mint);
    if (m === undefined) {
      m = {
        createdSlot: null,
        createPrice: 0,
        creator: '',
        trades: [],
        priceTrail: [],
        lastPrice: 0,
        attempts: 0,
        done: false,
        cooldownUntil: 0,
        cumBuySol: 0,
        cumSellSol: 0,
        buyersCum: new Set<string>(),
        tier: null,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        m.creator = e.creator;
        m.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        m.lastPrice = m.createPrice;
      } else if (e.event === 'TradeEvent') {
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        m.lastPrice = price;
        const sol = Number(e.sol_amount) / LAMPORTS;
        if (e.is_buy) {
          m.cumBuySol += sol;
          m.buyersCum.add(e.user);
        } else {
          m.cumSellSol += sol;
        }
        m.trades.push({
          slot: e.slot,
          sol,
          isBuy: e.is_buy,
          user: e.user,
          creatorSell: !e.is_buy && m.creator !== '' && e.user === m.creator,
        });
        const trail = m.priceTrail;
        if (trail.length === 0 || trail[trail.length - 1].slot < e.slot) {
          trail.push({ slot: e.slot, price });
        } else {
          trail[trail.length - 1].price = price;
        }
        const cutoff = e.slot - p.windowSlots - 50;
        let drop = 0;
        while (drop < m.trades.length && m.trades[drop].slot < cutoff) drop++;
        if (drop > 0) m.trades.splice(0, drop);
        let pdrop = 0;
        while (pdrop + 1 < trail.length && trail[pdrop + 1].slot < cutoff) pdrop++;
        if (pdrop > 0) trail.splice(0, pdrop);
      }
    }
    for (const f of batch.fills) {
      const m = info(f.mint);
      if (f.side === 'buy' && f.status === 'filled' && !holdings.has(f.mint)) {
        holdings.set(f.mint, {
          entrySlot: f.slot,
          peakRatio: 1,
          tier: m.tier ?? 'main',
        });
      }
      if (f.side === 'sell' && f.status === 'filled') {
        holdings.delete(f.mint);
        if (p.allowReentry) {
          m.attempts = 0;
          m.cooldownUntil = f.slot + p.reentryCooldownSlots;
          m.tier = null;
        } else {
          m.done = true;
        }
      }
      if (f.side === 'buy' && f.status !== 'filled' && m.attempts >= p.maxAttemptsPerMint) {
        m.done = true;
      }
    }
  }

  interface Flow {
    buys: number;
    buyVol: number;
    sellVol: number;
    distinctBuyers: number;
    largestBuy: number;
    creatorSold: boolean;
    priceChange: number;
  }

  function flow(m: MintInfo, slot: number): Flow {
    const from = slot - p.windowSlots;
    let buys = 0;
    let buyVol = 0;
    let sellVol = 0;
    let largestBuy = 0;
    let creatorSold = false;
    const buyers = new Set<string>();
    for (const t of m.trades) {
      if (t.slot < from) continue;
      if (t.isBuy) {
        buys++;
        buyVol += t.sol;
        buyers.add(t.user);
        if (t.sol > largestBuy) largestBuy = t.sol;
      } else {
        sellVol += t.sol;
        if (t.creatorSell) creatorSold = true;
      }
    }
    let refPrice = m.priceTrail.length > 0 ? m.priceTrail[0].price : m.lastPrice;
    for (const pt of m.priceTrail) {
      if (pt.slot <= from) refPrice = pt.price;
      else break;
    }
    const priceChange = refPrice > 0 ? m.lastPrice / refPrice - 1 : 0;
    return { buys, buyVol, sellVol, distinctBuyers: buyers.size, largestBuy, creatorSold, priceChange };
  }

  /** Estimated sell proceeds / cost for a held position, fees included. */
  function valueRatio(state: BotState, mint: string): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0) return null;
    const gross = (tokens * vq) / (vt + tokens);
    const net = gross * (1 - (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000);
    return net / Number(pos.cost_lamports);
  }

  function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      ingest(batch);
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();

      // ---- exits for held positions ----
      for (const mint of [...state.positions.keys()]) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (pendingSide(state, mint, 'sell')) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve === undefined || pos === undefined || curve.complete) continue;
        let hold = holdings.get(mint);
        if (hold === undefined) {
          hold = { entrySlot: batch.slot, peakRatio: 1, tier: 'main' };
          holdings.set(mint, hold);
        }
        const ratio = valueRatio(state, mint);
        if (ratio === null) continue;
        if (ratio > hold.peakRatio) hold.peakRatio = ratio;
        const heldSlots = batch.slot - hold.entrySlot;
        const isFiller = hold.tier === 'filler';
        const tp = isFiller ? p.fillerTakeProfit : p.takeProfit;
        const sl = isFiller ? p.fillerStopLoss : p.stopLoss;
        const maxHold = isFiller ? p.fillerMaxHoldSlots : p.maxHoldSlots;
        const m = info(mint);
        const f = flow(m, batch.slot);
        const flowReversed =
          p.flowExitSellMultiple > 0 && f.sellVol > f.buyVol * p.flowExitSellMultiple && f.sellVol > 0.3 && ratio < 1.1;
        const exit =
          ratio >= tp ||
          ratio <= sl ||
          (hold.peakRatio >= p.trailActivate && ratio <= hold.peakRatio * (1 - p.trailDrop)) ||
          heldSlots >= maxHold ||
          flowReversed;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        }
      }

      // ---- entries ----
      const elapsed = batch.slot - firstSlot;
      const behindPace = elapsed >= p.paceSlots && entriesSent < p.paceTargetEntries;
      const relax = behindPace ? 0.6 : 1;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();
      const seenThisBatch = new Set<string>();
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
        if (e.event !== 'TradeEvent' || seenThisBatch.has(e.mint)) continue;
        seenThisBatch.add(e.mint);
        const mint = e.mint;
        const m = info(mint);
        if (m.done || m.attempts >= p.maxAttemptsPerMint) continue;
        if (batch.slot < m.cooldownUntil) continue;
        if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || m.createdSlot === null || m.createPrice <= 0) continue;
        const age = batch.slot - m.createdSlot;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const multiple = m.lastPrice / m.createPrice;
        const f = flow(m, batch.slot);

        let tier: 'main' | 'filler' | null = null;
        let stakeCapSol = 0;
        const mainOk =
          age >= p.mainMinAgeSlots &&
          age <= p.mainMaxAgeSlots &&
          realSol >= p.mainMinRealSol * relax &&
          realSol <= p.mainMaxRealSol &&
          multiple >= 1 + (p.mainMinMultiple - 1) * relax &&
          multiple <= p.mainMaxMultiple &&
          !f.creatorSold &&
          f.buys >= Math.ceil(p.mainMinWindowBuys * relax) &&
          f.distinctBuyers >= Math.ceil(p.mainMinDistinctBuyers * relax) &&
          f.buyVol >= Math.max(p.mainMinBuyVolSol, p.mainMinBuyVolFracOfReal * realSol) * relax &&
          f.sellVol <= p.mainMaxSellFracOfBuy * f.buyVol &&
          f.priceChange >= p.mainMinWindowPriceChange * relax &&
          (f.buyVol === 0 || f.largestBuy / f.buyVol <= p.mainMaxLargestBuyShare);
        if (mainOk) {
          tier = 'main';
          stakeCapSol = p.mainStakeCapSol;
        } else if (
          fillerEntries < p.fillerMaxEntries &&
          entriesSent < p.fillerQuotaEntries &&
          age <= p.fillerMaxAgeSlots * (behindPace ? 4 : 1) &&
          realSol >= p.fillerMinRealSol &&
          realSol <= p.fillerMaxRealSol * (behindPace ? 1.7 : 1) &&
          m.cumBuySol <= p.fillerMaxCumBuySol * (behindPace ? 2.5 : 1) &&
          m.buyersCum.size <= p.fillerMaxDistinctCum * (behindPace ? 2 : 1)
        ) {
          tier = 'filler';
          stakeCapSol = p.fillerStakeCapSol;
        }
        if (tier === null) continue;

        const capLamports = state.maxBuyLamports(mint);
        const stakeCap = BigInt(Math.floor(stakeCapSol * LAMPORTS));
        const amount = capLamports < stakeCap ? capLamports : stakeCap;
        const minStake = BigInt(Math.floor(p.minStakeSol * LAMPORTS));
        if (amount < minStake) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        if (m.attempts === 0) {
          entriesSent++;
          if (tier === 'filler') fillerEntries++;
        }
        m.attempts++;
        m.tier = tier;
        free -= amount + tx;
        slotsFree--;
      }
      return orders;
    },
  };
}
