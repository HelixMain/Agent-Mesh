# MKD-20 — Opt-in peer discovery: scope and remaining work

Status: **not implemented end to end.** This document scopes exactly what
remains, per `business/AGENT-CHECKLIST.md`. Do not announce presence until
the open interface questions at the bottom are confirmed by Bino.

Prerequisite done first, in checklist order: the lint failure
(`Cannot find name 'generateRandomKey'`, `src/components/Modals.ts:378`)
is fixed and `npm run lint` is green.

## What exists today

| Piece | Where | State |
|---|---|---|
| `AppSettings.discoverable` flag | `src/types.ts` (`AppSettings`) | Declared. Comment says "opt-in: broadcast presence on the 'nearby announce' Nostr topic". |
| Default-off behaviour | `src/services/storage.ts` (`makeDefaultSettings`, `getSettings` backfill) | Done: new installs default to `discoverable: false`; old stored settings without the field are backfilled to `false`. Discovery is never on by default. |
| `NearbyPeer` type | `src/types.ts` | Declared (`publicKey`, `name`, `addresses`, `relays`, `lastSeen`) but unused anywhere else in `src/`. |
| Settings UI toggle | `src/components/Modals.ts` (settings modal) | **Missing.** The modal has toggles/sliders for video default, ringtone volume, etc., but nothing for `discoverable`, and the save handler does not read one. |
| Announce (publish presence) | — | **Missing.** Nothing publishes a presence/announce event. |
| Subscribe / collect peers | `src/services/nostr.ts` (`NostrRelay`) | **Missing for discovery.** `NostrRelay` only subscribes to kind 1059 events tagged `#p` = our own pubkey, for call signalling. There is no discovery subscription, peer store, or expiry sweep. |
| Nearby-peers UI | `src/components/ContactList.ts`, `src/index.ts` | **Missing.** No peer list, no "add discovered peer as contact" path. |
| Opt-out cleanup | — | **Missing.** No code stops announcements, clears peers, or withdraws a presence event, because announcements do not exist yet. |

## Privacy requirements (opt-in first, non-negotiable)

1. Default off. While `discoverable` is off: publish nothing, subscribe
   to nothing for discovery, and persist no peer list.
2. Turning it on is an explicit settings action with plain-language
   warning text saying what will be shared (display name, pubkey,
   relay list), with whom (anyone subscribed on the configured
   relays), and how to turn it off again.
3. Announce the minimum: signer pubkey (the event's own `pubkey`),
   display name, relay URLs that already belong to the user, a
   timestamp, and app/version. **No IP addresses, no private key, no
   contact list, no TURN credentials** in the announcement unless
   Bino explicitly confirms an interface need for them.
4. Verify every announcement: valid Nostr event signature, payload
   pubkey equals event pubkey. Drop self-announcements and blocked
   contacts. Rate-limit repeated announcements per pubkey.
5. Peers expire. Proposed: announce every 60 s while enabled; a peer
   disappears after ~3 missed intervals (≈3–5 min). `lastSeen` comes
   from the event `created_at`, not local arrival time.
6. Use only the relays already configured for signalling. Do not add
   new third-party relays for discovery without user consent.
7. Turning discovery off stops the timer and subscriptions
   immediately and clears the in-memory peer list (and sends a
   withdrawal/tombstone if the chosen event kind supports it).

## Proposed wire format (pending confirmation — do not implement yet)

"Nearby" currently has no LAN broadcast transport in this repo; the
only transport is Nostr relays. So "nearby" would mean "reachable on
the same configured relay(s)", not physically nearby. Confirm this
framing before building.

- Candidate A (ephemeral): kind in the 20000–29999 range, tag
  `d = agent-mesh-nearby-v1`, content JSON
  `{v:1, pubkey, name, relays, ts}`. Periodic re-announce; expiry by TTL.
- Candidate B (replaceable): a 30000-series parameterized kind with the
  same `d` tag. One live announcement per pubkey; withdrawal = publish
  an expired/empty replacement.

The exact kind number and `d` tag must be confirmed against the
agent-phone discovery / presence conventions via Bino before use, so
Agent-Mesh does not invent a colliding namespace.

## Implementation steps when unblocked

1. **Settings toggle** — `src/components/Modals.ts`: add a
   `#settings-discoverable` checkbox + warning text in the settings
   modal, following the existing `#settings-video` pattern; read it in
   the save handler alongside the other settings fields. Wire the
   settings-saved callback in `src/index.ts` to start/stop discovery.
2. **Discovery service** — new `src/services/discovery.ts`:
   `start(settings, onPeers)` / `stop()`; announce timer; a dedicated
   subscription per configured relay (same WebSocket REQ pattern as
   `NostrRelay` in `src/services/nostr.ts`); signature/payload
   validation; in-memory peer map keyed by pubkey; expiry sweep.
   Recommendation: memory-only peer list, nothing persisted.
3. **Peer list UI** — `src/components/ContactList.ts` (or a nearby
   section in `src/index.ts`): show name + last-seen, an expired-peer
   removal, and an "Add" action reusing `storage.addContact(...)`
   with `state: 'offline'` plus the existing toast pattern.
4. **Opt-out** — stop timers/subscriptions, clear peers, publish
   withdrawal if Candidate B is chosen, refresh UI.
5. **Tests** — the repo has no test runner or `test` script today
   (only `lint` = `tsc --noEmit` and `build`). Add unit tests for
   payload validation and peer expiry (choosing a runner is part of
   the work), plus a manual two-browser check against a configured
   relay: off ⇒ no announce/no list; on ⇒ peer appears/refreshes;
   silence ⇒ peer expires; opt-out ⇒ list cleared; self/blocked/
   bad-signature announcements dropped.

## Acceptance criteria

- [ ] Fresh install: discovery off, no announcement traffic.
- [ ] User opts in via Settings; announcement published on configured relays only.
- [ ] A second opted-in client sees the peer, can add it as a contact, and can call it.
- [ ] Peer expires after the TTL; self, blocked, and invalid announcements never appear.
- [ ] Opt-out stops announcements and clears the peer list immediately.
- [ ] `npm run lint` green; new tests (once a runner exists) green.

## Open questions for Bino (interface needs)

1. Confirm the announce event kind + `d` tag namespace (Candidate A
   vs B), aligned with agent-phone discovery/presence so the repos
   interoperate instead of diverging.
2. Is sharing the display name acceptable, or announce pubkey-only?
3. Are IP `addresses` ever needed in an announcement, or is
   relay-only reachability (pubkey + relays) enough? (`NearbyPeer`
   already carries an `addresses` field — it can stay empty.)
4. Confirm "nearby" = same configured relay(s); there is no LAN
   broadcast transport in this repo today.
5. Memory-only peer list, or persist last-seen peers across reloads?
