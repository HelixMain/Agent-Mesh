import { describe, expect, it } from 'vitest';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import {
  FakeHub,
  FakeMediaPort,
  makeFakeDevice,
  tick,
  type FakeDevice,
} from './helpers/fakeMesh';

// Multi-peer room: four peers (Mesh-Voice holds 4 concurrent sessions),
// one agent endpoint, one room. Audio, chat and replies route strictly
// per peer.

function makeAgentRoom(hub: FakeHub) {
  const agent = makeFakeDevice(hub, 'Agent');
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
  return { agent, room, ports, events };
}

async function connectPeer(
  hub: FakeHub,
  room: MeshRoom,
  ports: FakeMediaPort[],
  peer: FakeDevice,
) {
  const callId = await room.startCall(peer.peer);
  expect(callId).toBeTruthy();
  const offer = hub.signalsTo(peer.publicKey).at(-1);
  expect(offer?.payload.type).toBe('offer');
  // The peer answers the offer (fake device, no media stack).
  peer.transport.connect();
  peer.transport.send(offer!.from, {
    type: 'answer',
    call_id: callId!,
    sdp: 'peer-answer-sdp',
    card: peer.card,
    caps: peer.capabilities,
  });
  await tick(1);
  const port = ports.find((p) => p.callId === callId);
  expect(port).toBeTruthy();
  port!.simulateRemoteTracks('audio');
  await tick(1);
  return { callId: callId!, port: port! };
}

describe('mesh room with 4 peers', () => {
  it('connects four peers at once and routes each audio track to its own peer', async () => {
    const hub = new FakeHub();
    const { agent, room, ports, events } = makeAgentRoom(hub);
    const peers = ['P1', 'P2', 'P3', 'P4'].map((n) => makeFakeDevice(hub, n));

    const calls = [];
    for (const peer of peers) calls.push(await connectPeer(hub, room, ports, peer));

    expect(room.getSessions()).toHaveLength(4);
    expect(room.getSessions().every((s) => s.state === 'connected')).toBe(true);
    expect(ports).toHaveLength(4);

    const audioEvents = events.filter((e) => e.type === 'audio');
    expect(audioEvents).toHaveLength(4);
    for (let i = 0; i < peers.length; i++) {
      const ev = audioEvents.find((e) => e.type === 'audio' && e.session.callId === calls[i].callId);
      expect(ev && 'session' in ev ? ev.session.peerPk : null).toBe(peers[i].publicKey);
    }
  });

  it('routes replies back to the right peer and keeps chat per session', async () => {
    const hub = new FakeHub();
    const { agent, room, ports, events } = makeAgentRoom(hub);
    const peers = ['P1', 'P2', 'P3', 'P4'].map((n) => makeFakeDevice(hub, n));
    const calls = [];
    for (const peer of peers) calls.push(await connectPeer(hub, room, ports, peer));

    for (let i = 0; i < peers.length; i++) {
      expect(room.sendChat(peers[i].publicKey, `to-${i}`)).toBe(true);
    }
    await tick(1);

    for (let i = 0; i < peers.length; i++) {
      const chats = hub.signalsTo(peers[i].publicKey).filter((s) => s.payload.type === 'chat');
      expect(chats).toHaveLength(1);
      expect(chats[0].payload.text).toBe(`to-${i}`);
      expect(chats[0].payload.call_id).toBe(calls[i].callId);
    }

    // Inbound chat lands on the session it names, not on another peer's.
    for (let i = 0; i < peers.length; i++) {
      peers[i].transport.send(agent.publicKey, {
        type: 'chat',
        call_id: calls[i].callId,
        text: `from-${i}`,
      });
    }
    await tick(1);

    const inbound = events.filter((e) => e.type === 'chat' && e.direction === 'in');
    expect(inbound).toHaveLength(4);
    for (let i = 0; i < peers.length; i++) {
      const ev = inbound.find((e) => e.type === 'chat' && e.session.callId === calls[i].callId);
      expect(ev && 'text' in ev ? ev.text : null).toBe(`from-${i}`);
      expect(ev && 'session' in ev ? ev.session.peerPk : null).toBe(peers[i].publicKey);
    }
  });

  it('blocks a signal that names another peer’s call (no crosstalk)', async () => {
    const hub = new FakeHub();
    const { agent, room, ports, events } = makeAgentRoom(hub);
    const p1 = makeFakeDevice(hub, 'P1');
    const p2 = makeFakeDevice(hub, 'P2');
    const c1 = await connectPeer(hub, room, ports, p1);
    const c2 = await connectPeer(hub, room, ports, p2);

    // P1 sends to the agent, but names P2's call id.
    p1.transport.send(agent.publicKey, {
      type: 'hangup',
      call_id: c2.callId,
      reason: 'spoofed',
    });
    await tick(1);

    expect(room.getSession(c2.callId)?.state).toBe('connected');
    expect(room.getCounters().crosstalkBlocked).toBe(1);
    expect(events.some((e) => e.type === 'crosstalk-blocked')).toBe(true);
    expect(room.getSession(c1.callId)?.state).toBe('connected');
  });

  it('hanging up one peer leaves the other sessions untouched', async () => {
    const hub = new FakeHub();
    const { room, ports } = makeAgentRoom(hub);
    const peers = ['P1', 'P2', 'P3', 'P4'].map((n) => makeFakeDevice(hub, n));
    const calls = [];
    for (const peer of peers) calls.push(await connectPeer(hub, room, ports, peer));

    room.hangup(calls[1].callId);
    await tick(1);

    expect(room.getSession(calls[1].callId)).toBeNull();
    expect(room.getSessions().map((s) => s.callId).sort())
      .toEqual([calls[0].callId, calls[2].callId, calls[3].callId].sort());
    expect(ports.find((p) => p.callId === calls[1].callId)?.closed).toBe(true);
    expect(ports.find((p) => p.callId === calls[0].callId)?.closed).toBe(false);
  });
});
