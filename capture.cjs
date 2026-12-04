// Demo video capture for Liquidity Radar — includes wallet-connect flow (mock provider)
const fs = require("fs");
const BASE = "https://liquidity-radar-khaki.vercel.app";
const WALLET = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"; // public mainnet address w/ SOL

async function cdpSend(ws, id, method, params = {}) {
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    const h = (m) => {
      const d = JSON.parse(m.data);
      if (d.id === id) { ws.removeEventListener("message", h); d.error ? rej(new Error(method + ": " + JSON.stringify(d.error))) : res(d.result); }
    };
    ws.addEventListener("message", h);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9333/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const send = (m, p) => cdpSend(ws, ++id, m, p);
  const evaljs = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("page eval: " + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 200));
    return r.result?.value;
  };

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false, screenWidth: 1280, screenHeight: 720 });
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(`/root/liquidity-radar/frames/${name}.png`, Buffer.from(r.data, "base64"));
    console.log("frame:", name);
  };
  const waitScan = async (max = 60) => {
    for (let i = 0; i < max; i++) {
      await sleep(2000);
      const st = await evaljs(`document.getElementById('poolStatus').textContent`);
      const done = await evaljs(`document.querySelectorAll('#poolRows tr').length && document.getElementById('poolStatus').classList.contains('hidden')`);
      if (i % 5 === 0) console.log("  waitScan", i, JSON.stringify(st), await evaljs(`document.querySelectorAll('#poolRows tr').length`));
      if (done) return true;
    }
    throw new Error("scan did not finish");
  };

  await send("Page.navigate", { url: BASE + "/?v=7" });
  await sleep(4000);
  await waitScan();
  await shot("01_dashboard");

  // 2. no-provider modal
  await evaljs(`document.getElementById('walletBtn').click()`);
  await sleep(600);
  await shot("02_wallet_modal");
  await evaljs(`document.getElementById('modalClose').click()`);

  // 3. inject mock wallet then connect (detectProvider runs at click time)
  await evaljs(`window.phantom = { solana: { isPhantom: true, connect: async () => ({ publicKey: { toString: () => "${WALLET}" } }), disconnect: async () => {} } }; 'ok'`);
  await evaljs(`document.getElementById('walletBtn').click()`);
  await sleep(5000); // balance + SPL holdings over public RPC
  await evaljs(`window.scrollTo(0,0)`);
  await shot("03_wallet_connected");
  await shot("04_held_rows");

  // 4. second scan → alerts incl. rotation vs persisted history
  await evaljs(`setTimeout(function(){scan();},0); 'kicked'`);
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    if (await evaljs(`document.getElementById('poolStatus').classList.contains('hidden')`)) break;
  }
  await shot("05_alerts");

  // 5. drilldown
  await evaljs(`document.querySelector('#poolRows tr').click()`);
  await sleep(9000);
  await evaljs(`window.scrollTo(0, document.getElementById('drilldown').offsetTop - 20)`);
  await sleep(500);
  await shot("06_drilldown");
  console.log("DONE");
  process.exit(0);
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
