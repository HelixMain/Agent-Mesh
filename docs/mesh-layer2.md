# Layer 2 — mesh discovery to mesh call (in-repo proof)

Layer 2 is its own door: mesh network entry and signalling only.
The live check below used **no website QR scan** (entry was the
Nearby-peers Add button, not a QR) and **no SIP trunk** (signalling
was kind:1059 gift-wrapped events over the configured Nostr relays;
media was WebRTC). SID/CARD/memory/policy downstream are unchanged
by this door.

## Live two-client proof (2026-12-13, shipped UI, headless Chrome)

Two browser clients with **empty contact lists** and session-custody
keys, both opted into MKD-20 discovery on `wss://relay.primal.net`:

1. Agent client announced itself (kind:22242, `d=agent-mesh-nearby-v1`).
2. Human client saw it in Nearby peers (display name + pubkey prefix),
   clicked **Add**; the stored contact pubkey/relays came from the
   discovery announcement, not from any pre-seeded data.
3. Human started an audio call from that discovered contact; the
   agent side rang showing the caller's verified pubkey and connected.
4. In-call chat was delivered human to agent, the camera toggle
   escalated the same call from voice to video (remote video track
   present, frames changing), chat was delivered again, and both
   sides kept the pre-upgrade messages — identity and conversation
   context unchanged throughout.

Verdict: PASS. Media was Chrome's fake camera/microphone (no
physical device), and the far end was a second Agent-Mesh browser
client, not the Mesh-Voice agent runtime (separate repo; interface
needs go through Bino).

## Cross-repo live proof vs mesh-voice (2026-12-13)

Same shipped browser client against the running mesh-voice Layer-2
service (`f171f528...`, primal + nos.lol): discovered it in Nearby
peers, Add stored exactly that pubkey, audio call connected, chat
sent before and after the camera toggle, and voice-to-video
escalation was answered in-call — outbound video `framesSent` rose
44 to 84 (observed via `RTCPeerConnection.getStats`), call duration
advanced, headers/identity unchanged. Hangup ended cleanly (status
"Call Ended", remote audio track `ended`, no page errors).

Duplicate-answer warning — root cause proven by A/B: our caller
fans the offer out to its primary relay plus every other contact
relay (`callManager.ts` startCall → `sendToRelays`), so an endpoint
subscribed on both relays (mesh-voice on primal+nos.lol) receives
the same `call_id` twice and answers each receipt; the second
answer arrives in `stable` state. The test harness emits no
answers (clicks/file serving only). Single-relay direct smoke:
`warns: []`; both-relays discovery smoke: the stable-state warning
every run. Fix shipped: the answer branch now acts on exactly one
answer (`isAnswerExpected` guard in `nostr.ts`, applied only in
`have-local-offer`; regression test
`tests/duplicate-answer.test.ts`, and Chrome's post-offer
signalingState verified as `have-local-offer`). Note mesh-voice
could also dedupe by `call_id` on its side (routed via Bino).
Live re-confirmation of warn-elimination is pending: the currently
running mesh-voice instance announces `f171f528...` fresh but ends
calls without connecting (smoke times out at audio-connected with
empty warns/errors) — endpoint-side state after its restarts;
rerun `npm run smoke:layer2` once it answers offers again.

Caveats: fake Chrome camera/mic; aiortc-side answer carries
candidates in SDP (no trickle-out); mesh-voice drains inbound video
(no avatar track on this door) and logs chat rather than
speech-routing it. Mesh-voice was not edited for this proof.

## Re-runnable interop smoke (env-configured)

`scripts/layer2-interop-smoke.mjs` (`npm run smoke:layer2`) drives
the shipped UI against any external mesh-voice-style endpoint
supplied by env, with no code edits:

```
npm run build
MESH_AGENT_PUBKEY=<64-hex Layer-2 pubkey> npm run smoke:layer2
# optional: MESH_RELAY_URLS=... (default primal+nos.lol, the shipped
# defaults, unchanged), MESH_SMOKE_DIRECT=1 (seed the contact
# directly instead of discovering), CHROME_BIN=...
```

With no endpoint configured it prints an honest `SKIP ...` and
exits 0. Verified live in discovery mode against the running
mesh-voice service: discovered, Add matched the configured pubkey,
audio connected, video escalation showed outbound framesSent
rising (42 to 82), hangup clean, no page errors. Fake Chrome
camera/mic only — never a physical-device claim.

## Remaining blocker (physical)

Real-device LAN proof with a physical Meshenger phone is
**blocked-physical**: no such device is available in this
environment. Exact unblock: run the shipped app on a physical
phone on the same LAN/relay, opt into discovery, and complete the
same discover → Add → call flow against a device-side client,
recording the on-device result.
