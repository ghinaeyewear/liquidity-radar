// Liquidity Radar — client scan engine
// All market data by CoinGecko API (proxied server-side, key never in browser).
const $ = (s) => document.querySelector(s);
const RELEASE = globalThis.__LIGHTVELA_RELEASE_ID__;

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    credentials: "same-origin",
    signal: AbortSignal.timeout(20000),
    headers: { "X-Website-Release": RELEASE, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
  });
  if (!r.ok) throw new Error("api " + r.status);
  return r.json();
}

const fmtUsd = (v, digits) => {
  if (v == null) return "—";
  const abs = Math.abs(v);
  if (digits != null) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: digits });
  if (abs >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
  return "$" + v.toFixed(2);
};
const fmtPct = (v) => v == null || isNaN(v) ? "—" : (v = Number(v), (v >= 0 ? "+" : "") + v.toFixed(2) + "%");
const cls = (v) => v == null ? "flat" : v > 0 ? "up" : v < 0 ? "down" : "flat";

let pools = [];
let scanTs = null;
let prevSnapshot = null;

// ---------- Scan engine ----------
async function scan() {
  setStatus("Scanning top Solana pools…");
  let top;
  try {
    const d = await api("/api/pools?page=1");
    top = d.pools;
  } catch (e) {
    setStatus("Failed to load pools: " + e.message, true);
    return;
  }
  pools = top.filter((p) => p.reserve_usd >= 5000).slice(0, 30);
  setStatus("Fetching hourly OHLCV for " + Math.min(pools.length, 12) + " most active pools…");

  // Fetch OHLCV for the 12 most liquid/active pools for volume anomaly detection
  const jobs = pools.slice(0, 12).map(async (p) => {
    try {
      const d = await api(`/api/ohlcv?pool=${p.id}&tf=hour&agg=1&limit=48`);
      p.ohlcv = d.ohlcv;
    } catch { p.ohlcv = null; }
  });
  await Promise.all(jobs);

  try {
    await loadPrevSnapshot();
    computeSignals();
    renderTable();
    renderAlerts();
  } catch (e) {
    setStatus("Scan failed: " + e.message, true);
    return;
  }
  await persistSnapshot();
  setStatus("");
  scanTs = Date.now();
  $("#lastScan").textContent = "last scan " + new Date(scanTs).toLocaleTimeString("en-US");
}

async function loadPrevSnapshot() {
  try {
    const before = await api("/api/snapshots?limit=1");
    prevSnapshot = before.snapshots[0] || null;
  } catch { prevSnapshot = null; }
}

async function persistSnapshot() {
  const snap = pools.slice(0, 25).map((p, i) => ({
    address: p.id, name: p.name, rank: i + 1,
    volume_h24: p.volume_usd.h24, volume_h6: p.volume_usd.h6,
    reserve_usd: p.reserve_usd, price_usd: p.price_usd,
    price_change_h24: p.price_change.h24,
    buys_h1: p.transactions?.h1?.buys, sells_h1: p.transactions?.h1?.sells,
  }));
  try {
    const before = await api("/api/snapshots?limit=1");
    prevSnapshot = before.snapshots[0] || null;
    await api("/api/snapshots", { method: "POST", body: JSON.stringify({ pools: snap }) });
  } catch { prevSnapshot = null; }
}

// ---------- Signal computation ----------
function computeSignals() {
  for (const p of pools) p.signals = [];
  for (const p of pools) {
    // 1. Unusual volume growth (needs 48h hourly OHLCV)
    if (p.ohlcv && p.ohlcv.length >= 30) {
      const vs = p.ohlcv.map((c) => c.v);
      const hist = vs.slice(0, -1); // all but current hour
      const mean = hist.reduce((a, b) => a + b, 0) / hist.length;
      const sd = Math.sqrt(hist.reduce((a, b) => a + (b - mean) ** 2, 0) / hist.length) || 1;
      const cur = vs[vs.length - 1];
      const z = (cur - mean) / sd;
      p.volZ = z;
      if (z >= 2 && cur > 5000) p.signals.push({ key: "vol", sev: z >= 3 ? "high" : "med",
        title: `Unusual volume: ${p.name} last-hour volume is ${z.toFixed(1)}σ above its 48h norm`,
        why: `Current hour $${fmtUsd(cur).slice(1)} vs 48h mean $${fmtUsd(mean).slice(1)} (CoinGecko pool OHLCV)` });
    }
    // 2. Significant liquidity growth (live 24h delta when API provides it, else scan-over-scan diff)
    if (prevSnapshot && prevSnapshot.pools) {
      const prev = prevSnapshot.pools.find((x) => x.address === p.id);
      if (prev && prev.reserve_usd) {
        p.prev_liq = prev.reserve_usd;
        p.prev_ts = prevSnapshot.ts;
        p.liq_delta = p.reserve_usd - prev.reserve_usd;
      }
    }
    const liqDelta = p.reserve_change_h24 != null ? p.reserve_change_h24 : p.liq_delta;
    p.liq_delta_shown = liqDelta;
    if (liqDelta != null && p.reserve_usd >= 20000) {
      const pct = liqDelta / (p.reserve_usd - liqDelta) * 100;
      if (pct >= 8 && liqDelta > 5000) p.signals.push({ key: "liq", sev: pct >= 20 ? "high" : "med",
        title: `Liquidity inflow: ${p.name} TVL +${pct.toFixed(0)}% (${fmtUsd(liqDelta)})`,
        why: `TVL now ${fmtUsd(p.reserve_usd)} — new liquidity arriving before price catches up` });
    }
    // 3. Volume vs price divergence
    if (p.ohlcv && p.ohlcv.length >= 6) {
      const last6 = p.ohlcv.slice(-6).map((c) => c.v).reduce((a, b) => a + b, 0);
      const prev6 = p.ohlcv.slice(-12, -6).map((c) => c.v).reduce((a, b) => a + b, 0) || 1;
      const volMult = last6 / prev6;
      const pc = p.price_change.h1 || 0;
      if (volMult >= 2 && prev6 > 1000 && Math.abs(pc) < 2 && p.volume_usd.h24 > 20000) {
        p.signals.push({ key: "div", sev: "med",
          title: `Volume/price divergence: ${p.name} volume ${volMult.toFixed(1)}× in 6h but price ${fmtPct(pc)}`,
          why: "Accumulation or distribution is often silent — big activity, flat tape (CoinGecko OHLCV)" });
      }
    }
  }
  // 4. Activity rotation between pools — rank moves vs previous snapshot
  if (prevSnapshot && prevSnapshot.pools && prevSnapshot.pools.length) {
    const prevRank = {};
    prevSnapshot.pools.forEach((p, i) => { prevRank[p.address] = i + 1; });
    pools.forEach((p, i) => {
      const pr = prevRank[p.id];
      if (pr && pr - (i + 1) >= 5) p.signals.push({ key: "rot", sev: "low",
        title: `Activity rotation: ${p.name} jumped ${pr - (i + 1)} spots up the volume ranking since last scan`,
        why: `Was #${pr}, now #${i + 1} by 24h volume — traders are migrating activity` });
    });
  }
  // sort table by strongest signal presence then volume
  const sigRank = { vol: 0, liq: 1, div: 2, rot: 3 };
  pools.sort((a, b) => (b.signals.length - a.signals.length) || (b.volume_usd.h24 - a.volume_usd.h24));
}

// ---------- Render ----------
function setStatus(text, isError = false) {
  const el = $("#poolStatus");
  if (!text) { el.classList.add("hidden"); return; }
  el.classList.remove("hidden");
  el.textContent = text;
  el.classList.toggle("error", isError);
}

function renderTable() {
  $("#poolCount").textContent = pools.length + " pools";
  const rows = pools.map((p) => {
    const img = p.base.image ? `<img src="${p.base.image}" onerror="this.style.display='none'">` : "";
    const sigs = p.signals.map((s) => `<span class="sigchip ${s.key}">${s.key}</span>`).join(" ");
    const b = p.transactions?.h1?.buys ?? 0, s = p.transactions?.h1?.sells ?? 0;
    const tot = b + s || 1;
    const held = walletMints && p.base.address && walletMints.has(p.base.address);
    return `<tr class="prow ${held ? "held" : ""}" data-pool="${p.id}">
      <td><div class="pname">${img}<div><div class="sym">${esc(p.base.symbol || p.name)}</div><div class="pair">${esc(p.name)}${p.base.fdv ? " · FDV " + fmtUsd(p.base.fdv) : ""}</div></div></div></td>
      <td class="r">${p.price_usd ? "$" + p.price_usd.toFixed(p.price_usd < 1 ? 6 : 2) : "—"}</td>
      <td class="r ${cls(p.price_change.m5)}">${fmtPct(p.price_change.m5)}</td>
      <td class="r ${cls(p.price_change.h1)}">${fmtPct(p.price_change.h1)}</td>
      <td class="r ${cls(p.price_change.h24)}">${fmtPct(p.price_change.h24)}</td>
      <td class="r">${fmtUsd(p.volume_usd.h24)}</td>
      <td class="r">${fmtUsd(p.reserve_usd)}</td>
      <td class="r ${cls(p.liq_delta_shown)}">${p.liq_delta_shown == null ? "—" : (p.liq_delta_shown >= 0 ? "+" : "") + fmtUsd(p.liq_delta_shown)}</td>
      <td class="r"><span class="bsbar"><i style="width:${(b / tot * 100).toFixed(0)}%"></i></span> ${(b / tot * 100).toFixed(0)}%</td>
      <td>${(held ? '<span class="sigchip held">held</span> ' : '') + (sigs || '<span class="flat">—</span>')}</td>
    </tr>`;
  });
  $("#poolRows").innerHTML = rows.join("");
}

function renderAlerts() {
  const alerts = pools.flatMap((p) => p.signals.map((s) => ({ ...s, pool: p })));
  const sevOrder = { high: 0, med: 1, low: 2 };
  alerts.sort((a, b) => sevOrder[a.sev] - sevOrder[b.sev]);
  $("#alertList").innerHTML = alerts.length
    ? alerts.slice(0, 12).map((a) => `
      <div class="alert sev-${a.sev}" data-pool="${a.pool.id}">
        <span class="badge">${a.sev} · ${a.key}</span>
        <div><b>${esc(a.title)}</b><div class="why">${esc(a.why)}</div></div>
      </div>`).join("")
    : '<div class="empty">No signals above threshold right now — the market is quiet.</div>';
  // Browser notification for high-severity alerts
  if (alerts.some((a) => a.sev === "high") && "Notification" in window && Notification.permission === "granted") {
    const hi = alerts.find((a) => a.sev === "high");
    new Notification("Liquidity Radar", { body: hi.title });
  }
}

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ---------- Drilldown ----------
document.addEventListener("click", async (e) => {
  const row = e.target.closest("[data-pool]");
  if (!row) return;
  const p = pools.find((x) => x.id === row.dataset.pool);
  if (!p) return;
  openDrilldown(p);
});

async function openDrilldown(p) {
  $("#drilldown").classList.remove("hidden");
  $("#ddTitle").textContent = p.name;
  const chg = p.price_change || {};
  $("#ddStats").innerHTML = [
    ["Price", p.price_usd ? "$" + p.price_usd.toFixed(p.price_usd < 1 ? 6 : 2) : "—"],
    ["Δ 1h / 24h", `${fmtPct(chg.h1)} / ${fmtPct(chg.h24)}`],
    ["Volume 1h / 6h / 24h", `${fmtUsd(p.volume_usd.h1)} / ${fmtUsd(p.volume_usd.h6)} / ${fmtUsd(p.volume_usd.h24)}`],
    ["Liquidity (TVL)", fmtUsd(p.reserve_usd)],
    ["TVL change since last scan", p.liq_delta_shown == null ? "—" : (p.liq_delta_shown >= 0 ? "+" : "") + fmtUsd(p.liq_delta_shown)],
    ["Volume σ (vs 48h)", p.volZ != null ? p.volZ.toFixed(2) : "—"],
    ["Buys/Sells 1h", `${p.transactions?.h1?.buys ?? "—"} / ${p.transactions?.h1?.sells ?? "—"}`],
    ["Pool created", p.created_at ? new Date(p.created_at).toLocaleDateString("en-US") : "—"],
  ].map(([k, v]) => `<div class="ddstat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");

  drawVolChart(p.ohlcv || []);
  drawPriceChart(p.ohlcv || []);
  const tl = $("#tradeList");
  tl.innerHTML = '<div class="empty">Loading trades…</div>';
  try {
    const d = await api(`/api/trades?pool=${p.id}`);
    tl.innerHTML = d.trades.length ? d.trades.map((t) => `
      <div class="trade ${t.side}">
        <span>${t.side === "buy" ? "▲ buy" : "▼ sell"} ${fmtUsd(t.vol_usd)}</span>
        <span class="muted">${new Date(t.t).toLocaleTimeString("en-US")} · $${t.price < 1 ? t.price.toFixed(6) : t.price.toFixed(2)}</span>
      </div>`).join("") : '<div class="empty">No trades above $0 in the last block range.</div>';
  } catch { tl.innerHTML = '<div class="empty">Trades unavailable for this pool.</div>'; }
  $("#drilldown").scrollIntoView({ behavior: "smooth", block: "start" });
}

function drawVolChart(ohlcv) {
  const c = $("#volChart"), ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  if (!ohlcv.length) { ctx.fillStyle = "#8b94a7"; ctx.fillText("No OHLCV data", 20, 30); return; }
  const vs = ohlcv.map((x) => x.v), max = Math.max(...vs) || 1;
  const bw = c.width / vs.length;
  vs.forEach((v, i) => {
    const h = (v / max) * (c.height - 24);
    ctx.fillStyle = v === max ? "#ff5b6e" : "#4f8cff";
    ctx.fillRect(i * bw + 1, c.height - 18 - h, Math.max(bw - 2, 1), h);
  });
  ctx.fillStyle = "#8b94a7"; ctx.font = "11px system-ui";
  ctx.fillText("max $" + fmtUsd(max).slice(1) + "/hr", 8, 14);
}

function drawPriceChart(ohlcv) {
  const c = $("#priceChart"), ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  if (!ohlcv.length) { ctx.fillStyle = "#8b94a7"; ctx.fillText("No OHLCV data", 20, 30); return; }
  const cs = ohlcv.map((x) => x.c);
  const min = Math.min(...cs), max = Math.max(...cs), rng = (max - min) || 1;
  const up = cs[cs.length - 1] >= cs[0];
  ctx.strokeStyle = up ? "#2ecc8f" : "#ff5b6e";
  ctx.lineWidth = 2;
  ctx.beginPath();
  cs.forEach((v, i) => {
    const x = (i / (cs.length - 1)) * (c.width - 8) + 4;
    const y = c.height - 14 - ((v - min) / rng) * (c.height - 30);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = "#8b94a7"; ctx.font = "11px system-ui";
  ctx.fillText("$" + min.toFixed(min < 1 ? 6 : 2) + " — $" + max.toFixed(max < 1 ? 6 : 2), 8, 14);
}

// ---------- Wallet connect (Solana) ----------
const RPC_ENDPOINTS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
let walletProvider = null;
let walletPubkey = null;
let walletMints = null; // Set of token mints held
async function rpc(method, params) {
  let lastErr;
  for (const url of RPC_ENDPOINTS) {
    try {
      const r = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!r.ok) throw new Error("rpc " + r.status);
      const j = await r.json();
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function detectProvider() {
  return window.phantom?.solana || window.backpack || window.solflare || window.solana || null;
}

function shortAddr(a) { return a.slice(0, 4) + "…" + a.slice(-4); }

async function loadWalletOnchain() {
  if (!walletPubkey) return;
  $("#walletBar").classList.remove("hidden");
  $("#walletAddr").textContent = shortAddr(walletPubkey);
  $("#walletAddr").title = "Click to disconnect · " + walletPubkey;
  $("#walletBal").textContent = "…";
  try {
    const bal = await rpc("getBalance", [walletPubkey]);
    $("#walletBal").textContent = (bal.value / 1e9).toFixed(3) + " SOL";
  } catch { $("#walletBal").textContent = "SOL —"; }
  // SPL holdings → match against watched pools
  try {
    const res = await rpc("getTokenAccountsByOwner", [walletPubkey, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed" }]);
    const mints = res.value.map((a) => a.account.data.parsed.info.mint)
      .filter((m) => m !== "So11111111111111111111111111111111111111112").slice(0, 10);
    walletMints = new Set(mints);
    $("#holdingsNote").textContent = mints.length
      ? `tracking ${mints.length} held token${mints.length > 1 ? "s" : ""} against the watchlist`
      : "no SPL tokens held — watchlist unfiltered";
  } catch {
    walletMints = null;
    $("#holdingsNote").textContent = "";
  }
  if (pools.length) renderTable();
}

async function connectWallet() {
  const p = detectProvider();
  if (!p) { $("#walletModal").classList.remove("hidden"); return; }
  try {
    const res = await p.connect();
    walletProvider = p;
    walletPubkey = res.publicKey?.toString?.() || String(res.publicKey);
    localStorage.setItem("lr_wallet", walletPubkey);
    $("#walletBtn").textContent = "Wallet ✓";
    await loadWalletOnchain();
  } catch (e) {
    if (String(e).includes("4100")) { /* user rejected */ return; }
    $("#modalMsg").textContent = "Connection failed: " + e.message;
    $("#walletModal").classList.remove("hidden");
  }
}

function disconnectWallet() {
  try { walletProvider?.disconnect?.(); } catch {}
  walletProvider = null; walletPubkey = null; walletMints = null;
  localStorage.removeItem("lr_wallet");
  $("#walletBtn").textContent = "Connect Wallet";
  $("#walletBar").classList.add("hidden");
  if (pools.length) renderTable();
}

$("#walletBtn").addEventListener("click", connectWallet);
$("#walletAddr").addEventListener("click", disconnectWallet);
$("#modalClose").addEventListener("click", () => $("#walletModal").classList.add("hidden"));
$("#walletModal").addEventListener("click", (e) => { if (e.target.id === "walletModal") $("#walletModal").classList.add("hidden"); });
(async () => {
  const saved = localStorage.getItem("lr_wallet");
  const p = detectProvider();
  if (saved && p) {
    try {
      await p.connect({ onlyIfTrusted: true });
      walletProvider = p; walletPubkey = saved;
      $("#walletBtn").textContent = "Wallet ✓";
      loadWalletOnchain();
    } catch {}
  }
})();

// ---------- Auto refresh ----------
let scanTimer = null;
function scheduleNext() {
  clearInterval(scanTimer);
  let left = 60;
  scanTimer = setInterval(() => {
    left--;
    $("#nextScanIn").textContent = left > 0 ? `(${left}s)` : "";
    if (left <= 0) { clearInterval(scanTimer); if ($("#autoRefresh").checked) scan(); }
  }, 1000);
}

$("#scanBtn").addEventListener("click", scan);
$("#ddClose").addEventListener("click", () => $("#drilldown").classList.add("hidden"));
$("#autoRefresh").addEventListener("change", () => {
  if ($("#autoRefresh").checked) { scheduleNext(); if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); }
  else clearInterval(scanTimer);
});

scan().then(scheduleNext);
