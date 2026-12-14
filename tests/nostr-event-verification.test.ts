import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools';
import {
  buildSignalEvent,
  verifyIncomingSignalEvent,
  BoundedSeenEventIds,
  NostrRelay,
  type SignedEventLike,
} from '../src/services/nostr';
import { NostrMeshTransport } from '../src/services/mesh/nostrTransport';
import { NativeMeshAdapter } from '../src/services/mesh/adapters';
import { buildCardGenesis, secp256k1Signer } from '../src/services/mesh/card';
import { MeshRoom, type MeshRoomEvent } from '../src/services/mesh/room';
import { NATIVE_CAPABILITIES } from '../src/services/mesh/types';
import { FakeDiscovery, FakeMediaPort, tick } from './helpers/fakeMesh';

/**
 * MASTER S13 (Nostr half): an incoming call signal event must prove
 * its id + Schnorr signature before it can ring, join a room or open
 * media. Refusals are named, counted and side-effect free; a replayed
 * event id is refused by a bounded seen-set.
 */

const toHex = (b: Uint8Array) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');

function flipHexChar(s: string): string {
  return (s[0] === '0' ? '1' : '0') + s.slice(1);
}
function flipLastChar(s: string): string {
  const last = s[s.length - 1];
  return s.slice(0, -1) + (last === 'A' ? 'B' : 'A');
}

const aliceSk = generateSecretKey();
const alicePk = getPublicKey(aliceSk);
const bobSk = generateSecretKey();
const bobPk = getPublicKey(bobSk);
const PAYLOAD = JSON.stringify({ type: 'offer', call_id: 'call-verify', sdp: 'sdp' });

function validEvent(): SignedEventLike {
  return buildSignalEvent(aliceSk, bobPk, PAYLOAD) as SignedEventLike;
}

describe('verifyIncomingSignalEvent gate', () => {
  it('accepts a valid signed event', () => {
    const seen = new BoundedSeenEventIds();
    expect(verifyIncomingSignalEvent(validEvent(), seen).ok).toBe(true);
  });

  it('refuses a forged signature by name', () => {
    const ev = validEvent();
    const forged = { ...ev, sig: flipHexChar(ev.sig) };
    expect(verifyIncomingSignalEvent(forged, new BoundedSeenEventIds()))
      .toMatchObject({ ok: false, code: 'nostr_bad_signature' });
  });

  it('refuses tampered content (id no longer matches) by name', () => {
    const ev = validEvent();
    const tampered = { ...ev, content: flipLastChar(ev.content) };
    expect(verifyIncomingSignalEvent(tampered, new BoundedSeenEventIds()))
      .toMatchObject({ ok: false, code: 'nostr_bad_id' });
  });

  it('refuses a missing signature by name', () => {
    const ev = validEvent();
    const stripped = { ...ev, sig: '' };
    expect(verifyIncomingSignalEvent(stripped, new BoundedSeenEventIds()))
      .toMatchObject({ ok: false, code: 'nostr_missing_signature' });
  });

  it('refuses an unknown kind by name, even when correctly signed', () => {
    const ev = finalizeEvent({
      kind: 1,
      content: PAYLOAD,
      tags: [['p', bobPk]],
      created_at: Math.floor(Date.now() / 1000),
    }, aliceSk) as SignedEventLike;
    expect(verifyIncomingSignalEvent(ev, new BoundedSeenEventIds()))
      .toMatchObject({ ok: false, code: 'nostr_unknown_kind' });
  });

  it('refuses a replayed event id', () => {
    const seen = new BoundedSeenEventIds();
    const ev = validEvent();
    expect(verifyIncomingSignalEvent(ev, seen).ok).toBe(true);
    expect(verifyIncomingSignalEvent(ev, seen))
      .toMatchObject({ ok: false, code: 'nostr_replay' });
  });

  it('does not let a forged first copy poison the seen-set', () => {
    const seen = new BoundedSeenEventIds();
    const ev = validEvent();
    const forged = { ...ev, sig: flipHexChar(ev.sig) };
    expect(verifyIncomingSignalEvent(forged, seen).ok).toBe(false);
    // The genuine event with the same id must still be accepted.
    expect(verifyIncomingSignalEvent(ev, seen).ok).toBe(true);
  });

  it('refuses an author that is not the expected peer', () => {
    expect(verifyIncomingSignalEvent(validEvent(), new BoundedSeenEventIds(), {
      expectedAuthorPk: bobPk,
    })).toMatchObject({ ok: false, code: 'nostr_author_mismatch' });
  });

  it('seen-set is bounded in size and expires entries', () => {
    let now = 1_000_000;
    const seen = new BoundedSeenEventIds({ maxEntries: 3, ttlMs: 1000, now: () => now });
    const ids = ['a', 'b', 'c', 'd'].map((c) => c.repeat(64));
    for (const id of ids) expect(seen.checkAndRecord(id)).toBe(false);
    expect(seen.size()).toBeLessThanOrEqual(3);
    // Oldest evicted by the bound: recording it again is not a replay.
    expect(seen.checkAndRecord(ids[0])).toBe(false);
    // After the TTL every entry is forgotten.
    now += 2000;
    expect(seen.checkAndRecord(ids[3])).toBe(false);
  });
});

function makePeer() {
  const sk = generateSecretKey();
  const skHex = toHex(sk);
  const signer = secp256k1Signer(skHex);
  const card = buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol: 'agent-mesh-native',
    abilities: NATIVE_CAPABILITIES,
    relays: ['wss://relay.test'],
    expiry: Math.floor(Date.now() / 1000) + 3600,
  }, signer);
  return { sk, pk: signer.publicKey, card };
}

describe('mesh transport + room: bad events never touch room state', () => {
  function setup() {
    const agentSk = generateSecretKey();
    const agentPk = getPublicKey(agentSk);
    const transport = new NostrMeshTransport(toHex(agentSk));
    const adapter = new NativeMeshAdapter(transport, new FakeDiscovery());
    const ports: FakeMediaPort[] = [];
    const events: MeshRoomEvent[] = [];
    let mediaCreated = 0;
    const room = new MeshRoom({
      adapter,
      createMedia: (args) => {
        mediaCreated++;
        const p = new FakeMediaPort(args);
        ports.push(p);
        return p;
      },
    });
    room.onEvent((e) => events.push(e));
    room.join();
    const peer = makePeer();
    const offerEvent = (callId: string): SignedEventLike => buildSignalEvent(
      peer.sk,
      agentPk,
      JSON.stringify({
        type: 'offer',
        call_id: callId,
        sdp: 'offer-sdp',
        card: peer.card,
        caps: NATIVE_CAPABILITIES,
      }),
    ) as SignedEventLike;
    const feed = (ev: unknown) => {
      // No socket in tests: drive the same handler the relay EVENT path uses.
      (transport as unknown as { handleEvent(raw: unknown): void }).handleEvent(ev);
    };
    return { transport, room, peer, ports, events, offerEvent, feed, agentPk, mediaCreated: () => mediaCreated };
  }

  it('forged-signature offer: refused by name, no session, no media', async () => {
    const ctx = setup();
    const ev = ctx.offerEvent('call-forged');
    ctx.feed({ ...ev, sig: flipHexChar(ev.sig) });
    await tick(1);
    expect(ctx.room.getSessions()).toHaveLength(0);
    expect(ctx.mediaCreated()).toBe(0);
    expect(ctx.transport.getRefusalCounters()['nostr_bad_signature']).toBe(1);
  });

  it('tampered-content offer: refused by name, no session, no media', async () => {
    const ctx = setup();
    const ev = ctx.offerEvent('call-tampered');
    ctx.feed({ ...ev, content: flipLastChar(ev.content) });
    await tick(1);
    expect(ctx.room.getSessions()).toHaveLength(0);
    expect(ctx.mediaCreated()).toBe(0);
    expect(ctx.transport.getRefusalCounters()['nostr_bad_id']).toBe(1);
  });

  it('valid offer proceeds; the same event replayed is refused as a replay', async () => {
    const ctx = setup();
    const ev = ctx.offerEvent('call-good');
    ctx.feed(ev);
    await tick(1);
    expect(ctx.room.getSessions()).toHaveLength(1);
    expect(ctx.mediaCreated()).toBe(1);
    expect(ctx.ports[0].answered).toBe(true);

    ctx.feed(ev);
    await tick(1);
    expect(ctx.transport.getRefusalCounters()['nostr_replay']).toBe(1);
    expect(ctx.room.getSessions()).toHaveLength(1);
    expect(ctx.mediaCreated()).toBe(1);
  });

  it('a signal from the wrong author for a live call is author-mismatch blocked', async () => {
    const ctx = setup();
    ctx.feed(ctx.offerEvent('call-live'));
    await tick(1);
    expect(ctx.room.getSessions()).toHaveLength(1);

    // A different, correctly signed peer sends ICE for the live call id:
    // the signature is genuine, but the author is not this call's peer.
    const other = makePeer();
    ctx.feed(buildSignalEvent(
      other.sk,
      ctx.agentPk,
      JSON.stringify({ type: 'ice', call_id: 'call-live', candidate: { candidate: 'x' } }),
    ));
    await tick(1);
    expect(ctx.events.some(
      (e) => e.type === 'crosstalk-blocked' && e.code === 'nostr_author_mismatch',
    )).toBe(true);
    expect(ctx.room.getCounters().crosstalkBlocked).toBe(1);
  });
});

describe('legacy NostrRelay path: same gate before any signal handler', () => {
  it('valid event reaches the handler; forged and replayed events do not', () => {
    const relay = new NostrRelay('wss://relay.test', bobSk);
    const seen: string[] = [];
    relay.onSignal(({ senderPk }) => seen.push(senderPk));
    const handle = (ev: unknown) =>
      (relay as unknown as { _handleEvent(e: unknown): void })._handleEvent(ev);

    const ev = validEvent();
    handle(ev);
    expect(seen).toEqual([alicePk]);

    // A fresh valid event with only the signature wrong.
    const ev2 = buildSignalEvent(aliceSk, bobPk, JSON.stringify({ type: 'ice', call_id: 'c2' })) as SignedEventLike;
    handle({ ...ev2, sig: flipHexChar(ev2.sig) });
    expect(seen).toHaveLength(1);
    expect(relay.getRefusalCounters()['nostr_bad_signature']).toBe(1);

    handle(ev2); // genuine copy proceeds
    expect(seen).toHaveLength(2);
    handle(ev2); // replay refused
    expect(seen).toHaveLength(2);
    expect(relay.getRefusalCounters()['nostr_replay']).toBe(1);
  });
});
