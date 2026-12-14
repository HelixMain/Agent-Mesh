import { describe, expect, it } from 'vitest';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import { NATIVE_CAPABILITIES } from '../src/services/mesh/types';
import {
  FakeHub,
  FakeMediaPort,
  makeFakeDevice,
  tick,
} from './helpers/fakeMesh';

// Secure peer authentication: the Card Genesis check runs before the
// media factory, so a bad card cannot start audio.

function setup() {
  const hub = new FakeHub();
  const agent = makeFakeDevice(hub, 'Agent');
  const stranger = makeFakeDevice(hub, 'Stranger');
  const ports: FakeMediaPort[] = [];
  const events: MeshRoomEvent[] = [];
  let mediaCreated = 0;
  const room = new MeshRoom({
    adapter: agent.adapter,
    selfCard: agent.card,
    createMedia: (args) => {
      mediaCreated++;
      const port = new FakeMediaPort(args);
      ports.push(port);
      return port;
    },
  });
  room.onEvent((e) => events.push(e));
  room.join();
  agent.transport.connect();
  stranger.transport.connect();
  return { hub, agent, stranger, room, ports, events, mediaCreated: () => mediaCreated };
}

describe('peer authentication before audio', () => {
  it('refuses an unsigned card and creates no media', async () => {
    const ctx = setup();
    ctx.stranger.transport.send(ctx.agent.publicKey, {
      type: 'offer',
      call_id: 'call-unsigned',
      sdp: 'bad',
      caps: NATIVE_CAPABILITIES,
    });
    await tick(1);
    expect(ctx.room.getSessions()).toHaveLength(0);
    expect(ctx.mediaCreated()).toBe(0);
    expect(ctx.events.some((e) => e.type === 'refused' && /card/.test(e.reason))).toBe(true);
  });

  it('refuses someone else’s valid card relabelled to this sender', async () => {
    const ctx = setup();
    // Agent's card is valid, but the stranger cannot use it: the card
    // authorises the agent's key, not the stranger's.
    ctx.stranger.transport.send(ctx.agent.publicKey, {
      type: 'offer',
      call_id: 'call-wrong-sender',
      sdp: 'bad',
      card: ctx.agent.card,
      caps: NATIVE_CAPABILITIES,
    });
    await tick(1);
    expect(ctx.mediaCreated()).toBe(0);
    expect(ctx.events.some((e) => e.type === 'refused' && /authorise/.test(e.reason))).toBe(true);
  });

  it('accepts the bound card and then starts media', async () => {
    const ctx = setup();
    const peer = makeFakeDevice(ctx.hub, 'Known');
    peer.transport.connect();
    ctx.hub.deliver(peer.publicKey, ctx.agent.publicKey, {
      type: 'offer',
      call_id: 'call-good',
      sdp: 'good-sdp',
      card: peer.card,
      caps: NATIVE_CAPABILITIES,
    });
    await tick(1);
    expect(ctx.mediaCreated()).toBe(1);
    expect(ctx.ports[0].answered).toBe(true);
    expect(ctx.room.getSession('call-good')?.cardFingerprint).toBe(peer.card.fingerprint);
  });
});
