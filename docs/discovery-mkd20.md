# MKD-20 — Opt-in peer discovery

Status: **implemented** (2026-12-12), following Bino's decisions below.
Unit tests cover validation, expiry, and rate limiting. A live
two-browser check against the configured relay is the one remaining
verification step: the default relay was unreachable from the
development host used for this change (DNS resolves, TCP connections
time out), so live announce/subscribe delivery still needs one manual
confirmation from a network that can reach the relay.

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
- Live two-browser check — **blocked**: default relay
  `wss://omokoda.duckdns.org:3443` unreachable from the dev host
  (connection timeout on ports 3443 and 443; DNS resolves). Re-run
  with two browser profiles on a reachable relay: enable discovery
  in both, confirm each sees the other within a minute, add as
  contact, call, then disable discovery in one and confirm the peer
  disappears and announcements stop.
