// Vercel serverless (edge runtime not needed): mounts backend/app.mjs under /api/*
import mod from "../backend/app.mjs";
const fakeEnv = { RIVET_STORAGE: null, postgresUrl: process.env.POSTGRES_URL || null, blobToken: process.env.BLOB_READ_WRITE_TOKEN || null };
export const config = { path: "/api/(.*)" };
export default async function handler(req, res) {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  const body = ["POST", "PUT", "PATCH"].includes(req.method) && req.body
    ? (typeof req.body === "string" ? req.body : JSON.stringify(req.body)) : undefined;
  const request = new Request("https://internal.invalid" + url.pathname + url.search, {
    method: req.method, body,
    headers: { "Content-Type": "application/json" },
  });
  try {
    const r = await mod.fetch(request, fakeEnv, {});
    res.status(r.status).setHeader("Content-Type", "application/json").send(await r.text());
  } catch (e) { res.status(500).json({ error: String(e) }); }
}
