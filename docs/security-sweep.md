# §13 security sweep — Agent-Mesh

Repo: `business/repos/Agent-Mesh`, base commit `49e541a`.
Scope: this repo only. No GitHub push; commits local.

## 1a. Hardcoded-secret scan

Command (run from the repo root):

```bash
grep -rInE "(nsec1[02-9ac-hj-np-z]{20,}|(privateKey|private_key|secretKey|secret_key|seckey|api[_-]?key|token|password|passwd)[\"']?[[:space:]]*[:=][[:space:]]*[\"'][^\"']{8,}[\"']|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.)" \
  --include=*.ts --include=*.mjs --include=*.json --include=*.html --include=*.svg --include=*.md \
  --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git . \
  | grep -v package-lock.json
```

Result: **zero hits** (exit 1 from the final filter, no output).

Supporting scans:

```bash
git ls-files | grep -iE "\.env|\.pem|\.key|id_rsa|\.p12|\.pfx"      # no tracked key/secret files
grep -rInE "-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}" .   # zero hits
```

Two 64-hex literals exist and are **public** keys, not secrets:

- `src/services/storage.ts:78` — seed contact public key (`Agent Voice`).
- `src/services/callManager.ts:718` — demo contact used by the simulator.

Private keys are generated at runtime (`crypto.getRandomValues`), imported
by the user, and kept in `sessionStorage` plus memory only
(`src/services/storage.ts:131-140`); they are stripped before any
`localStorage` write.

Disclosure: the TURN credentials fetch falls back to
`http://127.0.0.1:8788/turn-creds` (`src/services/callManager.ts:216`).
Loopback only, credentials are short-lived, and the shipped default URL is
empty. Accepted risk, documented in the README.

## 1b. Dependency audit

Before (base `49e541a`, vitest 3.2.7 / puppeteer-core 23.11.1):

```
$ npm audit
2 critical, 9 high, 1 moderate, 0 low, 0 info (12 total)
$ npm audit --omit=dev
0 vulnerabilities (production dependencies clean)
```

Every finding was in dev-only tooling: `vitest` → `tinypool` (critical,
prototype pollution to RCE in worker options), `@vitest/mocker`;
`puppeteer-core` → `extract-zip`, `basic-ftp`, `proxy-agent`, `get-uri`,
`chromium-bidi`, `zod`. None is bundled into `dist/` and none is reachable
from shipped app code.

Fix applied (non-breaking to app code, major bumps to dev tools):

```
$ npm install -D vitest@5.1.2 puppeteer-core@26.1.0
$ npm audit
found 0 vulnerabilities
```

After: **0 critical, 0 high, 0 moderate, 0 low, 0 info**. Verification with
the upgraded tools: `npm run lint` exit 0, `npm test` 66/66 passed,
`npm run build` exit 0, smoke config/env tests still pass.

## 1c. Entry-point authorization review

| Entry point | Where | Check in front of it | Verdict |
|---|---|---|---|
| Relay subscription (kind 1059) | `src/services/nostr.ts:287-307` | REQ filter is `#p = our pubkey` only (`nostr.ts:291`), so the relay can only hand us events addressed to this identity | OK |
| Inbound signal event | `src/services/nostr.ts:344` `_handleEvent` → `nostr.ts:165` | `assertValidSignedEvent` checks id hash and signature before decrypt; 3-layer path additionally verifies the kind 13 seal and rumor/pubkey match; failures drop silently | OK |
| Relay AUTH challenge | `src/services/nostr.ts:328` | Answers only `AUTH` frames from the connected relay, one answer per challenge, signed kind 22242 with that relay URL and challenge; `OK false` leaves the socket unauthenticated | OK |
| Incoming call offer (shipped) | `src/services/callManager.ts:310` | Sender must be an authenticated Nostr signer; **blocked contacts are dropped before ringing** (`callManager.ts:326-331`, fixed in this sweep); one call at a time | OK (gap noted) |
| In-call offer/answer/ICE/hangup | `src/services/callManager.ts:359-410` | `call_id` must equal the active call; renegotiation also requires the same peer pubkey; one answer only | OK |
| Blocked contact toggle | `src/services/storage.ts:178` | Blocked flag is enforced in the offer path above; existing in-call media is not torn down on block (gap: a block takes effect at the next call, not mid-call) | Partial, documented |
| Mesh room inbound offer | `src/services/mesh/room.ts:409-443` | `verifyCardGenesis` with sender pubkey, door protocol and pinned fingerprint **before** the media factory is called; then capability intersection | OK |
| Mesh room routing | `src/services/mesh/room.ts:352-380` | Signal must match `(peer pubkey, call id)`; a foreign peer naming another call id is counted and blocked as crosstalk | OK |
| Mesh outbound call | `src/services/mesh/room.ts:265-300` | Peer card verified, live-audio capability required, transport send must succeed or the session is torn down | OK |
| Discovery announce | `src/services/discovery.ts:103-165` | Hash, signature, `d` tag, pubkey match, clock skew, TTL and payload shape; per-pubkey rate limiter (`discovery.ts:190`); discovery is opt-in (`src/index.ts:273`, `src/index.ts:370`) | OK |
| Contact add (QR scan) | `src/components/Modals.ts:238-246` | Confirm button only after a decoded contact preview; pubkey is the QR payload | OK |
| Contact add (manual) | `src/components/Modals.ts:386-397` | Name required, public key must be 64 hex chars | OK: full hex validation |
| Nearby peer shown in UI | `src/index.ts:340-352` | Remote-supplied name/relays rendered with `textContent`, never `innerHTML` (XSS-safe) | OK |
| TURN credentials fetch | `src/services/callManager.ts:208-224` | Configured HTTPS URL first, loopback HTTP fallback; 2.5 s timeout | Accepted risk (loopback) |

### Closed after the first sweep (Wave 3, legacy path)

1. **Unknown verified senders cannot ring.** The shipped path now drops
   any offer whose sender is not a stored contact (`callManager.ts`,
   offer branch) before ringing or media. The same policy is one function
   (`src/services/mesh/admission.ts`) and the mesh room applies it before
   its media factory; `docs/peer-trust.md`.
2. **Blocking acts on the live call.** `storage.onContactsChange` notifies
   the call manager; blocking or deleting the peer ends the current call
   immediately instead of waiting for the next offer.
3. **The legacy path requires Card Genesis.** Outbound offers and answers
   attach this device's card (`legacyCard.buildSelfCard`), and inbound
   offers and answers are refused unless the peer card verifies for the
   signalling sender, carries live audio, and matches the contact's pinned
   fingerprint when one exists. The legacy wire is shared with Mesh-Voice,
   so a card issued for either door is accepted, but never an unsigned or
   wrong-sender one.

Regression tests: `tests/legacy-card-gate.test.ts` (11 tests, unknown
sender, missing card, wrong signer, pinned mismatch, answer gate, live
block, cross-door card, no-audio card, outbound card attachment),
`tests/blocked-contact.test.ts`.

Live check after the gate: `npm run smoke:layer2` against Mesh-Voice
VERDICT PASS (discovered, Connected, context kept, clean hangup, no
warnings), so the stricter gate did not break cross-repo interop.

Remaining notes, stated not hidden:

1. A contact whose card would be accepted can still call; the allowlist is
   the contact list itself, which the user controls.
2. Legacy video now negotiates from the verified card
   (`src/services/legacyVideo.ts`): video is offered only when the card
   declares `videoReceive`, a remote video m-line is accepted only when
   it declares `videoSend` (otherwise answered `inactive`, never
   `recvonly`), and an absent, silent, tampered or changed card means
   audio only with a named, counted outcome. A Mesh-Voice peer that
   declares `videoSend: false` no longer receives our video.
3. Pinning is now automatic, not optional: the first card that proves a
   peer on a completed answer is pinned per peer identity (fingerprint
   plus SID/CARD acting hash when the card carries one), a later card
   that changed is refused with a field-specific `pin_mismatch` reason,
   and re-pinning is explicit (`storage.repinContactCard`). A pin store
   fault allows the call but is counted. See `docs/peer-trust.md`.

## Signalling rate limiting and abuse detection (MASTER §13)

Both inbound doors (legacy `CallManager._onIncomingSignal` and
`MeshRoom.handleSignal`) consult one limiter
(`src/services/mesh/signallingLimits.ts`) before admission,
credential checks, ringing, session creation or media. Buckets are
keyed by the verified sender public key, falling back to a
per-connection key when no sender identity exists. Refusals are named
and counted: `rate_limited` and `abuse_detected` on
`getSecurityCounters()` (legacy, with `lastRateOutcome`) and in the
room counters plus a `refused` event (which also increments the room
`refused` count). Malformed shapes are counted per sender
(`malformedSignals`); crossing the malformed limit marks that sender
abusive for one window, after which offers are refused as
`abuse_detected` too. State is bounded: timestamp lists are pruned on
every use and tracked keys are capped (oldest evicted first), proved
by test.

Defaults (config-driven via `AppSettings.signallingLimits`, backfilled
by storage; the room takes the same shape as a constructor option):

| Limit | Default |
|---|---|
| offers per window and sender (`maxOffersPerWindow`) | 6 |
| all valid signals per window and sender (`maxSignalsPerWindow`) | 120 |
| malformed signals before abuse (`maxMalformedPerWindow`) | 10 (the 11th trips) |
| window (`windowMs`) | 60,000 ms |
| tracked keys cap (`maxTrackedKeys`) | 512 |

Honest limits: per-instance only (one tab/process; not shared across
tabs, peers or relays, so a peer reachable on two relays spends two
offer slots), no UI editor for the values yet (settings object only),
and no network-level DDoS or relay-side flood defence: hostile socket
traffic still lands before this code runs. In-session frames are
bounded by the signals-per-window limit; a rate-limited non-offer
signal is dropped without ending the live session.

Tests: `tests/signalling-limits.test.ts` (8 tests: allowed control,
offer flood, other-peer isolation, malformed abuse, window expiry,
bounded tracked keys, config resolution, on both doors).

## Incoming Nostr event verification (MASTER §13, Nostr half)

Every incoming call-signal event passes one gate
(`verifyIncomingSignalEvent` in `src/services/nostr.ts`) before any
decryption consumer, room state, ring or media action, on both
doors: the legacy `NostrRelay._handleEvent` and the mesh
`NostrMeshTransport.handleEvent`. The gate checks, in order: the
kind is a known signalling kind (1059); the event id matches the
recomputed NIP-01 hash of the serialized event; the Schnorr
signature verifies against the author pubkey; the author matches an
expected peer when one is named (outer pubkey at this layer); and
the event id has not been seen before, recorded in a bounded
seen-set only after every other check passes (so a forged first
copy cannot poison the genuine event). For 3-layer wraps the inner
kind:13 seal is verified the same way inside `decryptSignalEvent`,
and the room refuses a correctly signed signal whose author is not
the peer of the live call (`nostr_author_mismatch`,
`crosstalk-blocked`).

Refusals are named and counted per transport
(`getRefusalCounters()`, also emitted via `onEventRefusal`):
`nostr_missing_signature`, `nostr_bad_id`, `nostr_bad_signature`,
`nostr_unknown_kind`, `nostr_malformed_event`, `nostr_replay`,
`nostr_author_mismatch`. A refusal has no side effect beyond the
counter: no signal handler runs, no session, no media.

Finding fixed by this slice: the signature check previously went
through nostr-tools `verifyEvent`, which caches a `verified` symbol
on the event object (set true by `finalizeEvent`); a spread copy of
a locally built event inherits that symbol, so a forged signature
on such a copy passed. Relay-delivered JSON has no symbol, but the
gate now verifies the Schnorr signature directly with
`@noble/curves` and does not depend on how the object was produced.
Discovery announcements use the same direct check
(`verifySignedEvent` in `validateAnnouncementEvent`).

Honest limits: the seen-set is in memory per transport instance
(one tab/connection), bounded at 4096 ids with a 15 minute TTL, and
does not survive restart or reload, so a replay after a restart is
only caught by the downstream duplicate guards (duplicate answers,
per-call state). Two genuinely distinct signals with identical
content from the same sender in the same second share an event id
and the second counts as a replay. Relays may already reject
unsigned events, but that is not relied on: the shipped default
relays are public and the check runs here regardless. This verifies
event authenticity, not relay honesty about delivery or ordering.

Tests: `tests/nostr-event-verification.test.ts` (14 tests: valid
control, forged signature, tampered content, missing signature,
unknown kind, replay, seen-set poisoning resistance, author
mismatch, bounded/expiring seen-set, and forged/tampered/valid/
replayed offers through the real transport into a room with no
session or media on refusal, plus the legacy relay path).
