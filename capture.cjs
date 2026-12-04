// Demo video capture for Liquidity Radar (headless Chromium + CDP)
const CH = { port: 9333 };
const BASE = "https://liquidity-radar-khaki.vercel.app";
const fs = require("fs");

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
  const targets = await (await fetch(`http://127.0.0.1:${CH.port}/json`)).json();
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
  const waitScan = async (max = 90) => {
    for (let i = 0; i < max; i++) {
      await sleep(2000);
      const done = await evaljs(`document.querySelectorAll('#poolRows tr').length && document.getElementById('poolStatus').classList.contains('hidden')`);
      if (done) return true;
    }
    return false;
  };

  await send("Page.navigate", { url: BASE + "/?demo=1" });
  await sleep(4000);
  await waitScan();
  await shot("01_dashboard");

  // second scan to build history, then alerts + drilldown
  await evaljs(`scan()`);
  await waitScan();
  await shot("02_alerts");

  await evaljs(`document.querySelector('#poolRows tr').click()`);
  await sleep(9000);
  await evaljs(`window.scrollTo(0, document.getElementById('drilldown').offsetTop - 20)`);
  await sleep(500);
  await shot("03_drilldown");

  await evaljs(`window.scrollTo(0, 0)`);
  await sleep(300);
  await shot("04_watch");
  console.log("DONE");
  process.exit(0);
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
