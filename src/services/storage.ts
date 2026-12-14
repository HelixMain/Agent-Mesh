import { Contact, CallEvent, AppSettings } from '../types';
import { generateIdentityKeyPairSync, derivePublicKey } from './crypto';
import { DEFAULT_RELAY, FALLBACK_RELAYS } from './nostr';
import { LocalStorageCardPinStore, type CardPin, type PinRead } from './mesh/pins';
import {
  createPeerStateArchive,
  verifyPeerStateArchive,
  type ArchiveRefusalCode,
} from './peerStateArchive';
import { DEFAULT_SIGNALLING_LIMITS, resolveSignallingLimits } from './mesh/signallingLimits';

const CONTACTS_STORAGE_KEY = 'meshenger_contacts_v1';
const EVENTS_STORAGE_KEY = 'meshenger_events_v1';
const SETTINGS_STORAGE_KEY = 'meshenger_settings_v1';
const PRIVATE_KEY_SESSION_KEY = 'meshenger_privatekey_session_v1';

// Key custody (round 3): the private key is NEVER written to
// localStorage. It lives only in sessionStorage (per-tab, cleared
// when the tab/session ends) with an in-memory fallback if
// sessionStorage is unavailable. Persisted settings in localStorage
// contain every other setting but no private key. Trade-off: a new
// tab/browser session starts without the key and the user re-imports
// it (Settings on the login screen) or generates a new identity.
// Legacy localStorage settings that still contain a private key are
// migrated on load: the key is moved to session custody and the
// localStorage copy is rewritten without it.
let memoryPrivateKey: string | null = null;

function readSessionPrivateKey(): string | null {
  try {
    return sessionStorage.getItem(PRIVATE_KEY_SESSION_KEY) ?? memoryPrivateKey;
  } catch {
    return memoryPrivateKey;
  }
}

function writeSessionPrivateKey(key: string): void {
  memoryPrivateKey = key;
  try {
    sessionStorage.setItem(PRIVATE_KEY_SESSION_KEY, key);
  } catch { /* in-memory fallback only */ }
}

/** Previous single shipped default relay, before primal/nos.lol became default. */
export const LEGACY_DEFAULT_RELAY = 'wss://omokoda.duckdns.org:3443';

/**
 * Relay list to use for stored settings: current shipped defaults when
 * none are stored, current defaults when the stored list is exactly
 * the previous single default, otherwise the user's own list untouched.
 */
export function resolveStoredRelays(stored: string[] | undefined): string[] {
  if (!stored?.length) return [DEFAULT_RELAY, ...FALLBACK_RELAYS];
  if (stored.length === 1 && stored[0] === LEGACY_DEFAULT_RELAY) {
    return [DEFAULT_RELAY, ...FALLBACK_RELAYS];
  }
  return stored;
}

function makeDefaultSettings(): AppSettings {
  const { publicKey, privateKey } = generateIdentityKeyPairSync();
  return {
    userName: 'My Node',
    publicKey,
    privateKey,
    nostrRelays: [DEFAULT_RELAY, ...FALLBACK_RELAYS],
    // No hard-coded hosted TURN default. Configure a TURN credentials
    // URL in Settings; the previous omokoda URL is only a documented
    // example in the README.
    turnCredsUrl: '',
    listenPort: 10008,
    addresses: [],
    activeAddresses: [],
    enableVideoDefault: true,
    theme: 'dark',
    ringtoneVolume: 0.8,
    vibrate: true,
    discoverable: false,
    signallingLimits: { ...DEFAULT_SIGNALLING_LIMITS },
  };
}

const SEED_CONTACTS: Contact[] = [
  {
    name: 'Agent Voice (AI)',
    publicKey: 'c148f3b60583ebc9c3eb8e42f44a4c78f8f5f59bbf6d47e553d3d030e9f1ab65',
    addresses: ['omokoda.duckdns.org:10008'],
    relays: ['wss://omokoda.duckdns.org:3443'],
    state: 'online',
    addedAt: Date.now() - 3600000,
  },
];

const SEED_EVENTS: CallEvent[] = [];

type ContactsListener = (contacts: Contact[]) => void;

class StorageService {
  private contactListeners = new Set<ContactsListener>();

  /** Subscribe to contact changes (add/block/delete/import). */
  onContactsChange(cb: ContactsListener): () => void {
    this.contactListeners.add(cb);
    return () => this.contactListeners.delete(cb);
  }

  getSettings(): AppSettings {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      const defaults = makeDefaultSettings();
      this.saveSettings(defaults);
      return defaults;
    }
    try {
      const stored = JSON.parse(raw) as AppSettings;
      // Private key custody: merge the session-custody key (or migrate
      // a legacy key found in localStorage) into the returned settings.
      // The persisted localStorage copy never carries the key.
      const legacyKey =
        typeof stored.privateKey === 'string' && stored.privateKey.length === 64
          ? stored.privateKey
          : null;
      stored.privateKey = legacyKey ?? readSessionPrivateKey() ?? '';
      // Ensure secp256k1 public key is consistent with stored private key
      if (stored.privateKey.length === 64) {
        try { stored.publicKey = derivePublicKey(stored.privateKey); } catch {}
      }
      // Backfill fields missing from old data. Installs still carrying
      // exactly the previous single shipped default are migrated to
      // the current defaults; custom relay lists are left untouched.
      stored.nostrRelays = resolveStoredRelays(stored.nostrRelays);
      if (stored.turnCredsUrl === undefined) stored.turnCredsUrl = '';
      // Privacy-respecting default: discovery is OFF unless the user previously opted in.
      if (stored.discoverable === undefined) stored.discoverable = false;
      stored.signallingLimits = resolveSignallingLimits(stored.signallingLimits);
      if (legacyKey) {
        // Migrate: move the legacy localStorage key into session
        // custody and rewrite localStorage settings without it.
        writeSessionPrivateKey(legacyKey);
        this.saveSettings(stored);
      }
      return stored;
    } catch {
      const defaults = makeDefaultSettings();
      this.saveSettings(defaults);
      return defaults;
    }
  }

  saveSettings(settings: AppSettings): void {
    // Strip the private key from anything persisted to localStorage;
    // keep it only in session custody (see note at top of file). The
    // in-memory object passed in keeps its privateKey field.
    const { privateKey, ...persisted } = settings;
    if (privateKey) writeSessionPrivateKey(privateKey);
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(persisted));
  }

  // ── peer card pins ──────────────────────────────────────────────────
  // Pins live in the app's existing peer state (localStorage), keyed by
  // peer identity. A contact's legacy `cardFingerprint` is still read as
  // a fingerprint-only pin, and is cleared on an explicit re-pin.

  private pinStore(): LocalStorageCardPinStore {
    return new LocalStorageCardPinStore(localStorage);
  }

  /** Read the pin for a peer: pinned, absent (first contact) or unreachable. */
  getPeerPin(peerPk: string): PinRead {
    try {
      const pin = this.pinStore().get(peerPk);
      if (pin) return { state: 'pinned', pin };
      const contact = this.getContacts().find(
        (c) => c.publicKey.toLowerCase() === peerPk.toLowerCase()
      );
      if (contact?.cardFingerprint) {
        // Legacy fingerprint pin from an earlier import: enforce it, with
        // no SID/CARD reference recorded.
        return {
          state: 'pinned',
          pin: {
            peerPk: peerPk.toLowerCase(),
            fingerprint: contact.cardFingerprint.toLowerCase(),
            keyBinding: contact.publicKey.toLowerCase(),
            protocol: 'agent-mesh-native',
            curve: 'secp256k1',
            pinnedAt: 0,
          },
        };
      }
      return { state: 'absent' };
    } catch (err) {
      return {
        state: 'unreachable',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Store a pin after a call's answer has succeeded. */
  savePeerPin(pin: CardPin): boolean {
    try {
      this.pinStore().set(pin);
      return true;
    } catch {
      return false;
    }
  }

  /** Explicit re-pin: forget the pinned card so the next call re-pins it. */
  repinContactCard(peerPk: string): void {
    try {
      this.pinStore().remove(peerPk);
    } catch { /* unreachable store: nothing to clear */ }
    const contacts = this.getContacts();
    const contact = contacts.find((c) => c.publicKey.toLowerCase() === peerPk.toLowerCase());
    if (contact?.cardFingerprint) {
      delete contact.cardFingerprint;
      this.saveContacts(contacts);
    }
  }

  getContacts(): Contact[] {
    const raw = localStorage.getItem(CONTACTS_STORAGE_KEY);
    if (!raw) {
      this.saveContacts(SEED_CONTACTS);
      return [...SEED_CONTACTS];
    }
    try {
      return JSON.parse(raw);
    } catch {
      return [...SEED_CONTACTS];
    }
  }

  saveContacts(contacts: Contact[]): void {
    localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(contacts));
    this.contactListeners.forEach((cb) => cb([...contacts]));
  }

  addContact(contact: Contact): boolean {
    const contacts = this.getContacts();
    const existingIndex = contacts.findIndex(
      (c) => c.publicKey.toLowerCase() === contact.publicKey.toLowerCase()
    );
    if (existingIndex >= 0) {
      contacts[existingIndex] = { ...contacts[existingIndex], ...contact };
    } else {
      contacts.unshift(contact);
    }
    this.saveContacts(contacts);
    return true;
  }

  deleteContact(publicKey: string): void {
    const contacts = this.getContacts().filter(
      (c) => c.publicKey.toLowerCase() !== publicKey.toLowerCase()
    );
    this.saveContacts(contacts);
  }

  toggleBlockContact(publicKey: string): void {
    const contacts = this.getContacts();
    const c = contacts.find((item) => item.publicKey.toLowerCase() === publicKey.toLowerCase());
    if (c) {
      c.blocked = !c.blocked;
      c.state = c.blocked ? 'blocked' : 'offline';
      this.saveContacts(contacts);
    }
  }

  getEvents(): CallEvent[] {
    const raw = localStorage.getItem(EVENTS_STORAGE_KEY);
    if (!raw) {
      this.saveEvents(SEED_EVENTS);
      return [...SEED_EVENTS];
    }
    try {
      return JSON.parse(raw);
    } catch {
      return [...SEED_EVENTS];
    }
  }

  saveEvents(events: CallEvent[]): void {
    localStorage.setItem(EVENTS_STORAGE_KEY, JSON.stringify(events));
  }

  addEvent(event: CallEvent): void {
    const events = this.getEvents();
    events.unshift(event);
    if (events.length > 100) events.length = 100;
    this.saveEvents(events);
  }

  clearEvents(): void {
    localStorage.removeItem(EVENTS_STORAGE_KEY);
  }

  /**
   * Signed peer-state archive (contacts incl. block list + card pins).
   * Settings, events and every key are excluded by construction:
   * the archive builder allowlists fields, and the signing key
   * itself never enters the file. See peerStateArchive.ts.
   */
  exportBackup(): string {
    const signingKey = this.getSettings().privateKey;
    return createPeerStateArchive(
      { contacts: this.getContacts(), pins: this.pinStore().all() },
      signingKey,
    );
  }

  /** Raw durable counts without triggering lazy seeding. */
  private durableCounts(): { contacts: number; pins: number } {
    let contacts = 0;
    try {
      const raw = localStorage.getItem(CONTACTS_STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) contacts = parsed.length;
    } catch { contacts = 0; }
    return { contacts, pins: this.pinStore().all().length };
  }

  /**
   * Restore a signed archive. Version, signature and every record
   * shape are verified before anything is written; a non-empty
   * target refuses unless the caller passes explicit overwrite.
   */
  importBackup(
    jsonString: string,
    opts: { overwrite?: boolean } = {},
  ): { success: boolean; message: string; code?: ArchiveRefusalCode } {
    const verdict = verifyPeerStateArchive(jsonString);
    if (!verdict.ok) {
      return { success: false, code: verdict.code, message: `${verdict.code}: ${verdict.reason}` };
    }
    const counts = this.durableCounts();
    if ((counts.contacts > 0 || counts.pins > 0) && !opts.overwrite) {
      return {
        success: false,
        code: 'backup_target_not_empty',
        message: 'backup_target_not_empty: contacts or pins already exist; restore refused without explicit overwrite',
      };
    }
    try {
      this.saveContacts(verdict.snapshot.contacts);
      this.pinStore().replaceAll(verdict.snapshot.pins);
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : 'restore write failed' };
    }
    return { success: true, message: 'Backup restored successfully' };
  }
}

export const storage = new StorageService();
