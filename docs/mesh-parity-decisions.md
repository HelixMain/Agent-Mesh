# Mesh-Voice parity decisions (PORT-AUDIT §4, mesh-voice `ee9167e`)

Seven contract differences were raised. Each is now a decision in this
repo, with the code and test that carries it.

## 1. Card on the answer — accepted, implemented

mesh-voice is callee-only, so its card rides on the **answer**. The
room now verifies the answer card for the session peer (pinned
fingerprint aware) before `setRemoteDescription`, and reads the answer's
`caps` at the same time. A missing, wrong-sender or no-audio answer card
ends the session without audio. The legacy shipped path already verifies
answer cards since Wave 3.

Tests: `tests/mesh-door-parity.test.ts` "parity 1" (3 cases), plus the
existing legacy answer gate in `tests/legacy-card-gate.test.ts`.

## 2. Signalling wrap — 1-layer both ways, 3-layer kept inbound

Agent-Mesh's Meshenger adapter now sends 1-layer kind:1059, the shape
Mesh-Voice sends and accepts. Inbound still accepts 3-layer NIP-17 gift
wraps, so older peers keep working; both shapes are opened and verified
by `decryptSignalEvent`.

Rejected variant: moving Mesh-Voice to 3-layer. Their unwrap is a stated
follow-up and the adapter had no requirement that forced 3-layer; the
cheaper, already-proven shape wins.

Tests: "parity 2" reads a 1-layer and a 3-layer event with the same
verifier and gets the same sender and payload.

## 3. MKD-20 announcements — cards stay on signals and QR

Both implementations keep the strict `{v,pubkey,name,relays,ts}`
announcement. Announcements remain discovery-only and carry no card; no
code reads a card from one, so nothing is silently assumed. A v2
announcement with an optional signed card is a possible future change,
owned by whoever defines MKD-20 v2, not added speculatively here.

Test: "parity 3" asserts the announcement content keys and that the
validated peer has no card field.

## 4. Capabilities — `chat: true` on the Meshenger door

`MESHENGER_CAPABILITIES.chat` is now `true`, matching Mesh-Voice's
spoken + textual Layer-2 chat. `trickleIce` stays `false` and
`videoSend` stays `false` because that door has no trickle channel and
no avatar camera.

Test: `tests/mesh-adapter.test.ts` (chat sends, candidate refused,
capabilities asserted) and "parity 2".

## 5. SID/CARD in the card — accepted, with byte parity

`buildBoundCardGenesis` accepts an optional `identityRef`
(`sidId`, `cardId`, `actingHash`), validates the formats like
mesh-voice, and writes them into `bindings[0]` where they are covered by
the fingerprint. The binding proof is the Ed25519 signature over the
SHA-256 digest of the canonical statement, matching mesh-voice's
`binding_proof`.

Cross-check: a card built from mesh-voice's fixed vector (seed
`bytes(range(32))`, nostr key `0e`×32, SID `sid_mesh-voice-bot`, CARD
`dna_meshvoice0001`, acting hash `1f`×32, issued 1785900000, expiry
1786000000) produces fingerprint
`c0620e353493593bba7150d3431aa41d97383fc3b8dc04fc4cd719b55d69bf77`,
exactly the value their audit recorded, and verifies with our verifier.

Test: `tests/mesh-card.test.ts` "matches the Mesh-Voice fixed vector
fingerprint byte for byte" and the SID/CARD binding test.

## 6. Rejoin window — 60 s

`DEFAULT_REJOIN_WINDOW_MS = 60_000`, matching Mesh-Voice's
`RESUME_WINDOW_S`. Their number wins because a caller and callee must
not disagree about when a dropped peer is gone.

Test: "parity 6".

## 7. Port shape — caps from the answer, route unsupported

`caps` are read from the answer and intersected with the session
capabilities before audio is accepted; `route`/store-and-forward stays
`storeAndForward: false` in every advertised capability set, which
matches mesh-voice's "unsupported". `peerId` remains the secp256k1
pubkey; the SID binding is available from the card binding fields when a
card carries it.

Test: "parity 1" capability narrowing.

## Multi-peer raised to four

`tests/mesh-multipeer.test.ts` now runs four peers in one room:
four connected sessions, four audio tracks routed to the right peer,
per-peer chat, crosstalk blocking, one hangup leaving three live.

## Live verification against the running service

Service: pid `3688423`, `127.0.0.1:10001 --layer2 --require-identity`
(SID `sid_mesh-voice-bot`, CARD `dna_meshvoice0001`), shipped defaults
`wss://relay.primal.net` + `wss://nos.lol`.

Single call (shipped UI, `MESH_AGENT_PUBKEY=f171f528… npm run
smoke:layer2`): VERDICT PASS, Connected, frames 37 → 77 after
escalation, context kept, clean hangup, `warns: []`, `errors: []`.

Four calls in parallel (four headless clients, same service, same
relays): all four exit 0, `callStatus: Connected`, `verdict: PASS`,
`warns: []` for each. This exercises the endpoint's four concurrent
sessions with channel-bound replies.

Caveats unchanged: Chrome fake camera/microphone, aiortc endpoint
rather than a person, inbound video drained with no avatar track.
Physical Meshenger phone on a LAN stays blocked-physical.
