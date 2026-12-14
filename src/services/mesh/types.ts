/**
 * Shared mesh adapter contract (WAVE 1, section 7B).
 *
 * One interface, one implementation per signalling protocol:
 *  - `agent-mesh-native`: this repo's own browser door. secp256k1
 *    identity, 1-layer kind:1059 signals, trickled ICE, in-call chat
 *    over an SCTP data channel.
 *  - `meshenger-compat`: the Meshenger / Mesh-Voice door. Same Nostr
 *    relay wire, but an Ed25519 device identity issues the Card
 *    Genesis, outbound signals are 3-layer NIP-17 gift wraps, ICE
 *    candidates travel inside the SDP (no trickle), and there is no
 *    data-channel chat.
 *
 * Media itself is always WebRTC; the adapter owns signalling,
 * discovery, authentication and capability negotiation, while a
 * MeshMediaPort owns the peer connection. That split keeps the
 * signalling layer unit-testable with fake devices and lets a future
 * non-WebRTC radio implement the same port.
 *
 * Shipped defaults are untouched: nothing in the existing UI imports
 * this module yet, it is the foundation the next tranche wires in.
 */

export type MeshProtocol = 'agent-mesh-native' | 'meshenger-compat';

/** What a door can actually do. A text-only radio must report audio: false. */
export interface MeshCapabilities {
  audio: boolean;
 /** Can send live video outward. */
  videoSend: boolean;
  /** Can accept live video inward. */
  videoReceive: boolean;
  /** In-call text chat over the signalling channel. */
  chat: boolean;
  /** Trickle ICE; false means candidates arrive inside the SDP. */
  trickleIce: boolean;
  /** Store and forward for offline peers. */
  storeAndForward: boolean;
}

export const NATIVE_CAPABILITIES: MeshCapabilities = {
  audio: true,
  videoSend: true,
  videoReceive: true,
  chat: true,
  trickleIce: true,
  storeAndForward: false,
};

/**
 * Mesh-Voice answers with candidates in the SDP and drains inbound video
 * (no avatar camera). Chat is true: since mesh-voice c53146c Layer-2 chat
 * is answered spoken + textual. The door sends and accepts 1-layer
 * kind:1059; 3-layer NIP-17 remains accepted inbound for older peers.
 */
export const MESHENGER_CAPABILITIES: MeshCapabilities = {
  audio: true,
  videoSend: false,
  videoReceive: true,
  chat: true,
  trickleIce: false,
  storeAndForward: false,
};

export interface MeshPeer {
  /** Signalling identity on this door (secp256k1 x-only hex). */
  publicKey: string;
  protocol: MeshProtocol;
  name?: string;
  relays: string[];
  capabilities: MeshCapabilities;
  /** Signed Card Genesis, when the peer announced one. */
  card?: MeshCardGenesis;
  lastSeen?: number;
}

export interface MeshSignalPayload {
  type: 'offer' | 'answer' | 'ice' | 'hangup' | 'chat';
  call_id: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit;
  reason?: string;
  text?: string;
  /** Signed Card Genesis proof; required before a peer counts as authenticated. */
  card?: MeshCardGenesis;
  /** Capabilities the sender declares for this session. */
  caps?: MeshCapabilities;
}

export interface InboundMeshSignal {
  signal: MeshSignalPayload;
  senderPk: string;
}

export interface MeshAuthResult {
  ok: boolean;
  reason?: string;
  /** Signal identity the card authorises on this door. */
  peerPk?: string;
  fingerprint?: string;
}

/** Signalling transport: a relay socket, a radio link, anything. */
export interface MeshTransport {
  readonly isConnected: boolean;
  connect(): void;
  close(): void;
  send(
    recipientPk: string,
    payload: MeshSignalPayload,
    options?: { wrap?: 'plain' | 'nip17' },
  ): boolean;
  onSignal(cb: (s: InboundMeshSignal) => void): () => void;
  onStatus(cb: (connected: boolean) => void): () => void;
}

export interface MeshDiscovery {
  list(): MeshPeer[];
  onPeer(cb: (peer: MeshPeer) => void): () => void;
}

export type MeshCallRole = 'caller' | 'callee';

/** The media half of the door. WebRTC today, any radio tomorrow. */
export interface MeshMediaPort {
  createOffer(opts: { audio: boolean; video: boolean }): Promise<string>;
  acceptOfferAndAnswer(sdp: string): Promise<string>;
  acceptAnswer(sdp: string): Promise<void>;
  addRemoteCandidate(candidate: RTCIceCandidateInit): Promise<void>;
  attachLocalAudio(track: MediaStreamTrack): void;
  attachLocalVideo(track: MediaStreamTrack): void;
  onRemoteTrack(cb: (track: MediaStreamTrack) => void): () => void;
  /** Local ICE candidates, when the protocol trickles. */
  onLocalCandidate(cb: (candidate: RTCIceCandidateInit) => void): () => void;
  close(): void;
}

export interface MeshAdapter {
  readonly protocol: MeshProtocol;
  readonly capabilities: MeshCapabilities;
  discover(): MeshPeer[];
  onPeer(cb: (peer: MeshPeer) => void): () => void;
  /** Verify the peer's Card Genesis before any media is created. */
  authenticate(peer: MeshPeer | null, proof: { senderPk: string; card?: MeshCardGenesis }): MeshAuthResult;
  offer(peer: MeshPeer, callId: string, sdp: string, proof?: { card?: MeshCardGenesis }): boolean;
  answer(peer: MeshPeer, callId: string, sdp: string, proof?: { card?: MeshCardGenesis }): boolean;
  sendChat(peer: MeshPeer, callId: string, text: string): boolean;
  sendCandidate(peer: MeshPeer, callId: string, candidate: RTCIceCandidateInit): boolean;
  hangup(peer: MeshPeer, callId: string, reason?: string): void;
  onSignal(cb: (s: InboundMeshSignal) => void): () => void;
  onStatus(cb: (connected: boolean) => void): () => void;
  close(): void;
}

/**
 * Card Genesis (v1): a signed, expiring identity card whose
 * `fingerprint` is SHA-256 over the canonical body. It binds the
 * door identity (and, for an Ed25519 device identity, the bound
 * secp256k1 Nostr key) so a caller cannot relabel a stranger's event
 * as a known peer.
 */
export type MeshCurve = 'secp256k1' | 'ed25519';

export interface CardBinding {
  curve: MeshCurve;
  protocol: MeshProtocol;
  public_key: string;
  /** Issuer signature over the canonical binding statement bytes. */
  proof: string;
  /** Optional signed SID/CARD reference (Mesh-Voice character identity). */
  sid_id?: string;
  card_id?: string;
  acting_hash?: string;
}

export interface MeshCardGenesis {
  v: 1;
  /** Curve of the issuing identity. */
  curve: MeshCurve;
  /** Issuer public key hex on `curve`. */
  identity: string;
  protocol: MeshProtocol;
  abilities: MeshCapabilities;
  relays: string[];
  issued_at: number;
  expiry: number;
  /** Other keys the issuer vouches for (e.g. nostr key under an Ed25519 identity). */
  bindings: CardBinding[];
  /** SHA-256 of the canonical body (everything except fingerprint/signature). */
  fingerprint: string;
  /** Issuer signature over SHA-256 of the canonical body. */
  signature: string;
}

export interface CardSigner {
  curve: MeshCurve;
  publicKey: string;
  /** Sign a 32-byte digest, returning hex. */
  sign(digest: Uint8Array): string;
}

/** Minimum capability set for a live audio call. */
export function intersectCapabilities(
  a: MeshCapabilities,
  b: MeshCapabilities,
): MeshCapabilities {
  return {
    audio: a.audio && b.audio,
    videoSend: a.videoSend && b.videoReceive,
    videoReceive: a.videoReceive && b.videoSend,
    chat: a.chat && b.chat,
    trickleIce: a.trickleIce && b.trickleIce,
    storeAndForward: a.storeAndForward && b.storeAndForward,
  };
}

export function supportsLiveAudio(caps: MeshCapabilities): boolean {
  return caps.audio === true;
}
