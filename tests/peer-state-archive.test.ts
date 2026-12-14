import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPeerStateArchive,
  verifyPeerStateArchive,
  PEER_STATE_ARCHIVE_FORMAT,
  PEER_STATE_ARCHIVE_VERSION,
  type PeerStateSnapshot,
} from '../src/services/peerStateArchive';
import { canonicalJson, digestOf, fromHex, secp256k1Signer } from '../src/services/mesh/card';
import { generateIdentityKeyPairSync } from '../src/services/crypto';
import type { CardPin } from '../src/services/mesh/pins';
import type { Contact } from '../src/types';

/**
 * MASTER S14 durable-state backup/restore: the archive carries only
 * contacts, card pins and the block list; signing/private keys are
 * out by construction. Import verifies version, signature and every
 * record shape before anything is written.
 */

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

const local = new MemoryStorage();
const session = new MemoryStorage();
(globalThis as Record<string, unknown>).localStorage = local;
(globalThis as Record<string, unknown>).sessionStorage = session;

let storage: typeof import('../src/services/storage').storage;

beforeAll(async () => {
  const mod = await import('../src/services/storage');
  storage = mod.storage;
});

const hex64 = (c: string) => c.repeat(64);
const signer = generateIdentityKeyPairSync();

function makePin(overrides: Partial<CardPin> = {}): CardPin {
  return {
    peerPk: hex64('a'),
    fingerprint: hex64('b'),
    sidId: 'sid-1',
    cardId: 'card-1',
    actingHash: hex64('c'),
    keyBinding: hex64('d'),
    protocol: 'agent-mesh-native',
    curve: 'secp256k1',
    capabilities: {
      audio: true,
      videoSend: false,
      videoReceive: true,
      chat: true,
      trickleIce: true,
      storeAndForward: false,
    },
    pinnedAt: 1700000000,
    ...overrides,
  };
}

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    name: 'Peer A',
    publicKey: hex64('a'),
    addresses: [],
    relays: ['wss://relay.primal.net'],
    blocked: false,
    state: 'offline',
    addedAt: 1700000000,
    cardFingerprint: hex64('b'),
    ...overrides,
  };
}

function makeSnapshot(): PeerStateSnapshot {
  return {
    contacts: [
      makeContact(),
      makeContact({ name: 'Blocked B', publicKey: hex64('e'), blocked: true, state: 'blocked', cardFingerprint: undefined }),
    ],
    pins: [makePin()],
  };
}

/** Re-sign an archive object with the test signer (for shape-refusal cases). */
function resign(obj: Record<string, unknown>, skHex: string = signer.privateKey): string {
  const unsigned = { ...obj };
  delete unsigned.signature;
  const payload = unsigned as unknown as {
    format: string; version: number; exportedAt: string; signerPubkey: string;
    payload: PeerStateSnapshot;
  };
  const s = secp256k1Signer(skHex);
  payload.signerPubkey = s.publicKey;
  const signature = s.sign(fromHex(digestOf(payload)));
  return JSON.stringify({ ...payload, signature });
}

function exportValid(): string {
  return createPeerStateArchive(makeSnapshot(), signer.privateKey, {
    exportedAt: '2026-12-14T00:00:00.000Z',
  });
}

describe('archive create/verify', () => {
  it('round-trips: export then verify restores identical pins incl. video capabilities', () => {
    const json = exportValid();
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed.format).toBe(PEER_STATE_ARCHIVE_FORMAT);
    expect(parsed.version).toBe(PEER_STATE_ARCHIVE_VERSION);
    const out = verifyPeerStateArchive(json);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.signerPubkey).toBe(signer.publicKey);
    expect(out.snapshot.pins).toHaveLength(1);
    const pin = out.snapshot.pins[0];
    const original = makePin();
    expect(pin.fingerprint).toBe(original.fingerprint);
    expect(pin.sidId).toBe(original.sidId);
    expect(pin.cardId).toBe(original.cardId);
    expect(pin.actingHash).toBe(original.actingHash);
    expect(pin.keyBinding).toBe(original.keyBinding);
    expect(pin.capabilities?.videoSend).toBe(false);
    expect(pin.capabilities?.videoReceive).toBe(true);
    // Block list rides on the contacts.
    expect(out.snapshot.contacts.find((c) => c.publicKey === hex64('e'))?.blocked).toBe(true);
  });

  it('keeps signing/private keys out of the archive by construction', () => {
    const sneaky = makeSnapshot();
    (sneaky.contacts[0] as unknown as Record<string, unknown>).privateKey = hex64('f');
    (sneaky.pins[0] as unknown as Record<string, unknown>).secretKey = hex64('f');
    const json = createPeerStateArchive(sneaky, signer.privateKey);
    expect(json).not.toContain(signer.privateKey);
    expect(json).not.toContain('privateKey');
    expect(json).not.toContain('secretKey');
    expect(json).not.toContain(hex64('f'));
    expect(verifyPeerStateArchive(json).ok).toBe(true);
  });

  it('refuses corrupt JSON by name', () => {
    expect(verifyPeerStateArchive('{not json')).toMatchObject({ ok: false, code: 'backup_corrupt' });
    expect(verifyPeerStateArchive('[1,2]')).toMatchObject({ ok: false, code: 'backup_corrupt' });
  });

  it('refuses a wrong version, even correctly signed', () => {
    const obj = JSON.parse(exportValid()) as Record<string, unknown>;
    obj.version = 99;
    const json = resign(obj);
    expect(verifyPeerStateArchive(json)).toMatchObject({ ok: false, code: 'backup_wrong_version' });
  });

  it('refuses a tampered pin (bad signature)', () => {
    const obj = JSON.parse(exportValid()) as Record<string, unknown>;
    const payload = obj.payload as PeerStateSnapshot;
    payload.pins[0].fingerprint = hex64('9');
    expect(verifyPeerStateArchive(JSON.stringify(obj)))
      .toMatchObject({ ok: false, code: 'backup_bad_signature' });
  });

  it('refuses an unknown top-level member, even correctly signed', () => {
    const obj = JSON.parse(exportValid()) as Record<string, unknown>;
    obj.smuggled = { privateKey: hex64('f') };
    expect(verifyPeerStateArchive(resign(obj)))
      .toMatchObject({ ok: false, code: 'backup_unknown_member' });
  });

  it('refuses a forbidden secret member inside a record, even correctly signed', () => {
    const obj = JSON.parse(exportValid()) as Record<string, unknown>;
    const payload = obj.payload as PeerStateSnapshot;
    (payload.contacts[0] as unknown as Record<string, unknown>).sessionKey = 'abc';
    expect(verifyPeerStateArchive(resign(obj)))
      .toMatchObject({ ok: false, code: 'backup_forbidden_member' });
  });

  it('refuses a pin with a dropped required field, even correctly signed', () => {
    const obj = JSON.parse(exportValid()) as Record<string, unknown>;
    const payload = obj.payload as PeerStateSnapshot;
    delete (payload.pins[0] as unknown as Record<string, unknown>).fingerprint;
    expect(verifyPeerStateArchive(resign(obj)))
      .toMatchObject({ ok: false, code: 'backup_record_invalid' });
  });

  it('refuses a contact with a malformed pubkey, even correctly signed', () => {
    const obj = JSON.parse(exportValid()) as Record<string, unknown>;
    const payload = obj.payload as PeerStateSnapshot;
    payload.contacts[0].publicKey = 'xyz';
    expect(verifyPeerStateArchive(resign(obj)))
      .toMatchObject({ ok: false, code: 'backup_record_invalid' });
  });

  it('accepts a legitimately re-signed updated pin set (control)', () => {
    const snapshot = makeSnapshot();
    const updated: CardPin = { ...makePin(), fingerprint: hex64('7') };
    if (updated.capabilities) updated.capabilities = { ...updated.capabilities, videoSend: true };
    snapshot.pins = [updated];
    const json = createPeerStateArchive(snapshot, signer.privateKey);
    const out = verifyPeerStateArchive(json);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.snapshot.pins[0].fingerprint).toBe(hex64('7'));
      expect(out.snapshot.pins[0].capabilities?.videoSend).toBe(true);
    }
    void canonicalJson;
  });
});

describe('storage export/import integration', () => {
  beforeEach(() => {
    local.clear();
    session.clear();
  });

  function seedCurrentState(): { pin: CardPin; contact: Contact } {
    const kp = generateIdentityKeyPairSync();
    const settings = storage.getSettings();
    storage.saveSettings({ ...settings, privateKey: kp.privateKey, publicKey: kp.publicKey });
    const contact = makeContact();
    const pin = makePin();
    storage.saveContacts([contact]);
    expect(storage.savePeerPin(pin)).toBe(true);
    return { pin, contact };
  }

  it('export -> wipe -> import (empty target) restores identical pins', () => {
    const { pin } = seedCurrentState();
    const json = storage.exportBackup();
    expect(json).not.toContain('privateKey');

    local.clear();
    session.clear();
    // Re-establishing settings happens inside importBackup path only for
    // reading contacts/pins; the archive itself carries no keys.
    const res = storage.importBackup(json);
    expect(res.success).toBe(true);
    const restored = storage.getPeerPin(pin.peerPk);
    expect(restored.state).toBe('pinned');
    if (restored.state === 'pinned') {
      expect(restored.pin.fingerprint).toBe(pin.fingerprint);
      expect(restored.pin.capabilities?.videoReceive).toBe(true);
    }
    expect(storage.getContacts().some((c) => c.publicKey === pin.peerPk)).toBe(true);
  });

  it('refuses a non-empty target without explicit overwrite, state untouched', () => {
    const { pin } = seedCurrentState();
    const json = storage.exportBackup();
    const before = storage.getContacts();

    const res = storage.importBackup(json);
    expect(res.success).toBe(false);
    expect(res.code).toBe('backup_target_not_empty');
    expect(storage.getContacts()).toEqual(before);

    const forced = storage.importBackup(json, { overwrite: true });
    expect(forced.success).toBe(true);
    expect(storage.getPeerPin(pin.peerPk).state).toBe('pinned');
  });

  it('refuses a tampered archive and writes nothing', () => {
    seedCurrentState();
    const obj = JSON.parse(storage.exportBackup()) as Record<string, unknown>;
    ((obj.payload as PeerStateSnapshot).pins[0]).fingerprint = hex64('9');
    const tampered = JSON.stringify(obj);

    local.clear();
    session.clear();
    const res = storage.importBackup(tampered);
    expect(res.success).toBe(false);
    expect(res.code).toBe('backup_bad_signature');
    expect(storage.getPeerPin(hex64('a')).state).toBe('absent');
  });
});
