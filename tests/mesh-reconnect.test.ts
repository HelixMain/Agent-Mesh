import { describe, expect, it } from 'vitest';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import {
  FakeHub,
  FakeMediaPort,
  makeFakeDevice,
  tick,
} from './helpers/fakeMesh';

function setup() {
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
    peerRejoinWindowMs: 40,
  });
  room.onEvent((e) => events.push(e));
  room.join();
  peer.transport.connect();
  agent.transport.connect();
  return { hub, agent, peer, room, ports, events };
}

async function liveCall(ctx: ReturnType<typeof setup>) {
  const { hub, peer, room, ports, agent } = ctx;
  const callId = await room.startCall(peer.peer);
  expect(callId).toBeTruthy();
  peer.transport.send(agent.publicKey, {
    type: 'answer', call_id: callId!, sdp: 'sdp',
    card: peer.card, caps: peer.capabilities,
  });
  await tick(1);
  const port = ports.find((p) => p.callId === callId)!;
  port.simulateRemoteTracks('audio');
  await tick(1);
  expect(room.getSession(callId!)?.state).toBe('connected');
  expect(hub.signalsTo(peer.publicKey).length).toBeGreaterThan(0);
  return { callId: callId!, port };
}

describe('degraded network and reconnect', () => {
  it('keeps media alive through a relay drop and recovers signalling', async () => {
    const ctx = setup();
    const { callId, port } = await liveCall(ctx);

    ctx.hub.sever();
    await tick(1);
    expect(ctx.room.getSession(callId)?.state).toBe('degraded');
    expect(port.closed).toBe(false); // media is peer-to-peer, not relayed

    // Chat while the relay is down is queued, not silently lost.
    expect(ctx.room.sendChat(ctx.peer.publicKey, 'still here?')).toBe(false);
    expect(ctx.events.some((e) => e.type === 'chat-queued')).toBe(true);
    const chatsWhileDown = ctx.hub.signalsTo(ctx.peer.publicKey)
      .filter((s) => s.payload.type === 'chat');
    expect(chatsWhileDown).toHaveLength(0);

    ctx.hub.restore();
    await tick(1);
    expect(ctx.room.getSession(callId)?.state).toBe('connected');
    const chatsAfter = ctx.hub.signalsTo(ctx.peer.publicKey)
      .filter((s) => s.payload.type === 'chat');
    expect(chatsAfter).toHaveLength(1);
    expect(chatsAfter[0].payload.text).toBe('still here?');

    // A second reconnect must not re-deliver the same queued message.
    ctx.hub.sever();
    await tick(1);
    ctx.hub.restore();
    await tick(1);
    expect(ctx.hub.signalsTo(ctx.peer.publicKey).filter((s) => s.payload.type === 'chat'))
      .toHaveLength(1);
  });

  it('resumes a session when the peer rejoins inside the window', async () => {
    const ctx = setup();
    const call = await liveCall(ctx);

    ctx.room.handlePeerLost(ctx.peer.publicKey);
    await tick(1);
    expect(ctx.room.getSession(call.callId)?.state).toBe('reconnecting');

    ctx.agent.discovery.seen(ctx.peer.peer);
    await tick(1);
    expect(ctx.room.getSession(call.callId)?.state).toBe('connected');
    expect(ctx.room.getSession(call.callId)?.callId).toBe(call.callId);
  });

  it('ends the session when the peer stays gone past the window', async () => {
    const ctx = setup();
    const { callId, port } = await liveCall(ctx);

    ctx.room.handlePeerLost(ctx.peer.publicKey);
    await tick(1);
    expect(ctx.room.getSession(callId)?.state).toBe('reconnecting');

    await tick(80);
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(port.closed).toBe(true);
    expect(ctx.events.some((e) => e.type === 'session' && e.session.state === 'ended')).toBe(true);
  });

  it('acts on exactly one answer and ignores duplicates', async () => {
    const ctx = setup();
    const callId = await ctx.room.startCall(ctx.peer.peer);
    expect(callId).toBeTruthy();
    const answer = {
      type: 'answer' as const, call_id: callId!, sdp: 'sdp',
      card: ctx.peer.card, caps: ctx.peer.capabilities,
    };

    ctx.peer.transport.send(ctx.agent.publicKey, answer);
    ctx.peer.transport.send(ctx.agent.publicKey, answer);
    await tick(1);

    expect(ctx.room.getCounters().answersActedOn).toBe(1);
    expect(ctx.room.getCounters().duplicateAnswersIgnored).toBe(1);
  });
});
