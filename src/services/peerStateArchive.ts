/**
 * Durable peer-state backup/restore (MASTER S14 + data portability).
 *
 * Durable and exportable: contacts (including the block list) and
 * verified Card Genesis pins per peer (fingerprint, SID/CARD
 * reference, bound key, protocol/curve, declared capabilities).
 * NOT exportable, by construction (allowlist field-by-field copy):
 * the identity signing/private key, session keys, relay
 * credentials/tokens, settings and call history.
 *
 * Integrity: Schnorr-signed with the existing secp256k1 identity
 * key over SHA-256 of the canonical unsigned body (the Card Genesis
 * scheme). A signature rather than a MAC because the identity key
 * already exists; a MAC would need a new shared secret.
 * Import verifies version, signature and every record shape
 * BEFORE writing anything. Refusals are named and fail closed.
 */

import { schnorr } from '@noble/curves/secp256k1.js';
import type { Contact, ContactState } from '../types';
import type { CardPin } from './mesh/pins';
import type { MeshCapabilities } from './mesh/types';
import { digestOf, fromHex, secp256k1Signer } from './mesh/card';

export const PEER_STATE_ARCHIVE_FORMAT = 'agent-mesh-peer-state';
export const PEER_STATE_ARCHIVE_VERSION = 1;

export interface PeerStateSnapshot {
  contacts: Contact[];
  pins: CardPin[];
}

export type ArchiveRefusalCode =
  | 'backup_corrupt'
  | 'backup_wrong_version'
  | 'backup_bad_signature'
  | 'backup_unknown_member'
  | 'backup_forbidden_member'
  | 'backup_record_invalid'
  | 'backup_target_not_empty'
  | 'backup_no_signing_key';

export type ArchiveVerdict =
  | { ok: true; snapshot: PeerStateSnapshot; signerPubkey: string; exportedAt: string }
  | { ok: false; code: ArchiveRefusalCode; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;
const SECRET_KEY_RE = /(private|secret|seckey|sessionkey|session_key|credential|token|password|seed)/i;

const CONTACT_FIELDS = new Set([
  'name', 'publicKey', 'addresses', 'relays', 'blocked', 'state',
  'lastWorkingAddress', 'addedAt', 'cardFingerprint',
]);
const PIN_FIELDS = new Set([
  'peerPk', 'fingerprint', 'sidId', 'cardId', 'actingHash', 'keyBinding',
  'protocol', 'curve', 'capabilities', 'pinnedAt',
]);
const CAPABILITY_FIELDS = ['audio', 'videoSend', 'videoReceive', 'chat', 'trickleIce', 'storeAndForward'] as const;
const TOP_MEMBERS = new Set(['format', 'version', 'exportedAt', 'signerPubkey', 'payload', 'signature']);
const PAYLOAD_MEMBERS = new Set(['contacts', 'pins']);
const CONTACT_STATES: ContactState[] = ['online', 'offline', 'pending', 'blocked', 'unreachable'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function refuse(code: ArchiveRefusalCode, reason: string): ArchiveVerdict {
  return { ok: false, code, reason };
}

/** Pick only allowlisted contact fields; secrets cannot ride along. */
export function sanitizeContactForArchive(c: Contact): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: c.name,
    publicKey: c.publicKey.toLowerCase(),
    addresses: [...(c.addresses ?? [])],
  };
  if (c.relays) out.relays = [...c.relays];
  if (c.blocked !== undefined) out.blocked = c.blocked;
  if (c.state !== undefined) out.state = c.state;
  if (c.lastWorkingAddress !== undefined) out.lastWorkingAddress = c.lastWorkingAddress;
  if (c.addedAt !== undefined) out.addedAt = c.addedAt;
  if (c.cardFingerprint) out.cardFingerprint = c.cardFingerprint.toLowerCase();
  return out;
}

/** Pick only allowlisted pin fields. */
export function sanitizePinForArchive(p: CardPin): Record<string, unknown> {
  const out: Record<string, unknown> = {
    peerPk: p.peerPk.toLowerCase(),
    fingerprint: p.fingerprint.toLowerCase(),
    keyBinding: p.keyBinding.toLowerCase(),
    protocol: p.protocol,
    curve: p.curve,
    pinnedAt: p.pinnedAt,
  };
  if (p.sidId) out.sidId = p.sidId;
  if (p.cardId) out.cardId = p.cardId;
  if (p.actingHash) out.actingHash = p.actingHash.toLowerCase();
  if (p.capabilities) {
    const caps: Record<string, boolean> = {};
    for (const f of CAPABILITY_FIELDS) caps[f] = Boolean(p.capabilities[f]);
    out.capabilities = caps;
  }
  return out;
}

interface UnsignedArchive {
  format: string;
  version: number;
  exportedAt: string;
  signerPubkey: string;
  payload: { contacts: Record<string, unknown>[]; pins: Record<string, unknown>[] };
}

/**
 * Build a signed archive (single JSON string) from a snapshot.
 * Throws an Error carrying `backup_no_signing_key` when the signer
 * key is not a usable secp256k1 secret.
 */
export function createPeerStateArchive(
  snapshot: PeerStateSnapshot,
  signerPrivateKeyHex: string,
  opts: { exportedAt?: string } = {},
): string {
  if (!/^[0-9a-fA-F]{64}$/.test(signerPrivateKeyHex ?? '')) {
    throw new Error('backup_no_signing_key: no usable identity signing key to sign the archive');
  }
  const signer = secp256k1Signer(signerPrivateKeyHex.toLowerCase());
  const contacts = [...snapshot.contacts]
    .map(sanitizeContactForArchive)
    .sort((a, b) => String(a.publicKey).localeCompare(String(b.publicKey)));
  const pins = [...snapshot.pins]
    .map(sanitizePinForArchive)
    .sort((a, b) => String(a.peerPk).localeCompare(String(b.peerPk)));
  const unsigned: UnsignedArchive = {
    format: PEER_STATE_ARCHIVE_FORMAT,
    version: PEER_STATE_ARCHIVE_VERSION,
    exportedAt: opts.exportedAt ?? new Date().toISOString(),
    signerPubkey: signer.publicKey,
    payload: { contacts, pins },
  };
  const signature = signer.sign(fromHex(digestOf(unsigned)));
  return JSON.stringify({ ...unsigned, signature }, null, 2);
}

function checkMemberKeys(
  rec: Record<string, unknown>,
  allowed: Set<string>,
  where: string,
): ArchiveVerdict | null {
  for (const key of Object.keys(rec)) {
    if (SECRET_KEY_RE.test(key)) {
      return refuse('backup_forbidden_member', `${where}: forbidden member "${key}" is not exportable state`);
    }
    if (!allowed.has(key)) {
      return refuse('backup_unknown_member', `${where}: unknown member "${key}"`);
    }
  }
  return null;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validateContact(raw: unknown, idx: number): Contact | ArchiveVerdict {
  const where = `contacts[${idx}]`;
  if (!isRecord(raw)) return refuse('backup_record_invalid', `${where}: not an object`);
  const memberBad = checkMemberKeys(raw, CONTACT_FIELDS, where);
  if (memberBad) return memberBad;
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 64) {
    return refuse('backup_record_invalid', `${where}: name is missing or invalid`);
  }
  if (typeof raw.publicKey !== 'string' || !HEX64.test(raw.publicKey.toLowerCase())) {
    return refuse('backup_record_invalid', `${where}: publicKey is not 64 hex chars`);
  }
  if (!isStringArray(raw.addresses)) {
    return refuse('backup_record_invalid', `${where}: addresses must be a string array`);
  }
  if (raw.relays !== undefined && !isStringArray(raw.relays)) {
    return refuse('backup_record_invalid', `${where}: relays must be a string array`);
  }
  if (raw.blocked !== undefined && typeof raw.blocked !== 'boolean') {
    return refuse('backup_record_invalid', `${where}: blocked must be a boolean`);
  }
  if (raw.state !== undefined && !CONTACT_STATES.includes(raw.state as ContactState)) {
    return refuse('backup_record_invalid', `${where}: state is not a known contact state`);
  }
  if (raw.lastWorkingAddress !== undefined && typeof raw.lastWorkingAddress !== 'string') {
    return refuse('backup_record_invalid', `${where}: lastWorkingAddress must be a string`);
  }
  if (raw.addedAt !== undefined && (typeof raw.addedAt !== 'number' || !Number.isFinite(raw.addedAt) || raw.addedAt < 0)) {
    return refuse('backup_record_invalid', `${where}: addedAt must be a non-negative number`);
  }
  if (raw.cardFingerprint !== undefined
    && (typeof raw.cardFingerprint !== 'string' || !HEX64.test(raw.cardFingerprint.toLowerCase()))) {
    return refuse('backup_record_invalid', `${where}: cardFingerprint is not 64 hex chars`);
  }
  const contact: Contact = {
    name: raw.name,
    publicKey: raw.publicKey.toLowerCase(),
    addresses: [...raw.addresses],
  };
  if (raw.relays !== undefined) contact.relays = [...(raw.relays as string[])];
  if (raw.blocked !== undefined) contact.blocked = raw.blocked as boolean;
  if (raw.state !== undefined) contact.state = raw.state as ContactState;
  if (raw.lastWorkingAddress !== undefined) contact.lastWorkingAddress = raw.lastWorkingAddress as string;
  if (raw.addedAt !== undefined) contact.addedAt = raw.addedAt as number;
  if (raw.cardFingerprint !== undefined) contact.cardFingerprint = (raw.cardFingerprint as string).toLowerCase();
  return contact;
}

function validatePin(raw: unknown, idx: number): CardPin | ArchiveVerdict {
  const where = `pins[${idx}]`;
  if (!isRecord(raw)) return refuse('backup_record_invalid', `${where}: not an object`);
  const memberBad = checkMemberKeys(raw, PIN_FIELDS, where);
  if (memberBad) return memberBad;
  for (const field of ['peerPk', 'fingerprint', 'keyBinding'] as const) {
    if (typeof raw[field] !== 'string' || !HEX64.test((raw[field] as string).toLowerCase())) {
      return refuse('backup_record_invalid', `${where}: ${field} is missing or not 64 hex chars`);
    }
  }
  if (typeof raw.protocol !== 'string' || raw.protocol.trim().length === 0) {
    return refuse('backup_record_invalid', `${where}: protocol is missing`);
  }
  if (typeof raw.curve !== 'string' || raw.curve.trim().length === 0) {
    return refuse('backup_record_invalid', `${where}: curve is missing`);
  }
  if (typeof raw.pinnedAt !== 'number' || !Number.isFinite(raw.pinnedAt) || raw.pinnedAt < 0) {
    return refuse('backup_record_invalid', `${where}: pinnedAt is missing or invalid`);
  }
  for (const field of ['sidId', 'cardId'] as const) {
    if (raw[field] !== undefined && (typeof raw[field] !== 'string' || (raw[field] as string).length === 0)) {
      return refuse('backup_record_invalid', `${where}: ${field} must be a non-empty string when present`);
    }
  }
  if (raw.actingHash !== undefined
    && (typeof raw.actingHash !== 'string' || !HEX64.test(raw.actingHash.toLowerCase()))) {
    return refuse('backup_record_invalid', `${where}: actingHash is not 64 hex chars`);
  }
  let capabilities: MeshCapabilities | undefined;
  if (raw.capabilities !== undefined) {
    if (!isRecord(raw.capabilities)) {
      return refuse('backup_record_invalid', `${where}: capabilities must be an object`);
    }
    for (const key of Object.keys(raw.capabilities)) {
      if (SECRET_KEY_RE.test(key)) {
        return refuse('backup_forbidden_member', `${where}.capabilities: forbidden member "${key}"`);
      }
      if (!(CAPABILITY_FIELDS as readonly string[]).includes(key)) {
        return refuse('backup_unknown_member', `${where}.capabilities: unknown member "${key}"`);
      }
    }
    const caps = {} as Record<string, boolean>;
    for (const f of CAPABILITY_FIELDS) {
      if (typeof raw.capabilities[f] !== 'boolean') {
        return refuse('backup_record_invalid', `${where}: capabilities.${f} is missing or not a boolean`);
      }
      caps[f] = raw.capabilities[f] as boolean;
    }
    capabilities = caps as unknown as MeshCapabilities;
  }
  const pin: CardPin = {
    peerPk: (raw.peerPk as string).toLowerCase(),
    fingerprint: (raw.fingerprint as string).toLowerCase(),
    keyBinding: (raw.keyBinding as string).toLowerCase(),
    protocol: raw.protocol as string,
    curve: raw.curve as string,
    pinnedAt: raw.pinnedAt as number,
  };
  if (raw.sidId !== undefined) pin.sidId = raw.sidId as string;
  if (raw.cardId !== undefined) pin.cardId = raw.cardId as string;
  if (raw.actingHash !== undefined) pin.actingHash = (raw.actingHash as string).toLowerCase();
  if (capabilities) pin.capabilities = capabilities;
  return pin;
}

/**
 * Verify an archive string completely: parse, member allowlists,
 * version, signature, then every record shape. Nothing is returned
 * for writing unless every check passes.
 */
export function verifyPeerStateArchive(json: string): ArchiveVerdict {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return refuse('backup_corrupt', 'archive is not valid JSON');
  }
  if (!isRecord(data)) return refuse('backup_corrupt', 'archive is not a JSON object');

  const topBad = checkMemberKeys(data, TOP_MEMBERS, 'archive');
  if (topBad) return topBad;

  if (data.format !== PEER_STATE_ARCHIVE_FORMAT) {
    return refuse('backup_corrupt', 'archive format is not agent-mesh-peer-state');
  }
  if (data.version !== PEER_STATE_ARCHIVE_VERSION) {
    return refuse('backup_wrong_version', `unsupported archive version ${String(data.version)}`);
  }
  if (typeof data.exportedAt !== 'string' || Number.isNaN(Date.parse(data.exportedAt))) {
    return refuse('backup_corrupt', 'archive exportedAt is missing or invalid');
  }
  if (typeof data.signerPubkey !== 'string' || !HEX64.test(data.signerPubkey.toLowerCase())) {
    return refuse('backup_bad_signature', 'archive signerPubkey is missing or invalid');
  }
  if (typeof data.signature !== 'string' || !/^[0-9a-f]{128}$/i.test(data.signature)) {
    return refuse('backup_bad_signature', 'archive signature is missing or malformed');
  }
  if (!isRecord(data.payload)) {
    return refuse('backup_corrupt', 'archive payload is missing');
  }
  const payloadBad = checkMemberKeys(data.payload, PAYLOAD_MEMBERS, 'payload');
  if (payloadBad) return payloadBad;
  if (!Array.isArray(data.payload.contacts) || !Array.isArray(data.payload.pins)) {
    return refuse('backup_corrupt', 'archive payload needs contacts and pins arrays');
  }

  const unsigned: UnsignedArchive = {
    format: data.format,
    version: data.version,
    exportedAt: data.exportedAt,
    signerPubkey: data.signerPubkey.toLowerCase(),
    payload: data.payload as UnsignedArchive['payload'],
  };
  let signatureOk = false;
  try {
    signatureOk = schnorr.verify(
      fromHex(data.signature),
      fromHex(digestOf(unsigned)),
      fromHex(data.signerPubkey.toLowerCase()),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return refuse('backup_bad_signature', 'archive signature does not verify');
  }

  const contacts: Contact[] = [];
  const seenContacts = new Set<string>();
  for (let i = 0; i < (data.payload.contacts as unknown[]).length; i++) {
    const c = validateContact(data.payload.contacts[i], i);
    if (!('publicKey' in c)) return c;
    if (seenContacts.has(c.publicKey)) {
      return refuse('backup_record_invalid', `contacts[${i}]: duplicate publicKey`);
    }
    seenContacts.add(c.publicKey);
    contacts.push(c);
  }
  const pins: CardPin[] = [];
  const seenPins = new Set<string>();
  for (let i = 0; i < (data.payload.pins as unknown[]).length; i++) {
    const p = validatePin(data.payload.pins[i], i);
    if (!('peerPk' in p)) return p;
    if (seenPins.has(p.peerPk)) {
      return refuse('backup_record_invalid', `pins[${i}]: duplicate peerPk`);
    }
    seenPins.add(p.peerPk);
    pins.push(p);
  }
  return {
    ok: true,
    snapshot: { contacts, pins },
    signerPubkey: data.signerPubkey.toLowerCase(),
    exportedAt: data.exportedAt,
  };
}

