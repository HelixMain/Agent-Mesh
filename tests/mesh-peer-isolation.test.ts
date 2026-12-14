import { describe, expect, it } from 'vitest';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import {
  FakeHub,
  FakeMediaPort,
  makeFakeDevice,
  tick,
  type FakeDevice,
} from './helpers/fakeMesh';

// §7B cross-peer leak test: two peers in one room must never receive
// each other's audio, chat or session signals, and one peer's spoofed
// signal must not reach or disturb the other peer.

function setup() {
  const hub = new FakeHub();
  const agent = makeFakeDevice(hub, 'Agent');
  const alice = makeFakeDevice(hub, 'Alice');
  const bob = makeFakeDevice(hub, 'Bob');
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
  agent.transport.connect();
  alice.transport.connect();
  bob.transport.connect();
  return { hub, agent, alice, bob, room, ports, events };
}

async function connectPeer(
  ctx: ReturnType<typeof setup>,
  peer: FakeDevice,
) {
  const { hub, agent, room, ports } = ctx;
  const callId = await room.startCall(peer.peer);
  expect(callId).toBeTruthy();
  peer.transport.send(agent.publicKey, {
    type: 'answer', call_id: callId!, sdp: `answer:${peer.name}`,
    card: peer.card, caps: peer.capabilities,
  });
  await tick(1);
  const port = ports.find((p) => p.callId === callId)!;
  const track = port.simulateRemoteTracks('audio');
  await tick(1);
  return { callId: callId!, port, track };
}

describe('cross-peer isolation', () => {
  it('gives each peer only its own call frames', async () => {
    const ctx = setup();
    const a = await connectPeer(ctx, ctx.alice);
    const b = await connectPeer(ctx, ctx.bob);

    const toAlice = ctx.hub.signalsTo(ctx.alice.publicKey);
    const toBob = ctx.hub.signalsTo(ctx.bob.publicKey);

    // Every frame addressed to a peer belongs to that peer's call only.
    expect(toAlice.length).toBeGreaterThan(0);
    expect(toBob.length).toBeGreaterThan(0);
    expect(toAlice.every((s) => s.payload.call_id === a.callId)).toBe(true);
    expect(toBob.every((s) => s.payload.call_id === b.callId)).toBe(true);
    expect(toAlice.some((s) => s.payload.call_id === b.callId)).toBe(false);
    expect(toBob.some((s) => s.payload.call_id === a.callId)).toBe(false);

    // And no SDP, chat text or candidate leaks across.
    expect(toBob.some((s) => s.payload.sdp?.includes('answer:Alice'))).toBe(false);
    expect(toAlice.some((s) => s.payload.sdp?.includes('answer:Bob'))).toBe(false);
  });

  it('delivers each peer’s audio track only under that peer’s session', async () => {
    const ctx = setup();
    const a = await connectPeer(ctx, ctx.alice);
    const b = await connectPeer(ctx, ctx.bob);

    const audio = ctx.events.filter((e) => e.type === 'audio');
    expect(audio).toHaveLength(2);

    const audioFor = (peerPk: string) => audio.filter((e) => e.type === 'audio' && e.session.peerPk === peerPk);
    expect(audioFor(ctx.alice.publicKey)).toHaveLength(1);
    expect(audioFor(ctx.bob.publicKey)).toHaveLength(1);

    const aliceEvent = audioFor(ctx.alice.publicKey)[0];
    const bobEvent = audioFor(ctx.bob.publicKey)[0];
    expect(aliceEvent.type === 'audio' ? aliceEvent.track : null).toBe(a.track);
    expect(bobEvent.type === 'audio' ? bobEvent.track : null).toBe(b.track);
    // No event carries one peer's session under the other peer's key.
    expect(ctx.room.getSession(a.callId)?.peerPk).toBe(ctx.alice.publicKey);
    expect(ctx.room.getSession(b.callId)?.peerPk).toBe(ctx.bob.publicKey);
  });

  it('keeps chat strictly per session', async () => {
    const ctx = setup();
    const a = await connectPeer(ctx, ctx.alice);
    await connectPeer(ctx, ctx.bob);

    ctx.room.sendChat(ctx.alice.publicKey, 'alice-only');
    ctx.room.sendChat(ctx.bob.publicKey, 'bob-only');
    await tick(1);

    expect(ctx.hub.signalsTo(ctx.alice.publicKey).filter((s) => s.payload.type === 'chat')
      .map((s) => s.payload.text)).toEqual(['alice-only']);
    expect(ctx.hub.signalsTo(ctx.bob.publicKey).filter((s) => s.payload.type === 'chat')
      .map((s) => s.payload.text)).toEqual(['bob-only']);

    ctx.alice.transport.send(ctx.agent.publicKey, {
      type: 'chat', call_id: a.callId, text: 'from-alice',
    });
    await tick(1);
    const inbound = ctx.events.filter((e) => e.type === 'chat' && e.direction === 'in');
    expect(inbound).toHaveLength(1);
    expect(inbound[0].type === 'chat' ? inbound[0].session.peerPk : null).toBe(ctx.alice.publicKey);
    expect(inbound[0].type === 'chat' ? inbound[0].text : null).toBe('from-alice');
  });

  it('does not act on Alice’s signals that name Bob’s call', async () => {
    const ctx = setup();
    const a = await connectPeer(ctx, ctx.alice);
    const b = await connectPeer(ctx, ctx.bob);
    const bobSignalsBefore = ctx.hub.signalsTo(ctx.bob.publicKey).length;

    for (const payload of [
      { type: 'hangup' as const, reason: 'spoof' },
      { type: 'answer' as const, sdp: 'spoof-answer' },
      { type: 'ice' as const, candidate: { candidate: 'spoof' } },
      { type: 'chat' as const, text: 'spoof-chat' },
    ]) {
      ctx.alice.transport.send(ctx.agent.publicKey, { ...payload, call_id: b.callId });
    }
    await tick(1);

    expect(ctx.room.getSession(b.callId)?.state).toBe('connected');
    expect(ctx.room.getSession(a.callId)?.state).toBe('connected');
    expect(ctx.room.getCounters().crosstalkBlocked).toBe(4);
    expect(ctx.hub.signalsTo(ctx.bob.publicKey)).toHaveLength(bobSignalsBefore);
    expect(ctx.events.some((e) => e.type === 'chat' && e.text === 'spoof-chat')).toBe(false);
  });
});
