# Liquidity Radar

**Find liquidity before the market moves.** A Solana liquidity scanner for the
[Long Tail hackathon](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data) — Trading & Financial Markets track.

Liquidity Radar scans the top Solana DEX pools and surfaces signals **before** moves become consensus:

| Signal | How it's computed | CoinGecko data |
|---|---|---|
| 🔴 **Unusual volume** | Last-hour volume vs mean/σ of the previous 48h (z-score ≥ 2) | Pool OHLCV (hourly, 48h) |
| 🟢 **Liquidity inflow** | TVL growth ≥ 8% scan-over-scan, weighted by pool size | Top pools (`reserve_in_usd`) + persisted snapshot history |
| 🟠 **Volume/price divergence** | 6h volume ≥ 2× prior 6h while 1h price change < 2% — silent accumulation/distribution | Pool OHLCV |
| 🔵 **Activity rotation** | Pool jumps ≥ 5 spots up the 24h-volume ranking between scans | Top pools + snapshot history |

Plus a drill-down per pool: price/volume charts (48h hourly OHLCV), recent trades, B/S ratio,
TVL, FDV and volume-σ. Alerts can trigger browser notifications; auto-scan refreshes every 60s.

**Solana wallet connect:** Phantom / Backpack / Solflare (install-modal fallback, auto-reconnect).
Once connected, the wallet's SPL holdings are matched against the live watchlist — pools whose
base token you hold are highlighted with a green edge and a `held` chip, next to your SOL balance
(read-only, via public Solana RPC).

## Demo

Video demo (42s): https://youtube.com/shorts/RLQANkx7Lww
Live app: https://liquidity-radar-khaki.vercel.app

## Stack

- **Frontend:** vanilla JS + canvas charts (no build step), dark trading-desk UI
- **Backend:** single ES module (`fetch(Request, env, ctx)`), CoinGecko proxy — the API key never reaches the browser
- **Persistence:** per-site SQL (snapshot history drives the rotation / liquidity-delta signals)

## Run it

```
cp .env.example .env       # add your CoinGecko API key
# backend reads CG key at deploy time from backend/app.mjs — set it there or wire your env
# serve public/ statically with any /api -> backend/app.mjs router
python3 -m http.server -d public 8080   # quick static preview (API calls need the backend)
```

Deployed backend expects the platform `fetch-v1` contract; the API surface:

- `GET /api/pools?page=1..10` — top Solana pools (slimmed: prices, volume m5/h1/h6/h24, tx buys/sells, TVL)
- `GET /api/ohlcv?pool=<address>&tf=hour&agg=1&limit=48` — pool OHLCV
- `GET /api/trades?pool=<address>` — latest pool trades
- `GET /api/token/:address` — token market data
- `GET|POST /api/snapshots` — scan history (drives rotation + liquidity-delta signals)

## How CoinGecko API is used

CoinGecko's onchain API **is** the product: every number on screen comes from
`/onchain/networks/solana/...` (top pools, pool OHLCV, pool trades, token data).
The scan engine derives all four signals from those responses; nothing is mocked.

## How Solana is used

All pools are on the Solana network (`networks/solana`), token mints and pool
addresses are native Solana addresses shown and linkable per pool; snapshot
history is keyed by pool address.

## Attribution

"Data by CoinGecko API" is shown in the header, on the drill-down charts, and in the footer.
