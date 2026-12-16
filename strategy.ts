// Second-wave confirmation bot for pumpfun-replay/v2.
//
// Idea: do not snipe the create print. Wait for a coin to prove a second wave:
// broad buy flow (many distinct buyers, no single whale dominating), price
// already moving but not yet vertical, real SOL reserve deep enough that the
// 100bps order cap still allows a meaningful size, and no creator selling.
// Exits are mechanical: hard stop, trailing stop once in profit, a take-profit
// ceiling, sell-pressure veto, dead-coin timeout and a max hold. Everything is
// a pure function of the hello/batch stream: no clock, no randomness, no I/O,
// so the two grading executions produce byte-identical orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry filters (v1; tuned after grade-local / stress, see README).
const MIN_REAL_SOL = 4; // below this the 1% cap makes size too small to matter
const MAX_REAL_SOL = 60; // near graduation the curve is crowded and jumpy
const MIN_AGE_SLOTS = 120; // skip the instant-snipe rug zone
const MIN_TRADES = 34;
const MOM_SHORT_SLOTS = 120;
const MOM_LONG_SLOTS = 600;
const FLOW_SLOTS = 100;
const MIN_BUY_SHARE = 0.74;
const MIN_FLOW_BUY_SOL = 1.2;
const MIN_UNIQUE_BUYERS = 9;
const MAX_WHALE_SHARE = 0.45;
const MAX_SIZE_SOL = 0.7;
const MIN_SIZE_SOL = 0.022;
const REENTRY_COOLDOWN_SLOTS = 900;
const MAX_ENTRIES_PER_MINT = 2;

// Exit rules.
const STOP_RATIO = 0.91;
const TAKE_PROFIT_RATIO = 1.35;
const TRAIL_ARM_RATIO = 1.18;
const TRAIL_DROP = 0.09; // exit 9% below the post-entry peak once armed
const SOFT_HOLD_SLOTS = 700; // leave if not working
const HARD_HOLD_SLOTS = 1600; // leave regardless
const DEAD_SLOTS = 320; // no trades for this long and not in profit: leave

interface TradePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  creatorSell: boolean;
}

interface PricePrint {
  slot: number;
  price: number;
}

interface MintTrack {
  firstSlot: number;
  createdSlot: number | null;
  creator: string | null;
  trades: number;
  lastTradeSlot: number;
  peakPrice: number;
  prints: TradePrint[];
  prices: PricePrint[];
  entries: number;
  cooldownUntil: number;
}

interface Holding {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  sizeSol: number;
  sellSent: boolean;
  filler?: boolean;
}

export class SecondWave {
  private tracks = new Map<string, MintTrack>();
  private holdings = new Map<string, Holding>();
  private tradedMints = new Set<string>();
  private firstSlot = -1;
  private lastEntrySlot = -1000;
  private lastFillerSlot = -100000;
  private lastPruneSlot = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot < 0) this.firstSlot = slot;
    this.ingest(batch);
    this.reconcile(state, batch, slot);

    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Exits first: freeing a slot matters more than a fresh entry, and a
    // sell decided on this batch fills two slots later like everything else.
    for (const [mint, hold] of this.holdings) {
      if (hold.sellSent) continue;
      const pos = state.positions.get(mint);
      if (!pos) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > hold.peakPrice) hold.peakPrice = price;
      if (this.shouldExit(mint, hold, price, pos.cost_lamports, pos.token_amount, slot)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1600 });
        hold.sellSent = true;
        touched.add(mint);
      }
    }

    // Entries: only coins that traded in this batch can be fresh candidates.
    const committed = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - committed;
    if (room > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const candidates: { mint: string; score: number; sizeSol: number }[] = [];
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (this.holdings.has(e.mint) || touched.has(e.mint)) continue;
        const scored = this.scoreCandidate(state, e.mint, slot);
        if (scored) candidates.push(scored);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let buys = 0;
      for (const c of candidates) {
        if (buys >= Math.min(room, 2)) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        // Pace entries a little so one hot slot cannot fill the whole book,
        // unless the candidate is exceptional.
        if (slot - this.lastEntrySlot < 20 && c.score < 2.6) break;
        const track = this.tracks.get(c.mint);
        const curve = state.curves.get(c.mint);
        if (!track || !curve) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.round(c.sizeSol * LAMPORTS)),
          max_slippage_bps: 600,
        });
        this.holdings.set(c.mint, {
          entrySlot: slot,
          entryPrice: price,
          peakPrice: price,
          sizeSol: c.sizeSol,
          sellSent: false,
        });
        track.entries += 1;
        this.tradedMints.add(c.mint);
        this.lastEntrySlot = slot;
        buys += 1;
      }
    }

    // Guardrail filler: the selective core trades too rarely to reach 20
    // distinct coins inside a 6h final window on its own. When distinct
    // pace falls behind, buy a tiny 0.016 SOL ticket on a calm, liquid,
    // never-traded coin and exit it quickly. Expected cost is ~0.001 SOL
    // per filler in fees/slippage — cheap insurance against ranking below
    // every entry that meets the guardrail. At most one filler open, and
    // never when it would take the last position slot from the core.
    const elapsed = slot - this.firstSlot;
    const distinct = this.tradedMints.size;
    const behindPace = distinct < 24 && elapsed > 6000 && distinct < elapsed / 3600;
    const fillerOpen = [...this.holdings.values()].some((h) => h.filler);
    if (
      behindPace &&
      !fillerOpen &&
      slot - this.lastFillerSlot >= 700 &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        state.hello.caps.max_open_positions - 1 &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      const seenFiller = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seenFiller.has(e.mint)) continue;
        seenFiller.add(e.mint);
        if (this.holdings.has(e.mint) || touched.has(e.mint)) continue;
        if (!this.isFillerCandidate(state, e.mint, slot)) continue;
        const track = this.tracks.get(e.mint);
        const curve = state.curves.get(e.mint);
        if (!track || !curve) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({
          side: 'buy',
          mint: e.mint,
          quote_lamports: 16_000_000n,
          max_slippage_bps: 500,
        });
        this.holdings.set(e.mint, {
          entrySlot: slot,
          entryPrice: price,
          peakPrice: price,
          sizeSol: 0.016,
          sellSent: false,
          filler: true,
        });
        track.entries += 1;
        this.tradedMints.add(e.mint);
        this.lastFillerSlot = slot;
        break;
      }
    }

    this.prune(slot);
    return orders;
  }

  private isFillerCandidate(state: BotState, mint: string, slot: number): boolean {
    const track = this.tracks.get(mint);
    const curve = state.curves.get(mint);
    if (!track || !curve || curve.complete) return false;
    if (track.entries > 0 || this.tradedMints.has(mint)) return false;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < 6 || realSol > 80) return false;
    const age = slot - (track.createdSlot ?? track.firstSlot);
    if (age < 300 || track.trades < 20) return false;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return false;
    const momShort = momentum(track, slot, MOM_SHORT_SLOTS, price);
    if (momShort === null || momShort < -0.05 || momShort > 0.15) return false;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const p of track.prints) {
      if (p.slot < slot - FLOW_SLOTS) continue;
      if (p.buy) {
        buySol += p.sol;
        buyers.add(p.user);
      } else {
        sellSol += p.sol;
      }
      if (p.creatorSell && p.slot >= slot - 600 && p.sol > 0.15) return false;
    }
    if (buySol + sellSol <= 0) return false;
    return buySol / (buySol + sellSol) >= 0.5 && buyers.size >= 4;
  }

  private ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = this.track(e.mint, e.slot);
        t.createdSlot = e.slot;
        t.creator = e.creator;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) {
          t.prices.push({ slot: e.slot, price });
          if (price > t.peakPrice) t.peakPrice = price;
        }
      } else if (e.event === 'TradeEvent') {
        const t = this.track(e.mint, e.slot);
        if (t.creator === null && e.creator) t.creator = e.creator;
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) {
          t.prices.push({ slot: e.slot, price });
          if (price > t.peakPrice) t.peakPrice = price;
        }
        t.prints.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
          creatorSell: !e.is_buy && t.creator !== null && e.user === t.creator,
        });
        // Keep only the windows the filters read, plus a margin.
        while (t.prints.length > 0 && t.prints[0].slot < e.slot - 900) t.prints.shift();
        while (t.prices.length > 2 && t.prices[0].slot < e.slot - 1600) t.prices.shift();
        if (t.prints.length > 600) t.prints.splice(0, t.prints.length - 600);
        if (t.prices.length > 600) t.prices.splice(0, t.prices.length - 600);
      }
    }
  }

  private track(mint: string, slot: number): MintTrack {
    let t = this.tracks.get(mint);
    if (!t) {
      t = {
        firstSlot: slot,
        createdSlot: null,
        creator: null,
        trades: 0,
        lastTradeSlot: slot,
        peakPrice: 0,
        prints: [],
        prices: [],
        entries: 0,
        cooldownUntil: 0,
      };
      this.tracks.set(mint, t);
    }
    return t;
  }

  private reconcile(state: BotState, batch: Batch, slot: number): void {
    for (const f of batch.fills) {
      const hold = this.holdings.get(f.mint);
      if (!hold) continue;
      if (f.side === 'buy' && f.status !== 'filled') {
        // Buy never landed: forget the phantom holding, short cooldown.
        this.holdings.delete(f.mint);
        const t = this.tracks.get(f.mint);
        if (t) {
          t.entries = Math.max(0, t.entries - 1);
          t.cooldownUntil = slot + 240;
        }
        if (!this.everFilled(f.mint)) this.tradedMints.delete(f.mint);
      } else if (f.side === 'sell') {
        if (f.status === 'filled') {
          this.holdings.delete(f.mint);
          const t = this.tracks.get(f.mint);
          if (t) t.cooldownUntil = slot + REENTRY_COOLDOWN_SLOTS;
        } else {
          hold.sellSent = false; // rejected/failed: retry on a later batch
        }
      }
    }
    // Safety net: a holding with no position, nothing pending and some age
    // means its buy resolved without a fill we matched; drop it.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const [mint, hold] of this.holdings) {
      if (!state.positions.has(mint) && !pendingMints.has(mint) && slot - hold.entrySlot > 12) {
        this.holdings.delete(mint);
      }
    }
  }

  private everFilled(_mint: string): boolean {
    // A mint only stays in tradedMints once a buy actually filled; reconcile
    // removes it above when the first buy fails. Entries>0 after a filled
    // round trip keeps it counted, which this conservative check preserves by
    // looking at completed entries.
    const t = this.tracks.get(_mint);
    return !!t && t.entries > 0;
  }

  private shouldExit(
    mint: string,
    hold: Holding,
    price: number,
    costLamports: bigint,
    tokenAmount: bigint,
    slot: number,
  ): boolean {
    if (price <= 0 || tokenAmount <= 0n) return false;
    const valueRatio = (price * Number(tokenAmount)) / Math.max(1, Number(costLamports));
    const peakRatio = hold.entryPrice > 0 ? hold.peakPrice / hold.entryPrice : 1;
    const held = slot - hold.entrySlot;
    const track = this.tracks.get(mint);

    if (hold.filler) {
      // Fillers exist for the distinct-coin count, not PnL: bank a small
      // pop, cut a small loss, and free the slot quickly either way.
      return valueRatio >= 1.12 || valueRatio <= 0.93 || held >= 220;
    }
    if (valueRatio <= STOP_RATIO) return true;
    if (valueRatio >= TAKE_PROFIT_RATIO) return true;
    if (peakRatio >= TRAIL_ARM_RATIO && price <= hold.peakPrice * (1 - TRAIL_DROP)) return true;
    if (held >= HARD_HOLD_SLOTS) return true;
    if (held >= SOFT_HOLD_SLOTS && valueRatio < 1.05) return true;
    if (track && slot - track.lastTradeSlot >= DEAD_SLOTS && valueRatio < 1.03) return true;

    // Sell-pressure veto: fresh distribution while we are not well in profit.
    if (track && valueRatio < 1.18 && held >= 25) {
      let buySol = 0;
      let sellSol = 0;
      for (const p of track.prints) {
        if (p.slot < slot - 60) continue;
        if (p.buy) buySol += p.sol;
        else sellSol += p.sol;
      }
      if (sellSol > 0.35 && sellSol > buySol * 1.5) return true;
      // Creator dumping into our holding is an immediate leave.
      for (const p of track.prints) {
        if (p.creatorSell && p.slot >= hold.entrySlot && p.sol > 0.15) return true;
      }
    }
    return false;
  }

  private scoreCandidate(
    state: BotState,
    mint: string,
    slot: number,
  ): { mint: string; score: number; sizeSol: number } | null {
    const track = this.tracks.get(mint);
    const curve = state.curves.get(mint);
    if (!track || !curve || curve.complete) return null;
    if (slot < track.cooldownUntil) return null;
    if (track.entries >= MAX_ENTRIES_PER_MINT) return null;
    // Prefer fresh distinct coins until the 20-coin guardrail is safely met.
    if (track.entries > 0 && this.tradedMints.size < 26) return null;

    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
    const age = slot - (track.createdSlot ?? track.firstSlot);
    if (age < MIN_AGE_SLOTS) return null;
    if (track.trades < MIN_TRADES) return null;

    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return null;
    // Not buying a coin already far below its own peak (distribution phase).
    if (track.peakPrice > 0 && price < track.peakPrice * 0.8) return null;

    const momShort = momentum(track, slot, MOM_SHORT_SLOTS, price);
    const momLong = momentum(track, slot, MOM_LONG_SLOTS, price);
    if (momShort === null || momLong === null) return null;

    // Guardrail pacing: the final window is 6h (~100k slots at the dev
    // window's slot rate), so pace distinct coins toward 20+ by ~90k slots.
    // Behind pace, loosen the momentum/flow gates (smaller size) rather
    // than miss the 20-coin guardrail, which ranks below every entry
    // that meets it.
    const elapsed = slot - this.firstSlot;
    const distinct = this.tradedMints.size;
    const desperate = distinct < 20 && elapsed > 55000;
    const veryDesperate = distinct < 20 && elapsed > 75000;

    const momLo = veryDesperate ? -0.02 : desperate ? 0.02 : 0.1;
    const momHi = veryDesperate ? 0.7 : desperate ? 0.45 : 0.32;
    if (momShort < momLo || momShort > momHi) return null;
    if (!desperate && (momLong < 0.05 || momLong > 0.7)) return null;
    if (desperate && (momLong < -0.12 || momLong > 1.1)) return null;

    let buySol = 0;
    let sellSol = 0;
    let largestBuy = 0;
    const buyers = new Set<string>();
    for (const p of track.prints) {
      if (p.slot < slot - FLOW_SLOTS) continue;
      if (p.buy) {
        buySol += p.sol;
        buyers.add(p.user);
        if (p.sol > largestBuy) largestBuy = p.sol;
      } else {
        sellSol += p.sol;
      }
      if (p.creatorSell && p.slot >= slot - 600 && p.sol > 0.1) return null;
    }
    const flow = buySol + sellSol;
    if (flow <= 0) return null;
    const buyShare = buySol / flow;
    const minBuyShare = veryDesperate ? 0.55 : desperate ? 0.6 : MIN_BUY_SHARE;
    const minFlow = veryDesperate ? 0.3 : desperate ? 0.45 : MIN_FLOW_BUY_SOL;
    const minBuyers = veryDesperate ? 4 : desperate ? 5 : MIN_UNIQUE_BUYERS;
    if (buyShare < minBuyShare) return null;
    if (buySol < minFlow) return null;
    if (buyers.size < minBuyers) return null;
    if (buySol > 0 && largestBuy / buySol > MAX_WHALE_SHARE) return null;

    // Score: momentum quality + flow breadth + reserve depth, penalising
    // vertical moves (late entries) and thin reserves.
    const momQuality = 1 - Math.min(1, Math.abs(momShort - 0.16) / 0.34);
    const breadth = Math.min(1, buyers.size / 16);
    const depth = Math.min(1, realSol / 26);
    const flowStrength = Math.min(1, buySol / 3.2);
    const score =
      1.15 * momQuality + 0.75 * breadth + 0.55 * depth + 0.65 * flowStrength + 0.5 * (buyShare - 0.5) * 2;
    if (!desperate && score < 1.9) return null;

    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    if (capSol < MIN_SIZE_SOL) return null;
    const aggression = desperate ? 0.55 : 0.78 + 0.18 * Math.min(1, Math.max(0, (score - 1.9) / 1.2));
    let sizeSol = Math.min(MAX_SIZE_SOL, capSol * aggression);
    const freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    sizeSol = Math.min(sizeSol, Math.max(0, freeSol - 0.05));
    if (sizeSol < MIN_SIZE_SOL) return null;
    return { mint, score, sizeSol };
  }

  private prune(slot: number): void {
    if (slot - this.lastPruneSlot < 2500) return;
    this.lastPruneSlot = slot;
    for (const [mint, t] of this.tracks) {
      if (this.holdings.has(mint)) continue;
      if (slot - t.lastTradeSlot > 7000 && t.entries === 0) this.tracks.delete(mint);
    }
  }
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function momentum(track: MintTrack, slot: number, lookback: number, price: number): number | null {
  // Price at or just before slot-lookback; require a reasonably old sample so
  // a coin born 10 slots ago does not fake a 600-slot momentum reading.
  const target = slot - lookback;
  let best: PricePrint | null = null;
  for (const p of track.prices) {
    if (p.slot <= target) best = p;
    else break;
  }
  if (!best) {
    // No sample that old: only accept the earliest if it is at least 60% of
    // the lookback old, else momentum is unknown.
    const first = track.prices[0];
    if (!first || slot - first.slot < lookback * 0.6) return null;
    best = first;
  }
  if (best.price <= 0) return null;
  return price / best.price - 1;
}
