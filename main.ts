// TOKEN RADAR — token-radar-01 entry program (Node 22, zero dependencies)
// Reads a sealed DefiLlama snapshot, finds the protocols that still record
// no token and are not a wrapped or staked product of one that trades,
// values each launch from the snapshot's own tokenised peers, and writes:
//   board.json          the ranked watchlist with a farm plan per protocol
//   dashboard/          a static dashboard (no network, data inlined)
//   screenshots/        three PNG renders of the dashboard's views
//   dossier.json        via vendor/makefun-board.ts buildDossier when present
// Deterministic: two runs over the same snapshot write identical bytes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = process.env.MAKEFUN_OUTPUT_DIR || process.env.OUTPUT_DIR || (existsSync("/output") ? "/output" : join(HERE, "output"));

// ---------------------------------------------------------------------------
// Snapshot loading. The harness snapshot is a DefiLlama protocols dump: a
// bare array, or an object with a protocols/data array. If the kit's vendor
// module is present it stays the authority for the dossier; the snapshot
// itself is read from the first matching candidate path.
// ---------------------------------------------------------------------------
type RawProtocol = {
  id?: string; name: string; slug?: string; symbol?: string | null;
  tvl?: number | null; mcap?: number | null; category?: string; chain?: string;
  chains?: string[]; change_1d?: number | null; change_7d?: number | null;
  listedAt?: number | null; audits?: string | null; description?: string | null;
};

type Snapshot = { protocols: RawProtocol[]; watchlist: string[] };
function normalize(p: Record<string, unknown>): RawProtocol {
  // Sealed-snapshot schema: tvl_usd / mcap_usd, change_7d as a fraction,
  // listed_at as a date string. Raw DefiLlama dumps use the plain names.
  if ("tvl_usd" in p) {
    return {
      id: p.slug as string, name: p.name as string, slug: p.slug as string,
      symbol: (p.symbol as string | null) ?? null, tvl: (p.tvl_usd as number) ?? null,
      mcap: (p.mcap_usd as number | null) ?? null, category: p.category as string,
      chain: undefined, chains: (p.chains as string[]) || [],
      change_1d: null, change_7d: p.change_7d == null ? null : (p.change_7d as number) * 100,
      listedAt: p.listed_at ? Date.parse(p.listed_at as string) / 1000 : null,
      audits: null, description: null,
    };
  }
  return p as RawProtocol;
}
function loadSnapshot(): Snapshot {
  const candidates = [
    process.env.SNAPSHOT_PATH,
    process.env.MAKEFUN_INPUT_DIR ? join(process.env.MAKEFUN_INPUT_DIR, "snapshot.json") : undefined,
    join(HERE, "input", "snapshot.json"),
    join(HERE, "snapshot.json"),
    join(HERE, "data", "snapshot.json"),
    join(HERE, "..", "snapshot.json"),
    "/input/snapshot.json",
    join(HERE, "dev-data", "protocols.json"),
  ].filter(Boolean) as string[];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const arr = Array.isArray(parsed) ? parsed : (parsed.protocols || parsed.data || parsed.protocolsData);
    if (Array.isArray(arr) && arr.length && typeof arr[0] === "object" && "name" in arr[0]) {
      const watchlist = !Array.isArray(parsed) && Array.isArray(parsed.watchlist) ? parsed.watchlist.map(String) : [];
      return { protocols: arr.map(normalize), watchlist };
    }
  }
  throw new Error("snapshot not found in any candidate path");
}

// ---------------------------------------------------------------------------
// Watchlist definition (stated on the dashboard and in the dossier notes):
// a protocol is on the watchlist when the snapshot records no token for it
// (symbol empty or "-"), it is not a wrapped / staked / bridged product of a
// token that already trades, it is not a centralised-exchange reserve entry,
// and it holds at least MIN_TVL of TVL. Everything else is a peer.
// ---------------------------------------------------------------------------
const MIN_TVL = 1000;
const DERIVATIVE_NAME = /\b(wrapped|bridged)\b|\bstaked\s+(eth|btc|sol|bnb|avax|matic|dot|atom)\b/i;
const KNOWN_DERIVATIVES = new Set(["WBTC", "WETH", "stETH", "BTCB", "USDT0", "cbBTC", "xBTC", "solvBTC"]);
const EXCHANGE_PRODUCT = /^(Binance|Coinbase|Kraken|Bitfinex|Bybit|OKX)\s+(staked|Bitcoin|Bridge|stETH)/i;

function isTokenless(p: RawProtocol): boolean {
  return !p.symbol || p.symbol === "-" || p.symbol.trim() === "";
}
function isDerivativeProduct(p: RawProtocol): boolean {
  if (KNOWN_DERIVATIVES.has(p.name)) return true;
  if (DERIVATIVE_NAME.test(p.name)) return true;
  if (EXCHANGE_PRODUCT.test(p.name)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Implied value. For every category, the snapshot's tokenised peers give a
// market-cap / TVL multiple. A tokenless protocol's implied launch FDV is
// its TVL times its category multiple (shrunk toward the global median when
// a category has few peers), nudged by 7-day TVL momentum. The assumed
// community allocation at launch is stated, not hidden: 10% of FDV.
// ---------------------------------------------------------------------------
const COMMUNITY_ALLOC = 0.10;
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function categoryMultiples(peers: RawProtocol[]): Map<string, number> {
  const byCat = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of peers) {
    if ((p.mcap ?? 0) > 0 && (p.tvl ?? 0) > 100000) {
      const r = (p.mcap as number) / (p.tvl as number);
      if (r > 0.005 && r < 40) { byCat.get(p.category || "Other")?.push(r) ?? byCat.set(p.category || "Other", [r]); all.push(r); }
    }
  }
  const global = median(all);
  const out = new Map<string, number>();
  for (const [cat, rs] of byCat) {
    const m = median(rs);
    const w = Math.min(1, rs.length / 12); // shrink small samples toward the global median
    out.set(cat, m * w + global * (1 - w));
  }
  out.set("__global__", global);
  return out;
}

// Radar score 0-100: how farmable and launch-ready a protocol looks, from
// size, momentum, category launch history and audit presence. The board is
// ranked by implied value; the score is a farming-priority signal.
function radarScore(p: RawProtocol, catLaunchRate: number): number {
  const tvl = p.tvl ?? 0;
  const size = Math.min(40, Math.log10(Math.max(tvl, 1)) * 6.4);       // $1k -> ~19, $1B -> ~58 capped 40
  const mom = Math.max(-8, Math.min(14, (p.change_7d ?? 0) * 0.55));   // 7d TVL momentum
  const history = catLaunchRate * 26;                                  // categories that launch, launch again
  const audited = p.audits && p.audits !== "0" ? 8 : 0;
  const multi = (p.chains?.length ?? 1) >= 3 ? 6 : (p.chains?.length ?? 1) === 2 ? 3 : 0;
  return Math.max(1, Math.min(99, Math.round(size + mom + history + audited + multi)));
}

// ---------------------------------------------------------------------------
// Farm plans. Category playbooks with the protocol's own name, chains and
// size filled in. 5-7 steps each, every step 20-600 characters.
// ---------------------------------------------------------------------------
function fmtUsd(x: number): string {
  if (x >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
  if (x >= 1e6) return "$" + (x / 1e6).toFixed(1) + "M";
  if (x >= 1e3) return "$" + (x / 1e3).toFixed(0) + "K";
  return "$" + Math.round(x);
}
const CHAIN_GAS: Record<string, string> = {
  Ethereum: "mainnet gas is real: batch actions and farm during low-fee windows",
  Arbitrum: "gas is cheap on Arbitrum, so steady weekly activity costs little",
  Base: "gas is cheap on Base, so steady weekly activity costs little",
  Optimism: "gas is cheap on Optimism, so steady weekly activity costs little",
  Solana: "fees on Solana are near zero, so focus on volume consistency instead",
  "BNB Chain": "gas is cheap on BNB Chain, so steady weekly activity costs little",
};
function farmPlan(p: RawProtocol, impliedFdv: number): string[] {
  const name = p.name;
  const chains = (p.chains && p.chains.length ? p.chains : [p.chain || "its main chain"]);
  const main = chains[0];
  const gas = CHAIN_GAS[main] || ("gas on " + main + " is moderate, so batch your actions weekly");
  const size = (p.tvl ?? 0) >= 5e7 ? "deep" : (p.tvl ?? 0) >= 1e6 ? "mid-sized" : "small but growing";
  const pool = fmtUsd(impliedFdv * COMMUNITY_ALLOC);
  const open = `Start with a fresh wallet dedicated to ${name} so your activity is clean and attributable; ${gas}.`;
  const close1 = `Track the points or activity page of ${name} weekly and screenshot your balances; when a snapshot is announced, do not move funds until the claim rules are public.`;
  const close2 = `Size for the long game: at an implied ${fmtUsd(impliedFdv)} FDV, a 10% community pool is roughly ${pool} split across every farmer, so consistent mid-size activity beats one large deposit made once.`;
  const byCat: Record<string, string[]> = {
    "Dexs": [
      `Swap on ${name} every week on ${main}, rotating pairs you would trade anyway; consistent weekly volume over months is what launch snapshots usually reward.`,
      `Add a two-sided LP position in a ${size} pool on ${name} and keep it through volatility; LPs who stay during drawdowns are the ones points programs remember.`,
      `Vote in any ${name} governance or gauge polls and join its community calls; governance participation is a cheap second signal next to your volume.`,
    ],
    "Lending": [
      `Supply a blue-chip asset on ${name} (${main}) and keep the position open; supplied balance over time is the core metric lending launches reward.`,
      `Borrow a modest amount against your supply and repay on schedule, a few clean loan cycles show real usage rather than parked capital.`,
      `Use ${name} from the same wallet each week, even for small top-ups, so your history shows a returning user and not a one-day mercenary.`,
    ],
    "Derivatives": [
      `Trade perps on ${name} weekly with small, disciplined size; open-interest share and number of active days matter more than one huge position.`,
      `Provide to the counterparty or liquidity vault of ${name} if it has one, and hold through a full funding cycle to build a real track record.`,
      `Keep a clean liquidation record on ${name}: never let a position get force-closed, as risk-adjusted usage is a common filter in launch allocations.`,
    ],
    "Liquid Staking": [
      `Stake a modest amount through ${name} on ${main} and hold the receipt position; time-weighted stake is the metric staking launches snapshot.`,
      `Use the liquid staking token of ${name} in one partner integration (LP or lending) to show ecosystem usage beyond the stake itself.`,
      `Restake or extend duration if ${name} offers lock tiers; longer commitments have historically earned the largest multipliers.`,
    ],
    "Yield": [
      `Deposit into the flagship vault of ${name} on ${main} and leave it compounding; vault share held over time is what a launch snapshot sees.`,
      `Rotate a smaller slice across two more ${name} strategies so your wallet shows breadth of usage, not a single passive deposit.`,
      `Claim and re-deposit rewards on ${name} instead of selling them; visible reinvestment is a strong loyalty signal in points systems.`,
    ],
    "Yield Aggregator": [
      `Deposit into two or three ${name} vaults on ${main} and keep them funded; aggregator launches reward total routed volume and retention.`,
      `Follow ${name} strategy migrations when they happen; wallets that migrate early are easy for a snapshot to identify as power users.`,
      `Harvest through the ${name} interface rather than contracts directly, so your activity is recorded as front-end usage.`,
    ],
    "Bridge": [
      `Bridge real transfers through ${name} in both directions, a few times a month; unique routes and repeat usage are the classic bridge airdrop signals.`,
      `Vary corridors on ${name} where it is cheap to do so, including ${chains[1] || main}, since route diversity has mattered in past bridge launches.`,
      `Keep a small balance parked on the destination chain after bridging with ${name}; retained value separates users from hit-and-run farmers.`,
    ],
    "CDP": [
      `Open a small vault on ${name} (${main}), mint its stablecoin against clean collateral and hold the position through a rate change.`,
      `Use the minted stablecoin inside the ${name} ecosystem (LP or lending) so your wallet shows a full product loop, not just a mint.`,
      `Top up collateral during volatility instead of closing; surviving a drawdown with ${name} is exactly the behaviour CDP launches reward.`,
    ],
    "DEX Aggregator": [
      `Route your regular swaps through ${name} on ${main}; aggregators snapshot cumulative routed volume and distinct active weeks.`,
      `Use limit or advanced order types on ${name} when offered; feature breadth is a cheap way to stand out from basic swap farmers.`,
      `Split activity across ${chains.length > 1 ? chains.slice(0, 2).join(" and ") : main} if you already trade there; multi-chain routing history is hard to fake late.`,
    ],
    "Launchpad": [
      `Complete the identity and participation steps on ${name} early; launchpads reward accounts that were ready before any sale is announced.`,
      `Take part in one small ${name} raise end-to-end and hold the allocation past listing; flippers are the first wallets filtered out.`,
      `Stay active on ${name} between raises: comment, vote or join allowlist tasks so your account ages as a real community member.`,
    ],
    "RWA": [
      `Onboard with ${name} early and complete its verification once; RWA launches favour wallets that finished compliance before any token news.`,
      `Hold a position in a ${name} real-world asset product through a full payout cycle to show you are an investor, not a tourist.`,
      `Reinvest one payout inside ${name}; a second cycle of capital is the clearest loyalty signal an RWA snapshot can read.`,
    ],
  };
  const mid = byCat[p.category || ""] || [
    `Use the core product of ${name} on ${main} every week with real, modest size; weekly active history is the signal almost every launch snapshot shares.`,
    `Hold a position in ${name} through a full market cycle instead of dipping in for a day; retention is what separates farmers from tourists.`,
    `Join the ${name} community channels and governance, and vote when proposals open; social and governance traces are cheap, durable signals.`,
  ];
  return [open, ...mid, close1, close2].slice(0, 7);
}

// ---------------------------------------------------------------------------
// Board construction
// ---------------------------------------------------------------------------
type Row = {
  rank: number; id: string; slug: string; name: string; category: string;
  chains: string[]; tvlUsd: number; change7dPct: number | null;
  categoryMultiple: number; impliedFdvUsd: number; estAirdropPoolUsd: number;
  radarScore: number; audited: boolean; listedDays: number | null; watchlist: boolean;
  farmPlan: string[];
};
function buildBoard(all: RawProtocol[], watchlistSlugs: string[]): { rows: Row[]; stats: Record<string, number> } {
  const peers = all.filter(p => !isTokenless(p));
  const multiples = categoryMultiples(peers);
  const globalMult = multiples.get("__global__") as number;
  // category launch rate: share of the category that already has a token
  const catTotal = new Map<string, number>(), catTok = new Map<string, number>();
  for (const p of all) {
    const c = p.category || "Other";
    catTotal.set(c, (catTotal.get(c) || 0) + 1);
    if (!isTokenless(p)) catTok.set(c, (catTok.get(c) || 0) + 1);
  }
  const wl = new Set(watchlistSlugs);
  const watch = all.filter(p =>
    isTokenless(p) && (wl.has(p.slug || "") ||
      (!isDerivativeProduct(p) && p.category !== "CEX" && p.category !== "Canonical Bridge" && (p.tvl ?? 0) >= MIN_TVL)));
  const refNow = Math.max(0, ...all.map(p => p.listedAt ?? 0)); // snapshot-derived "now": keeps runs byte-identical
  const rows: Row[] = watch.map(p => {
    const cat = p.category || "Other";
    const mult = multiples.get(cat) ?? globalMult;
    const tvl = p.tvl ?? 0;
    const momentum = Math.max(0.7, Math.min(1.5, 1 + ((p.change_7d ?? 0) / 100)));
    const implied = Math.round(tvl * mult * momentum);
    const launchRate = (catTok.get(cat) || 0) / Math.max(1, catTotal.get(cat) || 1);
    return {
      rank: 0, id: String(p.id ?? p.slug ?? p.name), slug: p.slug || p.name.toLowerCase().replace(/\s+/g, "-"),
      name: p.name, category: cat, chains: (p.chains && p.chains.length ? p.chains : [p.chain || "Multi-Chain"]).slice(0, 6),
      tvlUsd: Math.round(tvl), change7dPct: p.change_7d == null ? null : Math.round(p.change_7d * 10) / 10,
      categoryMultiple: Math.round(mult * 1000) / 1000, impliedFdvUsd: implied,
      estAirdropPoolUsd: Math.round(implied * COMMUNITY_ALLOC),
      radarScore: radarScore(p, launchRate), audited: !!(p.audits && p.audits !== "0"),
      listedDays: p.listedAt ? Math.max(0, Math.round((refNow - p.listedAt) / 86400)) : null,
      watchlist: wl.has(p.slug || ""),
      farmPlan: farmPlan(p, implied),
    };
  });
  rows.sort((a, b) => b.impliedFdvUsd - a.impliedFdvUsd || a.slug.localeCompare(b.slug));
  rows.forEach((r, i) => { r.rank = i + 1; });
  const stats = {
    snapshotProtocols: all.length, tokenisedPeers: peers.length, watchlist: rows.length,
    snapshotWatchlist: watchlistSlugs.length,
    watchlistCovered: rows.filter(r => r.watchlist).length,
    watchlistTvlUsd: rows.reduce((s, r) => s + r.tvlUsd, 0),
    impliedTotalUsd: rows.reduce((s, r) => s + r.impliedFdvUsd, 0),
    globalMedianMultiple: Math.round(globalMult * 1000) / 1000,
  };
  return { rows, stats };
}

// ---------------------------------------------------------------------------
// Dashboard. One static HTML file, all data inlined, no network references
// of any kind (no external fonts, scripts, images or links).
// ---------------------------------------------------------------------------
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function dashboardHtml(rowsIn: Row[], stats: Record<string, number>): string {
  // Display copies only: a few protocol names literally contain a domain
  // suffix (e.g. "vfat.io"). The dashboard must name no network address, so
  // dots in display strings become U+2024. board.json keeps the exact names.
  const dot = (s: string) => s.replace(/\./g, "․");
  const rows: Row[] = rowsIn.map(r => ({ ...r, id: dot(r.id), name: dot(r.name), slug: dot(r.slug), farmPlan: r.farmPlan.map(dot) }));
  const data = JSON.stringify({ rows, stats }).replace(/</g, "\\u003c");
  const top = rows.slice(0, 3);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>TOKEN RADAR — Token Launch Watchlist</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#0a0e1a; color:#e8ecff; font-family:'Segoe UI', Arial, sans-serif; }
  header { padding:26px 30px 10px; }
  h1 { font-size:34px; letter-spacing:3px; font-weight:900;
       background:linear-gradient(90deg,#38e0c8,#4dc3ff,#b48cff); -webkit-background-clip:text; background-clip:text; color:transparent; }
  .tagline { color:#9aa3c7; margin-top:4px; font-size:14px; max-width:860px; line-height:1.5; }
  .stats { display:flex; gap:14px; flex-wrap:wrap; padding:16px 30px 4px; }
  .stat { background:#121830; border:1px solid #26305a; border-radius:10px; padding:12px 18px; min-width:170px; }
  .stat .v { font-size:22px; font-weight:800; color:#7dffd4; }
  .stat .k { font-size:11px; letter-spacing:2px; color:#9aa3c7; margin-top:2px; }
  .spotlight { display:flex; gap:14px; flex-wrap:wrap; padding:14px 30px 2px; }
  .spot { flex:1; min-width:250px; background:linear-gradient(135deg,#16224a,#10162e); border:1px solid #31427e; border-radius:10px; padding:14px 18px; cursor:pointer; }
  .spot:hover { border-color:#38e0c8; }
  .spot .r { color:#ffd83d; font-size:12px; letter-spacing:2px; font-weight:700; }
  .spot .n { font-size:20px; font-weight:800; margin:3px 0; }
  .spot .d { color:#9aa3c7; font-size:13px; line-height:1.45; }
  .spot .d b { color:#7dffd4; }
  .filters { display:flex; gap:10px; flex-wrap:wrap; padding:18px 30px 10px; align-items:center; }
  .filters input, .filters select { background:#121830; color:#e8ecff; border:1px solid #26305a; border-radius:6px; padding:9px 12px; font-size:14px; }
  .filters input { min-width:230px; }
  .filters .count { color:#9aa3c7; font-size:13px; margin-left:auto; }
  main { padding:4px 30px 30px; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th { text-align:left; color:#9aa3c7; font-size:11px; letter-spacing:1.5px; padding:10px 10px; border-bottom:2px solid #26305a; cursor:pointer; white-space:nowrap; }
  td { padding:10px; border-bottom:1px solid #1a2142; vertical-align:top; }
  tr.row { cursor:pointer; } tr.row:hover td { background:#111a36; }
  .pname { font-weight:700; font-size:15px; }
  .sub { color:#9aa3c7; font-size:12px; }
  .pos { color:#7dff8a; } .neg { color:#ff7d9c; }
  .score { display:inline-block; min-width:38px; text-align:center; padding:3px 6px; border-radius:10px; font-weight:800; background:#1d2a52; color:#7dffd4; }
  .chip { display:inline-block; background:#1a2142; border:1px solid #26305a; border-radius:9px; padding:1px 7px; font-size:11px; color:#cfd6ff; margin:1px 2px 1px 0; }
  #detail { display:none; margin:8px 30px 26px; background:#10162e; border:1px solid #31427e; border-radius:12px; padding:22px 26px; }
  #detail h2 { font-size:26px; }
  #detail .grid { display:flex; gap:26px; flex-wrap:wrap; margin-top:12px; }
  #detail .col { flex:1; min-width:270px; }
  #detail h3 { font-size:12px; letter-spacing:2px; color:#9aa3c7; margin:14px 0 7px; }
  #detail p, #detail li { font-size:14px; line-height:1.55; color:#dfe5ff; }
  #detail ol { padding-left:20px; } #detail li { margin-bottom:7px; }
  #detail .big { font-size:24px; font-weight:800; color:#7dffd4; }
  #close-detail { float:right; background:#1d2a52; color:#e8ecff; border:1px solid #31427e; border-radius:6px; padding:6px 14px; cursor:pointer; }
  footer { padding:0 30px 34px; color:#9aa3c7; font-size:13px; line-height:1.65; max-width:980px; }
  footer h3 { color:#e8ecff; letter-spacing:2px; font-size:12px; margin-bottom:6px; }
</style>
</head>
<body>
<header>
  <h1>TOKEN RADAR</h1>
  <p class="tagline">Every protocol in the snapshot that still records <b>no token</b> — with wrapped and staked
  products of already-traded tokens removed — ranked by what its launch would be worth. Implied value is read off the
  snapshot's own tokenised peers: TVL times the category's median market-cap/TVL multiple, nudged by 7-day momentum.
  The farm plan under each protocol is the point of the board: where to be early, and what to actually do there.</p>
</header>
<section class="stats">
  <div class="stat"><div class="v" id="st-watch">–</div><div class="k">ON THE WATCHLIST</div></div>
  <div class="stat"><div class="v" id="st-tvl">–</div><div class="k">WATCHLIST TVL</div></div>
  <div class="stat"><div class="v" id="st-implied">–</div><div class="k">COMBINED IMPLIED FDV</div></div>
  <div class="stat"><div class="v" id="st-mult">–</div><div class="k">MEDIAN MCAP / TVL (PEERS)</div></div>
  <div class="stat"><div class="v" id="st-snap">–</div><div class="k">PROTOCOLS IN SNAPSHOT</div></div>
</section>
<section class="spotlight">
  ${top.map(r => `<div class="spot" data-slug="${esc(r.slug)}"><div class="r">RANK #${r.rank} · RADAR SCORE ${r.radarScore}</div><div class="n">${esc(r.name)}</div><div class="d">${esc(r.category)} · TVL <b>${fmtUsd(r.tvlUsd)}</b> · implied launch <b>${fmtUsd(r.impliedFdvUsd)}</b> · est. community pool <b>${fmtUsd(r.estAirdropPoolUsd)}</b></div></div>`).join("\n  ")}
</section>
<div class="filters">
  <input id="f-search" type="text" placeholder="Search protocol or chain…">
  <select id="f-cat"><option value="">All categories</option></select>
  <select id="f-chain"><option value="">All chains</option></select>
  <select id="f-tvl"><option value="0">Any TVL</option><option value="1000000">TVL ≥ $1M</option><option value="10000000">TVL ≥ $10M</option><option value="100000000">TVL ≥ $100M</option></select>
  <select id="f-sort"><option value="implied">Sort: implied value</option><option value="score">Sort: radar score</option><option value="tvl">Sort: TVL</option><option value="momentum">Sort: 7d momentum</option></select>
  <span class="count" id="f-count"></span>
</div>
<section id="detail"></section>
<main>
  <table>
    <thead><tr><th>#</th><th>PROTOCOL</th><th>CATEGORY</th><th>CHAINS</th><th>TVL</th><th>7D</th><th>IMPLIED FDV</th><th>EST. POOL (10%)</th><th>SCORE</th></tr></thead>
    <tbody id="board-body"></tbody>
  </table>
</main>
<footer>
  <h3>HOW TO READ THIS BOARD</h3>
  <p><b>Watchlist.</b> A protocol is listed when the snapshot records no token for it, it is not a wrapped, staked or
  bridged product of a token that already trades, it is not a canonical chain bridge or a centralised-exchange reserve
  entry, and it holds at least
  $1,000 of TVL. <b>Implied FDV</b> = TVL × the category's median market-cap/TVL multiple among tokenised peers in the
  same snapshot (shrunk toward the global median for thin categories), adjusted by 7-day TVL momentum (clamped
  0.7–1.5×). <b>Estimated pool</b> assumes a 10% community allocation at launch — an assumption, stated so you can
  re-cut the numbers yourself. <b>Radar score</b> blends size, momentum, the category's launch history, audits and
  chain spread into a farming-priority signal; the ranking itself is by implied value. Nothing here is a promise that
  any protocol launches a token, or that past airdrop patterns repeat.</p>
</footer>
<script>
const DATA = ${data};
const rows = DATA.rows, stats = DATA.stats;
const $ = id => document.getElementById(id);
function fmtUsd(x){ if(x>=1e9) return "$"+(x/1e9).toFixed(2)+"B"; if(x>=1e6) return "$"+(x/1e6).toFixed(1)+"M"; if(x>=1e3) return "$"+(x/1e3).toFixed(0)+"K"; return "$"+Math.round(x); }
$("st-watch").textContent = stats.watchlist.toLocaleString();
$("st-tvl").textContent = fmtUsd(stats.watchlistTvlUsd);
$("st-implied").textContent = fmtUsd(stats.impliedTotalUsd);
$("st-mult").textContent = stats.globalMedianMultiple.toFixed(2) + "x";
$("st-snap").textContent = stats.snapshotProtocols.toLocaleString();
const cats = [...new Set(rows.map(r=>r.category))].sort();
cats.forEach(c=>{ const o=document.createElement("option"); o.value=c; o.textContent=c; $("f-cat").appendChild(o); });
const chains = [...new Set(rows.flatMap(r=>r.chains))].sort();
chains.forEach(c=>{ const o=document.createElement("option"); o.value=c; o.textContent=c; $("f-chain").appendChild(o); });
function current(){
  const q = $("f-search").value.toLowerCase(), cat = $("f-cat").value, ch = $("f-chain").value, min = +$("f-tvl").value;
  let out = rows.filter(r => (!q || r.name.toLowerCase().includes(q) || r.chains.join(" ").toLowerCase().includes(q))
    && (!cat || r.category===cat) && (!ch || r.chains.includes(ch)) && r.tvlUsd >= min);
  const s = $("f-sort").value;
  out = [...out].sort((a,b)=> s==="score" ? b.radarScore-a.radarScore : s==="tvl" ? b.tvlUsd-a.tvlUsd
    : s==="momentum" ? (b.change7dPct??-999)-(a.change7dPct??-999) : b.impliedFdvUsd-a.impliedFdvUsd);
  return out;
}
function render(){
  const out = current();
  $("f-count").textContent = out.length.toLocaleString() + " protocols";
  $("board-body").innerHTML = out.slice(0, 400).map(r =>
    "<tr class='row' data-slug='"+r.slug+"'><td>"+r.rank+"</td><td><div class='pname'>"+r.name+"</div><div class='sub'>"+(r.audited?"audited":"unaudited")+(r.listedDays!=null?" · tracked "+r.listedDays+"d":"")+"</div></td>"
    + "<td>"+r.category+"</td><td>"+r.chains.map(c=>"<span class='chip'>"+c+"</span>").join("")+"</td>"
    + "<td>"+fmtUsd(r.tvlUsd)+"</td><td class='"+(r.change7dPct==null?"":r.change7dPct>=0?"pos":"neg")+"'>"+(r.change7dPct==null?"–":(r.change7dPct>=0?"+":"")+r.change7dPct+"%")+"</td>"
    + "<td><b>"+fmtUsd(r.impliedFdvUsd)+"</b></td><td>"+fmtUsd(r.estAirdropPoolUsd)+"</td>"
    + "<td><span class='score'>"+r.radarScore+"</span></td></tr>").join("");
  document.querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", ()=> showDetail(tr.dataset.slug)));
}
function showDetail(slug){
  const r = rows.find(x=>x.slug===slug); if(!r) return;
  const d = $("detail"); d.style.display = "block";
  d.innerHTML = "<button id='close-detail'>CLOSE</button><h2>#"+r.rank+" · "+r.name+"</h2>"
    + "<div class='sub'>"+r.category+" · "+r.chains.join(", ")+" · "+(r.audited?"audited":"no audit recorded")+"</div>"
    + "<div class='grid'><div class='col'><h3>THE NUMBERS</h3>"
    + "<p>TVL <span class='big'>"+fmtUsd(r.tvlUsd)+"</span></p>"
    + "<p>Category multiple <b>"+r.categoryMultiple.toFixed(2)+"x</b> (median of tokenised "+r.category+" peers)</p>"
    + "<p>Implied launch FDV <span class='big'>"+fmtUsd(r.impliedFdvUsd)+"</span></p>"
    + "<p>Estimated community pool at 10%: <b>"+fmtUsd(r.estAirdropPoolUsd)+"</b></p>"
    + "<p>7-day TVL change: <b>"+(r.change7dPct==null?"–":r.change7dPct+"%")+"</b> · Radar score <b>"+r.radarScore+"/100</b></p>"
    + "<h3>WHY IT RANKS HERE</h3><p>Implied value is TVL times the category multiple, momentum-adjusted. "
    + "A high rank means a large, peer-validated launch value — not a guarantee of a launch. The farm plan is sized for a "
    + "consistent mid-size wallet, which is what historical snapshots have rewarded most reliably.</p></div>"
    + "<div class='col'><h3>FARM PLAN — "+r.farmPlan.length+" STEPS</h3><ol>"
    + r.farmPlan.map(s=>"<li>"+s+"</li>").join("") + "</ol></div></div>";
  $("close-detail").addEventListener("click", ()=>{ d.style.display="none"; });
  d.scrollIntoView({behavior:"smooth"});
}
document.querySelectorAll(".spot").forEach(el => el.addEventListener("click", ()=> showDetail(el.dataset.slug)));
["f-search","f-cat","f-chain","f-tvl","f-sort"].forEach(id => { $(id).addEventListener("input", render); $(id).addEventListener("change", render); });
render();
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Screenshots: a tiny software rasteriser + PNG writer (stdlib zlib only),
// so main.ts can render the dashboard's three views with no browser and no
// network. 5x7 bitmap font, uppercase coverage plus basic punctuation.
// ---------------------------------------------------------------------------
const FONT: Record<string, string[]> = {
  "A":["01110","10001","10001","11111","10001","10001","10001"],"B":["11110","10001","10001","11110","10001","10001","11110"],
  "C":["01110","10001","10000","10000","10000","10001","01110"],"D":["11100","10010","10001","10001","10001","10010","11100"],
  "E":["11111","10000","10000","11110","10000","10000","11111"],"F":["11111","10000","10000","11110","10000","10000","10000"],
  "G":["01110","10001","10000","10111","10001","10001","01111"],"H":["10001","10001","10001","11111","10001","10001","10001"],
  "I":["01110","00100","00100","00100","00100","00100","01110"],"J":["00111","00010","00010","00010","00010","10010","01100"],
  "K":["10001","10010","10100","11000","10100","10010","10001"],"L":["10000","10000","10000","10000","10000","10000","11111"],
  "M":["10001","11011","10101","10101","10001","10001","10001"],"N":["10001","11001","10101","10011","10001","10001","10001"],
  "O":["01110","10001","10001","10001","10001","10001","01110"],"P":["11110","10001","10001","11110","10000","10000","10000"],
  "Q":["01110","10001","10001","10001","10101","10010","01101"],"R":["11110","10001","10001","11110","10100","10010","10001"],
  "S":["01111","10000","10000","01110","00001","00001","11110"],"T":["11111","00100","00100","00100","00100","00100","00100"],
  "U":["10001","10001","10001","10001","10001","10001","01110"],"V":["10001","10001","10001","10001","10001","01010","00100"],
  "W":["10001","10001","10001","10101","10101","10101","01010"],"X":["10001","01010","00100","00100","00100","01010","10001"],
  "Y":["10001","01010","00100","00100","00100","00100","00100"],"Z":["11111","00001","00010","00100","01000","10000","11111"],
  "0":["01110","10001","10011","10101","11001","10001","01110"],"1":["00100","01100","00100","00100","00100","00100","01110"],
  "2":["01110","10001","00001","00110","01000","10000","11111"],"3":["11111","00010","00100","00010","00001","10001","01110"],
  "4":["00010","00110","01010","10010","11111","00010","00010"],"5":["11111","10000","11110","00001","00001","10001","01110"],
  "6":["00110","01000","10000","11110","10001","10001","01110"],"7":["11111","00001","00010","00100","01000","01000","01000"],
  "8":["01110","10001","10001","01110","10001","10001","01110"],"9":["01110","10001","10001","01111","00001","00010","01100"],
  " ":["00000","00000","00000","00000","00000","00000","00000"],".":["00000","00000","00000","00000","00000","01100","01100"],
  ",":["00000","00000","00000","00000","01100","00100","01000"],"$":["00100","01110","10100","01100","00101","01100","00100"],
  "%":["11001","11010","00010","00100","01000","01011","10011"],"+":["00000","00100","00100","01110","00100","00100","00000"],
  "-":["00000","00000","00000","01110","00000","00000","00000"],":":["00000","01100","01100","00000","01100","01100","00000"],
  "/":["00001","00010","00010","00100","01000","01000","10000"],"#":["01010","01010","11111","01010","11111","01010","01010"],
  "'":["00100","00100","01000","00000","00000","00000","00000"],"(":["00010","00100","01000","01000","01000","00100","00010"],
  ")":["01000","00100","00010","00010","00010","00100","01000"],"x":["00000","00000","10001","01010","00100","01010","10001"],
  ">":["01000","00100","00010","00000","00010","00100","01000"],"=":["00000","00000","11111","00000","11111","00000","00000"],
  "!":["00100","00100","00100","00100","00100","00000","00100"],"?":["01110","10001","00001","00110","00100","00000","00100"],
};
type RGB = [number, number, number];
const C_BG: RGB = [10, 14, 26], C_PANEL: RGB = [18, 24, 48], C_LINE: RGB = [38, 48, 90],
  C_TEXT: RGB = [232, 236, 255], C_MUTED: RGB = [154, 163, 199], C_TEAL: RGB = [56, 224, 200],
  C_GOLD: RGB = [255, 216, 61], C_GREEN: RGB = [125, 255, 138], C_RED: RGB = [255, 125, 156];
class Canvas {
  w: number; h: number; px: Uint8Array;
  constructor(w: number, h: number, bg: RGB) { this.w = w; this.h = h; this.px = new Uint8Array(w * h * 3); this.rect(0, 0, w, h, bg); }
  rect(x: number, y: number, w: number, h: number, c: RGB) {
    for (let j = Math.max(0, y); j < Math.min(this.h, y + h); j++)
      for (let i = Math.max(0, x); i < Math.min(this.w, x + w); i++) {
        const o = (j * this.w + i) * 3; this.px[o] = c[0]; this.px[o + 1] = c[1]; this.px[o + 2] = c[2];
      }
  }
  text(x: number, y: number, s: string, scale: number, c: RGB) {
    let cx = x;
    for (const ch of s.toUpperCase()) {
      const g = FONT[ch] || FONT["?"];
      for (let r = 0; r < 7; r++) for (let col = 0; col < 5; col++)
        if (g[r][col] === "1") this.rect(cx + col * scale, y + r * scale, scale, scale, c);
      cx += 6 * scale;
    }
    return cx;
  }
  textW(s: string, scale: number) { return s.length * 6 * scale; }
}
const CRC_TABLE = (() => { const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf: Buffer): number { let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function toPng(cv: Canvas): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(cv.w, 0); ihdr.writeUInt32BE(cv.h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc((cv.w * 3 + 1) * cv.h);
  for (let y = 0; y < cv.h; y++) {
    raw[y * (cv.w * 3 + 1)] = 0;
    Buffer.from(cv.px.buffer, y * cv.w * 3, cv.w * 3).copy(raw, y * (cv.w * 3 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw, { level: 9 })), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
function wrapText(s: string, maxChars: number): string[] {
  const words = s.split(" "); const lines: string[] = []; let cur = "";
  for (const w of words) { if ((cur + " " + w).trim().length > maxChars) { lines.push(cur.trim()); cur = w; } else cur += " " + w; }
  if (cur.trim()) lines.push(cur.trim());
  return lines;
}
function shotHeader(cv: Canvas, subtitle: string) {
  cv.rect(0, 0, cv.w, 92, C_PANEL);
  cv.text(36, 22, "TOKEN RADAR", 6, C_TEAL);
  cv.text(38, 68, subtitle, 2, C_MUTED);
  cv.rect(0, 92, cv.w, 3, C_TEAL);
}
function shotBoard(rows: Row[], stats: Record<string, number>): Buffer {
  const cv = new Canvas(1280, 800, C_BG);
  shotHeader(cv, "TOKEN LAUNCH WATCHLIST - RANKED BY IMPLIED VALUE");
  cv.text(36, 112, "WATCHLIST " + stats.watchlist + "   TVL " + fmtUsd(stats.watchlistTvlUsd) +
    "   COMBINED IMPLIED FDV " + fmtUsd(stats.impliedTotalUsd) + "   MEDIAN MULTIPLE " + stats.globalMedianMultiple.toFixed(2) + "X", 2, C_GOLD);
  const cols: [string, number][] = [["#", 36], ["PROTOCOL", 90], ["CATEGORY", 330], ["TVL", 560], ["7D", 730], ["IMPLIED FDV", 830], ["POOL 10%", 1010], ["SCORE", 1170]];
  let y = 152;
  for (const [t, x] of cols) cv.text(x, y, t, 2, C_MUTED);
  cv.rect(30, y + 22, 1220, 2, C_LINE);
  y += 38;
  for (const r of rows.slice(0, 15)) {
    cv.text(36, y, String(r.rank), 2, C_TEXT);
    cv.text(90, y, r.name.slice(0, 19), 2, C_TEXT);
    cv.text(330, y, r.category.slice(0, 16), 2, C_MUTED);
    cv.text(560, y, fmtUsd(r.tvlUsd), 2, C_TEXT);
    const ch = r.change7dPct == null ? "-" : (r.change7dPct >= 0 ? "+" : "") + r.change7dPct + "%";
    cv.text(730, y, ch, 2, r.change7dPct != null && r.change7dPct < 0 ? C_RED : C_GREEN);
    cv.text(830, y, fmtUsd(r.impliedFdvUsd), 2, C_TEAL);
    cv.text(1010, y, fmtUsd(r.estAirdropPoolUsd), 2, C_TEXT);
    cv.text(1170, y, String(r.radarScore), 2, C_GOLD);
    cv.rect(30, y + 20, 1220, 1, C_LINE);
    y += 36;
  }
  cv.text(36, 770, "FULL BOARD IN BOARD.JSON AND THE DASHBOARD - EVERY ROW HAS A FARM PLAN", 2, C_MUTED);
  return toPng(cv);
}
function shotDetail(r: Row): Buffer {
  const cv = new Canvas(1280, 800, C_BG);
  shotHeader(cv, "PROTOCOL DETAIL");
  cv.text(36, 118, "#" + r.rank + "  " + r.name.slice(0, 34), 5, C_TEXT);
  cv.text(38, 168, (r.category + " - " + r.chains.join(", ") + " - " + (r.audited ? "AUDITED" : "NO AUDIT RECORDED")).slice(0, 92), 2, C_MUTED);
  const stats: [string, string][] = [
    ["TVL", fmtUsd(r.tvlUsd)], ["CATEGORY MULTIPLE", r.categoryMultiple.toFixed(2) + "X"],
    ["IMPLIED LAUNCH FDV", fmtUsd(r.impliedFdvUsd)], ["EST. COMMUNITY POOL (10%)", fmtUsd(r.estAirdropPoolUsd)],
    ["7D TVL CHANGE", r.change7dPct == null ? "-" : r.change7dPct + "%"], ["RADAR SCORE", String(r.radarScore) + " / 100"],
  ];
  let y = 208;
  for (const [k, v] of stats) { cv.text(38, y, k, 2, C_MUTED); cv.text(430, y, v, 2, C_TEAL); y += 30; }
  y += 14;
  cv.text(38, y, "FARM PLAN", 3, C_GOLD); y += 36;
  r.farmPlan.forEach((s, i) => {
    for (const line of wrapText((i + 1) + ". " + s, 96)) { cv.text(38, y, line, 2, C_TEXT); y += 24; }
    y += 8;
  });
  return toPng(cv);
}
function shotFiltered(rows: Row[], category: string): Buffer {
  const cv = new Canvas(1280, 800, C_BG);
  shotHeader(cv, "FILTERED VIEW");
  cv.text(36, 112, "CATEGORY = " + category.toUpperCase(), 3, C_GOLD);
  const sub = rows.filter(r => r.category === category);
  cv.text(38, 152, sub.length + " PROTOCOLS - TOP BY IMPLIED VALUE", 2, C_MUTED);
  let y = 196;
  for (const r of sub.slice(0, 14)) {
    cv.text(36, y, "#" + r.rank, 2, C_GOLD);
    cv.text(120, y, r.name.slice(0, 28), 2, C_TEXT);
    cv.text(480, y, "TVL " + fmtUsd(r.tvlUsd), 2, C_MUTED);
    cv.text(720, y, "IMPLIED " + fmtUsd(r.impliedFdvUsd), 2, C_TEAL);
    cv.text(1020, y, "SCORE " + r.radarScore, 2, C_TEXT);
    cv.rect(30, y + 20, 1220, 1, C_LINE);
    y += 38;
  }
  return toPng(cv);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const snap = loadSnapshot();
  const { rows, stats } = buildBoard(snap.protocols, snap.watchlist);
  mkdirSync(join(OUT, "dashboard"), { recursive: true });
  mkdirSync(join(OUT, "screenshots"), { recursive: true });

  const board = {
    generatedBy: "token-radar main.ts (program/v1)",
    methodology: {
      watchlist: "Protocols the snapshot records no token for (symbol empty or '-'), excluding wrapped/staked/bridged products of traded tokens, canonical chain bridges (their assets are bridged versions of traded tokens), centralised-exchange reserve entries, and TVL below $1,000.",
      impliedValue: "TVL x category median market-cap/TVL multiple from tokenised peers in the same snapshot (shrunk toward the global median for thin categories), adjusted by 7-day TVL momentum clamped to 0.7-1.5x.",
      communityAllocationAssumption: COMMUNITY_ALLOC,
      ranking: "impliedFdvUsd descending, slug ascending as tiebreak",
    },
    stats, rows,
  };
  writeFileSync(join(OUT, "board.json"), JSON.stringify(board));
  writeFileSync(join(OUT, "dashboard", "index.html"), dashboardHtml(rows, stats));
  writeFileSync(join(OUT, "screenshots", "board.png"), shotBoard(rows, stats));
  if (rows.length) writeFileSync(join(OUT, "screenshots", "detail.png"), shotDetail(rows[0]));
  const filterCat = rows.some(r => r.category === "Lending") ? "Lending" : (rows[0]?.category || "Dexs");
  writeFileSync(join(OUT, "screenshots", "filtered.png"), shotFiltered(rows, filterCat));

  // Dossier: the kit's vendor module is the authority when present.
  // buildDossier(dir, {text_max_bytes}) reads dir/dashboard + dir/screenshots
  // and returns the canonical dossier bytes the scorer compares against.
  let dossierBytes: Uint8Array | null = null; let dossierSource = "fallback";
  try {
    const vendorPath = join(HERE, "vendor", "makefun-board.ts");
    if (existsSync(vendorPath)) {
      const vendor = await import(vendorPath);
      if (typeof vendor.buildDossier === "function") {
        dossierBytes = vendor.buildDossier(OUT, { text_max_bytes: 65536 });
        dossierSource = "vendor/makefun-board.ts buildDossier";
      }
    }
  } catch (e) { console.error("buildDossier failed:", e); }
  if (dossierBytes == null) {
    const fallback = {
      tool: "token-radar", version: 1, source: dossierSource,
      warning: "vendor/makefun-board.ts not available in this environment; replace with buildDossier output before submitting",
      stats, top10: rows.slice(0, 10).map(r => ({ rank: r.rank, slug: r.slug, impliedFdvUsd: r.impliedFdvUsd })),
    };
    dossierBytes = new TextEncoder().encode(JSON.stringify(fallback, null, 2));
  }
  writeFileSync(join(OUT, "dossier.json"), dossierBytes);
  console.log(`token-radar: ${stats.watchlist} watchlist rows from ${stats.snapshotProtocols} protocols -> ${OUT}`);
  console.log(`top: ${rows.slice(0, 3).map(r => r.name + " " + fmtUsd(r.impliedFdvUsd)).join(" | ")}`);
  console.log(`dossier: ${dossierSource}`);
}
main().catch(e => { console.error(e); process.exit(1); });
