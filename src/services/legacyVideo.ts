/**
 * Legacy video negotiation, decided from the peer's verified card.
 *
 * The room path reads video capability from the verified Card Genesis.
 * This is the same rule for the shipped path, in one function, called
 * before any media factory:
 *
 * - we send video only if the peer's card declares `videoReceive`
 *   (they can receive it), and we accept their video only if the card
 *   declares `videoSend`;
 * - no card and no pinned capability means no video, audio continues,
 *   and the downgrade is named and counted;
 * - a card that fails verification or whose pin changed never enables
 *   video, and a remote video m-line is answered `inactive` (never
 *   `recvonly`), so no black placeholder frames are sent.
 */

import { verifyCardGenesis } from './mesh/card';
import { checkPin, type PinRead } from './mesh/pins';
import type { MeshCapabilities, MeshCardGenesis } from './mesh/types';

export type LegacyVideoCode =
  | 'video_offered'
  | 'video_not_declared'
  | 'video_card_absent'
  | 'video_card_unreadable'
  | 'video_card_invalid'
  | 'video_card_mismatch'
  | 'video_refused_undeclared';

export interface LegacyVideoDecision {
  /** May we send our camera. */
  send: boolean;
  /** May we accept the peer's video. */
  receive: boolean;
  /** Named outcome; always set. */
  code: LegacyVideoCode;
  reason: string;
  /** True when a remote video m-line must be answered inactive. */
  refuseRemoteVideo: boolean;
}

export interface LegacyVideoInput {
  /** The peer's card from this signal, when it carried one. */
  card?: MeshCardGenesis;
  /** Signalling identity that must match the card/binding. */
  senderPk: string;
  /** Pin state read before the decision; a mismatch refuses video. */
  pin?: PinRead;
  /** Pinned capabilities from the last verified card, for outbound calls. */
  pinnedCapabilities?: MeshCapabilities;
  /** Which direction this decision is about. */
  intended: 'send' | 'receive' | 'both';
  /** The remote SDP carries a video m-line. */
  remoteOfferHasVideo?: boolean;
}

function decision(
  send: boolean,
  receive: boolean,
  code: LegacyVideoCode,
  reason: string,
  refuseRemoteVideo = false,
): LegacyVideoDecision {
  return { send, receive, code, reason, refuseRemoteVideo };
}

export function decideLegacyVideo(input: LegacyVideoInput): LegacyVideoDecision {
  let capabilities: MeshCapabilities | undefined;

  if (input.card) {
    const card = input.card;
    const protocol = card.protocol;
    // Verify the card on its own, then compare with the pin: that keeps
    // "tampered" (invalid signature/body) distinct from "changed since it
    // was pinned" instead of reporting both as an invalid card.
    const verified = verifyCardGenesis(card, { senderPk: input.senderPk, protocol });
    if (!verified.ok) {
      return decision(false, false, 'video_card_invalid',
        `peer card does not verify: ${verified.reason}`, true);
    }
    if (input.pin?.state === 'pinned') {
      const pinCheck = checkPin(input.pin.pin, card);
      if (pinCheck.status === 'mismatch') {
        return decision(false, false, 'video_card_mismatch', pinCheck.reason, true);
      }
    }
    capabilities = card.abilities;
  } else if (input.pin?.state === 'unreachable') {
    return decision(false, false, 'video_card_unreadable',
      'pin store unreachable, so the card cannot be trusted for video');
  } else if (input.pin?.state === 'pinned' && input.pinnedCapabilities) {
    capabilities = input.pinnedCapabilities;
  }

  if (!capabilities) {
    return decision(false, false, 'video_card_absent',
      'no peer card yet, so video is not offered');
  }

  const canSend = capabilities.videoReceive === true;
  const canReceive = capabilities.videoSend === true;
  const send = input.intended === 'send' || input.intended === 'both' ? canSend : false;
  const receive = input.intended === 'receive' || input.intended === 'both' ? canReceive : false;

  if (input.remoteOfferHasVideo && input.intended !== 'send' && !canReceive) {
    // The peer offered video but its card says nothing about sending it:
    // refuse the m-line rather than answering recvonly.
    return decision(send, false, 'video_refused_undeclared',
      'peer card does not declare video send, so its video is refused', true);
  }

  if (input.intended === 'send' && !send) {
    return decision(false, canReceive, 'video_not_declared',
      'peer card does not declare video receive, so video is not offered');
  }
  if (input.intended === 'receive' && !receive) {
    return decision(canSend, false, 'video_not_declared',
      'peer card does not declare video send, so its video is refused', true);
  }
  if (input.intended === 'both' && !send && !receive) {
    return decision(false, false, 'video_not_declared',
      'peer card declares no video, so video is not offered');
  }

  return decision(send, receive, 'video_offered', 'peer card declares video');
}

/** True when an SDP offer carries a video media line. */
export function sdpHasVideo(sdp: string | undefined): boolean {
  return typeof sdp === 'string' && /^m=video /m.test(sdp);
}
