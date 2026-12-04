// Local test harness: simulates the Vela fetch-v1 runtime for non-SQL routes
import mod from "/root/liquidity-radar/backend/app.mjs";

const fakeEnv = { RIVET_STORAGE: null };
async function req(path, method = "GET", body) {
  const url = new URL("http://localhost" + path);
  return mod.fetch(new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { "Content-Type": "application/json" } : {} }), fakeEnv, {});
}

let fails = 0;
async function t(name, path, check) {
  try {
    const r = await req(path);
    const j = await r.json();
    const ok = r.status === 200 && check(j);
    console.log(ok ? "PASS" : "FAIL", name, r.status, ok ? "" : JSON.stringify(j).slice(0, 200));
    if (!ok) fails++;
    return j;
  } catch (e) { console.log("FAIL", name, String(e).slice(0, 200)); fails++; }
}

const p = await t("pools", "/api/pools?page=1", (j) => j.pools && j.pools.length > 5 && j.pools[0].volume_usd.h24 > 0);
if (p) {
  const pool = p.pools[0].id;
  await t("ohlcv", `/api/ohlcv?pool=${pool}&tf=hour&agg=1&limit=48`, (j) => j.ohlcv && j.ohlcv.length >= 20 && j.ohlcv[0].v > 0);
  await t("trades", `/api/trades?pool=${pool}`, (j) => j.trades && j.trades.length > 0);
  await t("bad-pool", "/api/ohlcv?pool=XXXX&tf=hour", () => false); // expect non-200 => FAIL printed, acceptable
}
await t("token", "/api/token/So11111111111111111111111111111111111111112", (j) => j.token && j.token.symbol === "SOL");
await t("404", "/api/nope", () => false);
console.log(fails === 0 ? "ALL_CORE_PASS" : "FAILURES:" + fails);
