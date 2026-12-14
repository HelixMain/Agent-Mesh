/**
 * 3-layer NIP-17 gift wrap used by the Meshenger-compatible door.
 * Outbound only: inbound unwrapping lives in nostr.ts
 * (`decryptSignalEvent`), which verifies the outer kind:1059 and the
 * inner kind:13 seal before it trusts the rumor.
 */

import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, nip44 } from 'nostr-tools';
import type { SignedEventLike } from '../nostr';
import type { MeshSignalPayload } from './types';

export function buildNip17SignalEvent(
  senderSk: Uint8Array,
  recipientPk: string,
  payload: MeshSignalPayload,
): SignedEventLike {
  const senderPk = getPublicKey(senderSk);
  const now = Math.floor(Date.now() / 1000);
  const rumor = {
    kind: 14,
    pubkey: senderPk,
    created_at: now,
    tags: [['p', recipientPk]],
    content: JSON.stringify(payload),
    id: '',
  };
  rumor.id = getEventHash(rumor as unknown as SignedEventLike);

  const sealContent = nip44.v2.encrypt(
    JSON.stringify(rumor),
    nip44.v2.utils.getConversationKey(senderSk, recipientPk),
  );
  const seal = finalizeEvent(
    { kind: 13, content: sealContent, tags: [], created_at: now - Math.floor(Math.random() * 120) },
    senderSk,
  );

  // Gift wrap is signed by a throwaway key so the relay sees neither
  // the sender nor the recipient identity on the outer event.
  const ephemeralSk = generateSecretKey();
  const wrapContent = nip44.v2.encrypt(
    JSON.stringify(seal),
    nip44.v2.utils.getConversationKey(ephemeralSk, recipientPk),
  );
  return finalizeEvent(
    {
      kind: 1059,
      content: wrapContent,
      tags: [['p', recipientPk]],
      created_at: now - Math.floor(Math.random() * 120),
    },
    ephemeralSk,
  ) as unknown as SignedEventLike;
}
