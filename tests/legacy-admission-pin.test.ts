import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  buildBoundCardGenesis,
  buildCardGenesis,
  secp256k1Signer,
} from '../src/services/mesh/card';
import type { CardPin } from '../src/services/mesh/pins';

// Legacy path, item 1: the admission decision is made before any state,
// ring or media, and a missing credential is refused with a named reason
// (never silently allowed). A changed pinned card is refused too.

class MemoryStorage {
  private map = new Map<string, string>();
  failKeys = new Set<string>();
  getItem(k: string) {
    if (this.failKeys.has(k)) throw new Error('storage unavailable');
    return this.map.has(k) ? (this.map.get(k) as string) : null;
  }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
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
let legacyCard: typeof import('../src/services/legacyCard');

function bytesToHex(b: Uint8Array) { return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(''); }
function hexToBytes(hex: string) { const out = new Uint8Array(32); for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16); return out; }
const now = () => Math.floor(Date.now() / 1000);
const cm = () => callManager as unknown as Record<string, unknown>;

/** A native secp256k1 device: its own signalling key and a card for it. */
function nativePeer() {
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

/** An Ed25519 device (Mesh-Voice shape) whose card carries SID/CARD. */
function boundPeer(actingHash = 'a1'.repeat(32), cardId = 'dna_agent01', fixedPk?: string) {
  const sk = bytesToHex(generateSecretKey());
  const pk = fixedPk ?? getPublicKey(hexToBytes(sk));
  const card = buildBoundCardGenesis({
    ed25519SecretKey: new Uint8Array(32).fill(21),
    nostrPublicKey: pk,
    abilities: { audio: true, videoSend: false, videoReceive: true, chat: true, trickleIce: false, storeAndForward: false },
    relays: ['wss://relay.primal.net'],
    expiry: now() + 600,
    identityRef: { sidId: 'sid_peer01', cardId, actingHash },
  });
  return { sk, pk, card };
}

function onOffer(senderPk: string, signal: Record<string, unknown> = {}, callId = 'legacy-call') {
  (cm()._onIncomingSignal as (s: Record<string, unknown>, pk: string) => void).bind(callManager)(
    { type: 'offer', call_id: callId, sdp: 'v=0 fake', ...signal },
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
    pendingPeerPin: null,
    pc: null,
    securityCounters: {
      admissionRefused: 0,
      credentialRefused: 0,
      pinMismatch: 0,
      pinUnreachable: 0,
      pinsWritten: 0,
    },
  });
}

beforeAll(async () => {
  ({ callManager } = await import('../src/services/callManager'));
  ({ storage } = await import('../src/services/storage'));
  ({ audioSynth } = await import('../src/services/audioSynthesizer'));
  legacyCard = await import('../src/services/legacyCard');
  vi.spyOn(audioSynth, 'startIncomingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'startOutgoingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'playEndChime').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'stopAll').mockImplementation(() => {});
});

beforeEach(() => {
  resetCall();
  local.failKeys.clear();
  vi.mocked(audioSynth.startIncomingRinging).mockClear();
});

describe('admission is decided before anything starts', () => {
  it('never rings for an unknown sender, even with a valid card', () => {
    const p = nativePeer();
    storage.saveContacts([]);
    onOffer(p.pk, { card: p.card });
    expect(callManager.getState()).toBe('idle');
    expect(callManager.getCurrentContact()).toBeNull();
    expect(cm().activeCallId).toBeNull();
    expect(cm().pendingCallerPk).toBeNull();
    expect(cm().pendingPeerPin).toBeNull();
    expect(audioSynth.startIncomingRinging).not.toHaveBeenCalled();
    expect(callManager.getSecurityCounters().admissionRefused).toBe(1);
  });

  it('never rings for a blocked sender, even with a valid card', () => {
    const p = nativePeer();
    storage.saveContacts([{ name: 'Blocked', publicKey: p.pk, addresses: [], blocked: true }]);
    onOffer(p.pk, { card: p.card });
    expect(callManager.getState()).toBe('idle');
    expect(audioSynth.startIncomingRinging).not.toHaveBeenCalled();
    expect(callManager.getSecurityCounters().admissionRefused).toBe(1);
  });

  it('refuses a known contact with no credential at all', () => {
    const p = nativePeer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    onOffer(p.pk, {});
    expect(callManager.getState()).toBe('idle');
    expect(callManager.getSecurityCounters().credentialRefused).toBe(1);
  });
});

describe('legacy credential: what happens with no Card Genesis', () => {
  const binding = (overrides: Record<string, unknown> = {}) => ({
    schema: 'helix.agent-identity-binding/1',
    sid_id: 'sid_peer01',
    card_id: 'dna_agent01',
    acting_hash: 'a1'.repeat(32),
    pubkey: { alg: 'secp256k1-xonly', encoding: 'hex', value: 'a'.repeat(64) },
    door: 'mesh',
    issued_at: now(),
    signer_pubkey: { alg: 'ed25519', encoding: 'hex', value: 'b'.repeat(64) },
    signature: 'c'.repeat(128),
    ...overrides,
  });

  it('names a missing credential', () => {
    const r = legacyCard.verifyLegacyCredential({}, 'a'.repeat(64));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('credential_missing');
  });

  it('refuses an unknown binding schema instead of guessing', () => {
    const r = legacyCard.verifyLegacyCredential(
      { identityBinding: binding({ schema: 'helix.agent-identity-binding/2' }) },
      'a'.repeat(64),
    );
    expect(r.code).toBe('credential_unknown_schema');
  });

  it('names a malformed binding', () => {
    const r = legacyCard.verifyLegacyCredential(
      { identityBinding: binding({ acting_hash: 'sha256:not-hex' }) },
      'a'.repeat(64),
    );
    expect(r.code).toBe('credential_malformed');
  });

  it('refuses a binding for another door', () => {
    const r = legacyCard.verifyLegacyCredential(
      { identityBinding: binding({ door: 'telephone' }) },
      'a'.repeat(64),
    );
    expect(r.code).toBe('credential_wrong_door');
  });

  it('refuses a binding whose runtime key is not the sender', () => {
    const p = nativePeer();
    const r = legacyCard.verifyLegacyCredential(
      { identityBinding: binding({ pubkey: { alg: 'secp256k1-xonly', encoding: 'hex', value: 'f'.repeat(64) } }) },
      p.pk,
    );
    expect(r.code).toBe('credential_key_mismatch');
  });

  it('refuses a well-shaped binding because no company signer is pinned', () => {
    const p = nativePeer();
    const r = legacyCard.verifyLegacyCredential(
      { identityBinding: binding({ pubkey: { alg: 'secp256k1-xonly', encoding: 'hex', value: p.pk } }) },
      p.pk,
    );
    expect(r.ok).toBe(false);
    expect(r.code).toBe('credential_signer_unpinned');
  });
});

describe('pinning on the legacy path', () => {
  it('allows a first contact (absent pin) and pins it on the answer', () => {
    const p = boundPeer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    expect(storage.getPeerPin(p.pk).state).toBe('absent');
    onOffer(p.pk, { card: p.card });
    expect(callManager.getState()).toBe('ringing');

    const setRemoteDescription = vi.fn(async () => {});
    Object.assign(cm(), {
      currentState: 'calling',
      currentContact: { name: 'Known', publicKey: p.pk, addresses: [] },
      isIncoming: false,
      activeCallId: 'legacy-call',
      pc: { signalingState: 'have-local-offer', setRemoteDescription },
    });
    (cm()._onIncomingSignal as (s: Record<string, unknown>, pk: string) => void)
      .bind(callManager)({ type: 'answer', call_id: 'legacy-call', sdp: 'v=0 a', card: p.card }, p.pk);
    expect(setRemoteDescription).toHaveBeenCalledTimes(1);
    return Promise.resolve().then(() => {
      const pin = storage.getPeerPin(p.pk);
      expect(pin.state).toBe('pinned');
      if (pin.state === 'pinned') {
        expect(pin.pin.fingerprint).toBe(p.card.fingerprint);
        expect(pin.pin.actingHash).toBe('a1'.repeat(32));
        expect(pin.pin.cardId).toBe('dna_agent01');
      }
      expect(callManager.getSecurityCounters().pinsWritten).toBe(1);
    });
  });

  it('refuses a changed acting hash with its own reason, not "absent"', () => {
    const first = boundPeer('a1'.repeat(32));
    const changed = boundPeer('b2'.repeat(32), 'dna_agent01', first.pk); // same peer, new acting hash
    storage.saveContacts([{ name: 'Known', publicKey: first.pk, addresses: [] }]);
    const pin: CardPin = {
      peerPk: first.pk,
      fingerprint: first.card.fingerprint,
      sidId: 'sid_peer01',
      cardId: 'dna_agent01',
      actingHash: 'a1'.repeat(32),
      keyBinding: first.pk,
      protocol: 'meshenger-compat',
      curve: 'ed25519',
      pinnedAt: now(),
    };
    storage.savePeerPin(pin);

    onOffer(first.pk, { card: changed.card });
    expect(callManager.getState()).toBe('idle');
    expect(callManager.getSecurityCounters().pinMismatch).toBe(1);

    const r = legacyCard.verifyLegacyCredential(
      { card: changed.card },
      first.pk,
      { pin: { state: 'pinned', pin } },
    );
    expect(r.ok).toBe(false);
    expect(r.code).toBe('pin_mismatch');
    expect(r.reason).toContain('acting hash changed');
  });

  it('refuses a changed fingerprint, with a message distinct from a missing pin', () => {
    const p = nativePeer();
    const other = nativePeer();
    const pin: CardPin = {
      peerPk: p.pk,
      fingerprint: other.card.fingerprint,
      keyBinding: p.pk,
      protocol: 'agent-mesh-native',
      curve: 'secp256k1',
      pinnedAt: now(),
    };
    const changed = legacyCard.verifyLegacyCredential(
      { card: p.card },
      p.pk,
      { pin: { state: 'pinned', pin } },
    );
    expect(changed.ok).toBe(false);
    expect(changed.code).toBe('pin_mismatch');
    expect(changed.reason).toContain('fingerprint changed');

    // No pin at all is allowed: first contact, pinned on the answer.
    const absent = legacyCard.verifyLegacyCredential({ card: p.card }, p.pk);
    expect(absent.ok).toBe(true);
    expect(absent.code).toBeUndefined();
    expect(absent.pin?.fingerprint).toBe(p.card.fingerprint);
  });

  it('allows the call when the pin store is unreachable, and counts it', () => {
    const p = nativePeer();
    storage.saveContacts([{ name: 'Known', publicKey: p.pk, addresses: [] }]);
    local.failKeys.add('meshenger_peer_pins_v1');
    expect(storage.getPeerPin(p.pk).state).toBe('unreachable');
    onOffer(p.pk, { card: p.card });
    expect(callManager.getState()).toBe('ringing');
    expect(callManager.getSecurityCounters().pinUnreachable).toBe(1);
  });

  it('re-pins only when the user explicitly asks', () => {
    const first = boundPeer('a1'.repeat(32));
    const next = boundPeer('b2'.repeat(32), 'dna_agent01', first.pk);
    storage.saveContacts([{ name: 'Known', publicKey: first.pk, addresses: [] }]);
    storage.savePeerPin({
      peerPk: first.pk,
      fingerprint: first.card.fingerprint,
      actingHash: 'a1'.repeat(32),
      keyBinding: first.pk,
      protocol: 'meshenger-compat',
      curve: 'ed25519',
      pinnedAt: now(),
    });
    onOffer(first.pk, { card: next.card });
    expect(callManager.getState()).toBe('idle');

    storage.repinContactCard(first.pk);
    expect(storage.getPeerPin(first.pk).state).toBe('absent');
    onOffer(first.pk, { card: next.card });
    expect(callManager.getState()).toBe('ringing');
  });
});
