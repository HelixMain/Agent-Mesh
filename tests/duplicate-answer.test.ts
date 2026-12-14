import { beforeAll, describe, expect, it, vi } from 'vitest';
import { isAnswerExpected } from '../src/services/nostr';
import { generateSecretKey } from 'nostr-tools';
import { buildCardGenesis, secp256k1Signer } from '../src/services/mesh/card';

// Regression: duplicate-answer stable-state warning (Layer-2 smoke).
// Root cause proven by A/B: our caller fans the offer out to every
// contact relay; an endpoint subscribed on two relays (mesh-voice)
// receives it twice and answers twice. The client must act on
// exactly one answer — the first, in have-local-offer — and ignore
// later copies in stable state instead of warning/failing.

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
beforeAll(async () => {
  ({ callManager } = await import('../src/services/callManager'));
});

describe('exactly one answer acted on', () => {
  it('isAnswerExpected is true only in have-local-offer', () => {
    expect(isAnswerExpected('have-local-offer')).toBe(true);
    expect(isAnswerExpected('stable')).toBe(false);
    expect(isAnswerExpected('have-remote-offer')).toBe(false);
    expect(isAnswerExpected('closed')).toBe(false);
    expect(isAnswerExpected('new')).toBe(false);
  });

  it('CallManager applies the first answer and ignores the duplicate in stable state', () => {
    const sk = Array.from(generateSecretKey()).map((b) => b.toString(16).padStart(2, '0')).join('');
    const signer = secp256k1Signer(sk);
    const card = buildCardGenesis({
      curve: 'secp256k1',
      identity: signer.publicKey,
      protocol: 'agent-mesh-native',
      abilities: { audio: true, videoSend: true, videoReceive: true, chat: true, trickleIce: true, storeAndForward: false },
      relays: [],
      expiry: Math.floor(Date.now() / 1000) + 600,
    }, signer);
    const cm = callManager as unknown as Record<string, unknown>;
    const fakePc = {
      signalingState: 'have-local-offer',
      setRemoteDescription: vi.fn(async () => {}),
    };
    cm.pc = fakePc;
    cm.activeCallId = 'call-1';
    cm.isSimulated = false;
    cm.currentContact = { name: 'Peer', publicKey: signer.publicKey, addresses: [] };
    const onSignal = (cm._onIncomingSignal as (
      s: Record<string, unknown>, pk: string,
    ) => void).bind(cm);
    const answer = { type: 'answer', call_id: 'call-1', sdp: 'v=0 fake-sdp', card };
    onSignal(answer, signer.publicKey);
    expect(fakePc.setRemoteDescription).toHaveBeenCalledTimes(1);
    // Browser transitions to stable after the first answer applies;
    // a duplicate copy (second relay delivery) must be ignored.
    fakePc.signalingState = 'stable';
    onSignal(answer, signer.publicKey);
    onSignal(answer, signer.publicKey);
    expect(fakePc.setRemoteDescription).toHaveBeenCalledTimes(1);
  });
});
