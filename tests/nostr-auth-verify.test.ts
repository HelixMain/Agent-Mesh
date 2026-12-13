import { describe, expect, it } from 'vitest';
import {
  generateSecretKey, getPublicKey, finalizeEvent, getEventHash, verifyEvent, nip44,
} from 'nostr-tools';
import {
  buildSignalEvent, buildAuthEvent, decryptSignalEvent, verifySignedEvent, AUTH_KIND,
  type SignedEventLike,
} from '../src/services/nostr';

// Round 4 (P0-3 mesh side): a sender is only treated as authenticated
// after outer (kind:1059) and inner (kind:13 seal) signature/hash
// verification. These tests cover valid, tampered, and wrong-signer
// events for both the 1-layer and 3-layer NIP-17 wraps, plus the
// NIP-42 AUTH event shape.

const aliceSk = generateSecretKey();
const alicePk = getPublicKey(aliceSk);
const bobSk = generateSecretKey(); // recipient ("us")
const bobPk = getPublicKey(bobSk);
const mallorySk = generateSecretKey();
const malloryPk = getPublicKey(mallorySk);
const PAYLOAD = JSON.stringify({ type: 'ice', call_id: 'call-1', candidate: { candidate: 'x' } });

function flipLastChar(s: string): string {
  const last = s[s.length - 1];
  return s.slice(0, -1) + (last === 'A' ? 'B' : 'A');
}

interface ThreeLayerOpts {
  rumorPubkey?: string;
  sealSignerSk?: Uint8Array;
  sealClaimedPubkey?: string;
  tamperSealContent?: boolean;
  plaintext?: string;
}

function buildThreeLayer(opts: ThreeLayerOpts = {}): SignedEventLike {
  const recipientPk = bobPk;
  const rumor: Record<string, unknown> = {
    pubkey: opts.rumorPubkey ?? alicePk,
    created_at: Math.floor(Date.now() / 1000),
    kind: 14,
    tags: [['p', recipientPk]],
    content: opts.plaintext ?? PAYLOAD,
  };
  rumor.id = getEventHash(rumor as never);
  const sealSk = opts.sealSignerSk ?? aliceSk;
  const sealConv = nip44.v2.utils.getConversationKey(sealSk, recipientPk);
  let seal = finalizeEvent({
    kind: 13,
    content: nip44.v2.encrypt(JSON.stringify(rumor), sealConv),
    tags: [],
    created_at: Math.floor(Date.now() / 1000),
  }, sealSk);
  if (opts.tamperSealContent) seal = { ...seal, content: flipLastChar(seal.content) };
  if (opts.sealClaimedPubkey) seal = { ...seal, pubkey: opts.sealClaimedPubkey };
  const ephSk = generateSecretKey();
  const wrapConv = nip44.v2.utils.getConversationKey(ephSk, recipientPk);
  return finalizeEvent({
    kind: 1059,
    content: nip44.v2.encrypt(JSON.stringify(seal), wrapConv),
    tags: [['p', recipientPk]],
    created_at: Math.floor(Date.now() / 1000),
  }, ephSk) as SignedEventLike;
}
describe('1-layer kind:1059 outer verification', () => {
  it('accepts a valid signed event and authenticates the signer', () => {
    const ev = buildSignalEvent(aliceSk, bobPk, PAYLOAD) as SignedEventLike;
    const out = decryptSignalEvent(ev, bobSk);
    expect(out.senderPk).toBe(alicePk);
    expect(out.plaintext).toBe(PAYLOAD);
  });

  it('rejects an event with tampered content', () => {
    const ev = buildSignalEvent(aliceSk, bobPk, PAYLOAD) as SignedEventLike;
    const tampered = { ...ev, content: flipLastChar(ev.content) };
    expect(() => decryptSignalEvent(tampered, bobSk)).toThrow();
    expect(verifySignedEvent(tampered)).toBe(false);
  });

  it('rejects a wrong-signer claim (attacker event relabelled as Alice)', () => {
    const ev = buildSignalEvent(mallorySk, bobPk, PAYLOAD) as SignedEventLike;
    const relabelled = { ...ev, pubkey: alicePk };
    expect(() => decryptSignalEvent(relabelled, bobSk)).toThrow();
  });

  it('authenticates a genuine attacker-signed event as the attacker, not Alice', () => {
    const ev = buildSignalEvent(mallorySk, bobPk, PAYLOAD) as SignedEventLike;
    expect(decryptSignalEvent(ev, bobSk).senderPk).toBe(malloryPk);
  });

  it('rejects events missing signature fields', () => {
    const ev = buildSignalEvent(aliceSk, bobPk, PAYLOAD) as SignedEventLike;
    const stripped = { pubkey: ev.pubkey, content: ev.content } as unknown as SignedEventLike;
    expect(() => decryptSignalEvent(stripped, bobSk)).toThrow();
  });
});

describe('3-layer NIP-17 inner seal verification', () => {
  it('accepts a valid seal and authenticates the seal signer', () => {
    const ev = buildThreeLayer();
    const out = decryptSignalEvent(ev, bobSk);
    expect(out.senderPk).toBe(alicePk);
    expect(out.plaintext).toBe(PAYLOAD);
  });

  it('rejects a tampered seal (inner signature/hash no longer valid)', () => {
    const ev = buildThreeLayer({ tamperSealContent: true });
    expect(() => decryptSignalEvent(ev, bobSk)).toThrow();
  });

  it('rejects a seal signed by Mallory but claiming Alice pubkey', () => {
    const ev = buildThreeLayer({ sealSignerSk: mallorySk, sealClaimedPubkey: alicePk, rumorPubkey: alicePk });
    expect(() => decryptSignalEvent(ev, bobSk)).toThrow();
  });

  it('authenticates a genuine Mallory seal as Mallory', () => {
    const ev = buildThreeLayer({ sealSignerSk: mallorySk, rumorPubkey: malloryPk });
    expect(decryptSignalEvent(ev, bobSk).senderPk).toBe(malloryPk);
  });

  it('rejects a rumor whose pubkey does not match the seal signer', () => {
    const ev = buildThreeLayer({ rumorPubkey: malloryPk });
    expect(() => decryptSignalEvent(ev, bobSk)).toThrow(/rumor pubkey/);
  });
});

describe('NIP-42 AUTH event', () => {
  it('builds a valid signed kind:22242 challenge response', () => {
    const ev = buildAuthEvent(aliceSk, 'wss://relay.primal.net', 'challenge-xyz');
    expect(ev.kind).toBe(AUTH_KIND);
    expect(ev.pubkey).toBe(alicePk);
    expect(ev.content).toBe('');
    expect(ev.tags).toContainEqual(['relay', 'wss://relay.primal.net']);
    expect(ev.tags).toContainEqual(['challenge', 'challenge-xyz']);
    expect(getEventHash(ev)).toBe(ev.id);
    expect(verifyEvent(ev)).toBe(true);
  });

  it('rejects an empty challenge', () => {
    expect(() => buildAuthEvent(aliceSk, 'wss://relay.primal.net', '')).toThrow();
  });
});
