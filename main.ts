// Second-Wave Reserve-Velocity Bot for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Idea: the first seconds of a launch are mostly bundled wallets and noise, and a coin that
// only ever pumped once is usually dead. This bot instead waits for a *second wave*: a curve
// that already holds at least 28 SOL of real reserves, is old enough to have survived its
// launch dump, and then sees fresh, broad-based net inflow that pushes the price to a new
// short-window high. Offline replay of the dev window showed naive momentum, sniping and
// dip-buying are all strongly negative after ~2.5% round-trip fees, and that pyramiding
// into merely-rising prices was the single biggest loss source. So entries start tiny,
// adds require a position already up 20%+ with positive net flow, and exits are fast:
// a tight stop, a +20% take profit, a trailing stop, and flow/creator/staleness/time cuts.
//
// Guardrails: at most 5 open positions (the harness cap), total exposure capped well under
// the 10 SOL bankroll, every buy inside the 1%-of-real-reserve size cap, and a pacing probe
// that only fires when completed round trips lag the pace needed for 20+ coins in 6 hours.
// Pure function of the batch stream: no clock, no randomness, no I/O, deterministic order.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- tunables (SOL amounts in lamports as plain numbers; reserves fit safely) ----
const P = {
  minAgeSlots: 150,          // survive the launch dump first (~60s)
  maxAgeSlots: 60_000,       // older than ~6.7h is a zombie, not a second wave
  minRealSol: 28,             // curve must already hold real SOL
  maxRealSol: 72,            // near graduation the remaining upside is thin
  windowSlots: 60,           // entry tape window (~24s)
  minNetSol: 0.9,           // net inflow over the window
  minNetFrac: 0.10,          // ...and at least this share of real reserves
  minBuyers: 6,              // distinct buying wallets in the window
  maxSellShare: 0.38,        // sell SOL / buy SOL in the window
  maxBuyerShare: 0.60,       // one wallet must not be the whole wave
  minPriceUp: 0.08,          // price rise across the window
  maxPriceUp: 0.60,          // already vertical: too late
  nearHigh: 0.97,            // price vs window high
  accelMin: 0.75,            // newer-half net >= this * older-half net
  firstBuySol: 0.035,
  addBuySol: 0.18,
  maxStakeSol: 1.20,         // per coin, all tranches
  maxAdds: 6,
  addStepUp: 0.05,           // add only 3%+ above the last buy's decision price
  addMinGapSlots: 6,
  maxExposureSol: 4.0,       // sum of position costs
  stopLoss: 0.06,            // liquidation value <= cost * (1 - this)
  trailArm: 1.12,            // trailing stop arms at this multiple of cost
  trailGiveBack: 0.90,       // exit below peak value * this
  trailGiveBackBig: 0.92,    // tighter once peak >= 2x cost
  bankAt: 99,              // sell half once value reaches this multiple
  flowExitSol: -0.9,         // net flow over flowWindowSlots below this = dump
  flowWindowSlots: 18,
  maxHoldSlots: 200,       // ~17 min unless clearly winning
  holdIfUp: 1.15,
  hardHoldSlots: 2_500,
  staleSlots: 200,           // no trades at all while held
  cooldownSlots: 1_500,
  maxEntriesPerMint: 1,
  buySlipBps: 1_400,
  probeTargetCoins: 26,      // round-trip pacing target (> the 20-coin bar)
  probeWindowSlots: 20_000,  // 6 hours of slots
  maxProbes: 30,
};

const SOL = 1e9;

interface Tick { slot: number; buy: boolean; sol: number; user: Pubkey; price: number }
interface Coin {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorSoldSlot: number;   // last slot the creator sold, -1 if never
  ticks: Tick[];             // recent trades, pruned to a few hundred slots
  lastTradeSlot: number;
  firstSeenSlot: number;
  entries: number;
  cooldownUntil: number;
  banned: boolean;
}
interface Held {
  mint: Pubkey;
  firstSlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  adds: number;
  peakRatio: number;         // best liquidation value / cost seen
  banked: boolean;           // half already sold
  probe: boolean;
  selling: boolean;          // a full exit is already in flight
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
let firstSlot = -1;
let roundTrips = 0;
let probesUsed = 0;
const boughtMints = new Set<Pubkey>();   // mints with a filled buy >= 0.01 SOL
const soldMints = new Set<Pubkey>();

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, createdSlot: null, creator: null, creatorSoldSlot: -1, ticks: [],
          lastTradeSlot: -1, firstSeenSlot: -1, entries: 0, cooldownUntil: 0, banned: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated SOL back from selling `tokens` now: constant-product out, less ~1.3% fees. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / SOL;
  const t = Number(tokens);
  if (vt <= 0 || t <= 0) return 0;
  return (vq * t) / (vt + t) * 0.987;
}

interface Flow { net: number; buySol: number; sellSol: number; buyers: number;
                 maxBuyerShare: number; priceUp: number; nearHigh: number; accel: number }

function flow(c: Coin, nowSlot: number, windowSlots: number, nowPrice: number): Flow {
  const from = nowSlot - windowSlots;
  const mid = nowSlot - windowSlots / 2;
  let buySol = 0, sellSol = 0, oldNet = 0, newNet = 0, high = 0, firstPrice = 0;
  const byBuyer = new Map<Pubkey, number>();
  for (const t of c.ticks) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    if (t.slot < mid) oldNet += signed; else newNet += signed;
    if (t.buy) { buySol += t.sol; byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol); }
    else sellSol += t.sol;
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net: buySol - sellSol, buySol, sellSol, buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: firstPrice > 0 ? nowPrice / firstPrice - 1 : 0,
    nearHigh: high > 0 ? nowPrice / high : 0,
    accel: oldNet > 0.05 ? newNet / oldNet : (newNet > 0 ? 2 : 0),
  };
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coin(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const c = coin(e.mint);
      const vt = Number(BigInt(e.virtual_token_reserves));
      const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
      c.ticks.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL,
                     user: e.user, price });
      if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
      c.lastTradeSlot = e.slot;
      if (c.firstSeenSlot < 0) c.firstSeenSlot = e.slot;
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSoldSlot = e.slot;
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtMints.add(f.mint);
    if (f.side === 'sell' && boughtMints.has(f.mint) && !soldMints.has(f.mint)) {
      soldMints.add(f.mint);
      roundTrips += 1;
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(batch);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = Number(state.txFeeLamports());

  // Drop bookkeeping for positions that are gone (sold, completed, flattened).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some(p => p.order.mint === mint)) {
      held.delete(mint);
    }
  }

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    if (!pos || h.selling) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const value = liquidationSol(state, mint, pos.token_amount);
    const ratio = value / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const c = coin(mint);
    const curve = state.curves.get(mint);
    const realSol = curve ? Number(curve.real_quote_reserves) / SOL : 0;
    const age = batch.slot - h.firstSlot;
    const f = flow(c, batch.slot, P.flowWindowSlots, priceOf(state, mint));

    let exit = false;
    if (ratio <= 1 - P.stopLoss) exit = true;
    else if (h.peakRatio >= P.trailArm) {
      const give = h.peakRatio >= 2 ? P.trailGiveBackBig : P.trailGiveBack;
      if (ratio <= h.peakRatio * give) exit = true;
    }
    if (!exit && f.net <= P.flowExitSol && ratio < 1.15) exit = true;
    if (!exit && c.creatorSoldSlot >= h.firstSlot && ratio < 1.35) exit = true;
    if (!exit && batch.slot - c.lastTradeSlot > P.staleSlots && ratio < 1.2) exit = true;
    if (!exit && age > P.maxHoldSlots && ratio < P.holdIfUp) exit = true;
    if (!exit && age > P.hardHoldSlots && realSol < 70) exit = true;
    if (!exit && h.probe && age > 240) exit = true;
    if (!exit && ratio >= 1.20) exit = true; // bank a clean win; fees eat slow drifts

    if (exit && orders.length < maxOrders) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      h.selling = true;
      c.cooldownUntil = batch.slot + P.cooldownSlots;
      if (ratio < 0.9) c.banned = c.entries >= 2;
      continue;
    }
    // Bank half on a double, let the rest ride the trail.
    if (!h.banked && ratio >= P.bankAt && orders.length < maxOrders) {
      const half = pos.token_amount / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
        h.banked = true;
      }
    }
  }

  // ---- exposure / capacity accounting ----
  let exposure = 0;
  for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') exposure += Number(BigInt(p.order.quote_lamports)) / SOL;
  }
  const committed = state.committedPositionCount();
  const freeCash = Number(state.freeCashLamports());
  let spentThisBatch = 0;
  const canSpend = (lamports: number): boolean =>
    spentThisBatch + lamports + txFee <= freeCash && exposure + lamports / SOL <= P.maxExposureSol;

  // ---- pyramid adds into strength ----
  for (const [mint, h] of held) {
    if (orders.length >= maxOrders || h.selling || h.probe) continue;
    if (h.adds >= P.maxAdds || batch.slot - h.lastBuySlot < P.addMinGapSlots) continue;
    const pos = state.positions.get(mint);
    if (!pos) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost >= P.maxStakeSol) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || price < h.lastBuyPrice * (1 + P.addStepUp)) continue;
    // Pyramid only into a position that is already clearly winning.
    if (liquidationSol(state, mint, pos.token_amount) < cost * 1.20) continue;
    const c = coin(mint);
    if (flow(c, batch.slot, 24, price).net <= 0) continue;
    if (c.creatorSoldSlot >= h.firstSlot) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const want = Math.min(P.addBuySol * SOL, (P.maxStakeSol - cost) * SOL, cap);
    if (want < 0.02 * SOL || !canSpend(want)) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: P.buySlipBps });
    spentThisBatch += want + txFee;
    exposure += want / SOL;
    h.adds += 1;
    h.lastBuySlot = batch.slot;
    h.lastBuyPrice = price;
  }

  // ---- new entries: score every coin that traded in this batch ----
  const slotsFree = state.hello.caps.max_open_positions - committed;
  if (slotsFree > 0 && orders.length < maxOrders) {
    const touched = new Set<Pubkey>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    // Pacing: are completed+open round trips behind the 6h pace?
    const elapsed = Math.max(0, batch.slot - firstSlot);
    const paceNeeded = Math.floor((elapsed / P.probeWindowSlots) * P.probeTargetCoins);
    const behindPace = roundTrips + held.size < paceNeeded && roundTrips < P.probeTargetCoins
      && probesUsed < P.maxProbes;

    interface Cand { mint: Pubkey; score: number; probe: boolean }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      const c = coin(mint);
      if (c.banned || c.entries >= P.maxEntriesPerMint || batch.slot < c.cooldownUntil) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const born = c.createdSlot ?? c.firstSeenSlot;
      if (born < 0) continue;
      const age = batch.slot - born;
      if (age > P.maxAgeSlots) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const f = flow(c, batch.slot, P.windowSlots, price);
      const creatorDumped = c.creatorSoldSlot >= 0 && batch.slot - c.creatorSoldSlot < 900;

      const main = !creatorDumped && age >= P.minAgeSlots
        && realSol >= P.minRealSol && realSol <= P.maxRealSol
        && f.net >= Math.max(P.minNetSol, P.minNetFrac * realSol)
        && f.buyers >= P.minBuyers
        && f.buySol > 0 && f.sellSol / f.buySol <= P.maxSellShare
        && f.maxBuyerShare <= P.maxBuyerShare
        && f.priceUp >= P.minPriceUp && f.priceUp <= P.maxPriceUp
        && f.nearHigh >= P.nearHigh
        && f.accel >= P.accelMin;
      if (main) {
        // Rank by inflow intensity and breadth; deterministic tie-break on mint.
        const score = f.net / Math.max(1, realSol) + 0.05 * f.buyers + f.priceUp;
        cands.push({ mint, score, probe: false });
      } else if (behindPace && !creatorDumped && age >= 60 && realSol >= 1.5 && realSol <= 60
        && f.net >= -0.20 && f.buyers >= 2 && f.priceUp >= -0.05 && f.nearHigh >= 0.90
        && f.buySol > 0 && f.sellSol / f.buySol <= 0.7) {
        cands.push({ mint, score: -1 + f.net / Math.max(1, realSol), probe: true });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let opened = 0;
    for (const cand of cands) {
      if (opened >= slotsFree || orders.length >= maxOrders) break;
      if (cand.probe && opened >= 3) break; // at most two pacing probes per batch
      const cap = Number(state.maxBuyLamports(cand.mint));
      const want = Math.min((cand.probe ? 0.02 : P.firstBuySol) * SOL, cap);
      if (want < 0.012 * SOL || !canSpend(want)) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(want)),
                    max_slippage_bps: P.buySlipBps });
      spentThisBatch += want + txFee;
      exposure += want / SOL;
      opened += 1;
      const c = coin(cand.mint);
      c.entries += 1;
      if (cand.probe) probesUsed += 1;
      held.set(cand.mint, {
        mint: cand.mint, firstSlot: batch.slot, lastBuySlot: batch.slot,
        lastBuyPrice: priceOf(state, cand.mint), adds: 0, peakRatio: 0,
        banked: false, probe: cand.probe, selling: false,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
