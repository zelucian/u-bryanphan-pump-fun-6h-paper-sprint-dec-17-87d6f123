// Emberline — a deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Idea in one line: buy the dip in coins that already proved demand (real
// SOL in the curve, many distinct buyers, buy-dominated recent flow, price
// 20-55% below its seen peak but stabilising), size every bet so the
// harness order cap and a
// full stop-out can never wound the book, then let winners run behind a
// trailing exit while losers are cut fast. A pacing governor loosens the
// entry gate only if the 20-coin round-trip guardrail is falling behind
// schedule, and the book is flattened before the 6-hour window closes.
//
// Self-contained: Node 22 standard library only, no imports at all.
// Deterministic: no clock, no randomness — decisions depend only on the
// messages received, with mint-address tie-breaks everywhere ordering matters.

const LAMPORTS = 1_000_000_000;

// ---- risk dials (all sizes in SOL unless noted) ---------------------------
const BASE_TICKET_SOL = 0.45; // target spend per entry before score scaling
const MIN_TICKET_SOL = 0.025; // comfortably above the 0.01 SOL round-trip bar
const MAX_TICKET_SOL = 0.65; // hard per-coin ceiling (6.5% of 10 SOL capital)
const RESERVE_SHARE = 0.009; // stay under the 100 bps-of-real-reserve cap
const MAX_OPEN = 5; // harness cap, mirrored locally
const MAX_EXPOSURE_FRAC = 0.35; // never commit more than 35% of capital
const STOP_LOSS = -0.1; // cut at -10% versus entry mark (dev-tuned, see README)
const LADDER_AT = 0.2; // bank half the position at +20%
const LADDER_FRAC = 0.5;
const TRAIL_ARM = 0.2; // trailing exit arms once +20% was seen
const TRAIL_GIVEBACK = 0.15; // exit if price falls 15% from the peak
const STALE_AFTER_SEC = 5 * 60; // no progress in 5 min -> leave
const HARD_HOLD_SEC = 25 * 60; // absolute maximum holding time
const REENTRY_COOLDOWN_SEC = 10 * 60;
const NO_BUY_AFTER_SEC = 5 * 3600 + 35 * 60; // window is 6h; stop opening late
const FLATTEN_AFTER_SEC = 5 * 3600 + 50 * 60; // force-exit everything here
const TRIP_TARGET = 22; // guardrail is 20 distinct round trips; aim above it

// ---- small helpers ---------------------------------------------------------
function num(v: unknown): number {
  // u64/i64 fields arrive as decimal strings; anything unusable becomes 0.
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string' && v !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}
function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// ---- per-coin memory -------------------------------------------------------
interface Tape {
  mint: string;
  bornAt: number; // first event time (sec), 0 if unknown
  lastTradeAt: number;
  trades: number;
  buyers: Set<string>;
  price: number; // virtual quote lamports per virtual token unit (unscaled)
  peakPrice: number;
  realSol: number; // real quote reserve, SOL
  // rolling flow buckets, rebuilt from a short event journal
  journal: Array<{ t: number; buy: boolean; sol: number; price: number }>;
  completed: boolean;
  cooldownUntil: number;
  tripsDone: number;
}
interface Held {
  mint: string;
  tokens: number;
  costSol: number;
  entryAt: number;
  peakRatio: number; // best price/entry-price ratio seen
  laddered: boolean;
  sellPending: boolean;
  sellPendingAt: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const pendingBuys = new Map<string, { at: number; sol: number }>();
let capitalSol = 10;
let cashSol = 10;
let windowStart = 0; // block_time of the first batch seen
let nowSec = 0;
let orderSeq = 0;
let tripsCompleted = 0;
const trippedMints = new Set<string>();

function tapeFor(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      mint, bornAt: 0, lastTradeAt: 0, trades: 0, buyers: new Set(),
      price: 0, peakPrice: 0, realSol: 0, journal: [], completed: false,
      cooldownUntil: 0, tripsDone: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

function ingestEvent(ev: any): void {
  if (!ev || typeof ev.mint !== 'string') return;
  const t = tapeFor(ev.mint);
  const when = num(ev.block_time) || num(ev.timestamp);
  if (when > 0) {
    if (t.bornAt === 0) t.bornAt = when;
    if (when > nowSec) nowSec = when;
  }
  if (ev.event === 'CompleteEvent') {
    t.completed = true;
    return;
  }
  if (ev.event !== 'TradeEvent') return;
  const vq = num(ev.virtual_quote_reserves) || num(ev.virtual_sol_reserves);
  const vt = num(ev.virtual_token_reserves);
  if (vq > 0 && vt > 0) {
    t.price = vq / vt;
    if (t.price > t.peakPrice) t.peakPrice = t.price;
  }
  const rq = num(ev.real_quote_reserves) || num(ev.real_sol_reserves);
  t.realSol = rq / LAMPORTS;
  t.trades += 1;
  t.lastTradeAt = when || nowSec;
  const sol = (num(ev.quote_amount) || num(ev.sol_amount)) / LAMPORTS;
  if (ev.is_buy === true && typeof ev.user === 'string' && t.buyers.size < 400) {
    t.buyers.add(ev.user);
  }
  t.journal.push({ t: t.lastTradeAt, buy: ev.is_buy === true, sol, price: t.price });
  // keep only the last 4 minutes of flow; that is all the gate reads
  const floor = t.lastTradeAt - 240;
  while (t.journal.length > 0 && t.journal[0].t < floor) t.journal.shift();
  if (t.journal.length > 600) t.journal.splice(0, t.journal.length - 600);
}

function flowStats(t: Tape, spanSec: number): { buySol: number; sellSol: number; trades: number; biggestSell: number } {
  let buySol = 0, sellSol = 0, trades = 0, biggestSell = 0;
  const floor = nowSec - spanSec;
  for (const j of t.journal) {
    if (j.t < floor) continue;
    trades += 1;
    if (j.buy) buySol += j.sol;
    else { sellSol += j.sol; if (j.sol > biggestSell) biggestSell = j.sol; }
  }
  return { buySol, sellSol, trades, biggestSell };
}

function priceAgo(t: Tape, spanSec: number): number {
  // earliest journal price at or before now-span; 0 when history is too short
  const target = nowSec - spanSec;
  let best = 0;
  for (const j of t.journal) {
    if (j.t <= target && j.price > 0) best = j.price;
    else if (j.t > target) break;
  }
  return best;
}

// How far behind the round-trip schedule are we? 0 = on pace, 2 = desperate.
function pacePressure(): number {
  if (windowStart === 0) return 0;
  const elapsedH = (nowSec - windowStart) / 3600;
  const expected = (TRIP_TARGET * elapsedH) / 5; // all trips done by hour 5
  const have = trippedMints.size + held.size;
  const behind = expected - have;
  if (behind > 4) return 2;
  if (behind > 2) return 1;
  return 0;
}

interface Candidate { tape: Tape; score: number; ticketSol: number }

function judge(t: Tape, pressure: number): Candidate | null {
  if (t.completed || t.price <= 0) return null;
  if (held.has(t.mint) || pendingBuys.has(t.mint)) return null;
  if (nowSec < t.cooldownUntil) return null;
  // prefer fresh coins until the guardrail is safely banked
  if (t.tripsDone > 0 && trippedMints.size < TRIP_TARGET) return null;

  const age = t.bornAt > 0 ? nowSec - t.bornAt : 0;
  const minReal = pressure === 2 ? 2.0 : pressure === 1 ? 3.0 : 4.0;
  const minTrades = pressure === 2 ? 6 : 10;
  const minBuyers = pressure === 2 ? 4 : 6;
  if (t.realSol < minReal) return null;
  if (t.trades < minTrades || t.buyers.size < minBuyers) return null;
  if (age < 20 || age > 20 * 60) return null; // skip the sniper scrum and the stale
  if (nowSec - t.lastTradeAt > 15) return null; // must still be alive

  const ref = priceAgo(t, 45) || priceAgo(t, 25);
  if (ref <= 0) return null;
  const rise = t.price / ref - 1;
  const pullback = t.peakPrice > 0 ? 1 - t.price / t.peakPrice : 0;
  // Two shapes, learned on the dev window (four 6h slices): buying the dip
  // after a proven run was roughly breakeven while chasing fresh momentum
  // bled fees, so dips are the primary trade and momentum is only a filler
  // the pacing governor unlocks when round trips fall behind schedule.
  const isDip = rise >= -0.05 && rise <= 1.0 && pullback >= 0.2 && pullback <= 0.55;
  const isMomentum = rise >= 0.1 && rise <= 1.0 && pullback <= 0.12;
  if (!isDip && !(isMomentum && pressure >= 1)) return null;

  const flow = flowStats(t, 90);
  const total = flow.buySol + flow.sellSol;
  if (total < 0.8) return null; // real money must be moving
  const buyShare = flow.buySol / total;
  const minShare = isDip ? (pressure >= 1 ? 0.55 : 0.6) : 0.55;
  if (buyShare < minShare) return null;
  if (flow.biggestSell > total * 0.3) return null; // one whale leaving = pass

  // ticket: base scaled by conviction, then squeezed by every hard cap
  const conviction = clamp(0.7 + Math.max(rise, 0) * 0.35 + (buyShare - 0.55) * 1.2, 0.7, 1.3);
  const drawdownScale = cashSol < capitalSol * 0.88 ? 0.6 : 1;
  let ticket = BASE_TICKET_SOL * conviction * drawdownScale;
  ticket = Math.min(ticket, MAX_TICKET_SOL, t.realSol * RESERVE_SHARE);
  ticket = Math.min(ticket, cashSol * 0.25);
  if (ticket < MIN_TICKET_SOL) return null;

  const score = (isDip ? 1 : 0) + rise * 2 + buyShare + Math.min(t.realSol, 60) / 120 + Math.min(flow.trades, 60) / 120;
  return { tape: t, score, ticketSol: ticket };
}

function decide(batch: any): any[] {
  const orders: any[] = [];
  const elapsed = windowStart > 0 ? nowSec - windowStart : 0;

  // --- exits first: freeing a slot matters more than opening one ---------
  for (const h of [...held.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1))) {
    const t = tapes.get(h.mint);
    if (!t || h.tokens <= 0) continue;
    if (h.sellPending && nowSec - h.sellPendingAt < 30) continue;
    h.sellPending = false; // a lost fill must not wedge the exit forever
    const entryPrice = h.costSol > 0 && h.tokens > 0 ? (h.costSol * LAMPORTS) / h.tokens : 0;
    const ratio = entryPrice > 0 && t.price > 0 ? t.price / entryPrice : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const heldFor = nowSec - h.entryAt;

    let sellFrac = 0;
    let slip = 1000;
    if (elapsed >= FLATTEN_AFTER_SEC || t.completed) { sellFrac = 1; slip = 2000; }
    else if (ratio - 1 <= STOP_LOSS) { sellFrac = 1; slip = 1500; }
    else if (h.peakRatio - 1 >= TRAIL_ARM && ratio < h.peakRatio * (1 - TRAIL_GIVEBACK)) sellFrac = 1;
    else if (heldFor >= HARD_HOLD_SEC) sellFrac = 1;
    else if (heldFor >= STALE_AFTER_SEC && ratio - 1 < 0.1) sellFrac = 1;
    else if (!h.laddered && ratio - 1 >= LADDER_AT) { sellFrac = LADDER_FRAC; h.laddered = true; }

    if (sellFrac > 0) {
      const amount = Math.floor(h.tokens * sellFrac);
      if (amount > 0) {
        orders.push({
          side: 'sell', client_id: `e${++orderSeq}`, mint: h.mint,
          token_amount: String(amount), max_slippage_bps: slip,
        });
        h.sellPending = true;
        h.sellPendingAt = nowSec;
      }
    }
    if (orders.length >= 16) return orders;
  }

  // --- entries ------------------------------------------------------------
  if (elapsed >= NO_BUY_AFTER_SEC) return orders;
  const openSlots = MAX_OPEN - held.size - pendingBuys.size;
  if (openSlots <= 0) return orders;
  let committed = 0;
  for (const h of held.values()) committed += h.costSol;
  for (const p of pendingBuys.values()) committed += p.sol;
  if (committed >= capitalSol * MAX_EXPOSURE_FRAC) return orders;

  const pressure = pacePressure();
  const cands: Candidate[] = [];
  for (const t of tapes.values()) {
    const c = judge(t, pressure);
    if (c) cands.push(c);
  }
  cands.sort((a, b) => b.score - a.score || (a.tape.mint < b.tape.mint ? -1 : 1));

  let slots = openSlots;
  for (const c of cands) {
    if (slots <= 0 || orders.length >= 16) break;
    if (committed + c.ticketSol > capitalSol * MAX_EXPOSURE_FRAC) continue;
    orders.push({
      side: 'buy', client_id: `e${++orderSeq}`, mint: c.tape.mint,
      quote_lamports: String(Math.floor(c.ticketSol * LAMPORTS)),
      max_slippage_bps: 600,
    });
    pendingBuys.set(c.tape.mint, { at: nowSec, sol: c.ticketSol });
    committed += c.ticketSol;
    slots -= 1;
  }
  return orders;
}

function syncAccount(batch: any): void {
  const acct = batch?.account;
  if (acct) {
    cashSol = num(acct.cash_lamports) / LAMPORTS;
    const seen = new Set<string>();
    if (Array.isArray(acct.positions)) {
      for (const p of acct.positions) {
        if (!p || typeof p.mint !== 'string') continue;
        const tokens = num(p.token_amount);
        if (tokens <= 0) continue;
        seen.add(p.mint);
        const prev = held.get(p.mint);
        held.set(p.mint, {
          mint: p.mint,
          tokens,
          costSol: num(p.cost_lamports) / LAMPORTS,
          entryAt: prev?.entryAt ?? nowSec,
          peakRatio: prev?.peakRatio ?? 1,
          laddered: prev?.laddered ?? false,
          sellPending: prev?.sellPending ?? false,
          sellPendingAt: prev?.sellPendingAt ?? 0,
        });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!seen.has(mint)) {
        held.delete(mint);
        const t = tapes.get(mint);
        if (t) { t.cooldownUntil = nowSec + REENTRY_COOLDOWN_SEC; }
      }
    }
  }
  if (Array.isArray(batch?.fills)) {
    for (const f of batch.fills) {
      if (!f || typeof f.mint !== 'string') continue;
      pendingBuys.delete(f.mint);
      const h = held.get(f.mint);
      if (h && f.side === 'sell') h.sellPending = false;
      if (f.side === 'sell' && f.status === 'filled' && num(f.quote_lamports) > 0) {
        // a sell fill on a mint we no longer hold closes the round trip
        if (!held.has(f.mint)) {
          trippedMints.add(f.mint);
          tripsCompleted += 1;
          const t = tapeFor(f.mint);
          t.tripsDone += 1;
        }
      }
    }
  }
  if (Array.isArray(batch?.marks)) {
    for (const m of batch.marks) {
      if (!m || typeof m.mint !== 'string') continue;
      const t = tapeFor(m.mint);
      const vq = num(m.virtual_quote_reserves);
      const vt = num(m.virtual_token_reserves);
      if (vq > 0 && vt > 0) {
        t.price = vq / vt;
        if (t.price > t.peakPrice) t.peakPrice = t.price;
      }
      const rq = num(m.real_quote_reserves);
      if (rq > 0) t.realSol = rq / LAMPORTS;
    }
  }
}

function prune(): void {
  if (tapes.size < 4000) return;
  for (const [mint, t] of tapes) {
    if (held.has(mint) || pendingBuys.has(mint)) continue;
    if (nowSec - t.lastTradeAt > 1800) tapes.delete(mint);
  }
}

function handle(msg: any): string | null {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type === 'hello') {
    const cap = num(msg.capital?.lamports);
    if (cap > 0) { capitalSol = cap / LAMPORTS; cashSol = capitalSol; }
    return null; // hello needs no reply
  }
  if (msg.type === 'done') return null;
  if (msg.type !== 'batch') return null;
  const seq = typeof msg.seq === 'number' ? msg.seq : 0;
  let orders: any[] = [];
  try {
    if (Array.isArray(msg.events)) for (const ev of msg.events) ingestEvent(ev);
    if (windowStart === 0 && nowSec > 0) windowStart = nowSec;
    // NOTE: no slot-derived clock. Dev data showed ~0.21 s of block time per
    // slot (skipped slots), so a 400 ms/slot estimate ran the bot clock
    // almost twice as fast as the market and aged every coin out of the
    // entry gate. Block time from events is the only clock; a quiet batch
    // simply re-decides at the last known time, which is safe.
    for (const [mint, p] of pendingBuys) {
      if (nowSec - p.at > 60) pendingBuys.delete(mint); // lost fill, free the slot
    }
    syncAccount(msg);
    orders = decide(msg);
    prune();
  } catch {
    orders = []; // a bad batch must never kill the run; sit it out
  }
  return JSON.stringify({ type: 'reply', seq, orders });
}

// ---- stdin line pump --------------------------------------------------------
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line !== '') {
      let reply: string | null = null;
      try { reply = handle(JSON.parse(line)); } catch { reply = null; }
      if (reply !== null) process.stdout.write(reply + '\n');
    }
    nl = buffer.indexOf('\n');
  }
});
