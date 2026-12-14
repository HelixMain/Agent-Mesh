import { describe, expect, it } from 'vitest';
import { MeshRoom } from '../src/services/mesh/room';
import { buildBoundCardGenesis } from '../src/services/mesh/card';
import {
  MemoryCardPinStore,
  pinFromCard,
  type CardPinStore,
} from '../src/services/mesh/pins';
import { FakeHub, FakeMediaPort, makeFakeDevice, tick } from './helpers/fakeMesh';

// Room-level admission and pinning: a blocked or unknown peer never
// rings and never reaches the media factory, and a changed card is
// refused with a pin reason while an absent pin is pinned on the answer.

function cardWithRef(
  actingHash: string,
  nostrPublicKey: string,
  cardId = 'dna_agent01',
  protocol: 'agent-mesh-native' | 'meshenger-compat' = 'meshenger-compat',
) {
  return buildBoundCardGenesis({
    ed25519SecretKey: new Uint8Array(32).fill(31),
    nostrPublicKey,
    protocol,
    abilities: {
      audio: true, videoSend: false, videoReceive: true,
      chat: true, trickleIce: false, storeAndForward: false,
    },
    relays: ['wss://relay.test'],
    expiry: Math.floor(Date.now() / 1000) + 3600,
    identityRef: { sidId: 'sid_peer01', cardId, actingHash },
  });
}

function makeRoom(
  admit?: (pk: string) => 'allowed' | 'blocked' | 'unknown',
  pinStore?: CardPinStore,
) {
  const hub = new FakeHub();
  const agent = makeFakeDevice(hub, 'Agent', { protocol: 'meshenger-compat' });
  const peer = makeFakeDevice(hub, 'Peer', { protocol: 'meshenger-compat' });
  const ports: FakeMediaPort[] = [];
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  const room = new MeshRoom({
    adapter: agent.adapter,
    selfCard: agent.card,
    admitPeer: admit,
    pinStore,
    createMedia: (args) => {
      const port = new FakeMediaPort(args);
      ports.push(port);
      return port;
    },
  });
  room.onEvent((e) => events.push(e as unknown as { type: string }));
  room.join();
  agent.transport.connect();
  peer.transport.connect();
  return { hub, agent, peer, room, ports, events };
}

async function inboundOffer(
  ctx: ReturnType<typeof makeRoom>,
  opts: { callId?: string; card?: ReturnType<typeof cardWithRef> } = {},
) {
  const callId = opts.callId ?? 'in-call-1';
  // The Meshenger door requires an Ed25519 issuer, so the peer presents a
  // bound card (the Mesh-Voice shape) rather than its plain secp card.
  const card = opts.card ?? cardWithRef('d1'.repeat(32), ctx.peer.publicKey);
  ctx.peer.adapter.offer(ctx.agent.peer, callId, 'peer-offer-sdp', { card });
  await tick(1);
  return callId;
}

describe('room admission before ring and media', () => {
  it('does not ring or create media for a blocked peer', async () => {
    const ctx = makeRoom(() => 'blocked');
    const callId = await inboundOffer(ctx);
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(ctx.ports).toHaveLength(0);
    expect(ctx.events.find((e) => e.type === 'refused')).toMatchObject({
      reason: 'peer is blocked',
    });
    expect(ctx.room.getCounters().admissionRefused).toBe(1);
  });

  it('does not ring or create media for an unknown peer', async () => {
    const ctx = makeRoom(() => 'unknown');
    const callId = await inboundOffer(ctx);
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(ctx.ports).toHaveLength(0);
    expect(ctx.events.find((e) => e.type === 'refused')).toMatchObject({
      reason: 'peer is not a known contact',
    });
  });

  it('drops a live session when its peer is blocked, not on the next offer', async () => {
    let policy: 'allowed' | 'blocked' = 'allowed';
    const ctx = makeRoom(() => policy);
    const callId = await inboundOffer(ctx);
    expect(ctx.room.getSession(callId)).not.toBeNull();

    policy = 'blocked';
    ctx.room.applyAdmission();
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(ctx.ports[0].closed).toBe(true);
  });
});

describe('room card pinning', () => {
  it('pins a first-seen peer card on the answer', async () => {
    const pins = new MemoryCardPinStore();
    const ctx = makeRoom(undefined, pins);
    const card = cardWithRef('a1'.repeat(32), ctx.peer.publicKey);
    const callId = await inboundOffer(ctx, { card });
    await tick(1);
    const session = ctx.room.getSession(callId);
    expect(session?.answered).toBeUndefined(); // the port answered, not the room
    expect(ctx.ports[0]?.answered).toBe(true);
    expect(['connecting', 'connected']).toContain(session?.state);
    const pin = pins.get(ctx.peer.publicKey);
    expect(pin?.fingerprint).toBe(card.fingerprint);
    expect(pin?.actingHash).toBe('a1'.repeat(32));
    expect(pin?.cardId).toBe('dna_agent01');
  });

  it('refuses a changed acting hash before ring or media, with a pin reason', async () => {
    const pins = new MemoryCardPinStore();
    const ctx = makeRoom(undefined, pins);
    const oldCard = cardWithRef('a1'.repeat(32), ctx.peer.publicKey);
    pins.set(pinFromCard(oldCard, ctx.peer.publicKey));
    const newCard = cardWithRef('b2'.repeat(32), ctx.peer.publicKey);

    const callId = await inboundOffer(ctx, { card: newCard });
    expect(ctx.room.getSession(callId)).toBeNull();
    expect(ctx.ports).toHaveLength(0);
    const refused = ctx.events.find((e) => e.type === 'refused');
    expect(String(refused?.reason)).toContain('pin_mismatch');
    expect(String(refused?.reason)).toContain('acting hash changed');
    expect(ctx.room.getCounters().pinMismatch).toBe(1);
  });

  it('pins the callee card when the caller accepts the answer', async () => {
    const pins = new MemoryCardPinStore();
    const ctx = makeRoom(undefined, pins);
    const card = cardWithRef('c3'.repeat(32), ctx.peer.publicKey);
    ctx.peer.card = card;
    ctx.peer.peer = { ...ctx.peer.peer, card };
    const callId = await ctx.room.startCall(ctx.peer.peer);
    expect(callId).toBeTruthy();
    const offer = ctx.hub.signalsTo(ctx.peer.publicKey).at(-1);
    ctx.peer.transport.send(offer!.from, {
      type: 'answer',
      call_id: callId!,
      sdp: 'peer-answer-sdp',
      card: ctx.peer.card,
      caps: ctx.peer.capabilities,
    });
    await tick(1);
    expect(pins.get(ctx.peer.publicKey)?.fingerprint).toBe(ctx.peer.card.fingerprint);
  });

  it('allows the call when the pin store throws, and counts it', async () => {
    const broken: CardPinStore = {
      get() { throw new Error('pin store offline'); },
      set() { throw new Error('pin store offline'); },
      remove() { throw new Error('pin store offline'); },
    };
    const ctx = makeRoom(undefined, broken);
    const callId = await inboundOffer(ctx);
    expect(ctx.room.getSession(callId)).not.toBeNull();
    expect(ctx.room.getCounters().pinUnreachable).toBeGreaterThanOrEqual(1);
  });
});
