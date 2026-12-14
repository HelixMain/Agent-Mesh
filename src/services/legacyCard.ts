/**
 * Card Genesis for the shipped (legacy) call path.
 *
 * The shipped UI predates the mesh adapter, so it now carries the same
 * signed Card Genesis the room checks: offers and answers attach our
 * card, and inbound offers/answers are refused unless the peer's card
 * verifies for the signalling sender. Fail closed: no card, bad card,
 * wrong sender, expired card or a card that does not match the pinned
 * contact fingerprint all stop the call before media is negotiated.
 */

import type { AppSettings } from '../types';
import { buildCardGenesis, secp256k1Signer, verifyCardGenesis } from './mesh/card';
import { NATIVE_CAPABILITIES, type MeshAuthResult, type MeshCardGenesis } from './mesh/types';

/** How long a freshly minted card is valid. A new one is minted per offer. */
export const LEGACY_CARD_TTL_SEC = 3600;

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

/**
 * Verify a peer card for the legacy wire, honouring a pinned fingerprint.
 *
 * The shipped path and Mesh-Voice share the same kind:1059 wire, so a
 * card issued for either door is accepted here as long as it
 * authenticates this signalling sender. A card that declares no live
 * audio is refused: a card cannot promise less than a call needs.
 */
export function verifyLegacyPeerCard(
  card: MeshCardGenesis | undefined,
  senderPk: string,
  pinnedFingerprint?: string,
): MeshAuthResult {
  const door = card?.protocol;
  if (door !== 'agent-mesh-native' && door !== 'meshenger-compat') {
    return { ok: false, reason: 'card missing or issued for an unknown door' };
  }
  const result = verifyCardGenesis(card, {
    senderPk,
    protocol: door,
    expectedFingerprint: pinnedFingerprint,
  });
  if (!result.ok) return result;
  if (!card!.abilities.audio) {
    return { ok: false, reason: 'peer card declares no live audio' };
  }
  return result;
}
