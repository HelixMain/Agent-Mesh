/**
 * §14 failure recovery: the two failures this repo really has, proven
 * as named degradations with a recovery, not silent success.
 *
 *  1. The signalling relay is unreachable at startup. The app must
 *     report disconnected, refuse to send, retry, and reconnect.
 *  2. A Card Genesis is expired or tampered. The mesh room must refuse
 *     it by name before a media object exists, then accept a freshly
 *     issued card once the condition clears.
 *
 * No product behaviour is added here; the assertions pin what ships.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { NostrRelay } from '../src/services/nostr';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import { buildCardGenesis, secp256k1Signer } from '../src/services/mesh/card';
import { NATIVE_CAPABILITIES } from '../src/services/mesh/types';
import type { MeshCardGenesis } from '../src/services/mesh/types';
import {
  FakeHub,
  FakeMediaPort,
  makeFakeDevice,
  tick,
  type FakeDevice,
} from './helpers/fakeMesh';

const nowSec = () => Math.floor(Date.now() / 1000);

// ── a controllable WebSocket for the relay-startup case ───────────────

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(String(data));
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }

  /** The relay becomes reachable. */
  simulateOpen(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  /** The relay refuses or drops the connection. */
  simulateFailure(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onerror?.();
    this.onclose?.();
  }
}

describe('failure recovery: relay unreachable at startup', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reports disconnected, refuses sends, retries and reconnects', () => {
    const relay = new NostrRelay('wss://down.test', generateSecretKey());
    const statuses: boolean[] = [];
    relay.onStatusChange((connected) => statuses.push(connected));

    relay.connect();
    expect(FakeSocket.instances).toHaveLength(1);
    expect(relay.isConnected).toBe(false);

    // While down, sending fails loudly (false), it does not pretend.
    const peerPk = getPublicKey(generateSecretKey());
    expect(relay.sendSignal(peerPk, { type: 'offer', call_id: 'c1', sdp: 'v=0' })).toBe(false);

    FakeSocket.instances[0].simulateFailure();
    expect(statuses).toEqual([false]);
    expect(relay.isConnected).toBe(false);

    // The documented reconnect backoff (2 s first attempt) creates a new socket.
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(relay.isConnected).toBe(false);

    // Condition clears: the relay accepts us, status flips, sending works.
    FakeSocket.instances[1].simulateOpen();
    expect(statuses).toEqual([false, true]);
    expect(relay.isConnected).toBe(true);
    expect(relay.sendSignal(peerPk, { type: 'offer', call_id: 'c1', sdp: 'v=0' })).toBe(true);
    // The first frame after open is the REQ subscription; the event follows.
    expect(FakeSocket.instances[1].sent.some((frame) => frame.includes('"EVENT"'))).toBe(true);

    relay.disconnect();
    expect(relay.isConnected).toBe(false);
  });
});

// ── Card Genesis rejection at the room door ───────────────────────────

function cardFor(
  device: FakeDevice,
  overrides: { expiry?: number; relays?: string[] } = {},
): MeshCardGenesis {
  const signer = secp256k1Signer(device.secretKey);
  return buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol: 'agent-mesh-native',
    abilities: NATIVE_CAPABILITIES,
    relays: overrides.relays ?? ['wss://relay.test'],
    expiry: overrides.expiry ?? nowSec() + 600,
  }, signer);
}

function setupRoom() {
  const hub = new FakeHub();
  const agent = makeFakeDevice(hub, 'Agent');
  const peer = makeFakeDevice(hub, 'Peer');
  const ports: FakeMediaPort[] = [];
  const events: MeshRoomEvent[] = [];

  const room = new MeshRoom({
    adapter: agent.adapter,
    selfCard: agent.card,
    createMedia: (args) => {
      const port = new FakeMediaPort(args);
      ports.push(port);
      return port;
    },
  });
  room.onEvent((e) => events.push(e));
  room.join();
  peer.transport.connect();
  agent.transport.connect();

  return { agent, peer, room, ports, events };
}

function refusals(events: MeshRoomEvent[]) {
  return events.filter((e): e is Extract<MeshRoomEvent, { type: 'refused' }> => e.type === 'refused');
}

describe('failure recovery: expired or tampered Card Genesis', () => {
  it('refuses by name before media and accepts a fresh card once it clears', async () => {
    const { agent, peer, room, ports, events } = setupRoom();

    // Expired card: named refusal, no peer connection created.
    peer.transport.send(agent.publicKey, {
      type: 'offer',
      call_id: 'expired-call',
      sdp: 'v=0 fake',
      card: cardFor(peer, { expiry: nowSec() - 1 }),
      caps: NATIVE_CAPABILITIES,
    });
    await tick(1);
    expect(ports).toHaveLength(0);
    expect(room.getSession('expired-call')).toBeNull();
    expect(refusals(events).map((e) => e.reason)).toContain('card expired');

    // Tampered card: fingerprint no longer matches its body, still no media.
    peer.transport.send(agent.publicKey, {
      type: 'offer',
      call_id: 'tampered-call',
      sdp: 'v=0 fake',
      card: { ...cardFor(peer), relays: ['wss://evil.test'] },
      caps: NATIVE_CAPABILITIES,
    });
    await tick(1);
    expect(ports).toHaveLength(0);
    expect(room.getSession('tampered-call')).toBeNull();
    expect(refusals(events).some((e) => /fingerprint/.test(e.reason))).toBe(true);

    // The condition clears: a freshly issued, correctly signed card is accepted.
    peer.transport.send(agent.publicKey, {
      type: 'offer',
      call_id: 'fresh-call',
      sdp: 'v=0 fake',
      card: cardFor(peer),
      caps: NATIVE_CAPABILITIES,
    });
    await tick(1);
    expect(ports).toHaveLength(1);
    expect(room.getSession('fresh-call')).not.toBeNull();
    expect(refusals(events)).toHaveLength(2); // only the two bad cards
  });
});
