import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey } from 'nostr-tools';
import { MeshRoom } from '../src/services/mesh/room';
import { buildBoundCardGenesis, buildCardGenesis, secp256k1Signer } from '../src/services/mesh/card';
import { SignallingRateLimiter, DEFAULT_SIGNALLING_LIMITS, resolveSignallingLimits } from '../src/services/mesh/signallingLimits';
import { FakeHub, FakeMediaPort, makeFakeDevice, tick } from './helpers/fakeMesh';

// MASTER S13: inbound signalling rate limiting + abuse detection,
// enforced before admission/credential/ring/session/media on both doors.

describe('SignallingRateLimiter (unit)', () => {
  it('allows a control under the limit and refuses the flood by name', () => {
    let clock = 1000000;
    const lim = new SignallingRateLimiter({ maxOffersPerWindow: 2, windowMs: 60000 }, () => clock);
    expect(lim.admitSignal('peer-a', 'offer').ok).toBe(true);
    expect(lim.admitSignal('peer-a', 'offer').ok).toBe(true);
    const refused = lim.admitSignal('peer-a', 'offer');
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('rate_limited');
    // A different identity is unaffected by peer-a being limited.
    expect(lim.admitSignal('peer-b', 'offer').ok).toBe(true);
    // After the window passes, peer-a is allowed again.
    clock += 60001;
    expect(lim.admitSignal('peer-a', 'offer').ok).toBe(true);
  });

  it('marks repeated malformed signals abusive, then refuses offers with abuse_detected', () => {
    let clock = 2000000;
    const lim = new SignallingRateLimiter({ maxMalformedPerWindow: 2, windowMs: 60000 }, () => clock);
    expect(lim.recordMalformed('peer-x').ok).toBe(true);
    expect(lim.recordMalformed('peer-x').ok).toBe(true);
    const trip = lim.recordMalformed('peer-x');
    expect(trip.ok).toBe(false);
    expect(trip.code).toBe('abuse_detected');
    const offer = lim.admitSignal('peer-x', 'offer');
    expect(offer.ok).toBe(false);
    expect(offer.code).toBe('abuse_detected');
    expect(lim.admitSignal('peer-y', 'offer').ok).toBe(true);
    clock += 60001;
    expect(lim.admitSignal('peer-x', 'offer').ok).toBe(true);
  });

  it('bounds tracked keys under a flood of distinct identities', () => {
    const lim = new SignallingRateLimiter({ maxTrackedKeys: 3 }, () => 3000000);
    for (let i = 0; i < 25; i++) lim.admitSignal('peer-' + i, 'other');
    expect(lim.trackedKeyCount()).toBeLessThanOrEqual(3);
  });

  it('resolves config with per-field defaults for missing or invalid values', () => {
    expect(resolveSignallingLimits(undefined)).toEqual(DEFAULT_SIGNALLING_LIMITS);
    expect(resolveSignallingLimits({ maxOffersPerWindow: 0, windowMs: -5 }).maxOffersPerWindow).toBe(DEFAULT_SIGNALLING_LIMITS.maxOffersPerWindow);
    expect(resolveSignallingLimits({ maxOffersPerWindow: 3 }).maxSignalsPerWindow).toBe(DEFAULT_SIGNALLING_LIMITS.maxSignalsPerWindow);
  });
});

// -- room door -----------------------------------------------------------

function boundCard(nostrPublicKey: string) {
  return buildBoundCardGenesis({
    ed25519SecretKey: new Uint8Array(32).fill(31),
    nostrPublicKey,
    protocol: 'meshenger-compat',
    abilities: { audio: true, videoSend: false, videoReceive: true, chat: true, trickleIce: false, storeAndForward: false },
    relays: ['wss://relay.test'],
    expiry: Math.floor(Date.now() / 1000) + 3600,
    identityRef: { sidId: 'sid_peer01', cardId: 'dna_agent01', actingHash: 'd1'.repeat(32) },
  });
}

function makeRoom(limits: ConstructorParameters<typeof SignallingRateLimiter>[0]) {
  const hub = new FakeHub();
  const agent = makeFakeDevice(hub, 'Agent', { protocol: 'meshenger-compat' });
  const peer = makeFakeDevice(hub, 'Peer', { protocol: 'meshenger-compat' });
  const peer2 = makeFakeDevice(hub, 'Peer2', { protocol: 'meshenger-compat' });
  const ports: FakeMediaPort[] = [];
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  const room = new MeshRoom({
    adapter: agent.adapter,
    selfCard: agent.card,
    signallingLimits: limits,
    createMedia: (args) => { const p = new FakeMediaPort(args); ports.push(p); return p; },
  });
  room.onEvent((e) => events.push(e as unknown as { type: string }));
  room.join();
  agent.transport.connect();
  peer.transport.connect();
  peer2.transport.connect();
  return { hub, agent, peer, peer2, room, ports, events };
}

async function offerFrom(ctx: ReturnType<typeof makeRoom>, who: 'peer' | 'peer2', callId: string) {
  const dev = ctx[who];
  dev.adapter.offer(ctx.agent.peer, callId, 'peer-offer-sdp', { card: boundCard(dev.publicKey) });
  await tick(2);
}

describe('MeshRoom rate limiting', () => {
  it('refuses an offer flood with rate_limited before any new media; other peer still allowed', async () => {
    const ctx = makeRoom({ maxOffersPerWindow: 2, maxSignalsPerWindow: 1000 });
    await offerFrom(ctx, 'peer', 'flood-1');
    expect(ctx.room.getSession('flood-1')).not.toBeNull();
    expect(ctx.ports).toHaveLength(1);
    await offerFrom(ctx, 'peer', 'flood-2');
    await offerFrom(ctx, 'peer', 'flood-3');
    expect(ctx.room.getCounters().rateLimited).toBe(1);
    expect(ctx.events.some((e) => e.type === 'refused' && String(e.reason).startsWith('rate_limited'))).toBe(true);
    expect(ctx.ports).toHaveLength(1);
    await offerFrom(ctx, 'peer2', 'ok-1');
    expect(ctx.room.getSession('ok-1')).not.toBeNull();
    expect(ctx.ports).toHaveLength(2);
  });

  it('refuses repeated malformed signals as abuse and blocks that peer only', async () => {
    const ctx = makeRoom({ maxMalformedPerWindow: 2, maxOffersPerWindow: 10 });
    const handle = (ctx.room as unknown as { handleSignal: (pk: string, raw: unknown) => Promise<void> }).handleSignal.bind(ctx.room);
    await handle(ctx.peer.publicKey, { bogus: true });
    await handle(ctx.peer.publicKey, { bogus: true });
    await handle(ctx.peer.publicKey, { bogus: true });
    expect(ctx.room.getCounters().malformedSignals).toBe(3);
    expect(ctx.room.getCounters().abuseDetected).toBeGreaterThanOrEqual(1);
    await offerFrom(ctx, 'peer', 'abuse-1');
    expect(ctx.room.getSession('abuse-1')).toBeNull();
    expect(ctx.ports).toHaveLength(0);
    expect(ctx.events.some((e) => e.type === 'refused' && String(e.reason).startsWith('abuse_detected'))).toBe(true);
    await offerFrom(ctx, 'peer2', 'ok-2');
    expect(ctx.ports).toHaveLength(1);
  });
});

// -- legacy door ---------------------------------------------------------

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) { return this.map.has(k) ? (this.map.get(k) as string) : null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
}
const local = new MemoryStorage();
(globalThis as Record<string, unknown>).localStorage = local;
(globalThis as Record<string, unknown>).sessionStorage = new MemoryStorage();
(globalThis as Record<string, unknown>).RTCSessionDescription = class {
  constructor(init: Record<string, unknown>) { Object.assign(this, init); }
};
let callManager: typeof import('../src/services/callManager').callManager;
let storage: typeof import('../src/services/storage').storage;
let audioSynth: typeof import('../src/services/audioSynthesizer').audioSynth;
const cm = () => callManager as unknown as Record<string, any>;

function bytesToHex(b: Uint8Array) { return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(''); }
function nativePeer() {
  const sk = bytesToHex(generateSecretKey());
  const signer = secp256k1Signer(sk);
  const card = buildCardGenesis({
    curve: 'secp256k1', identity: signer.publicKey, protocol: 'agent-mesh-native',
    abilities: { audio: true, videoSend: true, videoReceive: true, chat: true, trickleIce: true, storeAndForward: false },
    relays: ['wss://relay.test'], expiry: Math.floor(Date.now() / 1000) + 600,
  }, signer);
  return { pk: signer.publicKey, card };
}
function setLimits(limits: Partial<typeof DEFAULT_SIGNALLING_LIMITS>) {
  const s = storage.getSettings();
  s.signallingLimits = { ...DEFAULT_SIGNALLING_LIMITS, ...limits };
  storage.saveSettings(s);
}
function resetCallState() {
  Object.assign(cm(), {
    currentState: 'idle', currentContact: null, isIncoming: false, isSimulated: false,
    activeCallId: null, pendingCallerPk: null, pendingOfferSdp: null, pendingPeerPin: null, pc: null,
    securityCounters: {
      admissionRefused: 0, credentialRefused: 0, pinMismatch: 0, pinUnreachable: 0, pinsWritten: 0,
      videoOffered: 0, videoDowngraded: 0, videoRefused: 0, lastVideoOutcome: null,
      rateLimited: 0, abuseDetected: 0, malformedSignals: 0, lastRateOutcome: null,
    },
  });
}
function onOffer(pk: string, card: unknown, callId: string) {
  (cm()._onIncomingSignal as (s: unknown, pk: string) => void).call(callManager, { type: 'offer', call_id: callId, sdp: 'v=0 fake', card }, pk);
}

beforeAll(async () => {
  ({ callManager } = await import('../src/services/callManager'));
  ({ storage } = await import('../src/services/storage'));
  ({ audioSynth } = await import('../src/services/audioSynthesizer'));
  vi.spyOn(audioSynth, 'startIncomingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'startOutgoingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'playEndChime').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'stopAll').mockImplementation(() => {});
});
beforeEach(() => {
  resetCallState();
  cm().signallingLimiter?.reset();
  setLimits({});
  vi.mocked(audioSynth.startIncomingRinging).mockClear();
});

describe('legacy path rate limiting', () => {
  it('rings one allowed control offer, then refuses the flood with rate_limited and no ring', () => {
    const p = nativePeer();
    const q = nativePeer();
    storage.saveContacts([
      { name: 'P', publicKey: p.pk, addresses: [] },
      { name: 'Q', publicKey: q.pk, addresses: [] },
    ]);
    setLimits({ maxOffersPerWindow: 1, maxSignalsPerWindow: 1000 });
    onOffer(p.pk, p.card, 'call-1');
    expect(callManager.getState()).toBe('ringing');
    expect(audioSynth.startIncomingRinging).toHaveBeenCalledTimes(1);
    // pretend call-1 ended, keep limiter state
    resetCallState();
    vi.mocked(audioSynth.startIncomingRinging).mockClear();
    onOffer(p.pk, p.card, 'call-2');
    expect(callManager.getState()).toBe('idle');
    expect(audioSynth.startIncomingRinging).not.toHaveBeenCalled();
    const counters = callManager.getSecurityCounters();
    expect(counters.rateLimited).toBe(1);
    expect(counters.lastRateOutcome?.code).toBe('rate_limited');
    // different identity unaffected
    onOffer(q.pk, q.card, 'call-3');
    expect(callManager.getState()).toBe('ringing');
  });

  it('refuses repeated malformed offers as abuse_detected before any ring', () => {
    const p = nativePeer();
    storage.saveContacts([{ name: 'P', publicKey: p.pk, addresses: [] }]);
    setLimits({ maxMalformedPerWindow: 2, maxOffersPerWindow: 10, maxSignalsPerWindow: 1000 });
    const bad = (cm()._onIncomingSignal as (s: unknown, pk: string) => void).bind(callManager);
    bad({ type: 'offer' }, p.pk);
    bad({ type: 'offer' }, p.pk);
    bad({ type: 'bogus', call_id: 'x' }, p.pk);
    expect(callManager.getSecurityCounters().malformedSignals).toBe(3);
    expect(callManager.getSecurityCounters().abuseDetected).toBeGreaterThanOrEqual(1);
    onOffer(p.pk, p.card, 'call-abuse');
    expect(callManager.getState()).toBe('idle');
    expect(audioSynth.startIncomingRinging).not.toHaveBeenCalled();
    expect(callManager.getSecurityCounters().lastRateOutcome?.code).toBe('abuse_detected');
  });
});
