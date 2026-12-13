# Universal mesh-port audit — Agent-Mesh (tranche 1, audit only)

Scope: classify this repo against the universal mesh port
(discover / connect / route / relay / store-and-forward /
disconnect). No behaviour changed. Agent-Mesh is a **mesh adapter**,
not the standard: its MKD-20 + kind:1059 stack and the Meshenger
TCP transport (Mesh-Voice side) are different approaches behind a
needed common port; shared naming/features do not make them
interchangeable.

## Operations mapping

| Port op | Status here | Evidence | Gap |
| --- | --- | --- | --- |
| discover | Implemented (Nostr only) | MKD-20 ephemeral kind:22242 announcements, 60s cadence, ~3min TTL, memory-only (`src/services/discovery.ts`); opt-in flag in settings | No non-Nostr beacon; announcement carries only name+pubkey+relays, no capabilities |
| connect | Implemented (Nostr only) | `NostrRelay` WebSocket + NIP-42 AUTH (`src/services/nostr.ts`); WebRTC via `CallManager` | Transport hard-wired to WebSocket relays; no radio/serial/TCP adapter |
| route | Partial | Addressing is by secp256k1 pubkey; subscription `#p` = own pubkey; offer also sent to contact-listed relays (`callManager.ts` `sendToRelays`) | Single-hub star via internet relays; no multi-hop, next-hop, or offline-route concept |
| relay | Partial | Nostr relays forward/store kind:1059 signalling; STUN only by default, TURN creds URL configurable (`callManager.ts`, `storage.ts`) | No media relay of our own; relay behaviour (storage, AUTH demands) is provider-specific and undeclared |
| store-and-forward | Accidental only | Relays happen to store kind:1059; client REQ uses `since = now-300s` (`nostr.ts:278`) | No app queue, TTL, delivery ack, or expiry semantics; nothing is promised offline beyond a 5-minute catch-up window. Must not be claimed as DTN |
| disconnect | Implemented | Hangup signal + peer-connection teardown; relay disconnect/reconnect backoff; discovery stop clears peers | Teardown is local/signalled only; no session-resume across transports |

## Capability declaration: current gap and required design

Today there is **no capability declaration at all**. Modalities are
assumed: an incoming call is treated as video
(`callManager.ts` sets `hasVideo = true` for every incoming offer),
and the camera toggle escalates blindly. A text-only network behind
a future adapter would therefore be silently misrepresented as
live audio/video — exactly what the source forbids.

Required design (next tranche): every adapter declares capabilities
before any session is offered, and the UI/platform only offers what
both sides declared.

- Discovery payload v2 adds `media: ("text"|"audio"|"video")[]`,
  `storeForward: { supported, ttlSec }`, `maxMessageBytes`, and
  transport id, all inside the already-signed announcement
  (`buildAnnouncementPayload`, `discovery.ts:64`).
- The signalling offer echoes the caller's declared modalities;
  the callee's answer must not exceed the intersection. An upgrade
  request (e.g. camera toggle) for an undeclared modality is
  refused at the port, not attempted on the wire.
- A text-only adapter declares `media: ["text"]`; the platform then
  shows chat only and never claims a live call.

## Lock-ins (provider leakage to remove behind the port)

- `nostr-tools` imported directly in 5 files (`crypto.ts`,
  `discovery.ts`, `nostr.ts`, `LoginScreen.ts`, `Modals.ts`) —
  identity, crypto, npub display and transport are one package.
- Raw `new WebSocket` in `nostr.ts:273`, `nostr.ts:370`,
  `discovery.ts:305/320` — no transport seam.
- Identity type is the provider key: 64-hex secp256k1 in
  `src/types.ts` (`publicKey`, contacts, `NearbyPeer`); QR/address
  concepts assume it.
- Relay URLs as the only endpoint kind: `nostrRelays` settings,
  contact `relays`, shipped defaults primal/nos.lol
  (`nostr.ts:195`).
- Wire shapes leak upward: `SignalPayload` (offer/answer/ice/
  hangup) is the call layer's vocabulary; Meshenger TCP has no
  mapping to it in this repo.
- Vestigial `listenPort` (default 10008) exists only as a setting
  (`types.ts`, `storage.ts`, `Modals.ts`) — this browser app has no
  Meshenger TCP listener; that transport lives in Mesh-Voice.
- ICE/STUN defaults are hard-coded in `callManager.ts`; TURN is a
  URL-fetch convention, not a declared provider capability.

## Classification

- **Reuse:** discovery TTL/rate-limit/validation logic, outer+inner
  signature verification, NIP-42 answering, session key custody,
  two-client live proofs.
- **Adapt:** `NostrRelay` and `DiscoveryService` become the first
  port adapters; `SignalPayload` maps to generic frame kinds;
  contact relays become opaque provider endpoints.
- **Replace:** nothing wholesale; the direct `nostr-tools` and
  `WebSocket` coupling in UI-facing files should move behind the
  adapter boundary.
- **Missing:** non-Nostr transports/radios, real store-and-forward
  semantics, capability declaration/negotiation, multi-hop
  routing, provider registry/credential placement (browser key
  custody is a local stand-in, not the vault model), cross-transport
  session continuity.

## RelayFabric verdict (candidate only, not vendored)

From its stated design — a protocol-independent fabric with
plugins for Reticulum, Meshtastic, MeshCore, Nostr and others — it
fits the *host* role this audit needs: one fabric, many radio/IP
transports behind plugins, which is precisely the multi-transport
shape Agent-Mesh cannot grow from WebSocket alone. Fit gaps to
resolve before any dependency: (1) nothing here was verified —
source, licence, maturity and plugin APIs are unreviewed yet;
(2) deployment shape differs — Agent-Mesh is a browser
WebRTC app, while radio plugins imply a host/gateway process, so
RelayFabric would sit beside or behind the browser via a local
gateway, not inside it; (3) identity boundary must hold — fabric
transport identities must bind to, never replace, the canonical
SID/pubkey identity and its signature checks. Verdict: keep as the
leading candidate adapter host; next step is a throwaway spike
(one plugin, likely Nostr, behind the port contract below) with a
capability-declaration test, not adoption.

## Smallest mesh-port contract proposed for next tranche

```ts
interface MeshCapabilities {
  transport: string;                    // e.g. "nostr", "reticulum"
  media: Array<"text" | "audio" | "video">;
  storeForward: { supported: boolean; ttlSec: number };
  maxMessageBytes: number;
  authenticated: boolean;               // transport-level peer auth
}

interface MeshPort {
  capabilities(): Promise<MeshCapabilities>;
  discover(): AsyncIterable<PeerAnnouncement>;  // { peerId, name, caps, expiresAt, endpoints }
  connect(peerId: string): Promise<MeshConnection>;
  send(conn: MeshConnection, frame: MeshFrame): Promise<void>;
  frames(conn: MeshConnection): AsyncIterable<MeshFrame>;
  route(peerId: string, frame: MeshFrame, opts: { ttlSec: number })
    : Promise<"delivered" | "queued" | "unsupported">;
  disconnect(conn: MeshConnection): Promise<void>;
}
// MeshFrame = { kind: "signal"|"text"|"media-offer"|"media-answer"|"hangup",
//               payload: Uint8Array, replyTo?: string, ttlSec?: number }
// peerId is provider-neutral; each adapter binds it to the canonical
// pubkey/SID and asserts that binding before frames are trusted.
```

Rules: capabilities are declared, never inferred; `route` returns
`unsupported` rather than pretending delivery on adapters without
store-and-forward; switching adapters must not change identity,
contacts, or call history.
