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

## Remaining blocker (physical)

Real-device LAN proof with a physical Meshenger phone is
**blocked-physical**: no such device is available in this
environment. Exact unblock: run the shipped app on a physical
phone on the same LAN/relay, opt into discovery, and complete the
same discover → Add → call flow against a device-side client,
recording the on-device result.
