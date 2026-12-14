import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { MeshRoom } from '../src/services/mesh/room';
import { DEFAULT_REJOIN_WINDOW_MS } from '../src/services/mesh/room';
import { buildSignalEvent, decryptSignalEvent } from '../src/services/nostr';
import { buildNip17SignalEvent } from '../src/services/mesh/nip17';
import { buildAnnouncementEvent, validateAnnouncementEvent } from '../src/services/discovery';
import { NATIVE_CAPABILITIES, MESHENGER_CAPABILITIES } from '../src/services/mesh/types';
import { FakeHub, FakeMediaPort, makeFakeDevice, makeMeshengerDevice, tick } from './helpers/fakeMesh';

// Parity decisions against mesh-voice PORT-AUDIT §4 (ee9167e):
// answer cards, 1-layer Meshenger wire, MKD-20 has no card, caps on the
// answer, and one shared rejoin window.

function setup() {
  const hub = new FakeHub();
  const agent = makeFakeDevice(hub, 'Agent');
  const peer = makeFakeDevice(hub, 'Peer');
  const ports: FakeMediaPort[] = [];
  const events: ReturnType<MeshRoom['onEvent']> extends (cb: infer C) => unknown ? C[] : never[] = [];
  const room = new MeshRoom({
    adapter: agent.adapter,
    selfCard: agent.card,
    createMedia: (args) => {
      const port = new FakeMediaPort(args);
      ports.push(port);
      return port;
    },
    peerRejoinWindowMs: 40,
  });
  room.onEvent((e) => events.push(e));
  room.join();
  agent.transport.connect();
  peer.transport.connect();
  return { hub, agent, peer, room, ports, events };
}

async function dial(ctx: ReturnType<typeof setup>) {
  const callId = await ctx.room.startCall(ctx.peer.peer);
  expect(callId).toBeTruthy();
  return callId!;
}

describe('parity 1: the callee card rides on the answer', () => {
  it('refuses an answer with no card before audio', async () => {
    const ctx = setup();
    const callId = await dial(ctx);
    ctx.peer.transport.send(ctx.agent.publicKey, { type: 'answer', call_id: callId, sdp: 'sdp' });
    await tick(1);
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(ctx.ports[0].closed).toBe(true);
    expect(ctx.room.getCounters().refused).toBe(1);
    expect(ctx.events.some((e) => e.type === 'refused' && /card/.test(e.reason))).toBe(true);
  });

  it('accepts a valid answer card and reads capabilities from the answer', async () => {
    const ctx = setup();
    const callId = await dial(ctx);
    const narrowed = { ...NATIVE_CAPABILITIES, chat: false, videoReceive: false };
    ctx.peer.transport.send(ctx.agent.publicKey, {
      type: 'answer', call_id: callId, sdp: 'sdp', card: ctx.peer.card, caps: narrowed,
    });
    await tick(1);
    const session = ctx.room.getSession(callId);
    expect(session).not.toBeNull();
    expect(session?.capabilities.chat).toBe(false);
    // We may only send video if the callee can receive it.
    expect(session?.capabilities.videoSend).toBe(false);
    expect(session?.capabilities.videoReceive).toBe(true);
    expect(ctx.room.sendChat(ctx.peer.publicKey, 'should not send')).toBe(false);
  });

  it('refuses an answer card from another identity', async () => {
    const ctx = setup();
    const stranger = makeFakeDevice(ctx.hub, 'Stranger');
    const callId = await dial(ctx);
    ctx.peer.transport.send(ctx.agent.publicKey, {
      type: 'answer', call_id: callId, sdp: 'sdp', card: stranger.card,
    });
    await tick(1);
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(ctx.room.getCounters().refused).toBe(1);
  });
});

describe('parity 2: Meshenger door is 1-layer on the wire', () => {
  it('reads both 1-layer and 3-layer inbound shapes', () => {
    const senderSk = generateSecretKey();
    const recipientSk = generateSecretKey();
    const senderPk = getPublicKey(senderSk);
    const recipientPk = getPublicKey(recipientSk);
    const payload = { type: 'offer' as const, call_id: 'c-1', sdp: 'sdp' };

    const oneLayer = buildSignalEvent(senderSk, recipientPk, JSON.stringify(payload));
    const opened1 = decryptSignalEvent(oneLayer as never, recipientSk);
    expect(opened1.senderPk).toBe(senderPk);
    expect(JSON.parse(opened1.plaintext).call_id).toBe('c-1');

    const threeLayer = buildNip17SignalEvent(senderSk, recipientPk, payload);
    const opened3 = decryptSignalEvent(threeLayer, recipientSk);
    expect(opened3.senderPk).toBe(senderPk);
    expect(JSON.parse(opened3.plaintext).call_id).toBe('c-1');
  });

  it('declares spoken+text chat and no trickle on the Meshenger door', () => {
    const mv = makeMeshengerDevice(new FakeHub(), 'MV');
    expect(mv.adapter.capabilities).toMatchObject({
      audio: true, chat: true, trickleIce: false, videoSend: false, storeAndForward: false,
    });
    expect(MESHENGER_CAPABILITIES.trickleIce).toBe(false);
  });
});

describe('parity 3: MKD-20 announcements carry no card', () => {
  it('keeps the announcement payload strict and card-free', () => {
    const sk = generateSecretKey();
    const event = buildAnnouncementEvent(sk, { name: 'Peer', relays: ['wss://relay.primal.net'] });
    const content = JSON.parse(event.content) as Record<string, unknown>;
    expect(Object.keys(content).sort()).toEqual(['name', 'pubkey', 'relays', 'ts', 'v']);
    expect(content.card).toBeUndefined();
    const peer = validateAnnouncementEvent(event);
    expect(peer).not.toBeNull();
    expect((peer as unknown as Record<string, unknown>).card).toBeUndefined();
  });
});

describe('parity 6: one rejoin window for both sides', () => {
  it('uses the shared 60 s window', () => {
    expect(DEFAULT_REJOIN_WINDOW_MS).toBe(60_000);
  });
});
