/**
 * Who may reach this endpoint at all.
 *
 * One decision, used by both call paths before any state, ring or media:
 * an unknown sender is not admitted, a blocked sender is not admitted,
 * and only a known, unblocked contact past the credential check may ring.
 * Keeping it in one function is the point: the shipped path and the mesh
 * room must not drift into "the room rings anyone".
 */

export type PeerAdmission = 'allowed' | 'blocked' | 'unknown';

export interface AdmissibleContact {
  publicKey: string;
  blocked?: boolean;
}

export function admitPeer(
  contacts: readonly AdmissibleContact[],
  peerPk: string,
): PeerAdmission {
  const pk = peerPk.toLowerCase();
  const contact = contacts.find((c) => c.publicKey.toLowerCase() === pk);
  if (!contact) return 'unknown';
  if (contact.blocked) return 'blocked';
  return 'allowed';
}

/** Refusal text for a refused admission; distinct per state. */
export function admissionReason(state: Exclude<PeerAdmission, 'allowed'>): string {
  return state === 'blocked'
    ? 'peer is blocked'
    : 'peer is not a known contact';
}
