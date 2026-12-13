# Agent-Mesh

A browser-based voice and video calling app. Agent-Mesh is the mesh/web
calling app and transport/discovery layer that the HelixMain voice and
phone projects integrate with: it handles identity, contacts, encrypted
call signalling over Nostr relays, and WebRTC audio/video in the browser.

> Note: some in-app headings still say "Meshenger" (legacy branding from
> an earlier iteration). The project, package (`agent-mesh`), and this
> documentation are Agent-Mesh.

## Features

- Voice and video calls in the browser (WebRTC media, STUN with optional
  TURN)
- Encrypted call signalling over Nostr relays (kind 1059, NIP-44 v2)
- Local secp256k1 identity keys (Nostr-native), generated on first run
- Contacts exchanged by QR code (name, public key, addresses, relays),
  camera scan or image file
- Call history, in-call chat, ringtone/vibration settings
- Opt-in peer discovery: when enabled in Settings, announce presence
  to your configured relays and see other opted-in Agent-Mesh users
  there, then add them as contacts (off by default, memory-only)
- Import/export of a JSON backup (settings, contacts, call events)
- Login/session screen and a relay-connection status indicator

## How calls work

1. Each user has a secp256k1 keypair generated locally in the browser.
   The public key is the identity contacts address each other by.
2. Call signalling (offer, answer, ICE candidates, hangup) is sent as
   encrypted kind 1059 Nostr events to the configured relays, addressed
   to the callee's public key. Inbound handling accepts both the
   one-layer format used by the browser callers in this ecosystem and
   three-layer NIP-17 wrapping (`src/services/nostr.ts`).
3. Audio and video media flow peer-to-peer over WebRTC (`RTCPeerConnection`
   with public STUN servers, plus TURN when a TURN credentials URL is
   configured in Settings).
4. Contacts carry legacy direct-mesh `addresses` fields in their QR
   payload, but in the browser build calls are established over WebRTC
   ICE using the relay signalling above — there is no direct IP dialling
   from the browser.

## Running locally

Requires Node.js and npm.

```bash
npm install
npm run dev      # Vite dev server on port 3000
npm run build    # production build into dist/
npm run preview  # preview the production build on port 4173
npm run lint     # typecheck smoke test: tsc --noEmit
npm test         # Vitest unit tests (discovery validation/expiry)
```

## Configuration

Settings are kept in the "Settings" modal and stored in the browser:

- **Nostr relays** — signalling relays. Shipped defaults:
  `wss://relay.primal.net` and `wss://nos.lol`. Installs still
  carrying only the previous single omokoda default are migrated
  to these automatically; custom relay lists are left untouched.
- **TURN credentials URL** — public HTTPS endpoint that returns TURN
  credentials for NAT traversal, e.g. `https://…/turn-creds`. No
  hosted default is shipped (this setting starts blank); configure
  your own endpoint in Settings. The earlier hosted example,
  `https://omokoda.duckdns.org/turn-creds`, is only an example of
  the URL shape, not a built-in default. Optional; without it,
  calls behind strict NAT/firewalls may fail to connect media.
- **Video by default, ringtone volume, vibration, theme** — call
  preferences.

## Privacy and security notes

- Your **private key is kept out of localStorage**: settings there
  never contain it. The key lives only in per-tab session storage
  (cleared when the tab/session ends), migrating automatically from
  older installs where it was in localStorage. Trade-off: opening a
  new tab or browser session starts without the key, so re-import
  it (Settings on the login screen) or generate a new identity.
  An explicitly exported backup includes the key — treat backups
  like passwords and only use the app on trusted devices.
- Signalling payloads are encrypted to the callee's public key with
  NIP-44 v2 conversation keys. Relay operators still see that events
  exist and their timing/sizes, and media goes over WebRTC ICE.
- **Peer discovery is opt-in (off by default).** When enabled in
  Settings, the app announces an ephemeral kind 22242 event every
  minute to your configured relays only, sharing your display name,
  public key, and relay list — never IP addresses. Other opted-in
  users on the same relays appear in a nearby-peers list (memory-only,
  nothing persisted) and disappear after about 3 minutes of silence.
  Turning discovery off stops announcing immediately and clears the
  list. See [docs/discovery-mkd20.md](docs/discovery-mkd20.md).

## Limitations

- Browser environment only: needs a WebRTC-capable browser and
  camera/microphone permissions for calls.
- Needs a reachable Nostr relay for signalling while the app is open
  and logged in; there is no background push when the tab is closed.
- Strict NAT/firewall setups may need the TURN credentials URL above.
- Discovery only reaches opted-in users who share a configured
  relay; it cannot find peers on relays you have not configured.

## Project layout

| Path | What it is |
|---|---|
| `src/index.ts` | App entry, login/session flow, main layout |
| `src/components/` | UI: header, contact list, call screen/history, login, modals (QR, settings, about) |
| `src/services/callManager.ts` | WebRTC call state, media, ICE/TURN setup |
| `src/services/nostr.ts` | Nostr relay client and encrypted signalling wire format |
| `src/services/crypto.ts` | Key generation/derivation and fingerprint helpers |
| `src/services/qr.ts` | Contact QR rendering, scanning, payload parsing |
| `src/services/storage.ts` | localStorage settings, contacts, events, backup import/export |

## License

GNU General Public License v3.0 — see [LICENSE](LICENSE).
