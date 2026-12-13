import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  AnnouncementRateLimiter,
  DISCOVERY_KIND,
  DISCOVERY_TAG,
  PEER_TTL_MS,
  buildAnnouncementEvent,
  buildAnnouncementPayload,
  pruneExpiredPeers,
  validateAnnouncementEvent,
} from '../src/services/discovery';
import type { NearbyPeer } from '../src/types';

const T = 1_700_000_000; // fixed announcement time (seconds)
const RELAYS = ['wss://relay.example.com', 'wss://backup.example.com'];

function signedEvent(
  sk: Uint8Array,
  payload: Record<string, unknown>,
  opts?: { kind?: number; tags?: string[][]; created_at?: number },
) {
  return finalizeEvent(
    {
      kind: opts?.kind ?? DISCOVERY_KIND,
      tags: opts?.tags ?? [['d', DISCOVERY_TAG]],
      content: JSON.stringify(payload),
      created_at: opts?.created_at ?? T,
    },
    sk,
  );
}

function validPayload(sk: Uint8Array, overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    pubkey: getPublicKey(sk),
    name: 'Alice Node',
    relays: RELAYS,
    ts: T,
    ...overrides,
  };
}

describe('validateAnnouncementEvent', () => {
  it('accepts a valid signed announcement, relay-only (no IP addresses)', () => {
    const sk = generateSecretKey();
    const event = buildAnnouncementEvent(sk, { name: 'Alice Node', relays: RELAYS }, T);
    const peer = validateAnnouncementEvent(event, { nowMs: T * 1000 });
    expect(peer).not.toBeNull();
    expect(peer!.publicKey).toBe(getPublicKey(sk));
    expect(peer!.name).toBe('Alice Node');
    expect(peer!.relays).toEqual(RELAYS);
    expect(peer!.addresses).toEqual([]);
    expect(peer!.lastSeen).toBe(T * 1000);
  });

  it('rejects the wrong kind (kind 10002 must not be reused)', () => {
    const sk = generateSecretKey();
    const event = signedEvent(sk, validPayload(sk), { kind: 10002 });
    expect(validateAnnouncementEvent(event, { nowMs: T * 1000 })).toBeNull();
  });

  it('rejects the wrong d tag even when correctly signed', () => {
    const sk = generateSecretKey();
    const event = signedEvent(sk, validPayload(sk), { tags: [['d', 'something-else']] });
    expect(validateAnnouncementEvent(event, { nowMs: T * 1000 })).toBeNull();
  });

  it('rejects tampered content (bad signature)', () => {
    const sk = generateSecretKey();
    const event = buildAnnouncementEvent(sk, { name: 'Alice Node', relays: RELAYS }, T);
    const tampered = {
      ...event,
      content: JSON.stringify({ ...validPayload(sk), name: 'Mallory' }),
    };
    expect(validateAnnouncementEvent(tampered, { nowMs: T * 1000 })).toBeNull();
  });

  it('rejects payload pubkey mismatching the signer, even when signed', () => {
    const sk = generateSecretKey();
    const other = getPublicKey(generateSecretKey());
    const event = signedEvent(sk, validPayload(sk, { pubkey: other }));
    expect(validateAnnouncementEvent(event, { nowMs: T * 1000 })).toBeNull();
  });

  it('rejects malformed payloads: long name, non-array relays, wrong version', () => {
    const sk = generateSecretKey();
    const now = { nowMs: T * 1000 };
    expect(validateAnnouncementEvent(signedEvent(sk, validPayload(sk, { name: 'x'.repeat(65) })), now)).toBeNull();
    expect(validateAnnouncementEvent(signedEvent(sk, validPayload(sk, { relays: 'wss://x.example' })), now)).toBeNull();
    expect(validateAnnouncementEvent(signedEvent(sk, validPayload(sk, { v: 2 })), now)).toBeNull();
  });

  it('rejects timestamps skewed from created_at and already-expired events', () => {
    const sk = generateSecretKey();
    const skewed = signedEvent(sk, validPayload(sk, { ts: T + 1000 }));
    expect(validateAnnouncementEvent(skewed, { nowMs: T * 1000 })).toBeNull();

    const fresh = buildAnnouncementEvent(sk, { name: 'Alice Node', relays: RELAYS }, T);
    expect(validateAnnouncementEvent(fresh, { nowMs: T * 1000 + PEER_TTL_MS + 1 })).toBeNull();
    expect(validateAnnouncementEvent(fresh, { nowMs: T * 1000 + PEER_TTL_MS })).not.toBeNull();
  });

  it('rejects non-objects and events with missing fields', () => {
    expect(validateAnnouncementEvent(null)).toBeNull();
    expect(validateAnnouncementEvent('nope')).toBeNull();
    expect(validateAnnouncementEvent({ kind: DISCOVERY_KIND })).toBeNull();
  });
});

describe('peer expiry', () => {
  it('prunes peers older than the TTL based on lastSeen (event created_at)', () => {
    const fresh: NearbyPeer = { publicKey: 'a'.repeat(64), name: 'Fresh', addresses: [], relays: [], lastSeen: T * 1000 };
    const stale: NearbyPeer = { publicKey: 'b'.repeat(64), name: 'Stale', addresses: [], relays: [], lastSeen: T * 1000 - PEER_TTL_MS - 1 };
    const peers = new Map<string, NearbyPeer>([
      [fresh.publicKey, fresh],
      [stale.publicKey, stale],
    ]);
    const live = pruneExpiredPeers(peers, T * 1000);
    expect(live.map((p) => p.publicKey)).toEqual([fresh.publicKey]);
    expect(peers.size).toBe(1); // stale removed from the map too
  });
});

describe('AnnouncementRateLimiter', () => {
  it('accepts one announcement per pubkey per interval, others immediately', () => {
    const limiter = new AnnouncementRateLimiter(15_000);
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    expect(limiter.tryAcquire(a, 0)).toBe(true);
    expect(limiter.tryAcquire(a, 1_000)).toBe(false); // flood within interval
    expect(limiter.tryAcquire(b, 1_000)).toBe(true); // different peer unaffected
    expect(limiter.tryAcquire(a, 15_000)).toBe(true); // interval elapsed
  });
});

describe('buildAnnouncementPayload', () => {
  it('sanitizes relays (ws-only, deduped) and never includes addresses', () => {
    const payload = buildAnnouncementPayload(
      {
        publicKey: 'A'.repeat(64),
        name: '  Bob  ',
        relays: ['wss://r1.example', 'https://not-ws.example', 'wss://r1.example', 'ws://r2.example'],
      },
      T,
    );
    expect(payload).toEqual({
      v: 1,
      pubkey: 'a'.repeat(64),
      name: 'Bob',
      relays: ['wss://r1.example', 'ws://r2.example'],
      ts: T,
    });
    expect(payload).not.toHaveProperty('addresses');
  });
});
