import { beforeAll, describe, expect, it } from 'vitest';

// Key custody (round 3): the private key must never be persisted to
// localStorage. It lives in sessionStorage (+ in-memory fallback);
// legacy localStorage settings are migrated on load. These tests stub
// both Web Storages with Map-backed fakes before importing storage.

class MemoryStorage {
  private map = new Map<string, string>();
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

const SETTINGS_KEY = 'meshenger_settings_v1';
const SESSION_KEY = 'meshenger_privatekey_session_v1';

let storage: typeof import('../src/services/storage').storage;
let generateIdentityKeyPairSync: typeof import('../src/services/crypto').generateIdentityKeyPairSync;

beforeAll(async () => {
  const storageMod = await import('../src/services/storage');
  const cryptoMod = await import('../src/services/crypto');
  storage = storageMod.storage;
  generateIdentityKeyPairSync = cryptoMod.generateIdentityKeyPairSync;
});

function seedLocalSettings(extra: Record<string, unknown> = {}): void {
  local.setItem(SETTINGS_KEY, JSON.stringify({
    userName: 'Custody Test',
    publicKey: 'a'.repeat(64),
    nostrRelays: ['wss://relay.primal.net'],
    turnCredsUrl: '',
    listenPort: 10008,
    addresses: [],
    activeAddresses: [],
    enableVideoDefault: true,
    theme: 'dark',
    ringtoneVolume: 0.8,
    vibrate: true,
    discoverable: false,
    ...extra,
  }));
}

function localSettingsJson(): Record<string, unknown> {
  return JSON.parse(local.getItem(SETTINGS_KEY) as string) as Record<string, unknown>;
}

describe('private-key custody', () => {
  // NOTE: this test must run first in this file: it asserts the
  // no-key-anywhere state before any test writes a key into the
  // module-level in-memory fallback.
  it('returns an empty private key (no crash) when no key exists anywhere', () => {
    seedLocalSettings();
    const settings = storage.getSettings();
    expect(settings.privateKey).toBe('');
    expect(localSettingsJson()).not.toHaveProperty('privateKey');
  });

  it('moves a legacy localStorage private key into session custody on load', () => {
    const kp = generateIdentityKeyPairSync();
    seedLocalSettings({ privateKey: kp.privateKey, publicKey: kp.publicKey });
    const settings = storage.getSettings();
    expect(settings.privateKey).toBe(kp.privateKey);
    expect(settings.publicKey).toBe(kp.publicKey);
    // localStorage copy rewritten without the key; session holds it.
    expect(localSettingsJson()).not.toHaveProperty('privateKey');
    expect(session.getItem(SESSION_KEY)).toBe(kp.privateKey);
  });

  it('saveSettings never persists the private key to localStorage', () => {
    const kp = generateIdentityKeyPairSync();
    const settings = storage.getSettings();
    storage.saveSettings({ ...settings, privateKey: kp.privateKey, publicKey: kp.publicKey });
    expect(localSettingsJson()).not.toHaveProperty('privateKey');
    expect(session.getItem(SESSION_KEY)).toBe(kp.privateKey);
    // ...and getSettings merges the session key back in.
    expect(storage.getSettings().privateKey).toBe(kp.privateKey);
  });

  it('merges the session key into sanitized stored settings', () => {
    const kp = generateIdentityKeyPairSync();
    session.setItem(SESSION_KEY, kp.privateKey);
    seedLocalSettings({ publicKey: kp.publicKey });
    const settings = storage.getSettings();
    expect(settings.privateKey).toBe(kp.privateKey);
  });
});
