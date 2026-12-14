# Shared mesh adapter (section 7B, WAVE 1)

One room, many peers, one agent endpoint. This document writes down
both protocols Agent-Mesh speaks and the single adapter interface that
hides the difference. Code: `src/services/mesh/`.

Scope note: Agent-Mesh is the mesh adapter, not the universal mesh
standard. Meshenger/MKD-20/Nostr is one approach; a future radio needs
the same port, not the same wire. Nothing here changes shipped
defaults, and no UI imports the module yet.

## Doors

| Port op | `agent-mesh-native` | `meshenger-compat` (Mesh-Voice) |
|---|---|---|
| discover | MKD-20 kind 22242 announce | same announce + Ed25519-issued card |
| authenticate | secp256k1 Card Genesis | Ed25519 Card Genesis binding the secp256k1 key |
| offer / answer | 1-layer kind 1059 | 1-layer kind 1059 (3-layer accepted inbound) |
| auth | card on offer and answer | Ed25519 card on the answer |
| ICE | trickled `ice` signals | candidates inside the SDP, no trickle |
| audio | WebRTC track both ways | WebRTC track in; video is receive-only |
| chat | SCTP data channel + `chat` signal | spoken + textual chat (declared `chat: true`) |
| hangup | `hangup` signal | `hangup` signal |
| store-and-forward | no | no |

## Wire formats

Signals ride Nostr relays. All of them are verified before use.

- **Native**: kind 1059, content = NIP-44 v2 encrypt(JSON payload,
  ECDH(our secret, recipient pubkey)), tags `[["p", recipient]]`, signed
  by the sender. `event.pubkey` is the authenticated sender.
- **Meshenger**: 1-layer kind 1059, same payload encryption as the
  native door, matching Mesh-Voice's wire (it sends and accepts only
  1-layer). 3-layer NIP-17 gift wraps (kind 1059 signed by a throwaway
  key wrapping a kind 13 seal and kind 14 rumor) are still accepted
  inbound for older peers and verified as in `nostr.ts`
  (`decryptSignalEvent`).
- **Payload**: `{type, call_id, sdp?, candidate?, reason?, text?, card?,
  caps?}` where `type` is `offer | answer | ice | hangup | chat`.
- **Discovery (MKD-20)**: ephemeral kind 22242 with `d=agent-mesh-nearby-v1`,
  content `{v:1, pubkey, name, relays, ts}`, announced every 60 s, peers
  expire after 180 s. Relay-only: never an IP address.
- **Chat**: native carries it over the SCTP data channel once media is
  up, with the `chat` signal as the signalling-path fallback.

## Card Genesis

A card is signed identity data checked at handshake, before any media
object exists.

```
{ v, curve, identity, protocol, abilities, relays, issued_at, expiry,
  bindings[], fingerprint, signature }
```

- `fingerprint` = SHA-256 over canonical JSON of the body (all fields
  except `fingerprint` and `signature`). Deterministic canonicalisation:
  sorted keys, compact, arrays in order.
- `signature` = issuer signature over the fingerprint digest
  (schnorr for secp256k1, Ed25519 for the Meshenger door).
- **Ed25519 binding**: on the Meshenger door the device identity is
  Ed25519 and never derives the Nostr key. The card carries a binding
  entry `{curve: secp256k1, public_key, proof}` where `proof` is the
  Ed25519 issuer's signature over the canonical binding statement. The
  Nostr signalling key is authenticated only if that proof verifies.
- Refused before audio: unsigned card, tampered body (fingerprint
  mismatch), wrong sender (event signer is not the card identity or a
  bound key), expired or future-dated card, wrong door, wrong curve,
  card that does not match the pinned contact fingerprint, and a card
  that binds the same key bytes under two curves (cross-curve
  confusion).

## Capability declaration

Every card and offer carries `abilities`:
`{audio, videoSend, videoReceive, chat, trickleIce, storeAndForward}`.
Both sides intersect their sets before a session starts. Consequences:

- A text-only network declares `audio: false`; a call is refused with
  "peer declares no live audio" and no media port is created.
- Meshenger declares `trickleIce: false` and `chat: true` (spoken +
  textual since Mesh-Voice `c53146c`), so the caller gathers candidates
  into the SDP and may send chat.
- Capabilities are read from the **answer** as well as the offer: a
  callee-only endpoint (Mesh-Voice) answers with its own `card` and
  `caps`, and the caller narrows the session before accepting audio.
- Video is only offered when `videoSend` on our side meets
  `videoReceive` on theirs.

## Interface

```ts
interface MeshAdapter {
  protocol: MeshProtocol;
  capabilities: MeshCapabilities;
  discover(): MeshPeer[];
  onPeer(cb): () => void;
  authenticate(peer, {senderPk, card}): MeshAuthResult;
  offer(peer, callId, sdp, {card?}): boolean;
  answer(peer, callId, sdp): boolean;
  sendChat(peer, callId, text): boolean;
  sendCandidate(peer, callId, candidate): boolean;
  hangup(peer, callId, reason?): void;
  onSignal(cb): () => void;
  onStatus(cb): () => void;
  close(): void;
}

interface MeshMediaPort {          // send/receive audio + video
  createOffer(opts): Promise<string>;
  acceptOfferAndAnswer(sdp): Promise<string>;
  acceptAnswer(sdp): Promise<void>;
  addRemoteCandidate(c): Promise<void>;
  attachLocalAudio(track): void;
  attachLocalVideo(track): void;
  onRemoteTrack(cb): () => void;
  onLocalCandidate(cb): () => void;
  close(): void;
}
```

`MeshRoom` owns sessions: one per peer, routed by `(peer public key,
call id)`. A signal naming a different peer's call id is dropped as
crosstalk, so audio, chat and replies cannot bleed between peers.

## Degraded network

- Relay drop: sessions move to `degraded`. Media is peer-to-peer, so
  live audio continues; only signalling pauses. Chat is queued.
- Relay back: sessions return to `connected` and queued chat is sent
  once (no duplicate replays).
- Admission and pins: `admitPeer` refuses a blocked or unknown peer at
  the top of signal handling, and `pinStore` refuses a card that changed
  since it was pinned (absence pins on the answer, a store fault is
  counted). See `docs/peer-trust.md`.
- Peer drops: session goes `reconnecting` for the rejoin window.
  It is 60 s, the same as Mesh-Voice's `RESUME_WINDOW_S`, so both sides
  recover or give up on one schedule. A re-announce inside the window
  resumes the same session; after it the session is closed and media is
  released.
- Duplicate answers (an endpoint on two relays answers twice) are
  ignored after the first, matching the shipped caller fix.

## What this does not do

- No store-and-forward for offline peers: no queue, TTL or delivery
  ack. A peer must be online to receive a call. Relays retain kind 1059
  events and the client only catches up over a 5-minute window.
- No non-Nostr radio yet; that is the point of the port, not something
  implemented here.
- No group call mixing: sessions are per peer. The agent must mix audio
  itself if it wants a shared room.
- No SIP trunk and no website QR on this door, by design.
- `RelayFabric` remains an unvendored candidate host (see
  `mesh-port-audit.md`), not a dependency.

## Evidence

- `tests/mesh-card.test.ts`: card accept/refuse matrix.
- `tests/mesh-adapter.test.ts`: both doors' wire wrap and capabilities.
- `tests/mesh-auth-gate.test.ts`: bad card refused before media exists.
- `tests/mesh-multipeer.test.ts`: three peers, one room, routing and
  crosstalk blocking.
- `tests/mesh-reconnect.test.ts`: relay severed mid-session, queued chat
  flushed once, peer rejoin inside/outside the window, duplicate answer.
- All of the above use the fake-device harness (in-memory relay, fake
  media), not real cameras or phones. The physical Meshenger LAN proof
  stays blocked-physical.

## Live smoke against the running Mesh-Voice endpoint

Run 2026-12-14 with the shipped defaults unmodified
(`wss://relay.primal.net` + `wss://nos.lol`), mesh-voice Layer-2
pubkey `f171f528…` discovered, added and called from the built UI:

```
MESH_AGENT_PUBKEY=f171f528… npm run smoke:layer2
VERDICT PASS  (discovered: true, callStatus: Connected,
videoFramesSent 48 -> 88 after escalation, contextKept: true,
hangupClean: true, warns: [], errors: [])
```

Caveats that still hold: Chrome's fake camera/microphone, the callee
is the aiortc endpoint (not a human), chat delivery is read over the
data channel on our side, and inbound video is drained by mesh-voice
with no avatar track on that door. The physical Meshenger phone LAN
proof remains blocked-physical.
