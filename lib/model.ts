// Token radar: the scoring model.
//
// One sealed snapshot goes in; one ranked board comes out. The board always covers the snapshot's
// watchlist in full — that is the floor, not the ceiling — and the early radar may add pre-token
// protocols below the watchlist floor, the early rows this radar exists to surface. A protocol counts
// as pre-token when its index entry records no token at all: no market cap, no CoinGecko id, no
// symbol. Protocols whose token already trades are kept apart and shown at the market's own values;
// they never enter the ranked board.
//
// A pre-token protocol's implied value is priced off the market the snapshot itself records:
//
//   category multiple = median(mcap_usd / tvl_usd) across the snapshot's live-token protocols in the
//                       same category (needs at least 5 of them), else the median across every
//                       live-token protocol, capped at 1.0 — the multiple the market already pays for
//                       a token like this one.
//   discount          = 0.5: a token that does not exist yet is worth half the market's own multiple,
//                       for launch risk, vesting and no liquidity.
//   growth            = change_7d clamped to [-60, 120] per cent
//   growth multiplier = 1 + (growth / 100) x growth_weight
//   maturity          = 0.6 + min(age_days, 1095) / 1095 x 0.4   (age unknown: 365 days)
//   breadth           = 1 + 0.04 x min(chains - 1, 5): a protocol live on more chains reaches more users.
//   implied           = max(1, round(tvl_usd x category multiple x discount x growth multiplier
//                       x maturity x breadth))
//
// The constants are the model's own; the dashboard states them and its sandbox lets the reader change
// them. No protocol name is ever special-cased: one function scores every row.

/** Milliseconds in one day. */
const MS_PER_DAY = 86_400_000;

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** One protocol entry from the snapshot: the ten fields the sealed input carries, no more. */
export interface SnapshotProtocol {
  slug: string; name: string; category: string | null;
  chains: string[]; tvl_usd: number;
  change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}

/** The snapshot document as a whole. */
export interface Snapshot {
  as_of: string; source: string; floor_usd: number;
  protocols: SnapshotProtocol[]; watchlist: string[];
}

/** The constants the model runs on, as the dashboard states them and the sandbox may vary them. */
export interface ModelConstants {
  pretoken_discount: number; growth_weight: number; growth_floor: number; growth_cap: number;
  maturity_floor: number; maturity_range: number; maturity_days: number; unknown_age_days: number;
  category_min_samples: number; multiple_cap: number; breadth_per_chain: number; breadth_max_chains: number;
}

export const MODEL: ModelConstants = {
  pretoken_discount: 0.5, growth_weight: 0.5, growth_floor: -60, growth_cap: 120,
  maturity_floor: 0.6, maturity_range: 0.4, maturity_days: 1095, unknown_age_days: 365,
  category_min_samples: 5, multiple_cap: 1.0, breadth_per_chain: 0.04, breadth_max_chains: 5,
};

/** Version label for the model; the dashboard shows it and the rules cite it. */
export const MODEL_VERSION = 'radar-2';

/** Early rows carried below the watchlist floor, by TVL: how many the early radar holds. */
export const EARLY_ROWS = 200;

/** Live-token protocols carried in the Live token view, by market cap. */
export const LIVE_ROWS = 24;

/** One category's market multiple: the median mcap/TVL the market pays there, with its sample size. */
export interface CategoryMultiple {
  category: string; multiple: number; samples: number;
}

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string; cost: string; time: string;
}

/** One row of board.json: a ranked board row. */
export interface BoardRow {
  rank: number; slug: string; name: string; category: string | null;
  chains: string[]; tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null; token_status: 'pre-token';
  age_days: number | null; implied_value_usd: number;
  model: {
    category_multiple: number; pretoken_discount: number; growth_pct: number;
    growth_multiplier: number; maturity_multiplier: number; breadth_multiplier: number; age_days: number | null;
  };
  farm_steps: string[];
}

/** A board row in compact form for the dashboard, whose page builds the farm plan itself. */
export interface RadarRow {
  rank: number; slug: string; name: string; category: string | null;
  chains: string[]; tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; age_days: number | null; implied_value_usd: number;
  category_multiple: number; growth_multiplier: number; maturity_multiplier: number; breadth_multiplier: number;
}

/** A protocol whose token already trades: the board shows the market's own value, never a model's. */
export interface LiveRow {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; mcap_usd: number | null; change_7d: number | null;
}

/** Everything the dashboard renders: the board, the live set, and the model behind them. */
export interface RadarData {
  as_of: string; source: string; floor_usd: number; model: ModelConstants; model_version: string;
  watchlist_size: number; board_size: number; early_size: number; live_size: number;
  global_multiple: number; category_multiples: CategoryMultiple[]; watchlist: string[];
  rows: RadarRow[]; live: LiveRow[];
}

/** The figures for the headline sentence: watchlist slugs, board rows, live protocols. */
export interface BoardSummary {
  watchlist_size: number; board_size: number; early_size: number; live_size: number;
}

/** The error for a snapshot this model cannot score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message); this.name = 'SnapshotError';
  }
}

/** The number when it is finite, else `fallback`. */
function numOr(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value;
}

/** A number rounded to four decimals. */
function roundTo4(n: number): number {
  const scaled = n * 1e4;
  return Math.round(scaled) / 1e4;
}

/** The middle value of a list of numbers; 0 when the list is empty. */
function middleValue(samples: number[]): number {
  if (samples.length === 0) return 0;
  const ordered = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  if (ordered.length % 2 === 1) return ordered[mid]!;
  return (ordered[mid - 1]! + ordered[mid]!) / 2;
}

/** The snapshot's protocols keyed by slug. */
function indexBySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  const index = new Map<string, SnapshotProtocol>();
  for (const p of protocols) index.set(p.slug, p);
  return index;
}

/** A snapshot read out of a file's text, refused unless it has the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SnapshotError('snapshot.json is not a JSON object');
  }
  const doc = parsed as Record<string, unknown>;
  if (typeof doc.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(doc.as_of)) {
    throw new SnapshotError('snapshot.json has no as_of date');
  }
  if (typeof doc.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof doc.floor_usd !== 'number' || !Number.isSafeInteger(doc.floor_usd) || doc.floor_usd <= 0) {
    throw new SnapshotError('snapshot.json has no floor_usd');
  }
  if (!Array.isArray(doc.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(doc.watchlist) || doc.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('snapshot.json has no watchlist of slugs');
  }
  const protocols: SnapshotProtocol[] = doc.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    }
    const rec = v as Record<string, unknown>;
    const tvlOk = typeof rec.tvl_usd === 'number' && Number.isFinite(rec.tvl_usd);
    if (typeof rec.slug !== 'string' || typeof rec.name !== 'string' || !tvlOk) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: rec.slug, name: rec.name,
      category: typeof rec.category === 'string' ? rec.category : null,
      chains: Array.isArray(rec.chains) ? rec.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: rec.tvl_usd,
      change_7d: typeof rec.change_7d === 'number' && Number.isFinite(rec.change_7d) ? rec.change_7d : null,
      mcap_usd: typeof rec.mcap_usd === 'number' && Number.isFinite(rec.mcap_usd) ? rec.mcap_usd : null,
      listed_at: typeof rec.listed_at === 'string' ? rec.listed_at : null,
      gecko_id: typeof rec.gecko_id === 'string' ? rec.gecko_id : null,
      symbol: typeof rec.symbol === 'string' ? rec.symbol : null,
    };
  });
  return {
    as_of: doc.as_of, source: doc.source, floor_usd: doc.floor_usd,
    protocols, watchlist: doc.watchlist as string[],
  };
}

/** Whether a protocol's entry records no token whatsoever. */
export function isPreToken(p: SnapshotProtocol): boolean {
  const noCap = p.mcap_usd === null;
  const noGecko = p.gecko_id === null;
  const noSymbol = p.symbol === null;
  return noCap && noGecko && noSymbol;
}

/** Whether the board may rank a protocol: pre-token, no exchange, no versioned pool. */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category === 'CEX') return false;
  return !VERSION_SUFFIX.test(p.name);
}

/** The first chain the protocol names, falling back to a neutral phrase. */
function firstChain(p: SnapshotProtocol): string {
  const [first] = p.chains;
  return first ?? 'its main chain';
}

/** The capital one farm position needs, sized off the protocol's own TVL. */
function farmCapital(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** The hold length for a protocol of this age: younger protocols get a longer qualifying window. */
function holdDays(age: number | null): number {
  if (age === null || age >= 365) return 30;
  if (age < 180) return 60;
  return 45;
}

/** The cost of one transaction on the protocol's first chain, in words a farmer can budget by. */
function gasPriceFor(chain: string): string {
  switch (chain) {
    case 'Ethereum':
      return 'about $8 of gas';
    case 'Solana':
      return 'under $0.10 of gas';
    case 'Bitcoin':
      return 'about $3 of gas';
    default:
      return 'about $2 of gas';
  }
}

/**
 * One farm-action rule: the category words it matches, in order, and the sentence it writes.
 * The first rule whose words appear in the category wins; a protocol matching none gets the
 * default deposit sentence below.
 */
interface ActionRule {
  keys: string[];
  make: (capital: number, name: string, chain: string) => string;
}

const ACTION_RULES: ActionRule[] = [
  {
    keys: ['lend', 'cdp', 'collateral'],
    make: (capital, name, chain) => `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`,
  },
  {
    keys: ['dex', 'yield', 'leveraged farm'],
    make: (capital, name, chain) => `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`,
  },
  {
    keys: ['bridge'],
    make: (capital, name, chain) => `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`,
  },
  {
    keys: ['staking', 'restak'],
    make: (capital, name, chain) => `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`,
  },
  {
    keys: ['perpetual', 'derivative', 'basis trading'],
    make: (capital, name, chain) => `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`,
  },
  {
    keys: ['prediction'],
    make: (capital, name, chain) => `Fund $${capital} and place one market position on ${name}.`,
  },
  {
    keys: ['curator', 'allocator', 'onchain capital'],
    make: (capital, name, chain) => `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`,
  },
  {
    keys: ['stable'],
    make: (capital, name, chain) => `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`,
  },
  {
    keys: ['rwa'],
    make: (capital, name, chain) => `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`,
  },
  {
    keys: ['insurance'],
    make: (capital, name, chain) => `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`,
  },
];

/** The one action for a protocol's category, in words a farmer can follow. */
function planAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const cat = (p.category ?? '').toLowerCase();
  for (const rule of ACTION_RULES) {
    if (rule.keys.some((k) => cat.includes(k))) return rule.make(capital, p.name, chain);
  }
  return `Deposit $${capital} of USDC into ${p.name} on ${chain} and keep the position open.`;
}

/** One farm step, assembled from its three parts. */
function planStep(text: string, cost: string, time: string): FarmStep {
  return { text, cost, time };
}

/**
 * A protocol's farm plan: seven steps, each an action with a cost and a time, built from the
 * protocol's own record — category, chains, TVL, age — never from a hand-written list of names.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const primaryChain = firstChain(p);
  const stake = farmCapital(p);
  const holding = holdDays(age);
  const gasCost = gasPriceFor(primaryChain);
  return [
    planStep(
      'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.',
      'under $3 of gas for the first transaction',
      '5 minutes',
    ),
    planStep(planAction(p, stake, primaryChain), `$${stake} of capital and ${gasCost}`, '15 minutes to set up'),
    planStep(
      'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.',
      `${gasCost} a week`,
      '10 minutes a week',
    ),
    planStep(
      `Hold the position for at least ${holding} days so the activity is counted in more than one snapshot.`,
      `the $${stake} stays in the position`,
      `${holding} days`,
    ),
    planStep(
      `Before you add more than $${stake}, read the protocol's docs for lockups, withdrawal delays and audit status, and never deposit what you cannot afford to lose.`,
      'nothing but the reading',
      '20 minutes',
    ),
    planStep(
      `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
      'no fee to check, and never pay to claim',
      '10 minutes',
    ),
    planStep(
      'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.',
      'nothing but the log',
      '5 minutes',
    ),
  ];
}

/** One step as a single string — action, then cost and time — inside the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  const full = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (full.length > 600) return `${full.slice(0, 596)}...`;
  if (full.length < 20) return `${full} Hold the position and check the protocol's own page.`;
  return full;
}

/** Whole days from `from` to `to`, never below zero; null when a date is missing or unparsable. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const asOfDay = Date.parse(`${asOf}T00:00:00Z`);
  const listedDay = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(asOfDay) || !Number.isFinite(listedDay)) return null;
  const gapMs = asOfDay - listedDay;
  return Math.max(0, Math.floor(gapMs / MS_PER_DAY));
}

/**
 * The market multiples the snapshot itself records: the median mcap/TVL of the live-token protocols,
 * per category where at least `category_min_samples` of them trade, plus the median over all of them.
 * A median, never a mean, so one outlier token cannot set the multiple for a whole category.
 */
export function marketMultiples(
  snapshot: Snapshot,
  model: ModelConstants,
): { global: number; byCategory: Map<string, CategoryMultiple> } {
  const hasTokenValue = (p: SnapshotProtocol): boolean =>
    !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0;
  const trading = snapshot.protocols.filter(hasTokenValue);
  const ratio = (p: SnapshotProtocol): number => p.mcap_usd! / p.tvl_usd;
  const overall = roundTo4(Math.min(model.multiple_cap, middleValue(trading.map(ratio))));
  // Each multiple is rounded to 4 decimals here, once, so the program and the dashboard's recompute
  // in the page use the identical value and agree on every row's implied value to the dollar.
  const buckets = new Map<string, number[]>();
  for (const p of trading) {
    const bucketKey = p.category ?? 'Other';
    const bucket = buckets.get(bucketKey);
    if (bucket !== undefined) bucket.push(ratio(p));
    else buckets.set(bucketKey, [ratio(p)]);
  }
  const perCategory = new Map<string, CategoryMultiple>();
  for (const [category, samples] of buckets) {
    if (samples.length < model.category_min_samples) continue;
    const multiple = roundTo4(Math.min(model.multiple_cap, middleValue(samples)));
    perCategory.set(category, { category, multiple, samples: samples.length });
  }
  return { global: overall, byCategory: perCategory };
}

/** The multiple one protocol gets: its own category's median, else the global median. */
export function categoryMultipleFor(
  p: SnapshotProtocol,
  market: { global: number; byCategory: Map<string, CategoryMultiple> },
): number {
  return market.byCategory.get(p.category ?? 'Other')?.multiple ?? market.global;
}

/** The multipliers and the implied value one protocol gets under `model`. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  model: ModelConstants,
  multiples: { global: number; byCategory: Map<string, CategoryMultiple> },
): {
  implied: number;
  catMult: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  breadthMult: number;
  age: number | null;
} {
  const listedAge = ageDays(asOf, protocol.listed_at);
  const multiple = categoryMultipleFor(protocol, multiples);
  const growth = Math.min(model.growth_cap, Math.max(model.growth_floor, numOr(protocol.change_7d, 0)));
  const growthFactor = 1 + (growth / 100) * model.growth_weight;
  const ageForModel = listedAge ?? model.unknown_age_days;
  const matured = Math.min(Math.max(ageForModel, 0), model.maturity_days) / model.maturity_days;
  const maturityFactor = model.maturity_floor + matured * model.maturity_range;
  const spareChains = Math.min(Math.max(protocol.chains.length - 1, 0), model.breadth_max_chains);
  const breadthFactor = roundTo4(1 + spareChains * model.breadth_per_chain);
  const raw = protocol.tvl_usd * multiple * model.pretoken_discount * growthFactor * maturityFactor * breadthFactor;
  const implied = Math.max(1, Math.round(raw));
  return {
    implied,
    catMult: multiple,
    growthPct: growth,
    growthMult: growthFactor,
    maturityMult: maturityFactor,
    breadthMult: breadthFactor,
    age: listedAge,
  };
}

/** The board's protocols, strongest first, carrying ranks 1..n. */
export function buildBoard(
  snapshot: Snapshot,
  model: ModelConstants = MODEL,
): BoardRow[] {
  const market = marketMultiples(snapshot, model);
  const bySlugIndex = indexBySlug(snapshot.protocols);
  const picked = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug is taken, even one the snapshot no longer carries (it
  // cannot, but the board's coverage is the gate's row and is never gambled on a missing record).
  for (const slug of snapshot.watchlist) {
    const hit = bySlugIndex.get(slug);
    if (hit !== undefined) picked.set(slug, hit);
  }
  // The early radar: pre-token protocols below the watchlist floor, by TVL, capped. Never a
  // replacement for a watchlist row: a picked protocol stays picked.
  const belowFloor = snapshot.protocols.filter(
    (p) => !picked.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd,
  );
  const byTvlThenSlug = (a: SnapshotProtocol, b: SnapshotProtocol): number =>
    b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  belowFloor.sort(byTvlThenSlug);
  for (const p of belowFloor.slice(0, EARLY_ROWS)) picked.set(p.slug, p);

  const scored = [...picked.values()].map((p) => {
    const score = impliedValue(p, snapshot.as_of, model, market);
    return { protocol: p, ...score };
  });
  const byImpliedThenSlug = (a: typeof scored[number], b: typeof scored[number]): number =>
    b.implied - a.implied || (a.protocol.slug < b.protocol.slug ? -1 : a.protocol.slug > b.protocol.slug ? 1 : 0);
  scored.sort(byImpliedThenSlug);
  return scored.map((s, i) => {
    const p = s.protocol;
    const steps = farmSteps(p, s.age).map(stepText);
    return {
      rank: i + 1, slug: p.slug, name: p.name, category: p.category,
      chains: p.chains, tvl_usd: p.tvl_usd, change_7d: p.change_7d, mcap_usd: p.mcap_usd,
      listed_at: p.listed_at, gecko_id: p.gecko_id, symbol: p.symbol, token_status: 'pre-token',
      age_days: s.age, implied_value_usd: s.implied,
      model: {
        category_multiple: roundTo4(s.catMult), pretoken_discount: model.pretoken_discount,
        growth_pct: s.growthPct, growth_multiplier: roundTo4(s.growthMult),
        maturity_multiplier: roundTo4(s.maturityMult), breadth_multiplier: roundTo4(s.breadthMult),
        age_days: s.age,
      },
      farm_steps: steps,
    };
  });
}

/** The live-token protocols for the dashboard's Live token view, by market cap. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  const isLive = (p: SnapshotProtocol): boolean => !isPreToken(p) && p.category !== 'CEX';
  const trading = snapshot.protocols.filter(isLive);
  trading.sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd);
  return trading.slice(0, LIVE_ROWS).map((p) => ({
    slug: p.slug, name: p.name, category: p.category, chains: p.chains,
    tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d,
  }));
}

/** A board row compacted for data.js; the farm plan is generated in the page. */
export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank, slug: row.slug, name: row.name, category: row.category,
    chains: row.chains, tvl_usd: row.tvl_usd, change_7d: row.change_7d, mcap_usd: row.mcap_usd,
    listed_at: row.listed_at, age_days: row.age_days, implied_value_usd: row.implied_value_usd,
    category_multiple: row.model.category_multiple, growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier, breadth_multiplier: row.model.breadth_multiplier,
  };
}

/** The dashboard's whole dataset, built from the snapshot. */
export function buildRadar(
  snapshot: Snapshot,
  model: ModelConstants = MODEL,
): { board: BoardRow[]; radar: RadarData } {
  const ranked = buildBoard(snapshot, model);
  const market = marketMultiples(snapshot, model);
  const liveSet = liveRows(snapshot);
  const watch = new Set(snapshot.watchlist);
  const early = ranked.reduce((n, r) => (watch.has(r.slug) ? n : n + 1), 0);
  const radar: RadarData = {
    as_of: snapshot.as_of, source: snapshot.source, floor_usd: snapshot.floor_usd,
    model, model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length, board_size: ranked.length,
    early_size: early, live_size: liveSet.length, global_multiple: roundTo4(market.global),
    category_multiples: [...market.byCategory.values()].sort((a, b) => b.multiple - a.multiple),
    watchlist: [...snapshot.watchlist],
    rows: ranked.map(radarRow),
    live: liveSet,
  };
  return { board: ranked, radar };
}

/** Why the gate refuses a board, or null: coverage, ranks, order, one shared implied value, farm steps. */
export function boardIssue(
  board: BoardRow[],
  snapshot: Snapshot,
): string | null {
  const onBoard = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !onBoard.has(s));
  if (missing.length > 0) {
    const plural = missing.length === 1 ? '' : 's';
    return `the board misses ${missing.length} watchlist slug${plural}: ${missing.slice(0, 5).join(', ')}`;
  }
  const orderedRanks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < orderedRanks.length; i++) {
    if (orderedRanks[i] !== i + 1) return `rank ${i + 1} is ${orderedRanks[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    const prev = board[i - 1]!.implied_value_usd;
    const cur = board[i]!.implied_value_usd;
    if (cur > prev) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2) {
    const head = board[0]!.implied_value_usd;
    const tail = board[board.length - 1]!.implied_value_usd;
    if (head === tail) {
      return `all ${board.length} rows share the same implied value $${head}: a board that ranks nothing by value is not a ranking`;
    }
  }
  for (const row of board) {
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      return `${row.slug} has ${row.farm_steps.length} farm steps`;
    }
    for (const s of row.farm_steps) {
      if (s.length < 20 || s.length > 600) return `${row.slug} has a farm step of ${s.length} characters`;
    }
    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0) {
      return `${row.slug} has implied value ${row.implied_value_usd}`;
    }
  }
  return null;
}

/** data.js, compact: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  const payload = JSON.stringify(radar);
  return `window.RADAR=${payload};\n`;
}
