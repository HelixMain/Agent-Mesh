# Peer trust: admission, legacy credentials, card pinning

Two questions are answered before a call makes a sound: may this peer
reach us at all, and is the card it presents the one we accepted last
time. Both are decided before a ring, a session or a media factory.

## 1. Admission (both paths)

`src/services/mesh/admission.ts` is the only policy:

| State | When | Result |
| --- | --- | --- |
| `allowed` | the sender is a stored contact and not blocked | continue to the credential check |
| `blocked` | the contact is blocked | no ring, no session; live call ends now |
| `unknown` | no contact with that pubkey | no ring, no session |

Legacy path (`callManager._onIncomingSignal`): the contact list is read
fresh for every signal, so the decision is made per offer, not
remembered. `storage.onContactsChange` ends a live call the moment its
peer is blocked or deleted (`tests/blocked-contact.test.ts`).

Mesh room (`MeshRoom`): `admitPeer` is checked at the top of
`handleSignal`, before the credential and before `createMedia`, so a
refused peer cannot reach `ringing` or open a port. `applyAdmission()`
re-applies the policy to live sessions when the contact list changes.
The library default is `() => 'allowed'`; the shipped app passes the
contact list.

Tests: `tests/legacy-admission-pin.test.ts` (blocked and unknown never
ring, live block ends the call), `tests/mesh-admission-pin.test.ts`
(same on the room, no media port created).

## 2. Legacy path and Card Genesis

The legacy wire requires a Card Genesis. When there is none, the path
refuses with a named reason; it never allows an unbound call:

| Situation | `code` | `reason` |
| --- | --- | --- |
| no card, no binding | `credential_missing` | no Card Genesis and no identity binding |
| binding with another schema | `credential_unknown_schema` | identity binding schema is not `helix.agent-identity-binding/1` |
| known schema, bad field | `credential_malformed` | identity binding field `<x>` is missing or malformed |
| binding for a non-mesh door | `credential_wrong_door` | identity binding is for the `<door>` door, not the mesh door |
| binding names another key | `credential_key_mismatch` | identity binding was issued for a different runtime key |
| well-shaped binding | `credential_signer_unpinned` | identity binding cannot be verified: no pinned company signer key |

Why a binding is refused rather than verified: a
`helix.agent-identity-binding/1` record is only as trustworthy as the
company identity key that signed it. The shipped app has no pinned
signer key configured, so verifying the embedded `signer_pubkey` against
itself would be trusting a record that vouches for itself. The schema is
shape-checked so the refusal names the exact difference; when a pinned
signer exists, `legacyCard.refuseIdentityBinding` is the one place to
extend.

`verifyLegacyPeerCard(card, senderPk, pinnedFingerprint?)` is kept for
callers that only have a card; it delegates to
`verifyLegacyCredential`.

## 3. Card pinning (TOFU with a memory)

The first card that proves a peer on a completed answer is pinned per
peer identity (the signalling pubkey). A later card must match:

- the card fingerprint, and
- when the pin recorded one: SID id, CARD id and acting hash, and
- the key the card binds.

Three states are kept apart, the same way agent-voice distinguishes them:

| Pin state | Result |
| --- | --- |
| `absent` (first contact) | allowed; pinned on the next successful answer |
| `pinned` + match | allowed |
| `pinned` + mismatch | refused, named by field |
| `unreachable` (store throws) | allowed, counted (`pinUnreachable`), not pinned |

Refusal reasons are specific: `pin_mismatch: pinned acting hash changed`,
`pinned card id changed`, `pinned SID id changed`, `pinned card now binds
a different key`, `pinned card fingerprint changed`. A mismatch is
therefore visibly different from a first contact.

Where pins live: `LocalStorageCardPinStore` in the app's existing peer
state (localStorage key `meshenger_peer_pins_v1`, one JSON object keyed
by peer pubkey). A contact's older `cardFingerprint` is still read as a
fingerprint-only pin. No filesystem path was invented.

Explicit re-pin: `storage.repinContactCard(peerPk)` forgets the pin (and
clears the legacy fingerprint) so the next call pins again. Nothing
re-pins automatically on a mismatch.

Room: `MeshRoomOptions.pinStore`; mismatch is refused before ring/media,
absence pins on the answer (`answerOffer` for a callee, accepted answer
for a caller), and a throwing store is counted.

Tests: `tests/legacy-admission-pin.test.ts` (absent allowed and pinned on
answer, changed acting hash named, changed fingerprint named, unreachable
allowed and counted, explicit re-pin), `tests/mesh-admission-pin.test.ts`
(same on the room plus no media on refusal).

## Video capability from the card (legacy path)

`src/services/legacyVideo.ts` is the single decision, read before any
media factory. It uses the verified card from the signal, or the pinned
capabilities from the last verified card for an outbound call where no
card is in hand:

| Input | Outcome |
| --- | --- |
| card declares `videoReceive` | we offer/send video (`video_offered`) |
| card declares `videoSend` | we accept the peer's video |
| card silent about video | audio only (`video_not_declared`), or the remote m-line is answered `inactive` (`video_refused_undeclared`) |
| no card and no pin | audio only (`video_card_absent`) |
| pin store unreadable | audio only (`video_card_unreadable`) |
| tampered card | refused (`video_card_invalid`) |
| card changed since the pin | refused (`video_card_mismatch`) |

A remote video m-line is never answered `recvonly`, so no black
placeholder frames are sent. Every outcome is counted in
`callManager.getSecurityCounters().videoOffered/videoDowngraded/videoRefused`
with `lastVideoOutcome` naming the stage, code and reason.

## Not covered here

- Physical LAN and cross-NAT proofs stay blocked on hardware.
