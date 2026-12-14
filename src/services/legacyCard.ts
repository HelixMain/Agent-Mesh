/**
 * Card Genesis + identity binding for the shipped (legacy) call path.
 *
 * The shipped UI predates the mesh adapter, so it now carries the same
 * signed Card Genesis the room checks: offers and answers attach our
 * card, and inbound offers/answers are refused unless the peer's
 * credential verifies for the signalling sender. Fail closed: no
 * credential, bad card, wrong sender, expired card, a door we do not
 * speak, or a card that changed since it was pinned all stop the call
 * before media is negotiated.
 *
 * LEGACY PATH AND IDENTITY BINDINGS
 * The other three doors speak `helix.agent-identity-binding/1` (OMO,
 * agent-os/contracts/agent-identity-binding.json). This path does not
 * accept that record in place of a Card Genesis: a binding is only as
 * trustworthy as the company identity key that signed it, and the
 * shipped app has no pinned signer key configured, so accepting one
 * would be trusting a record that signs itself. A binding presented
 * without a card is therefore refused with a named reason, never
 * silently allowed. If a pinned signer is ever configured, the verifier
 * below is the single place to add it.
 */

import type { AppSettings } from '../types';
import { buildCardGenesis, secp256k1Signer, verifyCardGenesis } from './mesh/card';
import {
  checkPin,
  pinFromCard,
  PIN_MISMATCH_CODE,
  type CardPin,
  type PinRead,
} from './mesh/pins';
import { NATIVE_CAPABILITIES, type MeshAuthResult, type MeshCardGenesis } from './mesh/types';

/** How long a freshly minted card is valid. A new one is minted per offer. */
export const LEGACY_CARD_TTL_SEC = 3600;

/** The one identity-binding schema the rest of the system speaks. */
export const IDENTITY_BINDING_SCHEMA = 'helix.agent-identity-binding/1';

/** Named refusals; a caller may surface `reason` to the user as-is. */
export type LegacyRefusalCode =
  | 'card_unknown_door'
  | 'card_no_audio'
  | 'credential_missing'
  | 'credential_unknown_schema'
  | 'credential_malformed'
  | 'credential_wrong_door'
  | 'credential_key_mismatch'
  | 'credential_signer_unpinned'
  | typeof PIN_MISMATCH_CODE
  | string;

export interface LegacyCredentialResult extends MeshAuthResult {
  code?: LegacyRefusalCode;
  /** Pin to store once this call's answer has succeeded. */
  pin?: CardPin;
  /** A pin exists but the store could not be read; allowed and counted. */
  pinUnreachable?: boolean;
}

export interface LegacyCredential {
  card?: MeshCardGenesis;
  /** `helix.agent-identity-binding/1` record, if the peer sent one. */
  identityBinding?: unknown;
}

/**
 * Build this device's Card Genesis from the current settings.
 * Throws when the private key is missing or does not match the stored
 * public key, so callers must refuse rather than send an unsigned call.
 */
export function buildSelfCard(
  settings: Pick<AppSettings, 'privateKey' | 'publicKey' | 'nostrRelays'>,
  nowSec: number = Math.floor(Date.now() / 1000),
): MeshCardGenesis {
  if (typeof settings.privateKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(settings.privateKey)) {
    throw new Error('no usable private key for a Card Genesis');
  }
  const signer = secp256k1Signer(settings.privateKey);
  if (settings.publicKey && settings.publicKey.toLowerCase() !== signer.publicKey) {
    throw new Error('stored public key does not match the private key');
  }
  return buildCardGenesis({
    curve: 'secp256k1',
    identity: signer.publicKey,
    protocol: 'agent-mesh-native',
    abilities: NATIVE_CAPABILITIES,
    relays: settings.nostrRelays ?? [],
    issuedAt: nowSec,
    expiry: nowSec + LEGACY_CARD_TTL_SEC,
  }, signer);
}

function isHex(value: unknown, len: number): value is string {
  return typeof value === 'string' && new RegExp(`^[0-9a-fA-F]{${len}}$`).test(value);
}

/**
 * Shape-check an identity-binding record. Never accepted today (no
 * pinned signer), but the refusal names the exact difference so a
 * future verifier has one place to extend.
 */
function refuseIdentityBinding(
  record: unknown,
  senderPk: string,
): { code: LegacyRefusalCode; reason: string } {
  if (record === undefined || record === null) {
    return {
      code: 'credential_missing',
      reason: 'no Card Genesis and no identity binding',
    };
  }
  if (typeof record !== 'object') {
    return { code: 'credential_malformed', reason: 'identity binding is not an object' };
  }
  const r = record as Record<string, unknown>;
  if (r.schema !== IDENTITY_BINDING_SCHEMA) {
    return {
      code: 'credential_unknown_schema',
      reason: `identity binding schema is not ${IDENTITY_BINDING_SCHEMA}`,
    };
  }
  const bad = (field: string) => ({
    code: 'credential_malformed' as const,
    reason: `identity binding field ${field} is missing or malformed`,
  });
  if (typeof r.sid_id !== 'string' || !/^sid_[a-z0-9][a-z0-9-]*$/.test(r.sid_id)) return bad('sid_id');
  if (typeof r.card_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/.test(r.card_id)) return bad('card_id');
  if (typeof r.acting_hash !== 'string' || !/^[0-9a-f]{64}$/.test(r.acting_hash)) return bad('acting_hash');
  if (!Number.isInteger(r.issued_at) || (r.issued_at as number) < 0) return bad('issued_at');
  if (!isHex(r.signature, 128)) return bad('signature');
  if (r.door !== 'mesh' && r.door !== 'browser' && r.door !== 'telephone') return bad('door');
  if (r.door !== 'mesh') {
    return {
      code: 'credential_wrong_door',
      reason: `identity binding is for the ${String(r.door)} door, not the mesh door`,
    };
  }
  const pubkey = r.pubkey as Record<string, unknown> | undefined;
  if (!pubkey || typeof pubkey !== 'object' || typeof pubkey.value !== 'string') return bad('pubkey');
  if (pubkey.alg !== 'secp256k1-xonly' && pubkey.alg !== 'ed25519') return bad('pubkey.alg');
  if (pubkey.encoding !== 'hex' && pubkey.encoding !== 'bech32') return bad('pubkey.encoding');
  const value = pubkey.value.toLowerCase();
  const matchesSender = pubkey.encoding === 'hex'
    ? value === senderPk.toLowerCase()
    : value.includes(senderPk.toLowerCase()); // bech32 npub of the same key
  if (!matchesSender) {
    return {
      code: 'credential_key_mismatch',
      reason: 'identity binding was issued for a different runtime key',
    };
  }
  // Shape is valid and the runtime key matches, but nothing pins the
  // company signer key. Accepting this record would trust a signature
  // that vouches for itself.
  return {
    code: 'credential_signer_unpinned',
    reason: 'identity binding cannot be verified: no pinned company signer key',
  };
}

/**
 * Verify a peer card for the legacy wire, honouring a pinned fingerprint.
 * Kept for callers that only have a card (tests, older integrations).
 */
export function verifyLegacyPeerCard(
  card: MeshCardGenesis | undefined,
  senderPk: string,
  pinnedFingerprint?: string,
): MeshAuthResult {
  return verifyLegacyCredential({ card }, senderPk, { pinnedFingerprint });
}

/**
 * Verify the whole inbound credential: card first, then the pin.
 *
 * - a valid card that matches its pin is accepted and yields the pin to
 *   store after a successful answer;
 * - a card that changed since it was pinned is refused with a named,
 *   distinct reason (`pin_mismatch: ...`);
 * - an absent pin is allowed (first contact) and pinned on the answer;
 * - an unreadable pin store is allowed and reported as `pinUnreachable`,
 *   so a storage fault never silently freezes calls out.
 */
export function verifyLegacyCredential(
  credential: LegacyCredential,
  senderPk: string,
  opts: { pinnedFingerprint?: string; pin?: PinRead } = {},
): LegacyCredentialResult {
  const card = credential.card;
  if (!card) {
    const refusal = refuseIdentityBinding(credential.identityBinding, senderPk);
    return { ok: false, code: refusal.code, reason: refusal.reason };
  }

  const door = card.protocol;
  if (door !== 'agent-mesh-native' && door !== 'meshenger-compat') {
    return {
      ok: false,
      code: 'card_unknown_door',
      reason: `Card Genesis is for an unknown door: ${String(door)}`,
    };
  }

  const result = verifyCardGenesis(card, {
    senderPk,
    protocol: door,
    expectedFingerprint: opts.pinnedFingerprint,
  });
  if (!result.ok) return { ...result, code: 'card_invalid' };

  if (!card.abilities.audio) {
    return { ok: false, code: 'card_no_audio', reason: 'peer card declares no live audio' };
  }

  let pinUnreachable = false;
  const pin = opts.pin;
  if (pin?.state === 'pinned') {
    const verdict = checkPin(pin.pin, card);
    if (verdict.status === 'mismatch') {
      return {
        ok: false,
        code: PIN_MISMATCH_CODE,
        reason: `${PIN_MISMATCH_CODE}: ${verdict.reason}`,
      };
    }
  } else if (pin?.state === 'unreachable') {
    pinUnreachable = true;
  }

  return {
    ...result,
    pin: pinFromCard(card, senderPk),
    ...(pinUnreachable ? { pinUnreachable: true } : {}),
  };
}
