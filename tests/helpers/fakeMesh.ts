/**
 * Fake-device harness for mesh adapter/room tests: a shared in-memory
 * relay ("hub"), fake signalling transports, fake discovery and fake
 * media ports. No browser, no network, no fake camera.
 */

import {
  NATIVE_CAPABILITIES,
  MESHENGER_CAPABILITIES,
  type MeshCapabilities,
  type MeshDiscovery,
  type MeshMediaPort,
  type MeshPeer,
  type MeshSignalPayload,
  type MeshTransport,
  type InboundMeshSignal,
} from '../../src/services/mesh/types';
import { NativeMeshAdapter, MeshengerMeshAdapter } from '../../src/services/mesh/adapters';
import { buildCardGenesis, buildBoundCardGenesis, secp256k1Signer } from '../../src/services/mesh/card';
import { generateSecretKey, getPublicKey } from 'nostr-tools';

export interface SentSignal {
  from: string;
  to: string;
  payload: MeshSignalPayload;
  wrap?: string;
}

export class FakeHub {
  down = false;
  readonly sent: SentSignal[] = [];
  private readonly devices = new Map<string, FakeTransport>();

  register(pk: string, transport: FakeTransport): void {
    this.devices.set(pk.toLowerCase(), transport);
  }

  deliver(from: string, to: string, payload: MeshSignalPayload, wrap?: string): boolean {
    this.sent.push({ from: from.toLowerCase(), to: to.toLowerCase(), payload, wrap });
    if (this.down) return false;
    const target = this.devices.get(to.toLowerCase());
    if (!target) return false;
    target.receive(from.toLowerCase(), payload);
    return true;
  }

  /** Relay connection severed for everyone. */
  sever(): void {
    this.down = true;
    this.devices.forEach((d) => d.forceDisconnected());
  }

  restore(): void {
    this.down = false;
    this.devices.forEach((d) => d.forceConnected());
  }

  signalsTo(pk: string): SentSignal[] {
    return this.sent.filter((s) => s.to === pk.toLowerCase());
  }
}

export class FakeTransport implements MeshTransport {
  readonly sent: SentSignal[] = [];
  private connected = false;
  private signalHandlers: Array<(s: InboundMeshSignal) => void> = [];
  private statusHandlers: Array<(c: boolean) => void> = [];

  constructor(private readonly hub: FakeHub, readonly publicKey: string) {
    hub.register(publicKey, this);
  }

  get isConnected(): boolean {
    return this.connected;
  }

  connect(): void {
    this.connected = true;
    this.statusHandlers.forEach((h) => h(true));
  }

  close(): void {
    this.connected = false;
  }

  send(recipientPk: string, payload: MeshSignalPayload, options?: { wrap?: 'plain' | 'nip17' }): boolean {
    if (!this.connected || this.hub.down) return false;
    return this.hub.deliver(this.publicKey, recipientPk, payload, options?.wrap);
  }

  onSignal(cb: (s: InboundMeshSignal) => void): () => void {
    this.signalHandlers.push(cb);
    return () => {
      const i = this.signalHandlers.indexOf(cb);
      if (i >= 0) this.signalHandlers.splice(i, 1);
    };
  }

  onStatus(cb: (connected: boolean) => void): () => void {
    this.statusHandlers.push(cb);
    return () => {
      const i = this.statusHandlers.indexOf(cb);
      if (i >= 0) this.statusHandlers.splice(i, 1);
    };
  }

  receive(from: string, payload: MeshSignalPayload): void {
    this.signalHandlers.forEach((h) => h({ signal: payload, senderPk: from }));
  }

  forceDisconnected(): void {
    this.connected = false;
    this.statusHandlers.forEach((h) => h(false));
  }

  forceConnected(): void {
    this.connected = true;
    this.statusHandlers.forEach((h) => h(true));
  }
}

export class FakeDiscovery implements MeshDiscovery {
  private peers = new Map<string, MeshPeer>();
  private handlers: Array<(p: MeshPeer) => void> = [];

  list(): MeshPeer[] {
    return [...this.peers.values()];
  }

  onPeer(cb: (peer: MeshPeer) => void): () => void {
    this.handlers.push(cb);
    return () => {
      const i = this.handlers.indexOf(cb);
      if (i >= 0) this.handlers.splice(i, 1);
    };
  }

  seen(peer: MeshPeer): void {
    this.peers.set(peer.publicKey, peer);
    this.handlers.forEach((h) => h(peer));
  }

  forget(pk: string): void {
    this.peers.delete(pk);
  }
}

let trackSeq = 0;

export class FakeMediaPort implements MeshMediaPort {
  readonly callId: string;
  readonly peerPk: string;
  readonly role: string;
  closed = false;
  localAudio: unknown[] = [];
  localVideo: unknown[] = [];
  offerCount = 0;
  answerCount = 0;
  answered = false;
  candidates: RTCIceCandidateInit[] = [];
  private trackHandlers: Array<(t: MediaStreamTrack) => void> = [];
  private candidateHandlers: Array<(c: RTCIceCandidateInit) => void> = [];

  constructor(args: { callId: string; peerPk: string; role: string }) {
    this.callId = args.callId;
    this.peerPk = args.peerPk;
    this.role = args.role;
  }

  async createOffer(): Promise<string> {
    this.offerCount++;
    return `offer-sdp:${this.callId}`;
  }

  async acceptOfferAndAnswer(sdp: string): Promise<string> {
    this.answerCount++;
    this.answered = true;
    return `answer-sdp:${this.callId}:${sdp.length}`;
  }

  async acceptAnswer(_sdp: string): Promise<void> {
    this.answered = true;
  }

  async addRemoteCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.candidates.push(candidate);
  }

  attachLocalAudio(track: MediaStreamTrack): void {
    this.localAudio.push(track);
  }

  attachLocalVideo(track: MediaStreamTrack): void {
    this.localVideo.push(track);
  }

  onRemoteTrack(cb: (track: MediaStreamTrack) => void): () => void {
    this.trackHandlers.push(cb);
    return () => {
      const i = this.trackHandlers.indexOf(cb);
      if (i >= 0) this.trackHandlers.splice(i, 1);
    };
  }

  onLocalCandidate(cb: (c: RTCIceCandidateInit) => void): () => void {
    this.candidateHandlers.push(cb);
    return () => {
      const i = this.candidateHandlers.indexOf(cb);
      if (i >= 0) this.candidateHandlers.splice(i, 1);
    };
  }

  simulateRemoteTracks(kind: 'audio' | 'video' = 'audio'): MediaStreamTrack {
    trackSeq++;
    const track = { kind, id: `${kind}-${trackSeq}` } as unknown as MediaStreamTrack;
    this.trackHandlers.forEach((h) => h(track));
    return track;
  }

  emitCandidate(candidate: RTCIceCandidateInit): void {
    this.candidateHandlers.forEach((h) => h(candidate));
  }

  close(): void {
    this.closed = true;
  }
}

export interface FakeDevice {
  name: string;
  secretKey: string;
  publicKey: string;
  card: ReturnType<typeof buildCardGenesis>;
  transport: FakeTransport;
  discovery: FakeDiscovery;
  adapter: NativeMeshAdapter | MeshengerMeshAdapter;
  protocol: 'agent-mesh-native' | 'meshenger-compat';
  capabilities: MeshCapabilities;
  peer: MeshPeer;
}

function makeCard(secretKey: string, protocol: 'agent-mesh-native' | 'meshenger-compat', capabilities: MeshCapabilities) {
  const signer = secp256k1Signer(secretKey);
  return buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol,
    abilities: capabilities,
    relays: ['wss://relay.test'],
    expiry: Math.floor(Date.now() / 1000) + 3600,
  }, signer);
}

export function makeFakeDevice(
  hub: FakeHub,
  name: string,
  opts: { protocol?: 'agent-mesh-native' | 'meshenger-compat'; capabilities?: MeshCapabilities } = {},
): FakeDevice {
  const protocol = opts.protocol ?? 'agent-mesh-native';
  const capabilities = opts.capabilities
    ?? (protocol === 'meshenger-compat' ? MESHENGER_CAPABILITIES : NATIVE_CAPABILITIES);
  const secretKey = bytesToHex(generateSecretKey());
  const publicKey = getPublicKey(hexToBytes(secretKey));
  const transport = new FakeTransport(hub, publicKey);
  const discovery = new FakeDiscovery();
  const adapter = protocol === 'meshenger-compat'
    ? new MeshengerMeshAdapter(transport, discovery)
    : new NativeMeshAdapter(transport, discovery);
  const card = makeCard(secretKey, protocol, capabilities);
  const peer: MeshPeer = {
    publicKey,
    protocol,
    name,
    relays: ['wss://relay.test'],
    capabilities,
    card,
  };
  return { name, secretKey, publicKey, card, transport, discovery, adapter, protocol, capabilities, peer };
}

/** A Mesh-Voice style device: Ed25519 identity issuing the card, binding the Nostr key. */
export function makeMeshengerDevice(hub: FakeHub, name: string): FakeDevice {
  const nostrSecretKey = bytesToHex(generateSecretKey());
  const nostrPublicKey = getPublicKey(hexToBytes(nostrSecretKey));
  const edSeed = new Uint8Array(32);
  crypto.getRandomValues(edSeed);
  const card = buildBoundCardGenesis({
    ed25519SecretKey: edSeed,
    nostrPublicKey,
    abilities: MESHENGER_CAPABILITIES,
    relays: ['wss://relay.test'],
    expiry: Math.floor(Date.now() / 1000) + 3600,
  });
  const transport = new FakeTransport(hub, nostrPublicKey);
  const discovery = new FakeDiscovery();
  const adapter = new MeshengerMeshAdapter(transport, discovery);
  const peer: MeshPeer = {
    publicKey: nostrPublicKey,
    protocol: 'meshenger-compat',
    name,
    relays: ['wss://relay.test'],
    capabilities: MESHENGER_CAPABILITIES,
    card,
  };
  return {
    name,
    secretKey: nostrSecretKey,
    publicKey: nostrPublicKey,
    card,
    transport,
    discovery,
    adapter,
    protocol: 'meshenger-compat',
    capabilities: MESHENGER_CAPABILITIES,
    peer,
  };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
