import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey } from 'nostr-tools';
import { buildCardGenesis, secp256k1Signer } from '../src/services/mesh/card';
import { decideLegacyVideo } from '../src/services/legacyVideo';
import type { CardPin } from '../src/services/mesh/pins';
import type { MeshCapabilities, MeshCardGenesis } from '../src/services/mesh/types';

// Legacy video: one decision from the verified card, taken before the
// media factory. Card declares video -> offered; card silent -> audio
// only and counted; tampered card -> refused with a name; the remote
// video m-line is answered inactive, never recvonly.

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) { return this.map.has(k) ? (this.map.get(k) as string) : null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
}

(globalThis as Record<string, unknown>).localStorage = new MemoryStorage();
(globalThis as Record<string, unknown>).sessionStorage = new MemoryStorage();
(globalThis as Record<string, unknown>).RTCSessionDescription = class {
  constructor(init: Record<string, unknown>) { Object.assign(this, init); }
};

let callManager: typeof import('../src/services/callManager').callManager;
let storage: typeof import('../src/services/storage').storage;
let audioSynth: typeof import('../src/services/audioSynthesizer').audioSynth;

function bytesToHex(b: Uint8Array) { return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(''); }
const now = () => Math.floor(Date.now() / 1000);
const cm = () => callManager as unknown as Record<string, unknown>;

const VIDEO_SDP = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';

function peer(opts: { videoSend?: boolean; videoReceive?: boolean } = {}) {
  const sk = bytesToHex(generateSecretKey());
  const signer = secp256k1Signer(sk);
  const abilities: MeshCapabilities = {
    audio: true,
    videoSend: opts.videoSend ?? true,
    videoReceive: opts.videoReceive ?? true,
    chat: true,
    trickleIce: true,
    storeAndForward: false,
  };
  const card = buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol: 'agent-mesh-native',
    abilities,
    relays: ['wss://relay.primal.net'],
    expiry: now() + 600,
  }, signer);
  return { sk, pk: signer.publicKey, card, abilities };
}

function pinOf(card: MeshCardGenesis, pk: string): CardPin {
  return {
    peerPk: pk,
    fingerprint: card.fingerprint,
    keyBinding: pk,
    protocol: card.protocol,
    curve: card.curve,
    capabilities: { ...card.abilities },
    pinnedAt: now(),
  };
}

function fakePc(sdp = VIDEO_SDP) {
  const videoTransceiver = { receiver: { track: { kind: 'video' } }, direction: 'recvonly' };
  const audioTransceiver = { receiver: { track: { kind: 'audio' } }, direction: 'sendrecv' };
  return {
    signalingState: 'have-local-offer',
    getTransceivers: () => [audioTransceiver, videoTransceiver],
    videoTransceiver,
    addTrack: vi.fn(),
    createOffer: vi.fn(async () => ({ type: 'offer', sdp })),
    createAnswer: vi.fn(async () => ({ type: 'answer', sdp: 'v=0 answer' })),
    setLocalDescription: vi.fn(async () => {}),
    setRemoteDescription: vi.fn(async () => {}),
    createDataChannel: vi.fn(() => ({ onmessage: null })),
    close: vi.fn(),
  };
}

function fakeStream() {
  const audio = { kind: 'audio', stop: vi.fn(), id: 'a1' };
  return {
    getTracks: () => [audio],
    getAudioTracks: () => [audio],
    getVideoTracks: () => [] as unknown[],
    addTrack: vi.fn(),
  };
}

function reset() {
  Object.assign(cm(), {
    currentState: 'idle',
    currentContact: null,
    isIncoming: false,
    isSimulated: false,
    activeCallId: null,
    pendingCallerPk: null,
    pendingOfferSdp: null,
    pendingPeerPin: null,
    currentPeerCard: null,
    refuseRemoteVideo: false,
    hasVideo: false,
    isCameraOff: false,
    pc: null,
    localStream: null,
    relay: { isConnected: true, sendSignal: vi.fn(() => true) },
    securityCounters: {
      admissionRefused: 0,
      credentialRefused: 0,
      pinMismatch: 0,
      pinUnreachable: 0,
      pinsWritten: 0,
      videoOffered: 0,
      videoDowngraded: 0,
      videoRefused: 0,
      lastVideoOutcome: null,
    },
  });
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

beforeEach(() => reset());

describe('decideLegacyVideo (one decision point)', () => {
  it('offers video when the card declares it', () => {
    const p = peer();
    const d = decideLegacyVideo({ senderPk: p.pk, card: p.card, intended: 'send' });
    expect(d).toMatchObject({ send: true, receive: false, code: 'video_offered' });
  });

  it('does not offer video when the card is silent', () => {
    const p = peer({ videoSend: false, videoReceive: false });
    const d = decideLegacyVideo({ senderPk: p.pk, card: p.card, intended: 'send' });
    expect(d.send).toBe(false);
    expect(d.code).toBe('video_not_declared');
  });

  it('names an absent card', () => {
    const d = decideLegacyVideo({ senderPk: 'a'.repeat(64), intended: 'send' });
    expect(d).toMatchObject({ send: false, code: 'video_card_absent' });
  });

  it('names an unreachable pin as unreadable', () => {
    const d = decideLegacyVideo({
      senderPk: 'a'.repeat(64),
      intended: 'send',
      pin: { state: 'unreachable', error: 'offline' },
    });
    expect(d.code).toBe('video_card_unreadable');
  });

  it('refuses a tampered card with a named code', () => {
    const p = peer();
    const tampered = { ...p.card, relays: ['wss://tampered.example'] };
    // relays are inside the signed body; editing them breaks the fingerprint.
    const d = decideLegacyVideo({ senderPk: p.pk, card: tampered, intended: 'send' });
    expect(d).toMatchObject({ send: false, receive: false, code: 'video_card_invalid' });
  });

  it('refuses video when the pinned card changed', () => {
    const oldCard = peer();
    // Same signing key (same peer), different signed body.
    const rotated = buildCardGenesis({
      curve: 'secp256k1',
      identity: secp256k1Signer(oldCard.sk).publicKey,
      protocol: 'agent-mesh-native',
      abilities: oldCard.abilities,
      relays: ['wss://relay.changed.example'],
      expiry: now() + 900,
    }, secp256k1Signer(oldCard.sk));
    const newCard = { pk: oldCard.pk, card: rotated };
    const d = decideLegacyVideo({
      senderPk: oldCard.pk,
      card: newCard.card,
      pin: { state: 'pinned', pin: pinOf(oldCard.card, oldCard.pk) },
      intended: 'send',
    });
    expect(d.code).toBe('video_card_mismatch');
    expect(d.send).toBe(false);
  });

  it('refuses a remote video m-line the card does not declare', () => {
    const p = peer({ videoSend: false, videoReceive: false });
    const d = decideLegacyVideo({
      senderPk: p.pk,
      card: p.card,
      intended: 'both',
      remoteOfferHasVideo: true,
    });
    expect(d).toMatchObject({ receive: false, refuseRemoteVideo: true });
    expect(d.code).toBe('video_refused_undeclared');
  });

  it('uses pinned capabilities for an outbound call with no card in hand', () => {
    const p = peer();
    const d = decideLegacyVideo({
      senderPk: p.pk,
      pin: { state: 'pinned', pin: pinOf(p.card, p.pk) },
      pinnedCapabilities: p.card.abilities,
      intended: 'send',
    });
    expect(d).toMatchObject({ send: true, code: 'video_offered' });
  });
});

describe('outgoing legacy call', () => {
  it('offers video when the pinned card declares it', async () => {
    const p = peer();
    storage.saveContacts([{ name: 'Peer', publicKey: p.pk, addresses: [] }]);
    storage.savePeerPin(pinOf(p.card, p.pk));
    const pc = fakePc();
    const acquire = vi.spyOn(callManager as never, 'acquireMedia' as never)
      .mockResolvedValue(fakeStream() as never);
    vi.spyOn(callManager as never, '_buildPeerConnection' as never)
      .mockResolvedValue(pc as never);

    await callManager.startCall(storage.getContacts()[0], true);
    expect(acquire).toHaveBeenCalledWith(true);
    expect(callManager.getHasVideo()).toBe(true);
    expect(callManager.getSecurityCounters().videoOffered).toBe(1);
    expect(callManager.getState()).toBe('ringing');
  });

  it('downgrades to audio, counted, when no card is known', async () => {
    const p = peer();
    storage.saveContacts([{ name: 'Peer', publicKey: p.pk, addresses: [] }]);
    const pc = fakePc();
    const acquire = vi.spyOn(callManager as never, 'acquireMedia' as never)
      .mockResolvedValue(fakeStream() as never);
    vi.spyOn(callManager as never, '_buildPeerConnection' as never)
      .mockResolvedValue(pc as never);

    await callManager.startCall(storage.getContacts()[0], true);
    expect(acquire).toHaveBeenCalledWith(false);
    expect(callManager.getHasVideo()).toBe(false);
    expect(callManager.getSecurityCounters().videoDowngraded).toBe(1);
    expect(callManager.getSecurityCounters().lastVideoOutcome?.code).toBe('video_card_absent');
    expect(callManager.getState()).toBe('ringing');
  });

  it('downgrades to audio when the pinned card is silent about video', async () => {
    const p = peer({ videoSend: false, videoReceive: false });
    storage.saveContacts([{ name: 'Peer', publicKey: p.pk, addresses: [] }]);
    storage.savePeerPin(pinOf(p.card, p.pk));
    const pc = fakePc();
    const acquire = vi.spyOn(callManager as never, 'acquireMedia' as never)
      .mockResolvedValue(fakeStream() as never);
    vi.spyOn(callManager as never, '_buildPeerConnection' as never)
      .mockResolvedValue(pc as never);

    await callManager.startCall(storage.getContacts()[0], true);
    expect(acquire).toHaveBeenCalledWith(false);
    expect(callManager.getHasVideo()).toBe(false);
    expect(callManager.getSecurityCounters().lastVideoOutcome?.code).toBe('video_not_declared');
  });
});

describe('incoming legacy call', () => {
  function offer(senderPk: string, card: MeshCardGenesis | undefined, sdp = VIDEO_SDP) {
    (cm()._onIncomingSignal as (s: Record<string, unknown>, pk: string) => void)
      .bind(callManager)({ type: 'offer', call_id: 'video-call', sdp, card }, senderPk);
  }

  it('refuses the remote video m-line as inactive when the card is silent', async () => {
    const p = peer({ videoSend: false, videoReceive: false });
    storage.saveContacts([{ name: 'Peer', publicKey: p.pk, addresses: [] }]);
    offer(p.pk, p.card);
    expect(callManager.getState()).toBe('ringing');
    expect(callManager.getHasVideo()).toBe(false);
    expect(callManager.getSecurityCounters().videoRefused).toBe(1);

    const pc = fakePc();
    vi.spyOn(callManager as never, '_buildPeerConnection' as never)
      .mockResolvedValue(pc as never);
    const stream = fakeStream();
    vi.spyOn(callManager as never, 'acquireMedia' as never)
      .mockResolvedValue(stream as never);
    vi.spyOn(callManager as never, 'notifyMedia' as never).mockImplementation(() => {});

    await callManager.acceptCall();
    expect(pc.videoTransceiver.direction).toBe('inactive');
    expect(stream.getTracks().length).toBe(1); // audio still sent
    expect(pc.addTrack).toHaveBeenCalledTimes(1);
  });

  it('accepts the remote video m-line when the card declares video send', async () => {
    const p = peer({ videoSend: true, videoReceive: true });
    storage.saveContacts([{ name: 'Peer', publicKey: p.pk, addresses: [] }]);
    offer(p.pk, p.card);
    const pc = fakePc();
    vi.spyOn(callManager as never, '_buildPeerConnection' as never)
      .mockResolvedValue(pc as never);
    vi.spyOn(callManager as never, 'acquireMedia' as never)
      .mockResolvedValue(fakeStream() as never);
    vi.spyOn(callManager as never, 'notifyMedia' as never).mockImplementation(() => {});

    await callManager.acceptCall();
    expect(pc.videoTransceiver.direction).toBe('recvonly');
  });
});

describe('mid-call and manual upgrades', () => {
  const silent = () => peer({ videoSend: false, videoReceive: false });

  it('refuses a mid-call video upgrade from a silent card', async () => {
    const p = silent();
    storage.saveContacts([{ name: 'Peer', publicKey: p.pk, addresses: [] }]);
    const pc = fakePc();
    Object.assign(cm(), {
      pc,
      currentState: 'connected',
      activeCallId: 'video-call',
      currentContact: { name: 'Peer', publicKey: p.pk, addresses: [] },
      isIncoming: false,
      currentPeerCard: p.card,
      localStream: fakeStream(),
    });
    await (cm()._handleRenegotiationOffer as (s: string, pk: string, c?: MeshCardGenesis) => Promise<void>)
      .bind(callManager)(VIDEO_SDP, p.pk, p.card);
    expect(pc.videoTransceiver.direction).toBe('inactive');
    expect(callManager.getHasVideo()).toBe(false);
    expect(callManager.getSecurityCounters().videoRefused).toBe(1);
    const sent = vi.mocked((cm().relay as { sendSignal: ReturnType<typeof vi.fn> }).sendSignal);
    expect(sent).toHaveBeenCalledWith(p.pk, expect.objectContaining({ type: 'answer' }));
  });

  it('does not add a camera or renegotiate when the card is silent', async () => {
    const p = silent();
    const pc = fakePc();
    const stream = fakeStream();
    Object.assign(cm(), {
      pc,
      currentState: 'connected',
      activeCallId: 'video-call',
      currentContact: { name: 'Peer', publicKey: p.pk, addresses: [] },
      isIncoming: false,
      currentPeerCard: p.card,
      localStream: stream,
    });
    await (cm()._upgradeToVideo as () => Promise<void>).bind(callManager)();
    expect(pc.addTrack).not.toHaveBeenCalled();
    expect(pc.createOffer).not.toHaveBeenCalled();
    expect(callManager.getHasVideo()).toBe(false);
    expect(callManager.getSecurityCounters().videoDowngraded).toBe(1);
  });

  it('refuses an upgrade when the stored card was tampered with', async () => {
    const p = peer();
    const tampered: MeshCardGenesis = {
      ...p.card,
      relays: ['wss://tampered.example'],
    };
    const pc = fakePc();
    Object.assign(cm(), {
      pc,
      currentState: 'connected',
      activeCallId: 'video-call',
      currentContact: { name: 'Peer', publicKey: p.pk, addresses: [] },
      isIncoming: false,
      currentPeerCard: tampered,
      localStream: fakeStream(),
    });
    await (cm()._upgradeToVideo as () => Promise<void>).bind(callManager)();
    expect(pc.addTrack).not.toHaveBeenCalled();
    expect(callManager.getSecurityCounters().videoRefused).toBe(1);
    expect(callManager.getSecurityCounters().lastVideoOutcome?.code).toBe('video_card_invalid');
  });

  it('offers video from a pinned capability on a re-call', async () => {
    const p = peer();
    storage.savePeerPin(pinOf(p.card, p.pk));
    const pc = fakePc();
    const stream = fakeStream();
    Object.assign(cm(), {
      pc,
      currentState: 'connected',
      activeCallId: 'video-call',
      currentContact: { name: 'Peer', publicKey: p.pk, addresses: [] },
      isIncoming: false,
      currentPeerCard: null,
      localStream: stream,
    });
    vi.spyOn(callManager as never, 'acquireMedia' as never)
      .mockResolvedValue({ ...fakeStream(), getVideoTracks: () => [{ kind: 'video', stop: vi.fn() }] } as never);
    await (cm()._upgradeToVideo as () => Promise<void>).bind(callManager)();
    expect(pc.addTrack).toHaveBeenCalled();
    expect(callManager.getHasVideo()).toBe(true);
    expect(callManager.getSecurityCounters().videoOffered).toBe(1);
  });
});
