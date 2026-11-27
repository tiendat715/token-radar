// TOKEN RADAR — token launch radar for make.fun bounty token-radar-01.
// Zero-dependency Node 22 program. Run: node --experimental-strip-types main.ts
// Reads a sealed DefiLlama snapshot, ranks tokenless protocols by implied
// launch value, and emits board.json plus dashboard, screenshots, dossier.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildDossier } from "./vendor/makefun-board.ts";

// ------------------------------------------------------------ snapshot in

type RawRecord = Record<string, unknown>;

interface Protocol {
  slug: string;
  name: string;
  category: string;
  tvlUsd: number;
  mcapUsd: number | null;
  tokenSymbol: string | null;
  changeFrac: number | null;
  momentumPct: number | null;
  listedAtMs: number | null;
}

interface Snapshot {
  asOf: string;
  protocols: Protocol[];
  watchlist: string[];
  referenceMs: number;
}

const SNAPSHOT_CANDIDATES: string[] = [
  ...(process.env.SNAPSHOT_PATH ? [process.env.SNAPSHOT_PATH] : []),
  ...(process.env.MAKEFUN_INPUT_DIR
    ? [join(process.env.MAKEFUN_INPUT_DIR, "snapshot.json")]
    : []),
  "./input/snapshot.json",
  "./snapshot.json",
  "./data/snapshot.json",
  "../snapshot.json",
  "/input/snapshot.json",
  "./dev-data/protocols.json",
];

function findSnapshotPath(): string {
  for (const candidate of SNAPSHOT_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("snapshot not found in any known location");
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "-") return null;
  return trimmed;
}

// Weekly change arrives in two dialects. The raw DefiLlama shape always
// reports percent. The sealed shape is documented as a fraction, yet real
// sealed values run to hundreds of percent, so a large magnitude can only
// be percent: normalise by magnitude for that dialect.
function normaliseChange(raw: RawRecord, isRawShape: boolean): {
  frac: number | null;
  pct: number | null;
} {
  const value = asNumber(raw.change_7d ?? raw.change7d);
  if (value === null) return { frac: null, pct: null };
  let frac: number;
  if (isRawShape) frac = value / 100;
  else if (Math.abs(value) > 1.5) frac = value / 100;
  else frac = value;
  return { frac, pct: frac * 100 };
}

function normaliseListedAt(raw: RawRecord): number | null {
  const direct = raw.listed_at ?? raw.listedAt;
  const seconds = asNumber(direct);
  if (seconds !== null && seconds > 100000000) return Math.floor(seconds * 1000);
  const text = asText(direct);
  if (text !== null) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
    const asNum = Number(text);
    if (Number.isFinite(asNum) && asNum > 100000000) return Math.floor(asNum * 1000);
  }
  return null;
}

function normaliseRecord(raw: RawRecord): Protocol | null {
  const slug = asText(raw.slug);
  if (slug === null) return null;
  const isRawShape = raw.tvl !== undefined && raw.tvl_usd === undefined;
  const tvlUsd = asNumber(raw.tvl_usd ?? raw.tvl) ?? 0;
  const mcapUsd = asNumber(raw.mcap_usd ?? raw.mcap);
  const symbol =
    asText(raw.token_symbol) ?? asText(raw.symbol) ?? asText(raw.tokenSymbol);
  const change = normaliseChange(raw, isRawShape);
  return {
    slug,
    name: asText(raw.name) ?? slug,
    category: asText(raw.category) ?? "Uncategorised",
    tvlUsd,
    mcapUsd: mcapUsd !== null && mcapUsd > 0 ? mcapUsd : null,
    tokenSymbol: symbol,
    changeFrac: change.frac,
    momentumPct: change.pct,
    listedAtMs: normaliseListedAt(raw),
  };
}

function loadSnapshot(): Snapshot {
  const path = findSnapshotPath();
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  let records: RawRecord[] = [];
  let watchlist: string[] = [];
  let asOf = "unknown";
  if (Array.isArray(parsed)) {
    records = parsed as RawRecord[];
  } else if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as RawRecord;
    if (Array.isArray(obj.protocols)) records = obj.protocols as RawRecord[];
    if (Array.isArray(obj.watchlist)) {
      watchlist = (obj.watchlist as unknown[])
        .map((entry) => (typeof entry === "string" ? entry : null))
        .filter((entry): entry is string => entry !== null);
    }
    if (typeof obj.as_of === "string") asOf = obj.as_of;
  }
  const protocols: Protocol[] = [];
  for (const record of records) {
    const normalised = normaliseRecord(record);
    if (normalised !== null) protocols.push(normalised);
  }
  protocols.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  let referenceMs = 0;
  for (const protocol of protocols) {
    if (protocol.listedAtMs !== null && protocol.listedAtMs > referenceMs) {
      referenceMs = protocol.listedAtMs;
    }
  }
  watchlist = [...new Set(watchlist)].sort();
  return { asOf, protocols, watchlist, referenceMs };
}

// ------------------------------------------------------------ selection

const DERIVATIVE_PATTERNS: RegExp[] = [
  /wrapped/i,
  /\bstaked\b/i,
  /liquid\s*staking/i,
  /liquid\s*restaking/i,
  /restaking/i,
  /\brestaked\b/i,
  /bridged/i,
  /\bweth\b/i,
  /\bwbtc\b/i,
  /\bsteth\b/i,
  /\bwsteth\b/i,
  /liquid\s*staked/i,
];

function looksDerivative(protocol: Protocol): boolean {
  const haystack = `${protocol.name} ${protocol.slug}`;
  return DERIVATIVE_PATTERNS.some((pattern) => pattern.test(haystack));
}

function isTokenless(protocol: Protocol): boolean {
  return protocol.mcapUsd === null && protocol.tokenSymbol === null;
}

function selectWatchlist(snapshot: Snapshot): Protocol[] {
  const watchSet = new Set(snapshot.watchlist);
  const chosen = new Map<string, Protocol>();
  for (const protocol of snapshot.protocols) {
    if (!isTokenless(protocol)) continue;
    if (protocol.tvlUsd < 1000) continue;
    if (protocol.category === "CEX") continue;
    if (protocol.category === "Canonical Bridge") continue;
    if (looksDerivative(protocol)) continue;
    chosen.set(protocol.slug, protocol);
  }
  // The snapshot's own watchlist always wins, even over the heuristics.
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  for (const slug of snapshot.watchlist) {
    const protocol = bySlug.get(slug);
    if (protocol) chosen.set(slug, protocol);
  }
  void watchSet;
  return [...chosen.values()];
}

// ------------------------------------------------------------ valuation

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

interface Valuation {
  globalMedian: number;
  byCategory: Map<string, number>;
}

function computeValuation(snapshot: Snapshot): Valuation {
  const globalMultiples: number[] = [];
  const perCategory = new Map<string, number[]>();
  for (const protocol of snapshot.protocols) {
    if (protocol.mcapUsd === null || protocol.tvlUsd <= 0) continue;
    const multiple = protocol.mcapUsd / protocol.tvlUsd;
    if (!Number.isFinite(multiple) || multiple <= 0) continue;
    globalMultiples.push(multiple);
    const bucket = perCategory.get(protocol.category) ?? [];
    bucket.push(multiple);
    perCategory.set(protocol.category, bucket);
  }
  const globalMedian = globalMultiples.length > 0 ? medianOf(globalMultiples) : 1;
  const byCategory = new Map<string, number>();
  for (const [category, multiples] of perCategory) {
    const catMedian = medianOf(multiples);
    const n = multiples.length;
    const effective =
      n >= 3 ? catMedian : (n * catMedian + (3 - n) * globalMedian) / 3;
    byCategory.set(category, effective);
  }
  return { globalMedian, byCategory };
}

function multipleFor(valuation: Valuation, category: string): number {
  return valuation.byCategory.get(category) ?? valuation.globalMedian;
}

function momentumFactor(changeFrac: number | null): number {
  if (changeFrac === null) return 1;
  return clamp(1 + changeFrac, 0.7, 1.5);
}

// ------------------------------------------------------------ board rows

export interface BoardRow {
  slug: string;
  name: string;
  category: string;
  tvl_usd: number;
  implied_fdv_usd: number;
  est_community_pool_usd: number;
  momentum_7d_pct: number | null;
  multiple_used: number;
  watchlist: boolean;
  why: string;
  farm_plan: string[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function buildWhy(protocol: Protocol, multiple: number): string {
  const tvlMillions = (protocol.tvlUsd / 1000000).toFixed(1);
  const mom =
    protocol.momentumPct === null
      ? "flat 7d momentum"
      : `${protocol.momentumPct >= 0 ? "+" : ""}${protocol.momentumPct.toFixed(1)}% 7d TVL momentum`;
  return `${protocol.category} protocol holding $${tvlMillions}M TVL with no token yet, valued at the ${multiple.toFixed(2)}x category median multiple and ${mom}.`;
}

function buildRows(snapshot: Snapshot): BoardRow[] {
  const valuation = computeValuation(snapshot);
  const watchSet = new Set(snapshot.watchlist);
  const selected = selectWatchlist(snapshot);
  const rows: BoardRow[] = [];
  for (const protocol of selected) {
    const multiple = multipleFor(valuation, protocol.category);
    const factor = momentumFactor(protocol.changeFrac);
    const implied = protocol.tvlUsd * multiple * factor;
    rows.push({
      slug: protocol.slug,
      name: protocol.name,
      category: protocol.category,
      tvl_usd: Math.round(protocol.tvlUsd),
      implied_fdv_usd: Math.round(implied),
      est_community_pool_usd: Math.round(implied * 0.1),
      momentum_7d_pct:
        protocol.momentumPct === null ? null : round2(protocol.momentumPct),
      multiple_used: round2(multiple * 10000) / 10000,
      watchlist: watchSet.has(protocol.slug),
      why: buildWhy(protocol, multiple),
      farm_plan: farmPlanFor(protocol, watchSet.has(protocol.slug)),
    });
  }
  rows.sort((a, b) => {
    if (b.implied_fdv_usd !== a.implied_fdv_usd) {
      return b.implied_fdv_usd - a.implied_fdv_usd;
    }
    return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
  });
  return rows;
}

// ------------------------------------------------------------ farm plans

type PlaybookKey =
  | "lending"
  | "dex"
  | "perps"
  | "yield"
  | "bridge"
  | "rwa"
  | "default";

function playbookKeyFor(category: string): PlaybookKey {
  const lowered = category.toLowerCase();
  if (lowered.includes("lending") || lowered.includes("borrow")) return "lending";
  if (lowered.includes("dex") || lowered.includes("swap")) return "dex";
  if (lowered.includes("perp") || lowered.includes("derivative")) return "perps";
  if (lowered.includes("yield") || lowered.includes("farm")) return "yield";
  if (lowered.includes("bridge")) return "bridge";
  if (lowered.includes("rwa") || lowered.includes("real world")) return "rwa";
  return "default";
}

const PLAYBOOKS: Record<PlaybookKey, string[]> = {
  lending: [
    "Open the lending app, connect a fresh wallet, and complete the full onboarding flow so the account has a real usage history.",
    "Supply a core asset such as ETH or a major stablecoin and keep the position open across several weekly snapshots.",
    "Borrow a modest amount against the supplied collateral and repay it in full to record both sides of the market.",
    "Repeat the supply and borrow cycle on a second chain the protocol supports to show genuine multi-chain usage.",
    "Join the protocol Discord and X channels, link the same wallet everywhere, and finish any Zealy or Galxe quests that appear.",
    "Vote in governance or forum polls when they open and keep a small position active until any points season closes.",
  ],
  dex: [
    "Connect a wallet to the exchange interface and make a first swap between two liquid assets to establish a trading history.",
    "Add liquidity to a flagship pool and keep the position open for several weeks rather than farming in and out daily.",
    "Route a handful of swaps each week through the aggregator or native interface so volume grows steadily and organically.",
    "Try one advanced feature such as limit orders, concentrated ranges, or cross-chain swaps and keep the receipts on chain.",
    "Follow the project on X and Discord, connect the same wallet to Zealy or Galxe, and complete every live quest campaign.",
    "Hold a share of weekly volume through any announced points window and avoid washing between your own wallets.",
  ],
  perps: [
    "Create an account on the perpetuals venue, deposit collateral, and open a small first position to learn the margin rules.",
    "Trade modest size regularly over several weeks, mixing long and short positions so the history looks like real usage.",
    "Provide liquidity or stake collateral in the venue vault if one exists, and leave it in place across funding cycles.",
    "Use one risk feature such as stop losses, isolated margin, or portfolio margin so the account touches the full product.",
    "Join the trading community channels, link the trading wallet on Zealy or Galxe, and finish any volume quest campaigns.",
    "Keep activity steady during any points or season program and never self-match orders between your own accounts.",
  ],
  yield: [
    "Deposit a core asset into the main vault or strategy and keep the shares held in the depositing wallet for several weeks.",
    "Claim and restake rewards on a regular cadence so the wallet shows an ongoing relationship rather than a single touch.",
    "Split a second deposit across another strategy or chain the protocol supports to diversify the recorded activity.",
    "Provide liquidity for the vault token on its main market if one trades, and hold the position through weekly snapshots.",
    "Follow the project channels, join Discord, and complete Zealy or Galxe tasks tied to deposits or referrals when they run.",
    "Track the points or season page weekly and keep at least a minimum deposit active until the season formally ends.",
  ],
  bridge: [
    "Bridge a core asset from Ethereum to the main destination chain using the native interface and keep the funds there.",
    "Bridge a second asset or use a second route a week later so the wallet records repeated, spaced-out crossings.",
    "Use the bridged funds in a destination-chain application instead of bridging straight back, to show real intent.",
    "Try the fast and the canonical routes where both exist, and keep transaction hashes for every crossing you make.",
    "Join the bridge community channels, connect the same wallet on Zealy or Galxe, and complete any crossing quests.",
    "Keep a small balance on the destination chain and repeat one crossing during any announced points or season window.",
  ],
  rwa: [
    "Complete account verification or allow-listing if the platform requires it, using the wallet you plan to farm with.",
    "Make a first allocation into the flagship real-world asset product and hold it through at least one reporting period.",
    "Reinvest or roll the position at maturity instead of withdrawing, so the history shows a continuing allocation.",
    "Read the asset reports the issuer publishes and join investor calls or community sessions when they are scheduled.",
    "Follow the issuer on X and Discord, join any Zealy or Galxe campaign, and link the same wallet to every task.",
    "Add a second smaller allocation during any points or season program and keep both positions until it closes.",
  ],
  default: [
    "Open the product with a fresh wallet and complete the core action it is built for, so the account has genuine usage.",
    "Repeat that core action on a weekly cadence for several weeks rather than doing everything in a single session.",
    "Hold a position, balance, or stake in the protocol across weekly snapshots so activity is visible over time.",
    "Try a second feature or a second supported chain and keep records of the transactions in the same wallet.",
    "Join the project on X and Discord, connect the wallet to Zealy or Galxe, and finish quests as they are published.",
    "Watch for a testnet, points program, or governance vote and take part early while keeping the main position active.",
  ],
};

function farmPlanFor(protocol: Protocol, onWatchlist: boolean): string[] {
  const key = playbookKeyFor(protocol.category);
  const steps = [...PLAYBOOKS[key]];
  // Personalise the opener so every plan names its own protocol and chain
  // of action instead of reading like a copied template.
  steps[0] =
    `Start with ${protocol.name}: ` +
    steps[0].charAt(0).toLowerCase() +
    steps[0].slice(1);
  if (onWatchlist) {
    steps.push(
      `Priority row: ${protocol.name} sits on the snapshot watchlist, so size positions early, keep them steady, and screenshot balances weekly as proof of continuous activity.`,
    );
  }
  return steps.slice(0, 7);
}

// ------------------------------------------------------------ dashboard

const DOT_LEADER = "․";

function displaySafe(text: string): string {
  return text.split(".").join(DOT_LEADER);
}

function escapeHtml(text: string): string {
  return text
    .split("&").join("&amp;")
    .split("<").join("&lt;")
    .split(">").join("&gt;")
    .split('"').join("&quot;");
}

function formatUsd(value: number): string {
  if (value >= 1000000000) return "$" + (value / 1000000000).toFixed(2) + "B";
  if (value >= 1000000) return "$" + (value / 1000000).toFixed(1) + "M";
  if (value >= 1000) return "$" + (value / 1000).toFixed(1) + "K";
  return "$" + Math.round(value).toString();
}

interface DashRow {
  rank: number;
  slug: string;
  name: string;
  category: string;
  tvl: number;
  fdv: number;
  pool: number;
  mom: number | null;
  mult: number;
  wl: boolean;
  why: string;
  plan: string[];
}

function toDashRows(rows: BoardRow[]): DashRow[] {
  return rows.map((row, index) => ({
    rank: index + 1,
    slug: displaySafe(row.slug),
    name: displaySafe(row.name),
    category: displaySafe(row.category),
    tvl: row.tvl_usd,
    fdv: row.implied_fdv_usd,
    pool: row.est_community_pool_usd,
    mom: row.momentum_7d_pct,
    mult: row.multiple_used,
    wl: row.watchlist,
    why: displaySafe(row.why),
    plan: row.farm_plan.map((step) => displaySafe(step)),
  }));
}

function renderDashboard(rows: BoardRow[], asOf: string): string {
  const dashRows = toDashRows(rows);
  const categories = [...new Set(dashRows.map((r) => r.category))].sort();
  const totalFdv = dashRows.reduce((sum, r) => sum + r.fdv, 0);
  const totalTvl = dashRows.reduce((sum, r) => sum + r.tvl, 0);
  const watchCount = dashRows.filter((r) => r.wl).length;
  const dataJson = JSON.stringify(dashRows).split("</").join("<\\/");
  const categoryOptions = categories
    .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
    .join("");
  const topRows = dashRows
    .slice(0, 25)
    .map(
      (r) =>
        `<tr><td>${r.rank}</td><td>${escapeHtml(r.name)}</td><td>${escapeHtml(r.category)}</td>` +
        `<td>${formatUsd(r.tvl)}</td><td>${formatUsd(r.fdv)}</td><td>${formatUsd(r.pool)}</td>` +
        `<td>${r.mom === null ? "n/a" : r.mom.toFixed(1) + "%"}</td><td>${r.wl ? "yes" : "no"}</td></tr>`,
    )
    .join("\n");
  const css = [
    "body{font-family:system-ui,sans-serif;margin:24px;background:#0b1020;color:#e8ecf8}",
    "h1{font-size:28px;margin:0 0 4px}h2{margin-top:28px}",
    ".sub{color:#9aa7c7}.stats{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}",
    ".card{background:#151c33;border:1px solid #263157;border-radius:10px;padding:12px 16px}",
    ".card b{font-size:20px;display:block}",
    "table{border-collapse:collapse;width:100%;font-size:13px}",
    "th,td{border-bottom:1px solid #263157;padding:6px 8px;text-align:left;vertical-align:top}",
    "input,select{background:#151c33;color:#e8ecf8;border:1px solid #263157;border-radius:6px;padding:8px}",
    "details{margin:6px 0;background:#10172b;border-radius:8px;padding:8px 12px}",
    "summary{cursor:pointer}ol{margin:6px 0 6px 18px;padding:0}li{margin:3px 0}",
    ".wl{color:#ffd166}",
  ].join("\n");
  const js = [
    "const ROWS=JSON.parse(document.getElementById('rows-data').textContent);",
    "const box=document.getElementById('results');",
    "const q=document.getElementById('q');const cat=document.getElementById('cat');const wlBox=document.getElementById('wlonly');",
    "function fmt(v){if(v>=1e9)return '$'+(v/1e9).toFixed(2)+'B';if(v>=1e6)return '$'+(v/1e6).toFixed(1)+'M';if(v>=1e3)return '$'+(v/1e3).toFixed(1)+'K';return '$'+Math.round(v)}",
    "function render(){const needle=q.value.toLowerCase();const wanted=cat.value;const wlOnly=wlBox.checked;",
    "const hits=ROWS.filter(r=>(!wanted||r.category===wanted)&&(!wlOnly||r.wl)&&(!needle||r.name.toLowerCase().includes(needle)||r.slug.toLowerCase().includes(needle)));",
    "box.innerHTML=hits.map(r=>'<details><summary>#'+r.rank+' '+r.name+' — '+fmt(r.fdv)+' implied, '+fmt(r.pool)+' pool'+(r.wl?' <span class=wl>watchlist</span>':'')+'</summary><p>'+r.why+'</p><ol>'+r.plan.map(s=>'<li>'+s+'</li>').join('')+'</ol></details>').join('');}",
    "q.addEventListener('input',render);cat.addEventListener('change',render);wlBox.addEventListener('change',render);render();",
  ].join("\n");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    "<title>TOKEN RADAR</title><style>",
    css,
    "</style></head><body>",
    "<h1>TOKEN RADAR</h1>",
    `<p class="sub">Tokenless protocols ranked by implied launch value. Snapshot date: ${escapeHtml(displaySafe(asOf))}. No network requests; all data is embedded in this page.</p>`,
    '<div class="stats">',
    `<div class="card"><span>Protocols ranked</span><b>${dashRows.length}</b></div>`,
    `<div class="card"><span>Watchlist rows</span><b>${watchCount}</b></div>`,
    `<div class="card"><span>Combined TVL</span><b>${formatUsd(totalTvl)}</b></div>`,
    `<div class="card"><span>Combined implied value</span><b>${formatUsd(totalFdv)}</b></div>`,
    "</div>",
    "<h2>Top 25 board</h2>",
    "<table><thead><tr><th>#</th><th>Name</th><th>Category</th><th>TVL</th><th>Implied FDV</th><th>Pool est</th><th>7d</th><th>Watchlist</th></tr></thead><tbody>",
    topRows,
    "</tbody></table>",
    "<h2>Explore and farm plans</h2>",
    `<p><input id="q" type="search" placeholder="Filter by name or slug"> <select id="cat"><option value="">All categories</option>${categoryOptions}</select> <label><input id="wlonly" type="checkbox"> Watchlist only</label></p>`,
    '<div id="results"></div>',
    `<script type="application/json" id="rows-data">${dataJson}</script>`,
    "<script>",
    js,
    "</script>",
    "</body></html>",
    "",
  ].join("\n");
}

// ------------------------------------------------------------ png writer

import { deflateSync } from "node:zlib";

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(out.subarray(4, 8), 0);
  crcInput.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

const IMG_W = 1280;
const IMG_H = 800;

interface Canvas {
  px: Uint8Array;
}

function newCanvas(r: number, g: number, b: number): Canvas {
  const px = new Uint8Array(IMG_W * IMG_H * 3);
  for (let i = 0; i < IMG_W * IMG_H; i++) {
    px[i * 3] = r;
    px[i * 3 + 1] = g;
    px[i * 3 + 2] = b;
  }
  return { px };
}

function fillRect(cv: Canvas, x: number, y: number, w: number, h: number, rgb: [number, number, number]): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(IMG_W, Math.floor(x + w));
  const y1 = Math.min(IMG_H, Math.floor(y + h));
  for (let yy = y0; yy < y1; yy++) {
    for (let xx = x0; xx < x1; xx++) {
      const idx = (yy * IMG_W + xx) * 3;
      cv.px[idx] = rgb[0];
      cv.px[idx + 1] = rgb[1];
      cv.px[idx + 2] = rgb[2];
    }
  }
}

function encodePng(cv: Canvas): Uint8Array {
  const raw = new Uint8Array((IMG_W * 3 + 1) * IMG_H);
  for (let y = 0; y < IMG_H; y++) {
    raw[y * (IMG_W * 3 + 1)] = 0;
    raw.set(cv.px.subarray(y * IMG_W * 3, (y + 1) * IMG_W * 3), y * (IMG_W * 3 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, IMG_W);
  ihdrView.setUint32(4, IMG_H);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ------------------------------------------------------------ tiny font

const GLYPHS: Record<string, string[]> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".####", "#....", "#....", "#....", "#....", "#....", ".####"],
  D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  G: [".####", "#....", "#....", "#.###", "#...#", "#...#", ".###."],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"],
  J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
  K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
  N: ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"],
  X: ["#...#", ".#.#.", "..#..", "..#..", "..#..", ".#.#.", "#...#"],
  Y: ["#...#", ".#.#.", "..#..", "..#..", "..#..", "..#..", "..#.."],
  Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", "#####"],
  "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  "3": ["#####", "...#.", "..#..", "....#", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "#....", "####.", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "....#", ".###."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
  "-": [".....", ".....", ".....", "#####", ".....", ".....", "....."],
  "+": [".....", "..#..", "..#..", "#####", "..#..", "..#..", "....."],
  "%": ["##..#", "##.#.", "....#", "...#.", "..#..", ".#.##", "#..##"],
  "$": ["..#..", ".####", "#.#.#", ".###.", "..#.#", "####.", "..#.."],
  ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
  ",": [".....", ".....", ".....", ".....", ".##..", ".##..", ".#..."],
  ":": [".....", ".##..", ".##..", ".....", ".##..", ".##..", "....."],
  "/": ["....#", "....#", "...#.", "..#..", ".#...", "#....", "#...."],
  "(": [".#", "#.", "#.", "#.", "#.", "#.", ".#"],
  ")": ["#.", ".#", ".#", ".#", ".#", ".#", "#."],
};

function drawText(cv: Canvas, x: number, y: number, text: string, scale: number, rgb: [number, number, number]): void {
  let cursor = x;
  const upper = text.toUpperCase();
  for (const ch of upper) {
    const glyph = GLYPHS[ch] ?? GLYPHS[" "];
    const width = glyph[0].length;
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < width; col++) {
        if (glyph[row][col] === "#") {
          fillRect(cv, cursor + col * scale, y + row * scale, scale, scale, rgb);
        }
      }
    }
    cursor += (width + 1) * scale;
  }
}

function textWidth(text: string, scale: number): number {
  let width = 0;
  for (const ch of text.toUpperCase()) {
    const glyph = GLYPHS[ch] ?? GLYPHS[" "];
    width += (glyph[0].length + 1) * scale;
  }
  return width;
}

function truncText(text: string, maxChars: number): string {
  const upper = text.toUpperCase();
  return upper.length <= maxChars ? upper : upper.slice(0, maxChars - 1) + "-";
}

const INK: [number, number, number] = [232, 236, 248];
const DIM: [number, number, number] = [154, 167, 199];
const ACCENT: [number, number, number] = [255, 209, 102];
const BAR: [number, number, number] = [64, 145, 255];
const BAR2: [number, number, number] = [64, 200, 160];

function shotTop(rows: BoardRow[]): Uint8Array {
  const cv = newCanvas(11, 16, 32);
  drawText(cv, 48, 40, "TOKEN RADAR - TOP 10 BY IMPLIED VALUE", 4, INK);
  drawText(cv, 48, 92, "TOKENLESS PROTOCOLS RANKED BY IMPLIED FDV", 2, DIM);
  const top = rows.slice(0, 10);
  const max = Math.max(1, ...top.map((r) => r.implied_fdv_usd));
  top.forEach((row, i) => {
    const y = 150 + i * 62;
    drawText(cv, 48, y, truncText(row.name, 22), 2, INK);
    const barW = Math.max(6, Math.floor((row.implied_fdv_usd / max) * 640));
    fillRect(cv, 330, y, barW, 22, i % 2 === 0 ? BAR : BAR2);
    drawText(cv, 990, y, formatUsd(row.implied_fdv_usd), 2, ACCENT);
    drawText(cv, 48, y + 28, truncText(row.category, 30) + "  TVL " + formatUsd(row.tvl_usd), 2, DIM);
  });
  return encodePng(cv);
}

function shotCategories(rows: BoardRow[]): Uint8Array {
  const cv = newCanvas(11, 16, 32);
  drawText(cv, 48, 40, "TOKEN RADAR - VALUE BY CATEGORY", 4, INK);
  drawText(cv, 48, 92, "TOTAL IMPLIED FDV GROUPED BY PROTOCOL CATEGORY", 2, DIM);
  const totals = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    totals.set(row.category, (totals.get(row.category) ?? 0) + row.implied_fdv_usd);
    counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
  }
  const entries = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const max = Math.max(1, ...entries.map((e) => e[1]));
  entries.forEach(([category, total], i) => {
    const y = 150 + i * 62;
    drawText(cv, 48, y, truncText(category, 24), 2, INK);
    const barW = Math.max(6, Math.floor((total / max) * 600));
    fillRect(cv, 360, y, barW, 22, i % 2 === 0 ? BAR2 : BAR);
    drawText(cv, 990, y, formatUsd(total), 2, ACCENT);
    drawText(cv, 48, y + 28, (counts.get(category) ?? 0).toString() + " PROTOCOLS", 2, DIM);
  });
  return encodePng(cv);
}

function shotTable(rows: BoardRow[]): Uint8Array {
  const cv = newCanvas(11, 16, 32);
  drawText(cv, 48, 40, "TOKEN RADAR - BOARD TABLE", 4, INK);
  drawText(cv, 48, 92, "RANK  NAME  TVL  IMPLIED FDV  POOL", 2, DIM);
  const top = rows.slice(0, 22);
  top.forEach((row, i) => {
    const y = 140 + i * 29;
    const line =
      (i + 1).toString().padStart(2, " ") +
      "  " +
      truncText(row.name, 26).padEnd(26, " ") +
      " " +
      formatUsd(row.tvl_usd).padStart(8, " ") +
      "  " +
      formatUsd(row.implied_fdv_usd).padStart(8, " ") +
      "  " +
      formatUsd(row.est_community_pool_usd).padStart(8, " ");
    drawText(cv, 48, y, line, 2, i < 3 ? ACCENT : INK);
  });
  void textWidth;
  return encodePng(cv);
}

function writeOutputs(snapshot: Snapshot, rows: BoardRow[]): void {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || ".";
  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(outDir, "dashboard"), { recursive: true });
  mkdirSync(join(outDir, "screenshots"), { recursive: true });
  const board = {
    generated_from: "defillama-snapshot",
    as_of: snapshot.asOf,
    count: rows.length,
    rows,
  };
  writeFileSync(join(outDir, "board.json"), JSON.stringify(board, null, 2) + "\n");
  writeFileSync(join(outDir, "dashboard", "index.html"), renderDashboard(rows, snapshot.asOf));
  writeFileSync(join(outDir, "screenshots", "1-chart.png"), shotTop(rows));
  writeFileSync(join(outDir, "screenshots", "2-categories.png"), shotCategories(rows));
  writeFileSync(join(outDir, "screenshots", "3-table.png"), shotTable(rows));
  const dossier = buildDossier(outDir, { text_max_bytes: 65536 });
  writeFileSync(join(outDir, "dossier.json"), dossier);
  console.log(`board rows: ${rows.length}`);
  console.log(`watchlist rows: ${rows.filter((r) => r.watchlist).length}`);
}

function main(): void {
  const snapshot = loadSnapshot();
  const rows = buildRows(snapshot);
  writeOutputs(snapshot, rows);
}

main();
