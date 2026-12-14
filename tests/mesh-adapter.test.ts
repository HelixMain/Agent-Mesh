import { describe, expect, it } from 'vitest';
import { FakeHub, makeFakeDevice, makeMeshengerDevice } from './helpers/fakeMesh';

// One interface, two implementations: the wire wrap and the declared
// capabilities are the only protocol differences.

describe('shared mesh adapter', () => {
  it('native door sends plain 1-layer signals with its card and capabilities', () => {
    const hub = new FakeHub();
    const a = makeFakeDevice(hub, 'A');
    const b = makeFakeDevice(hub, 'B');
    a.transport.connect();
    b.adapter.onSignal(() => {});

    const sent = a.adapter.offer(b.peer, 'call-1', 'offer-sdp', { card: a.card });
    expect(sent).toBe(true);
    const delivery = hub.signalsTo(b.publicKey)[0];
    expect(delivery.wrap).toBe('plain');
    expect(delivery.payload.card?.fingerprint).toBe(a.card.fingerprint);
    expect(delivery.payload.caps?.chat).toBe(true);
    expect(delivery.payload.caps?.trickleIce).toBe(true);
  });

  it('Meshenger door sends 1-layer wire signals, chat allowed, no trickle', () => {
    const hub = new FakeHub();
    const a = makeMeshengerDevice(hub, 'S');
    const b = makeMeshengerDevice(hub, 'MV');
    a.transport.connect();

    expect(a.adapter.answer(b.peer, 'call-2', 'answer-sdp')).toBe(true);
    expect(hub.signalsTo(b.publicKey)[0].wrap).toBe('plain');

    expect(a.adapter.sendChat(b.peer, 'call-2', 'hello')).toBe(true);
    expect(a.adapter.sendCandidate(b.peer, 'call-2', { candidate: 'c' })).toBe(false);
    expect(a.adapter.capabilities.chat).toBe(true);
    expect(a.adapter.capabilities.trickleIce).toBe(false);
  });

  it('every adapter verifies the peer card before treating a sender as authenticated', () => {
    const hub = new FakeHub();
    const a = makeFakeDevice(hub, 'A');
    const attacker = makeFakeDevice(hub, 'Eve');

    // Attacker presents its own valid card but claims a different sender.
    const result = a.adapter.authenticate(a.peer, { senderPk: attacker.publicKey, card: a.card });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not authorise/);

    // No card at all is not authenticated.
    expect(a.adapter.authenticate(a.peer, { senderPk: a.publicKey }).ok).toBe(false);

    // The real bound pair passes.
    expect(a.adapter.authenticate(a.peer, { senderPk: a.publicKey, card: a.card }).ok).toBe(true);
  });

  it('Meshenger adapter accepts a card bound from the Ed25519 device identity', () => {
    const hub = new FakeHub();
    const mv = makeMeshengerDevice(hub, 'MV');
    const adapter = mv.adapter;
    const result = adapter.authenticate(mv.peer, { senderPk: mv.publicKey, card: mv.card });
    expect(result.ok).toBe(true);
    expect(result.fingerprint).toBe(mv.card.fingerprint);
  });

  it('discovers only peers of its own door', () => {
    const hub = new FakeHub();
    const a = makeFakeDevice(hub, 'A');
    const nativePeer = makeFakeDevice(hub, 'N');
    const meshPeer = makeMeshengerDevice(hub, 'MV');
    a.discovery.seen(nativePeer.peer);
    a.discovery.seen(meshPeer.peer);
    expect(a.adapter.discover().map((p) => p.protocol)).toEqual(['agent-mesh-native']);
  });
});
