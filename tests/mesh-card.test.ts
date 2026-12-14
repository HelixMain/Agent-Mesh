import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  buildBoundCardGenesis,
  buildCardGenesis,
  digestOf,
  ed25519Signer,
  secp256k1Signer,
  verifyCardGenesis,
} from '../src/services/mesh/card';
import { MESHENGER_CAPABILITIES, NATIVE_CAPABILITIES } from '../src/services/mesh/types';
import { toHex } from '../src/services/mesh/card';

// Card Genesis: identity bound at the mesh handshake. Every refusal
// case here is a case where audio must not start.

function bytesToHex(b: Uint8Array): string { return toHex(b); }

function nativeCard(now = Math.floor(Date.now() / 1000)) {
  const sk = bytesToHex(generateSecretKey());
  const signer = secp256k1Signer(sk);
  const card = buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol: 'agent-mesh-native',
    abilities: NATIVE_CAPABILITIES,
    relays: ['wss://relay.primal.net'],
    issuedAt: now,
    expiry: now + 600,
  }, signer);
  return { sk, pk: signer.publicKey, card, now };
}

describe('Card Genesis (Agent-Mesh native)', () => {
  it('accepts a signed card from its own signalling key', () => {
    const { pk, card, now } = nativeCard();
    const result = verifyCardGenesis(card, { senderPk: pk, protocol: 'agent-mesh-native', nowSec: now });
    expect(result.ok).toBe(true);
    expect(result.peerPk).toBe(pk);
    expect(result.fingerprint).toBe(card.fingerprint);
  });

  it('refuses an unsigned card', () => {
    const { card, now } = nativeCard();
    const unsigned = { ...card, signature: '' };
    expect(verifyCardGenesis(unsigned, { nowSec: now }).reason).toMatch(/signature/);
  });

  it('refuses a tampered body (fingerprint no longer matches)', () => {
    const { card, pk, now } = nativeCard();
    const tampered = { ...card, relays: ['wss://evil.test'] };
    const result = verifyCardGenesis(tampered, { senderPk: pk, nowSec: now });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/fingerprint/);
  });

  it('refuses a card that names a different sender', () => {
    const { card, now } = nativeCard();
    const stranger = getPublicKey(generateSecretKey());
    const result = verifyCardGenesis(card, { senderPk: stranger, nowSec: now });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not authorise/);
  });

  it('refuses wrong-door, expired and future cards', () => {
    const { card, pk, now } = nativeCard();
    expect(verifyCardGenesis(card, { senderPk: pk, protocol: 'meshenger-compat', nowSec: now }).ok).toBe(false);
    expect(verifyCardGenesis(card, { senderPk: pk, nowSec: now + 601 }).reason).toMatch(/expired/);
    const future = nativeCard(now + 10_000);
    expect(verifyCardGenesis(future.card, { senderPk: future.pk, nowSec: now }).reason).toMatch(/future/);
  });

  it('refuses a card whose fingerprint does not match a pinned contact', () => {
    const { card, pk, now } = nativeCard();
    expect(verifyCardGenesis(card, {
      senderPk: pk,
      nowSec: now,
      expectedFingerprint: 'a'.repeat(64),
    }).reason).toMatch(/pinned/);
  });
});

describe('Card Genesis (Meshenger / Mesh-Voice door)', () => {
  function boundCard(now = Math.floor(Date.now() / 1000)) {
    const edSeed = new Uint8Array(32).fill(7);
    const edSigner = ed25519Signer(edSeed);
    const nostrPk = getPublicKey(generateSecretKey());
    const card = buildBoundCardGenesis({
      ed25519SecretKey: edSeed,
      nostrPublicKey: nostrPk,
      abilities: MESHENGER_CAPABILITIES,
      relays: ['wss://nos.lol'],
      issuedAt: now,
      expiry: now + 600,
    });
    return { edSigner, nostrPk, card, now };
  }

  it('binds an Ed25519 identity to the secp256k1 signalling key', () => {
    const { edSigner, nostrPk, card, now } = boundCard();
    const result = verifyCardGenesis(card, { senderPk: nostrPk, protocol: 'meshenger-compat', nowSec: now });
    expect(result.ok).toBe(true);
    expect(result.peerPk).toBe(nostrPk);
    expect(card.identity).toBe(edSigner.publicKey);
    expect(card.curve).toBe('ed25519');
    // The fingerprint covers the binding, so pinning it pins the key too.
    expect(card.fingerprint).not.toBe(digestOf({ identity: card.identity }));
  });

  it('refuses a signalling key that is not the bound key', () => {
    const { card, now } = boundCard();
    const stranger = getPublicKey(generateSecretKey());
    const result = verifyCardGenesis(card, { senderPk: stranger, nowSec: now });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not authorise/);
  });

  it('refuses a re-pointed binding even if the issuer signature is intact', () => {
    const { edSigner, card, now } = boundCard();
    const stranger = getPublicKey(generateSecretKey());
    const rebound = {
      ...card,
      bindings: [{ ...card.bindings[0], public_key: stranger }],
    };
    expect(verifyCardGenesis(rebound, { nowSec: now }).reason).toMatch(/fingerprint/);

    // Re-seal the tampered body with the real issuer: the binding
    // proof still fails, so the card is refused.
    const { fingerprint: _f, signature: _s, ...body } = rebound;
    void _f;
    void _s;
    const resealed = {
      ...body,
      fingerprint: digestOf(body),
      signature: edSigner.sign(new Uint8Array(32)),
    };
    const result = verifyCardGenesis(resealed, { senderPk: stranger, nowSec: now });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/signature|proof/);
  });

  it('refuses cross-curve confusion (same bytes under two curves)', () => {
    const edSeed = new Uint8Array(32).fill(9);
    const edSigner = ed25519Signer(edSeed);
    expect(() => buildBoundCardGenesis({
      ed25519SecretKey: edSeed,
      nostrPublicKey: edSigner.publicKey,
      abilities: MESHENGER_CAPABILITIES,
      expiry: Math.floor(Date.now() / 1000) + 600,
    })).toThrow(/cross-curve/);
  });

  it('declares spoken+text chat, no trickle ICE, audio yes on the Meshenger door', () => {
    const { card } = boundCard();
    expect(card.abilities.chat).toBe(true);
    expect(card.abilities.trickleIce).toBe(false);
    expect(card.abilities.audio).toBe(true);
    expect(card.abilities.videoSend).toBe(false);
  });

  it('carries signed SID/CARD reference fields inside the binding', () => {
    const edSeed = new Uint8Array(32).fill(3);
    const nostrPk = getPublicKey(generateSecretKey());
    const card = buildBoundCardGenesis({
      ed25519SecretKey: edSeed,
      nostrPublicKey: nostrPk,
      abilities: MESHENGER_CAPABILITIES,
      relays: ['wss://relay.primal.net'],
      expiry: Math.floor(Date.now() / 1000) + 600,
      identityRef: { sidId: 'sid_test-agent', cardId: 'dna_test0001', actingHash: 'a1'.repeat(32) },
    });
    expect(card.bindings[0].sid_id).toBe('sid_test-agent');
    expect(card.bindings[0].card_id).toBe('dna_test0001');
    expect(card.bindings[0].acting_hash).toBe('a1'.repeat(32));
    expect(verifyCardGenesis(card, { senderPk: nostrPk, protocol: 'meshenger-compat' }).ok).toBe(true);
    // The reference is inside the body, so it changes the fingerprint.
    const plain = buildBoundCardGenesis({
      ed25519SecretKey: edSeed,
      nostrPublicKey: nostrPk,
      abilities: MESHENGER_CAPABILITIES,
      expiry: Math.floor(Date.now() / 1000) + 600,
    });
    expect(plain.fingerprint).not.toBe(card.fingerprint);
  });

  it('matches the Mesh-Voice fixed vector fingerprint byte for byte', () => {
    // Inputs from mesh-voice test_card_genesis.py / PORT-AUDIT §4:
    // Ed25519 seed bytes(range(32)), nostr key 0e*32, relays primal+nos,
    // issued 1785900000, expiry 1786000000, SID/CARD reference.
    const seed = new Uint8Array(32);
    for (let i = 0; i < 32; i++) seed[i] = i;
    const card = buildBoundCardGenesis({
      ed25519SecretKey: seed,
      nostrPublicKey: '0e'.repeat(32),
      abilities: MESHENGER_CAPABILITIES,
      relays: ['wss://relay.primal.net', 'wss://nos.lol'],
      issuedAt: 1785900000,
      expiry: 1786000000,
      identityRef: {
        sidId: 'sid_mesh-voice-bot',
        cardId: 'dna_meshvoice0001',
        actingHash: '1f'.repeat(32),
      },
    });
    expect(card.fingerprint).toBe(
      'c0620e353493593bba7150d3431aa41d97383fc3b8dc04fc4cd719b55d69bf77',
    );
    expect(verifyCardGenesis(card, {
      senderPk: '0e'.repeat(32),
      protocol: 'meshenger-compat',
      nowSec: 1785950000,
    }).ok).toBe(true);
  });
});
