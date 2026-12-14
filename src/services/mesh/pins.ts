/**
 * Card pinning (TOFU with a memory).
 *
 * The first card that proves a peer on a completed call is pinned per
 * peer identity (the signalling pubkey). A later card must present the
 * same fingerprint and, when it pins one, the same SID/CARD reference.
 * Three states are kept apart on purpose:
 *
 *   pinned       a card was pinned; the presented card must match it
 *   absent       nothing pinned yet: allowed, and pinned on the next
 *                successful answer (the nostr_only-style rule)
 *   unreachable  the pin store could not be read or written: allowed but
 *                counted, so a storage fault never blocks a call silently
 *
 * A mismatch is refused and named, field by field, so the user learns
 * "the card changed" rather than "call failed". Re-pinning is explicit
 * (`removePin` on the store, `storage.repinContactCard` in the app), so a
 * peer cannot rotate a card by simply presenting a new one.
 */

import type { MeshCapabilities, MeshCardGenesis } from './types';

export interface CardPin {
  /** Signalling identity this pin belongs to (lowercase hex). */
  peerPk: string;
  /** Card Genesis fingerprint: SHA-256 of the canonical body. */
  fingerprint: string;
  /** Signed SID/CARD reference carried in the binding, when present. */
  sidId?: string;
  cardId?: string;
  actingHash?: string;
  /** Key the card vouches for (binding key, else the issuer identity). */
  keyBinding: string;
  protocol: string;
  curve: string;
  /** Capabilities from the verified card; used to decide video later. */
  capabilities?: MeshCapabilities;
  /** Unix seconds when the pin was taken. */
  pinnedAt: number;
}

/** A minimal key/value pin store: localStorage today, a file later. */
export interface CardPinStore {
  get(peerPk: string): CardPin | undefined;
  set(pin: CardPin): void;
  remove(peerPk: string): void;
}

export type PinRead =
  | { state: 'pinned'; pin: CardPin }
  | { state: 'absent' }
  | { state: 'unreachable'; error: string };

export type PinMismatchField = 'fingerprint' | 'acting_hash' | 'card_id' | 'sid_id' | 'key_binding';

export type PinVerdict =
  | { status: 'match'; pin: CardPin }
  | { status: 'mismatch'; field: PinMismatchField; reason: string; pin: CardPin };

export const PIN_MISMATCH_CODE = 'pin_mismatch';

/** Human-readable, distinct reason for each kind of change. */
const MISMATCH_REASONS: Record<PinMismatchField, string> = {
  fingerprint: 'pinned card fingerprint changed',
  acting_hash: 'pinned acting hash changed',
  card_id: 'pinned card id changed',
  sid_id: 'pinned SID id changed',
  key_binding: 'pinned card now binds a different key',
};

/** The binding that carries the SID/CARD reference, if the card has one. */
function identityBinding(card: MeshCardGenesis) {
  return card.bindings.find((b) => b.sid_id || b.card_id || b.acting_hash);
}

export function pinFromCard(
  card: MeshCardGenesis,
  peerPk: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): CardPin {
  const ref = identityBinding(card);
  return {
    peerPk: peerPk.toLowerCase(),
    fingerprint: card.fingerprint.toLowerCase(),
    ...(ref?.sid_id ? { sidId: ref.sid_id } : {}),
    ...(ref?.card_id ? { cardId: ref.card_id } : {}),
    ...(ref?.acting_hash ? { actingHash: ref.acting_hash.toLowerCase() } : {}),
    keyBinding: (card.bindings[0]?.public_key ?? card.identity).toLowerCase(),
    protocol: card.protocol,
    curve: card.curve,
    capabilities: { ...card.abilities },
    pinnedAt: nowSec,
  };
}

/**
 * Compare a presented card with a pin. Refuses on any change the pin
 * actually observed; a field the pin did not record is not compared.
 */
export function checkPin(pin: CardPin, card: MeshCardGenesis): PinVerdict {
  const present = pinFromCard(card, pin.peerPk, pin.pinnedAt);
  const field = (f: PinMismatchField): PinVerdict => ({
    status: 'mismatch',
    field: f,
    reason: MISMATCH_REASONS[f],
    pin,
  });

  // Most specific first: a changed SID/CARD reference (the acting hash is
  // the one that decides whether an agent may act) is named before the
  // general "the card bytes changed" fingerprint message.
  if (pin.keyBinding && present.keyBinding !== pin.keyBinding) return field('key_binding');
  if (pin.sidId && present.sidId !== pin.sidId) return field('sid_id');
  if (pin.cardId && present.cardId !== pin.cardId) return field('card_id');
  // A pinned acting hash that the new card no longer carries is a
  // downgrade: the reference the pin relied on is gone, so refuse.
  if (pin.actingHash && present.actingHash !== pin.actingHash) return field('acting_hash');
  if (present.fingerprint !== pin.fingerprint) return field('fingerprint');
  return { status: 'match', pin };
}

/** Read a pin without letting a storage fault end the call. */
export function readPin(store: CardPinStore | undefined, peerPk: string): PinRead {
  if (!store) return { state: 'absent' };
  try {
    const pin = store.get(peerPk.toLowerCase());
    return pin ? { state: 'pinned', pin } : { state: 'absent' };
  } catch (err) {
    return { state: 'unreachable', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Write a pin; reports `false` when the store refused the write. */
export function writePin(store: CardPinStore | undefined, pin: CardPin): boolean {
  if (!store) return false;
  try {
    store.set(pin);
    return true;
  } catch {
    return false;
  }
}

/** In-memory store for tests and for a room with no persistence. */
export class MemoryCardPinStore implements CardPinStore {
  private readonly pins = new Map<string, CardPin>();

  get(peerPk: string): CardPin | undefined {
    return this.pins.get(peerPk.toLowerCase());
  }

  set(pin: CardPin): void {
    this.pins.set(pin.peerPk.toLowerCase(), { ...pin });
  }

  remove(peerPk: string): void {
    this.pins.delete(peerPk.toLowerCase());
  }

  /** Every pin (backup export). */
  all(): CardPin[] {
    return [...this.pins.values()].map((p) => ({ ...p }));
  }

  /** Replace the whole pin set (verified backup restore only). */
  replaceAll(pins: CardPin[]): void {
    this.pins.clear();
    for (const pin of pins) this.pins.set(pin.peerPk.toLowerCase(), { ...pin });
  }
}

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Pin store in the app's existing peer state (localStorage). One JSON
 * object keyed by peer identity; no new filesystem path is invented.
 */
export class LocalStorageCardPinStore implements CardPinStore {
  constructor(
    private readonly storage: KeyValueStorage,
    private readonly key = 'meshenger_peer_pins_v1',
  ) {}

  private readAll(): Record<string, CardPin> {
    const raw = this.storage.getItem(this.key);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, CardPin>) : {};
    } catch {
      // Unreadable pin state must not authorise a peer: start empty and
      // therefore re-pin on the next successful answer.
      return {};
    }
  }

  get(peerPk: string): CardPin | undefined {
    return this.readAll()[peerPk.toLowerCase()];
  }

  set(pin: CardPin): void {
    const all = this.readAll();
    all[pin.peerPk.toLowerCase()] = pin;
    this.storage.setItem(this.key, JSON.stringify(all));
  }

  remove(peerPk: string): void {
    const all = this.readAll();
    delete all[peerPk.toLowerCase()];
    this.storage.setItem(this.key, JSON.stringify(all));
  }

  /** Every pin (backup export). */
  all(): CardPin[] {
    return Object.values(this.readAll());
  }

  /** Replace the whole pin set (verified backup restore only). */
  replaceAll(pins: CardPin[]): void {
    const all: Record<string, CardPin> = {};
    for (const pin of pins) all[pin.peerPk.toLowerCase()] = pin;
    this.storage.setItem(this.key, JSON.stringify(all));
  }
}
