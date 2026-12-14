import { beforeAll, describe, expect, it, vi } from 'vitest';
import { generateSecretKey } from 'nostr-tools';
import { buildCardGenesis, secp256k1Signer } from '../src/services/mesh/card';

// §13 authorization: a blocked contact must not be able to ring the
// shipped call path. Also proves the reverse (an allowed contact rings)
// so the check cannot pass by accident.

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

const BLOCKED_PK = 'b'.repeat(64);
const allowedSk = Array.from(generateSecretKey()).map((b) => b.toString(16).padStart(2, '0')).join('');
const allowedSigner = secp256k1Signer(allowedSk);
const ALLOWED_CARD = buildCardGenesis({
  curve: 'secp256k1',
  identity: allowedSigner.publicKey,
  protocol: 'agent-mesh-native',
  abilities: { audio: true, videoSend: true, videoReceive: true, chat: true, trickleIce: true, storeAndForward: false },
  relays: [],
  expiry: Math.floor(Date.now() / 1000) + 600,
}, allowedSigner);
const ALLOWED = { name: 'Friend', publicKey: allowedSigner.publicKey, addresses: [] };

beforeAll(async () => {
  ({ callManager } = await import('../src/services/callManager'));
  ({ storage } = await import('../src/services/storage'));
  ({ audioSynth } = await import('../src/services/audioSynthesizer'));
  vi.spyOn(audioSynth, 'startIncomingRinging').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'playEndChime').mockImplementation(() => {});
  vi.spyOn(audioSynth, 'stopAll').mockImplementation(() => {});
});

function incomingOffer(senderPk: string, card?: unknown) {
  const cm = callManager as unknown as Record<string, unknown>;
  (cm._onIncomingSignal as (s: Record<string, unknown>, pk: string) => void).bind(cm)(
    { type: 'offer', call_id: 'call-' + senderPk.slice(0, 4), sdp: 'v=0', card },
    senderPk,
  );
}

describe('blocked contact authorization', () => {
  it('drops an offer from a blocked contact before ringing', () => {
    storage.saveContacts([
      { name: 'Blocked', publicKey: BLOCKED_PK, addresses: [], blocked: true },
    ]);
    incomingOffer(BLOCKED_PK);
    expect(callManager.getState()).toBe('idle');
    expect(callManager.getCurrentContact()).toBeNull();
    expect(audioSynth.startIncomingRinging).toHaveBeenCalledTimes(0);
  });

  it('still rings for a contact that is not blocked', () => {
    storage.saveContacts([ALLOWED]);
    incomingOffer(ALLOWED.publicKey, ALLOWED_CARD);
    expect(callManager.getState()).toBe('ringing');
    expect(callManager.getCurrentContact()?.publicKey).toBe(ALLOWED.publicKey);
    expect(audioSynth.startIncomingRinging).toHaveBeenCalledTimes(1);
    // Clean up so a later test starts idle (1.2 s idle timer kept real).
    callManager.endCall();
  });
});
