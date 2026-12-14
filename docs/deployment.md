# Deployment facts (§14) — Agent-Mesh

Agent-Mesh is a static browser app: `npm run build` produces `dist/`,
which is served by any HTTPS static host. There is no application
server, no database, and no inbound listener in this repo. The only
runtime services it talks to are outbound relays and optional TURN.

## Ports and network dependencies

| Direction | Port / protocol | Purpose | Required? | Notes |
|---|---|---|---|---|
| inbound | none | — | — | This app never listens. It is a browser bundle. |
| outbound | TCP 443, `wss://` | Nostr signalling relays | Yes | Shipped defaults `wss://relay.primal.net`, `wss://nos.lol`. NIP-42 AUTH answered on the same socket. |
| outbound | UDP 3478, TCP 3478 | STUN (NAT discovery) | Yes, for calls | `stun.l.google.com:19302`, `stun1.l.google.com:19302`, `stun.cloudflare.com:3478`. |
| outbound | UDP/TCP 3478, TCP/UDP 5349 | TURN relay for media | Optional | Only when a TURN server is configured. URLs come from the TURN credential response, not from this repo. |
| outbound | TCP 443 | TURN credential URL | Optional | The Settings value must be HTTPS. |
| loopback | HTTP `127.0.0.1:8788` | Local TURN-credentials sidecar fallback | Optional | `src/services/callManager.ts` tries this after the configured URL. Loopback only; never exposed publicly. |
| outbound | UDP ephemeral | WebRTC media (SRTP) | Yes, for calls | Peer-to-peer when ICE succeeds, otherwise relayed through TURN. Not a fixed port. |
| local dev | TCP 3000 (0.0.0.0) | Vite dev server | Dev only | `npm run dev`. |
| local preview | TCP 4173 (0.0.0.0) | Vite preview | Dev only | `npm run preview`. |
| loopback (external) | TCP 10001 | Mesh-Voice Layer-2 sidecar | Optional | Separate repo/process on the same host (`127.0.0.1:10001 --layer2`). Agent-Mesh reaches it only through the relay, not by dialling this port. |
| local smoke | TCP ephemeral on `127.0.0.1` | Static server for headless Chrome | Dev only | Started and closed by `scripts/layer2-interop-smoke.mjs`. |

Legacy settings note: `AppSettings.listenPort` (default `10008`) and the
contact `addresses` fields are Meshenger-era settings still shown in the
UI. Current code opens no listener on that port; addresses are carried in
the contact/QR data only. Do not open 10008 on a firewall for this app.

Firewall summary for production users: allow outbound TCP 443, outbound
UDP/TCP 3478 and 5349 when a TURN server is used, and outbound UDP for
media. No inbound ports are required.

## Reproducible install (commands actually run)

Environment used: Node `v24.19.0`, npm from the same install, Linux.

```bash
$ cd business/repos/Agent-Mesh
$ npm ci
found 0 vulnerabilities
# npm prints an allow-scripts notice for esbuild's postinstall; the
# existing esbuild binary is used and the build succeeds (verified below).

$ npm run lint      # tsc --noEmit
$ npx vitest run    # 16 files, 92 tests passed
$ npm run build     # vite build -> dist/, ~2 s
```

Observed result: `npm ci` completed in ~3.2 s from the local npm cache
with 0 vulnerabilities, then lint exit 0, tests 92/92, build exit 0.

Production hosting:

```bash
npm ci
npm run build
# serve dist/ over HTTPS (camera/microphone require a secure context)
```

## Build/runtime requirements

- Node.js 22 or newer for building and tests (the host runs 24.19.0).
- A browser with WebRTC, `crypto.getRandomValues`, and `sessionStorage`.
  Private keys live in session storage, so a new tab starts without a key
  by design.
- HTTPS in production: `getUserMedia` is unavailable on plain HTTP except
  on localhost.
- No npm package is needed at runtime: `dist/` is self-contained.

## Environment variables (smoke only)

`npm run smoke:layer2` reads `MESH_AGENT_PUBKEY` (required),
`MESH_RELAY_URLS`, `MESH_AGENT_NAME`, `MESH_SMOKE_DIRECT`,
`MESH_SMOKE_DISCOVERY_TIMEOUT_MS`, `CHROME_BIN`. With no pubkey it
prints an honest SKIP and exits 0. These are not runtime app settings.
