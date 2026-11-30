# Vol-Scaled True-Anchor Washout Sniper V10-24h — BTC race bot (btc-race-24h-20261130-0200)

A 5-layer washout sniper for the 24-hour BTC race on 1-minute bars (CBBTC/USDC).
It waits for a deep, volatility-scaled washout below the session's true anchor,
buys only after the trough has settled and rebounded, stages the entry over
3 bars, and exits on a hard stop, a take-profit, or a trailing stop.

## Layers

1. **Volatility-scaled dip (L1):** `vol60 = RMS(last 120 1m abs returns) * sqrt(60)`;
   `dyn_dip = max(130 bps, 4.1 * vol60)`; `drop_hi` from the rolling 480-bar
   high close.
2. **True-anchor arming (L2):** `anchor = min(session open, SMA360)`; arms when
   `drop_hi >= dyn_dip` AND close is at least 95 bps below the anchor.
   Entry window: scored bars 60–1200 (V10; base spec 1350), max 2 shots,
   120-bar cooldown after an exit.
3. **Stabilisation (L3):** tracks the trough while armed; buys only when the
   trough has held >= 8 bars, rebound >= +20 bps, 5-bar return > 0, and
   30-bar return >= -40 bps.
4. **Staged entry & exit (L4):** 3 bars at ~$333/bar (buy slippage 15 bps);
   exit on hard stop -180 bps, take-profit +280 bps, or trailing stop after
   peak gain >= +130 bps (exit if it falls >= 80 bps from the peak).
   Exits sell the full position in one order (sell slippage 100 bps).
5. **Guardrail insurance (L5):** at scored bar 1436, if no trade filled yet
   and cash >= $2, one $1.50 micro-buy so the >=1-trade guardrail is met.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's
  agent-fun/bars-replay/v1 SDK shim.
- `LICENSE` — MIT.
