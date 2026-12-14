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

Residual gaps, stated not hidden:

1. A verified but unknown sender may still ring the shipped UI (no contact
   allowlist) by design; the user sees an unknown contact and can decline
   or block. The new adapter/room path is stricter: it refuses offers
   without a valid Card Genesis.
2. Blocking a contact does not end an in-progress call; it applies to the
   next offer.
3. The shipped legacy call path does not yet check Card Genesis; only the
   new mesh room does (not wired into the UI yet).
