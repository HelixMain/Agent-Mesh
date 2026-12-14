# Peer-state backup, restore and health (MASTER S14)

Agent-Mesh has no server-side account. The durable state that is
yours to carry between devices is exactly:

- **contacts**, including the block list (`blocked` on a contact);
- **verified Card Genesis pins** per peer (fingerprint, SID/CARD
  reference, bound key, protocol/curve, declared capabilities
  including video).

Not exportable, by construction: the identity signing/private key,
session keys, relay credentials/tokens, settings and call history.
The archive is built field-by-field from allowlists
(`src/services/peerStateArchive.ts`), so a secret field on a
runtime object cannot ride along, and any secret-looking member in
an incoming archive is refused (`backup_forbidden_member`).

## Format

One JSON file: `format`, `version` (1), `exportedAt`,
`signerPubkey`, `payload {contacts, pins}`, `signature`. The
signature is secp256k1 Schnorr over SHA-256 of the canonical
unsigned body, using the existing identity key (the Card Genesis
scheme). A signature rather than a MAC because the identity key
already exists; a MAC would need a new shared secret to hand out.

## Restore rules (fail closed, before anything is written)

`backup_corrupt`, `backup_wrong_version`, `backup_bad_signature`,
`backup_unknown_member`, `backup_forbidden_member`,
`backup_record_invalid` (including a dropped required pin field or
a tampered-but-re-signed record shape), and
`backup_target_not_empty` when contacts/pins already exist and the
caller did not pass explicit overwrite (the UI asks the user at
that point; silence or cancel keeps the current state). A
legitimately re-signed updated pin set restores cleanly, and pins
round-trip so cards that re-arrive still match.

## Health check

```
node scripts/peer-state-health.mjs <archive.json>
```

Tri-state, skip is never a pass: exit 0 `HEALTH ok`, exit 1
`HEALTH fail <reason>`, exit 2 `HEALTH skip` when no file is given.
It re-derives the canonical digest and signature check without
importing anything; full shape validation still happens in the app
on restore.

## Honest limits

- The archive is a user-carried file. There is no key escrow, no
  cloud copy and no password on the file: anyone holding it can
  read the contacts/pins, and anyone holding the identity key can
  sign a replacement archive. Keep the file like a contacts list.
- Restoring replaces the whole contact/pin set (with the explicit
  overwrite decision); there is no merge.
- Old unsigned backups (the previous `exportBackup` shape, which
  included settings and the private key) are refused as
  `backup_corrupt`/`backup_wrong_version`. That is deliberate: the
  old format trusted the file, and it leaked the signing key.
- Calls, settings and identity itself are not restored; move the
  identity key through the existing custody path separately.
