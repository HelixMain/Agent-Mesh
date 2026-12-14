import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { buildCardGenesis, buildBoundCardGenesis, secp256k1Signer } from '../src/services/mesh/card';

// Legacy shipped path authorization, all fail-closed:
//  (a) an unknown but cryptographically verified sender cannot ring;
//  (b) blocking applies to the call in progress;
//  (c) offers and answers must carry a valid Card Genesis.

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
let verifyLegacyPeerCard: typeof import('../src/services/legacyCard').verifyLegacyPeerCard;
let buildSelfCard: typeof import('../src/services/legacyCard').buildSelfCard;

function bytesToHex(b: Uint8Array) { return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(''); }
function hexToBytes(hex: string) { const out = new Uint8Array(32); for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16); return out; }
const now = () => Math.floor(Date.now() / 1000);

function peer() {
  const sk = bytesToHex(generateSecretKey());
  const signer = secp256k1Signer(sk);
  const card = buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol: 'agent-mesh-native',
    abilities: { audio: true, videoSend: true, videoReceive: true, chat: true, trickleIce: true, storeAndForward: false },
    relays: ['wss://relay.primal.net'],
    expiry: now() + 600,
  }, signer);
  return { sk, pk: signer.publicKey, card };
}

const cm = () => callManager as unknown as Record<string, unknown>;

function onOffer(senderPk: string, card?: unknown, callId = 'legacy-call') {
  (cm()._onIncomingSignal as (s: Record<string, unknown>, pk: string) => void).bind(callManager)(
    { type: 'offer', call_id: callId, sdp: 'v=0 fake', card },
    senderPk,
  );
}

function onAnswer(senderPk: string, card?: unknown, callId = 'legacy-call') {
  (cm()._onIncomingSignal as (s: Record<string, unknown>, pk: string) => void).bind(callManager)(
    { type: 'answer', call_id: callId, sdp: 'v=0 answer', card },
    senderPk,
  );
}

function resetCall() {
  Object.assign(cm(), {
    currentState: 'idle',
    currentContact: null,
    isIncoming: false,
    isSimulated: false,
    activeCallId: null,
    pendingCallerPk: null,
    pendingOfferSdp: null,
    pc: null,
  });
}

beforeAll(async () => {
  ({ callManager } = await import('../src/services/callManager'));
  ({ storage } = await import('../src/services/storage'));
  ({ audioSynth } = await import('../src/services/audioSynthesizer'));
  ({ verifyLegacyPeerCard, buildSelfCard } = await import('../src/services/legacyCard'));
  vi.spyOn(audioSynth, 'startIncomingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'startOutgoingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'playEndChime').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'stopAll').mockImplementation(() => {});
});

beforeEach(() => resetCall());

describe('(a) unknown verified sender cannot ring the shipped path', () => {
  it('drops a valid offer from someone who is not a contact', () => {
    const p = peer();
    storage.saveContacts([]);
    onOffer(p.pk, p.card);
    expect(callManager.getState()).toBe('idle');
    expect(callManager.getCurrentContact()).toBeNull();
    expect(audioSynth.startIncomingRinging).not.toHaveBeenCalled();
  });
});

describe('(c) Card Genesis is required, not optional', () => {
  it('refuses a known contact offer with no card', () => {
    const p = peer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    onOffer(p.pk, undefined);
    expect(callManager.getState()).toBe('idle');
  });

  it('refuses a card signed for a different identity', () => {
    const known = peer();
    const attacker = peer();
    storage.saveContacts([{ name: 'Known', publicKey: known.pk, addresses: [] }]);
    onOffer(known.pk, attacker.card);
    expect(callManager.getState()).toBe('idle');
  });

  it('refuses a card that does not match the pinned fingerprint', () => {
    const p = peer();
    storage.saveContacts([{
      name: 'Known', publicKey: p.pk, addresses: [], cardFingerprint: 'd'.repeat(64),
    }]);
    onOffer(p.pk, p.card);
    expect(callManager.getState()).toBe('idle');
  });

  it('rings for a known contact with a valid card and keeps the fingerprint', () => {
    const p = peer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    onOffer(p.pk, p.card);
    expect(callManager.getState()).toBe('ringing');
    expect(callManager.getCurrentContact()?.publicKey).toBe(p.pk);
    expect(verifyLegacyPeerCard(p.card, p.pk).ok).toBe(true);
  });

  it('refuses an answer with no card and accepts one with a valid card', () => {
    const p = peer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    const setRemoteDescription = vi.fn(async () => {});
    Object.assign(cm(), {
      currentState: 'calling',
      currentContact: { name: 'Known', publicKey: p.pk, addresses: [] },
      isIncoming: false,
      isSimulated: false,
      activeCallId: 'legacy-call',
      pc: { signalingState: 'have-local-offer', setRemoteDescription },
    });
    onAnswer(p.pk, undefined);
    expect(setRemoteDescription).not.toHaveBeenCalled();
    onAnswer(p.pk, p.card);
    expect(setRemoteDescription).toHaveBeenCalledTimes(1);
  });
});

describe('(b) blocking acts on the call in progress', () => {
  it('ends a ringing inbound call as soon as the contact is blocked', () => {
    const p = peer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    onOffer(p.pk, p.card);
    expect(callManager.getState()).toBe('ringing');

    storage.toggleBlockContact(p.pk);
    expect(callManager.getState()).toBe('ended');
    expect(callManager.getCurrentContact()?.publicKey).toBe(p.pk); // clears on the idle timer
  });

  it('ends a connected call when its peer is removed from contacts', () => {
    const p = peer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    onOffer(p.pk, p.card);
    Object.assign(cm(), { currentState: 'connected' });
    storage.deleteContact(p.pk);
    expect(callManager.getState()).toBe('ended');
  });
});

describe('cross-door card acceptance on the shared wire', () => {
  it('accepts a Mesh-Voice style card that binds the signalling key', () => {
    const edSeed = new Uint8Array(32).fill(11);
    const sk = bytesToHex(generateSecretKey());
    const nostrPk = getPublicKey(hexToBytes(sk));
    const card = buildBoundCardGenesis({
      ed25519SecretKey: edSeed,
      nostrPublicKey: nostrPk,
      abilities: { audio: true, videoSend: false, videoReceive: true, chat: true, trickleIce: false, storeAndForward: false },
      relays: ['wss://nos.lol'],
      expiry: now() + 600,
    });
    storage.saveContacts([{ name: 'MeshVoice', publicKey: nostrPk, addresses: [] }]);
    onOffer(nostrPk, card);
    expect(callManager.getState()).toBe('ringing');
    expect(verifyLegacyPeerCard(card, nostrPk).ok).toBe(true);
  });

  it('refuses a card that declares no live audio', () => {
    const sk = bytesToHex(generateSecretKey());
    const signer = secp256k1Signer(sk);
    const silentCard = buildCardGenesis({
      curve: 'secp256k1',
      identity: signer.publicKey,
      protocol: 'agent-mesh-native',
      abilities: { audio: false, videoSend: false, videoReceive: false, chat: true, trickleIce: true, storeAndForward: false },
      relays: [],
      expiry: now() + 600,
    }, signer);
    const result = verifyLegacyPeerCard(silentCard, signer.publicKey);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no live audio/);
  });
});

describe('outbound legacy calls carry a Card Genesis', () => {
  it('attaches a verifiable card to the offer', async () => {
    class FakePC {
      signalingState = 'new';
      onicecandidate: unknown = null;
      ontrack: unknown = null;
      onconnectionstatechange: unknown = null;
      ondatachannel: unknown = null;
      createDataChannel() { return { readyState: 'connecting', close() {}, send() {} }; }
      addTrack() {}
      async createOffer() { return { type: 'offer', sdp: 'v=0 fake-offer' }; }
      async setLocalDescription() {}
      close() {}
      async getStats() { return new Map(); }
    }
    const fakeStream = {
      getTracks: () => [], getAudioTracks: () => [], getVideoTracks: () => [],
      addTrack() {}, get id() { return 'fake'; },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: async () => fakeStream } },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'RTCPeerConnection', { value: FakePC, configurable: true });

    const p = peer();
    const sendSignal = vi.fn(() => true);
    Object.assign(cm(), {
      relay: { isConnected: true, sendSignal },
      currentRelayUrl: 'wss://relay.primal.net',
    });

    await callManager.startCall({ name: 'Known', publicKey: p.pk, addresses: [] }, false);
    expect(sendSignal).toHaveBeenCalled();
    const [to, payload] = sendSignal.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(to).toBe(p.pk);
    expect(payload.type).toBe('offer');
    const auth = verifyLegacyPeerCard(payload.card as never, storage.getSettings().publicKey);
    expect(auth.ok).toBe(true);
    expect(buildSelfCard(storage.getSettings()).fingerprint).toBe((payload.card as { fingerprint: string }).fingerprint);
    callManager.endCall();
  });
});
