# MKD-20 — Opt-in peer discovery

Status: **implemented and live-verified** (2026-12-12), following
Bino's decisions below. Unit tests cover validation, expiry, and
rate limiting. Two-client live checks passed on both
`wss://relay.primal.net` and `wss://nos.lol`, first with the relays
temporarily configured, then again with the shipped defaults
unmodified (per relay and combined): off is silent, on appears
and refreshes, opt-out clears the local list and stops announcing,
and silence expires after the TTL. The shipped defaults are now
primal + nos.lol; the previous omokoda relay default timed out
from the development host (DNS resolves, connections time out)
and is no longer the shipped default.

## Decisions implemented

Checked against agent-phone, whose presence is a NIP-65 kind 10002
relay list — so discovery does **not** reuse kind 10002.

1. Announce = ephemeral **kind 22242**, tag `d=agent-mesh-nearby-v1`,
   content JSON `{v:1, pubkey, name, relays, ts}`.
2. Shares the display name and pubkey.
3. Relay-only reachability: pubkey plus the user's configured relays.
   **No IP addresses** (`NearbyPeer.addresses` stays empty).
4. "Nearby" = reachable on the same configured relays. Only relays
   already configured for signalling are used; no new relays are added.
5. Memory-only peer list, nothing persisted. Announce every 60 s.
   Peers expire after about 3 missed intervals, judged by the event
   `created_at`. Opt-out stops timers and subscriptions immediately
   and clears the list.

## How it works

- `src/services/discovery.ts` — `DiscoveryService` publishes a signed
  kind 22242 announcement every 60 s to each configured relay and
  subscribes on the same relays for kind 22242 events with the
  `agent-mesh-nearby-v1` tag. Incoming events must have a valid
  signature, an event id matching the hash of their contents, a
  payload pubkey equal to the signer, sane fields, and a timestamp
  close to `created_at`; self-announcements and blocked contacts are
  dropped, and a per-pubkey rate limiter (one accepted announcement
  per 15 s) blunts floods. Peers live only in an in-memory map and
  are pruned once `lastSeen` (the event `created_at`) is older than
  3 minutes.
- `src/components/Modals.ts` — Settings gains a "Peer Discovery
  (opt-in)" toggle with plain-language warning text about exactly
  what is shared (display name and public key, to anyone subscribed
  on the configured relays; no IP addresses). Off by default.
- `src/index.ts` — starts/stops/restarts the service to match saved
  settings, renders a "Nearby peers" section above the contact list
  while discovery is on (names rendered with `textContent`, never
  `innerHTML`), and its Add button saves the peer as a contact with
  `addresses: []` and the announced relays. Logout also stops the
  service.
- `tests/discovery.test.ts` — Vitest unit tests: valid announce
  acceptance (relay-only, empty addresses), wrong kind (10002)
  rejection, wrong tag rejection, tampered-content rejection,
  pubkey-mismatch rejection, malformed payloads, skewed/stale
  timestamps, expiry pruning, rate limiting, and payload building.

## Checks

- `npm run lint` — green.
- `npm test` — 11/11 passed.
- `npm run build` — green.
- Live two-client check — **PASS** on `wss://relay.primal.net` and
  `wss://nos.lol` (2026-12-12, two throwaway identities per relay):
  off = silent, on = peer appears within seconds and refreshes on
  the next 60 s announcement, opt-out = local list cleared and no
  new announcements, silence = peer removed after the ~3 min TTL.
  Repeated with the shipped defaults unmodified, per relay and
  combined — all PASS. Note: with an ephemeral kind there is no
  withdrawal event, so the other side keeps a peer until it
  expires. The previous omokoda relay default timed out from the
  dev host (ports 3443 and 443; DNS resolves); shipped defaults
  are now primal + nos.lol.
