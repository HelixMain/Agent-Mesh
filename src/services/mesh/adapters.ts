/**
 * Two implementations of the shared mesh adapter (WAVE 1, 7B):
 * Agent-Mesh native (1-layer kind:1059, trickle ICE, data-channel
 * chat) and Meshenger compatible (Ed25519-issued Card Genesis,
 * 3-layer NIP-17 outbound, SDP-carried candidates, no chat).
 *
 * Both share one signalling core. The only protocol differences are
 * the outbound wrap and the declared capabilities, so a door can
 * never silently promise something it cannot do.
 */

import type {
  InboundMeshSignal,
  MeshAdapter,
  MeshAuthResult,
  MeshCapabilities,
  MeshCardGenesis,
  MeshDiscovery,
  MeshPeer,
  MeshProtocol,
  MeshSignalPayload,
  MeshTransport,
} from './types';
import { MESHENGER_CAPABILITIES, NATIVE_CAPABILITIES } from './types';
import { verifyCardGenesis } from './card';

abstract class BaseMeshAdapter implements MeshAdapter {
  constructor(
    protected readonly transport: MeshTransport,
    protected readonly discovery: MeshDiscovery,
    readonly protocol: MeshProtocol,
    readonly capabilities: MeshCapabilities,
  ) {}

  discover(): MeshPeer[] {
    return this.discovery.list().filter((p) => p.protocol === this.protocol);
  }

  onPeer(cb: (peer: MeshPeer) => void): () => void {
    return this.discovery.onPeer((p) => {
      if (p.protocol === this.protocol) cb(p);
    });
  }

  authenticate(
    peer: MeshPeer | null,
    proof: { senderPk: string; card?: MeshCardGenesis },
  ): MeshAuthResult {
    return verifyCardGenesis(proof.card, {
      senderPk: proof.senderPk,
      protocol: this.protocol,
      expectedFingerprint: peer?.card?.fingerprint,
    });
  }

  protected wrap(): 'plain' | 'nip17' {
    return this.protocol === 'meshenger-compat' ? 'nip17' : 'plain';
  }

  offer(peer: MeshPeer, callId: string, sdp: string, proof?: { card?: MeshCardGenesis }): boolean {
    return this.transport.send(peer.publicKey, {
      type: 'offer',
      call_id: callId,
      sdp,
      card: proof?.card,
      caps: this.capabilities,
    }, { wrap: this.wrap() });
  }

  answer(peer: MeshPeer, callId: string, sdp: string): boolean {
    return this.transport.send(peer.publicKey, {
      type: 'answer',
      call_id: callId,
      sdp,
    }, { wrap: this.wrap() });
  }

  sendChat(peer: MeshPeer, callId: string, text: string): boolean {
    if (!this.capabilities.chat) return false;
    return this.transport.send(peer.publicKey, {
      type: 'chat',
      call_id: callId,
      text,
    }, { wrap: this.wrap() });
  }

  sendCandidate(peer: MeshPeer, callId: string, candidate: RTCIceCandidateInit): boolean {
    if (!this.capabilities.trickleIce) return false;
    return this.transport.send(peer.publicKey, {
      type: 'ice',
      call_id: callId,
      candidate,
    }, { wrap: this.wrap() });
  }

  hangup(peer: MeshPeer, callId: string, reason = 'bye'): void {
    this.transport.send(peer.publicKey, {
      type: 'hangup',
      call_id: callId,
      reason,
    }, { wrap: this.wrap() });
  }

  onSignal(cb: (s: InboundMeshSignal) => void): () => void {
    return this.transport.onSignal(cb);
  }

  onStatus(cb: (connected: boolean) => void): () => void {
    return this.transport.onStatus(cb);
  }

  /** Payload shape check shared by the room and the adapters. */
  static isSignal(value: unknown): value is MeshSignalPayload {
    if (!value || typeof value !== 'object') return false;
    const s = value as Record<string, unknown>;
    return typeof s.call_id === 'string'
      && s.call_id.length > 0
      && ['offer', 'answer', 'ice', 'hangup', 'chat'].includes(String(s.type));
  }

  close(): void {
    this.transport.close();
  }
}

export class NativeMeshAdapter extends BaseMeshAdapter {
  constructor(transport: MeshTransport, discovery: MeshDiscovery) {
    super(transport, discovery, 'agent-mesh-native', NATIVE_CAPABILITIES);
  }
}

export class MeshengerMeshAdapter extends BaseMeshAdapter {
  constructor(transport: MeshTransport, discovery: MeshDiscovery) {
    super(transport, discovery, 'meshenger-compat', MESHENGER_CAPABILITIES);
  }
}

export function createMeshAdapter(
  protocol: MeshProtocol,
  transport: MeshTransport,
  discovery: MeshDiscovery,
): MeshAdapter {
  return protocol === 'meshenger-compat'
    ? new MeshengerMeshAdapter(transport, discovery)
    : new NativeMeshAdapter(transport, discovery);
}
