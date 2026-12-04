// Liquidity Radar backend — CoinGecko proxy (key stays server-side) + snapshot persistence
const CG_BASE = "https://pro-api.coingecko.com/api/v3";
const CG_KEY = process.env.COINGECKO_API_KEY || "";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const err = (message, status = 500) => json({ error: message }, status);

async function cg(path) {
  const r = await fetch(CG_BASE + path, {
    headers: { "x-cg-pro-api-key": CG_KEY, accept: "application/json" },
  });
  if (!r.ok) throw new Error("coingecko_" + r.status);
  return r.json();
}

const num = (v) => (v == null ? null : Number(v));

function slimPool(p) {
  const a = p.attributes || {};
  const rel = (arr) => (arr || []).find((r) => r.type === "token")?.attributes;
  const included = p.relationships || {};
  const baseAddr = included.base_token?.data?.id || "";
  const quoteAddr = included.quote_token?.data?.id || "";
  const baseInc = (p._included || []).find(
    (x) => x.id === included.base_token?.data?.id && x.type === "token"
  );
  const quoteInc = (p._included || []).find(
    (x) => x.id === included.quote_token?.data?.id && x.type === "token"
  );
  const b = baseInc?.attributes || {};
  const q = quoteInc?.attributes || {};
  return {
    id: a.address,
    name: a.name,
    created_at: a.pool_created_at,
    base: { address: (b.address || "").replace(/^solana_/, ""), symbol: b.symbol, name: b.name, image: b.image_url, fdv: num(b.fdv_usd), mcap: num(b.market_cap_usd) },
    quote: { symbol: q.symbol },
    price_usd: num(a.base_token_price_usd),
    price_change: Object.fromEntries(Object.entries(a.price_change_percentage || {}).map(([k, v]) => [k, num(v)])),
    volume_usd: {
      m5: num(a.volume_usd?.m5),
      h1: num(a.volume_usd?.h1),
      h6: num(a.volume_usd?.h6),
      h24: num(a.volume_usd?.h24),
    },
    transactions: a.transactions || {},
    reserve_usd: num(a.reserve_in_usd),
    reserve_change_h24: num(a.reserve_usd_in_usd),
    fdv_usd: num(a.fdv_usd),
  };
}

async function handlePools(url) {
  const page = Math.min(Math.max(parseInt(url.searchParams.get("page") || "1"), 1), 10);
  const sort = url.searchParams.get("sort") || "h24_volume_usd_desc";
  const d = await cg(
    `/onchain/networks/solana/pools?page=${page}&sort=${sort}&include=base_token%2Cquote_token&include_base_percentage=true`
  );
  return json({ pools: (d.data || []).map((p) => slimPool({ ...p, _included: d.included })) });
}

async function handleOhlcv(url) {
  const pool = url.searchParams.get("pool");
  if (!pool || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) return err("bad pool", 400);
  const tf = url.searchParams.get("tf") || "hour";
  if (!["minute", "hour", "day"].includes(tf)) return err("bad tf", 400);
  const agg = Math.min(Math.max(parseInt(url.searchParams.get("agg") || "1"), 1), 30);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "48"), 1), 1000);
  const d = await cg(
    `/onchain/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=${limit}&currency=usd`
  );
  const list = d?.data?.attributes?.ohlcv_list || [];
  // list rows: [ts, open, high, low, close, volume]
  const ohlcv = list.map((r) => ({ t: r[0] * 1000, o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }));
  return json({ ohlcv });
}

async function handleTrades(url) {
  const pool = url.searchParams.get("pool");
  if (!pool || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) return err("bad pool", 400);
  const d = await cg(`/onchain/networks/solana/pools/${pool}/trades?trade_volume_in_usd_greater_than=0`);
  const trades = (d.data || []).slice(0, 40).map((t) => {
    const a = t.attributes;
    return {
      t: new Date(a.block_timestamp).getTime(),
      side: a.kind === "buy" ? "buy" : "sell",
      vol_usd: num(a.volume_in_usd ?? a.trade_volume_usd),
      price: num(a.price_to_in_usd ?? a.price_usd),
      from: a.from_token_address ? String(a.from_token_address).replace(/^solana_/, "") : "",
    };
  });
  return json({ trades });
}

async function handleToken(url, address) {
  const d = await cg(`/onchain/networks/solana/tokens/${address}`);
  const a = d?.data?.attributes || {};
  return json({
    token: {
      address, symbol: a.symbol, name: a.name, image: a.image_url,
      price_usd: num(a.price_usd), fdv: num(a.fdv_usd), mcap: num(a.market_cap_usd),
      total_reserve: num(a.total_reserve_in_usd),
      coingecko_id: a.coingecko_coin_id || null,
    },
  });
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'scan')",
  "CREATE TABLE IF NOT EXISTS snapshot_pools (snapshot_id INTEGER NOT NULL, address TEXT NOT NULL, name TEXT, rank INTEGER, volume_h24 REAL, volume_h6 REAL, reserve_usd REAL, price_usd REAL, price_change_h24 REAL, buys_h1 INTEGER, sells_h1 INTEGER)",
  "CREATE INDEX IF NOT EXISTS idx_snap_ts ON snapshots(ts DESC)",
  "CREATE INDEX IF NOT EXISTS idx_sp_sid ON snapshot_pools(snapshot_id)",
];

const PG_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS snapshots (id serial PRIMARY KEY, ts bigint NOT NULL)",
  "CREATE TABLE IF NOT EXISTS snapshot_pools (snapshot_id int NOT NULL, address text NOT NULL, name text, rank int, volume_h24 double precision, volume_h6 double precision, reserve_usd double precision, price_usd double precision, price_change_h24 double precision, buys_h1 int, sells_h1 int)",
  "CREATE INDEX IF NOT EXISTS idx_snap_ts ON snapshots(ts DESC)",
  "CREATE INDEX IF NOT EXISTS idx_sp_sid ON snapshot_pools(snapshot_id)",
];

let _pg = null;
async function pg(url) {
  if (!_pg) {
    const { default: pgLib } = await import("pg");
    _pg = new pgLib.Pool({ connectionString: url, max: 1 });
  }
  return _pg;
}

const HIST_KEY = "snapshots-history.json";
const HIST_MAX = 24;

async function blobHistory(token) {
  try {
    const { get } = await import("@vercel/blob");
    const g = await get(HIST_KEY, { token, access: "private" });
    const r = await fetch(g.blob.downloadUrl, { headers: { authorization: `Bearer ${token}` } });
    const j = await r.json();
    return Array.isArray(j) ? j : [];
  } catch {
    return []; // first scan — no history yet
  }
}

async function blobSaveHistory(token, hist) {
  const { put } = await import("@vercel/blob");
  await put(HIST_KEY, JSON.stringify(hist.slice(-HIST_MAX)), {
    token, access: "private", contentType: "application/json", allowOverwrite: true, addRandomSuffix: false,
  });
}

async function handleSnapshotPost(request, env) {
  if (env && env.blobToken) {
    let body;
    try { body = await request.json(); } catch { return err("bad json", 400); }
    const pools = Array.isArray(body.pools) ? body.pools.slice(0, 100) : null;
    if (!pools) return err("pools required", 400);
    const hist = await blobHistory(env.blobToken);
    hist.push({ id: Date.now(), ts: Date.now(), pools });
    await blobSaveHistory(env.blobToken, hist);
    return json({ ok: true, snapshot_id: Date.now(), history_len: hist.length });
  }
  if (env && env.postgresUrl) {
    let body;
    try { body = await request.json(); } catch { return err("bad json", 400); }
    const pools = Array.isArray(body.pools) ? body.pools.slice(0, 100) : null;
    if (!pools) return err("pools required", 400);
    const pool = await pg(env.postgresUrl);
    for (const s of PG_SCHEMA) await pool.query(s);
    const r = await pool.query("INSERT INTO snapshots (ts) VALUES ($1) RETURNING id", [Date.now()]);
    const sid = r.rows[0].id;
    for (let i = 0; i < pools.length; i++) {
      const p = pools[i];
      await pool.query(
        "INSERT INTO snapshot_pools (snapshot_id, address, name, rank, volume_h24, volume_h6, reserve_usd, price_usd, price_change_h24, buys_h1, sells_h1) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [sid, String(p.address || "").slice(0, 64), String(p.name || "").slice(0, 80), i + 1,
         num(p.volume_h24), num(p.volume_h6), num(p.reserve_usd), num(p.price_usd), num(p.price_change_h24),
         p.buys_h1 == null ? null : Number(p.buys_h1), p.sells_h1 == null ? null : Number(p.sells_h1)]
      );
    }
    return json({ ok: true, snapshot_id: sid });
  }
  if (!env || !env.RIVET_STORAGE) return json({ ok: false, no_storage: true }, 200);
  let body;
  try { body = await request.json(); } catch { return err("bad json", 400); }
  const pools = Array.isArray(body.pools) ? body.pools.slice(0, 100) : null;
  if (!pools) return err("pools required", 400);
  await env.RIVET_STORAGE.sql.exec("INSERT INTO snapshots (ts, kind) VALUES (?, 'scan')", [Date.now()]);
  const { rows } = await env.RIVET_STORAGE.sql.exec("SELECT MAX(id) AS id FROM snapshots");
  const sid = rows[0].id;
  for (let i = 0; i < pools.length; i++) {
    const p = pools[i];
    await env.RIVET_STORAGE.sql.exec(
      "INSERT INTO snapshot_pools (snapshot_id, address, name, rank, volume_h24, volume_h6, reserve_usd, price_usd, price_change_h24, buys_h1, sells_h1) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      [sid, String(p.address || "").slice(0, 64), String(p.name || "").slice(0, 80), i + 1, num(p.volume_h24), num(p.volume_h6), num(p.reserve_usd), num(p.price_usd), num(p.price_change_h24), p.buys_h1 == null ? null : Number(p.buys_h1), p.sells_h1 == null ? null : Number(p.sells_h1)]
    );
  }
  return json({ ok: true, snapshot_id: sid });
}

async function handleSnapshotGet(request, env) {
  if (env && env.blobToken) {
    const url = new URL(request.url);
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "10"), 1), HIST_MAX);
    const hist = await blobHistory(env.blobToken);
    return json({ snapshots: hist.slice(-limit).reverse() });
  }
  if (env && env.postgresUrl) {
    const url = new URL(request.url);
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "10"), 1), 24);
    const pool = await pg(env.postgresUrl);
    for (const s of PG_SCHEMA) await pool.query(s);
    const { rows: snaps } = await pool.query("SELECT id, ts FROM snapshots ORDER BY ts DESC LIMIT $1", [limit]);
    const out = [];
    for (const s of snaps) {
      const { rows } = await pool.query(
        "SELECT address, name, rank, volume_h24, volume_h6, reserve_usd, price_usd, price_change_h24, buys_h1, sells_h1 FROM snapshot_pools WHERE snapshot_id = $1 ORDER BY rank", [s.id]
      );
      out.push({ id: s.id, ts: Number(s.ts), pools: rows });
    }
    return json({ snapshots: out });
  }
  if (!env || !env.RIVET_STORAGE) return json({ snapshots: [], no_storage: true }, 200);
  const url = new URL(request.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "10"), 1), 24);
  const { rows: snaps } = await env.RIVET_STORAGE.sql.exec(
    "SELECT id, ts FROM snapshots ORDER BY ts DESC LIMIT ?", [limit]
  );
  const out = [];
  for (const s of snaps) {
    const { rows } = await env.RIVET_STORAGE.sql.exec(
      "SELECT address, name, rank, volume_h24, volume_h6, reserve_usd, price_usd, price_change_h24, buys_h1, sells_h1 FROM snapshot_pools WHERE snapshot_id = ? ORDER BY rank", [s.id]
    );
    out.push({ id: s.id, ts: s.ts, pools: rows });
  }
  return json({ snapshots: out });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (request.method === "GET" && p === "/api/pools") return await handlePools(url);
      if (request.method === "GET" && p === "/api/ohlcv") return await handleOhlcv(url);
      if (request.method === "GET" && p === "/api/trades") return await handleTrades(url);
      if (request.method === "GET" && p.startsWith("/api/token/"))
        return await handleToken(url, p.split("/api/token/")[1]);
      if (p === "/api/snapshots" && request.method === "POST")
        return await handleSnapshotPost(request, env);
      if (p === "/api/snapshots" && request.method === "GET")
        return await handleSnapshotGet(request, env);
      if (p.startsWith("/api/")) {
        if (request.method === "GET") return err("not found", 404);
        return err("method not allowed", 405);
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      const msg = String(e && e.message || e);
      if (msg.includes("coingecko_")) return err(msg.replace("coingecko_", "CoinGecko API error "), 502);
      return err(msg, 500);
    }
  },
};
