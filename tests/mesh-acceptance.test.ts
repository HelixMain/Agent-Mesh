import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import {
  buildAnnouncementEvent,
  validateAnnouncementEvent,
} from '../src/services/discovery';
import {
  FakeHub,
  FakeMediaPort,
  makeFakeDevice,
  tick,
} from './helpers/fakeMesh';

// §15 acceptance for the mesh door, one scripted pass:
// discovery -> call -> audio -> chat -> hangup.
//
// The discovery leg uses a real signed MKD-20 announcement and the real
// validator; delivery and media are the fake-device harness. The shipped
// UI equivalent is `npm run smoke:layer2` against mesh-voice.

const STEPS: string[] = [];
const mark = (step: string, detail: string) => {
  STEPS.push(`${step}: ${detail}`);
  console.log(`[ACCEPT] ${step.padEnd(10)} ${detail}`);
};

describe('§15 acceptance: discovery -> call -> audio -> chat -> hangup', () => {
  it('completes the whole path with identity and context intact', async () => {
    const hub = new FakeHub();
    const agent = makeFakeDevice(hub, 'Agent');
    const caller = makeFakeDevice(hub, 'Caller');
    agent.transport.connect();
    caller.transport.connect();

    // 1. Discovery: real MKD-20 announcement, validated exactly as the
    // live discovery service does it, then surfaced by the adapter.
    const announceSk = generateSecretKey();
    const announce = buildAnnouncementEvent(announceSk, {
      name: 'Caller',
      relays: ['wss://relay.primal.net'],
    });
    const nearby = validateAnnouncementEvent(announce);
    expect(nearby).not.toBeNull();
    expect(nearby!.publicKey).toBe(getPublicKey(announceSk));
    agent.discovery.seen(caller.peer);
    expect(agent.adapter.discover().some((p) => p.publicKey === caller.publicKey)).toBe(true);
    mark('discovery', `MKD-20 announce verified, peer ${caller.publicKey.slice(0, 8)}… visible`);

    // 2. Call: card authenticated, offer sent, peer answers.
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

    const callId = await room.startCall(caller.peer);
    expect(callId).toBeTruthy();
    const offer = hub.signalsTo(caller.publicKey).at(-1)!;
    expect(offer.payload.type).toBe('offer');
    expect(offer.payload.card?.fingerprint).toBe(agent.card.fingerprint);
    mark('call', `offer sent with Card Genesis fp=${agent.card.fingerprint.slice(0, 12)}…`);

    caller.transport.send(agent.publicKey, {
      type: 'answer', call_id: callId!, sdp: 'answer-sdp',
      card: caller.card, caps: caller.capabilities,
    });
    await tick(1);
    const port = ports.find((p) => p.callId === callId)!;
    expect(port).toBeTruthy();
    mark('answer', 'peer answer applied once');

    // 3. Audio: local track outward, remote track inward, session live.
    const localTrack = { kind: 'audio', id: 'local-mic' } as unknown as MediaStreamTrack;
    expect(room.attachLocalAudio(callId!, localTrack)).toBe(true);
    expect(port.localAudio).toContain(localTrack);
    port.simulateRemoteTracks('audio');
    await tick(1);
    const session = room.getSession(callId!);
    expect(session?.state).toBe('connected');
    expect(session?.peerPk).toBe(caller.publicKey);
    expect(events.some((e) => e.type === 'audio' && e.session.callId === callId)).toBe(true);
    mark('audio', 'local track attached, remote audio received, session connected');

    // 4. Chat both directions, same call id, same peer identity.
    expect(room.sendChat(caller.publicKey, 'hello from agent')).toBe(true);
    caller.transport.send(agent.publicKey, {
      type: 'chat', call_id: callId!, text: 'hello from caller',
    });
    await tick(1);
    const outChat = hub.signalsTo(caller.publicKey).find((s) => s.payload.type === 'chat');
    expect(outChat?.payload.call_id).toBe(callId);
    expect(outChat?.payload.text).toBe('hello from agent');
    const inChat = events.find((e) => e.type === 'chat' && e.direction === 'in');
    expect(inChat && inChat.type === 'chat' ? inChat.text : null).toBe('hello from caller');
    expect(room.getSession(callId!)?.peerPk).toBe(caller.publicKey);
    mark('chat', 'outbound and inbound chat delivered on the same call, identity unchanged');

    // 5. Hangup: peer notified, media released, session gone.
    room.hangup(callId!);
    await tick(1);
    const hangup = hub.signalsTo(caller.publicKey).at(-1)!;
    expect(hangup.payload.type).toBe('hangup');
    expect(hangup.payload.call_id).toBe(callId);
    expect(port.closed).toBe(true);
    expect(room.getSession(callId!)).toBeNull();
    expect(room.getSessions()).toHaveLength(0);
    mark('hangup', 'peer notified, media closed, session removed');

    const audit = room.getCounters();
    expect(audit.answersActedOn).toBe(1);
    expect(audit.duplicateAnswersIgnored).toBe(0);
    expect(audit.crosstalkBlocked).toBe(0);
    expect(audit.refused).toBe(0);
    console.log(`[ACCEPT] VERDICT PASS (${STEPS.length}/6 steps, no refusals, no crosstalk)`);
  });
});
