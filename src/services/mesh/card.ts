/**
 * Card Genesis v1: the signed identity card checked at the mesh
 * handshake (WAVE 1, section 7B, item 2).
 *
 * A card is a small JSON body plus a SHA-256 `fingerprint` and an
 * issuer signature over that fingerprint digest. The fingerprint is
 * what peers pin; the issuer identity is what proves authorship.
 *
 * Binding rule: an Ed25519 device identity (Meshenger / Mesh-Voice)
 * issues its card and binds the secp256k1 Nostr signalling key inside
 * it with a separate signed proof. A signalling event is only
 * authenticated when its signer is the card identity (native door) or
 * a bound key whose proof verifies (Meshenger door). Unsigned,
 * tampered, expired, wrong-door or wrong-sender cards fail closed,
 * before any media object is created.
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type {
  CardBinding,
  CardSigner,
  MeshAuthResult,
  MeshCapabilities,
  MeshCardGenesis,
  MeshCurve,
  MeshProtocol,
} from './types';

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_CLOCK_SKEW_SEC = 300;
const CURVE_PROTOCOL: Record<MeshProtocol, MeshCurve> = {
  'agent-mesh-native': 'secp256k1',
  'meshenger-compat': 'ed25519',
};

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (clean.length % 2 !== 0) throw new Error('hex string has odd length');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Deterministic JSON: sorted keys, compact, no undefined. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function digestOf(value: unknown): string {
  return toHex(sha256(new TextEncoder().encode(canonicalJson(value))));
}

type CardBody = Omit<MeshCardGenesis, 'fingerprint' | 'signature'>;

export interface CardGenesisInput {
  curve: MeshCurve;
  identity: string;
  protocol: MeshProtocol;
  abilities: MeshCapabilities;
  relays?: string[];
  issuedAt?: number;
  expiry: number;
  bindings?: CardBinding[];
}

export function secp256k1Signer(privateKeyHex: string): CardSigner {
  const sk = fromHex(privateKeyHex);
  return {
    curve: 'secp256k1',
    publicKey: toHex(schnorr.getPublicKey(sk)),
    sign: (digest) => toHex(schnorr.sign(digest, sk)),
  };
}

export function ed25519Signer(secretKey: Uint8Array): CardSigner {
  return {
    curve: 'ed25519',
    publicKey: toHex(ed25519.getPublicKey(secretKey)),
    sign: (digest) => toHex(ed25519.sign(digest, secretKey)),
  };
}

/** The canonical statement an Ed25519 issuer signs to bind another key. */
export function bindingStatement(
  identity: string,
  curve: MeshCurve,
  publicKey: string,
  protocol: MeshProtocol,
): string {
  return canonicalJson({
    agent_id: identity.toLowerCase(),
    curve,
    public_key: publicKey.toLowerCase(),
    protocol,
  });
}

export function buildCardGenesis(input: CardGenesisInput, signer: CardSigner): MeshCardGenesis {
  if (signer.curve !== input.curve) throw new Error('signer curve does not match card curve');
  if (signer.publicKey.toLowerCase() !== input.identity.toLowerCase()) {
    throw new Error('signer is not the card identity');
  }
  const body: CardBody = {
    v: 1,
    curve: input.curve,
    identity: input.identity.toLowerCase(),
    protocol: input.protocol,
    abilities: input.abilities,
    relays: [...(input.relays ?? [])],
    issued_at: input.issuedAt ?? Math.floor(Date.now() / 1000),
    expiry: input.expiry,
    bindings: (input.bindings ?? []).map((b) => ({
      curve: b.curve,
      protocol: b.protocol,
      public_key: b.public_key.toLowerCase(),
      proof: b.proof.toLowerCase(),
      ...(b.sid_id !== undefined ? { sid_id: b.sid_id } : {}),
      ...(b.card_id !== undefined ? { card_id: b.card_id } : {}),
      ...(b.acting_hash !== undefined ? { acting_hash: b.acting_hash } : {}),
    })),
  };
  const fingerprint = digestOf(body);
  const signature = signer.sign(fromHex(fingerprint));
  return { ...body, fingerprint, signature };
}

/**
 * Build a card for a Meshenger-style door: the Ed25519 device
 * identity issues it and binds the secp256k1 Nostr signalling key.
 * The Nostr secret is supplied from outside; it is never derived from
 * the Ed25519 seed (no cross-curve derivation).
 */
export interface CardIdentityRef {
  sidId: string;
  cardId?: string;
  actingHash: string;
}

const SID_ID_RE = /^sid_[a-z0-9][a-z0-9-]{0,91}$/;
const CARD_ID_RE = /^dna_[A-Za-z0-9._-]{1,92}$/;

/** Validate a SID/CARD reference the same way mesh-voice does. */
export function validateIdentityRef(ref: CardIdentityRef): CardIdentityRef {
  if (typeof ref.sidId !== 'string' || !SID_ID_RE.test(ref.sidId)) {
    throw new Error('sid_id missing or malformed');
  }
  const cardId = ref.cardId ?? '';
  if (cardId && !CARD_ID_RE.test(cardId)) throw new Error('card_id malformed');
  if (typeof ref.actingHash !== 'string' || !HEX64.test(ref.actingHash.toLowerCase())) {
    throw new Error('acting_hash must be a 64-hex digest');
  }
  return { sidId: ref.sidId, ...(cardId ? { cardId } : {}), actingHash: ref.actingHash.toLowerCase() };
}

export function buildBoundCardGenesis(input: {
  ed25519SecretKey: Uint8Array;
  nostrPublicKey: string;
  protocol?: MeshProtocol;
  abilities: MeshCapabilities;
  relays?: string[];
  expiry: number;
  issuedAt?: number;
  /** Optional signed SID/CARD character reference inside the binding. */
  identityRef?: CardIdentityRef;
}): MeshCardGenesis {
  const signer = ed25519Signer(input.ed25519SecretKey);
  const protocol = input.protocol ?? 'meshenger-compat';
  const nostrPk = input.nostrPublicKey.toLowerCase();
  if (!HEX64.test(nostrPk)) throw new Error('nostr public key must be 64 hex chars');
  if (nostrPk === signer.publicKey) {
    throw new Error('cross-curve confusion: same bytes used for Ed25519 and secp256k1');
  }
  const ref = input.identityRef ? validateIdentityRef(input.identityRef) : null;
  // Byte-compatible with mesh-voice's binding_proof (card_genesis.py):
  // Ed25519 signature over the SHA-256 digest of the canonical statement.
  const proof = signer.sign(
    fromHex(digestOf(bindingStatement(signer.publicKey, 'secp256k1', nostrPk, protocol))),
  );
  return buildCardGenesis({
    curve: 'ed25519',
    identity: signer.publicKey,
    protocol,
    abilities: input.abilities,
    relays: input.relays,
    issuedAt: input.issuedAt,
    expiry: input.expiry,
    bindings: [{
      curve: 'secp256k1',
      protocol,
      public_key: nostrPk,
      proof,
      ...(ref ? { sid_id: ref.sidId, card_id: ref.cardId ?? '', acting_hash: ref.actingHash } : {}),
    }],
  }, signer);
}

function isCapabilities(value: unknown): value is MeshCapabilities {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return ['audio', 'videoSend', 'videoReceive', 'chat', 'trickleIce', 'storeAndForward']
    .every((k) => typeof c[k] === 'boolean');
}

function shapeError(card: unknown): string | null {
  if (!card || typeof card !== 'object') return 'card missing';
  const c = card as Record<string, unknown>;
  if (c.v !== 1) return 'unsupported card version';
  if (c.curve !== 'secp256k1' && c.curve !== 'ed25519') return 'unknown card curve';
  if (typeof c.identity !== 'string' || !HEX64.test(c.identity)) return 'bad card identity';
  if (c.protocol !== 'agent-mesh-native' && c.protocol !== 'meshenger-compat') return 'unknown card protocol';
  if (c.curve !== CURVE_PROTOCOL[c.protocol as MeshProtocol]) return 'card curve does not match door';
  if (!isCapabilities(c.abilities)) return 'bad card abilities';
  if (!Array.isArray(c.relays) || !c.relays.every((r) => typeof r === 'string')) return 'bad card relays';
  if (typeof c.issued_at !== 'number' || typeof c.expiry !== 'number') return 'bad card timestamps';
  if (typeof c.fingerprint !== 'string' || !HEX64.test(c.fingerprint)) return 'bad card fingerprint';
  if (typeof c.signature !== 'string' || !/^[0-9a-f]+$/.test(c.signature)) return 'bad card signature';
  if (!Array.isArray(c.bindings)) return 'bad card bindings';
  return null;
}

function bodyOf(card: MeshCardGenesis): CardBody {
  const { fingerprint: _f, signature: _s, ...body } = card;
  void _f;
  void _s;
  return body;
}

function verifyBinding(
  identity: string,
  issuerCurve: MeshCurve,
  protocol: MeshProtocol,
  binding: CardBinding,
): string | null {
  if (binding.curve !== 'secp256k1' || binding.protocol !== protocol) {
    return 'card binding curve/protocol mismatch';
  }
  if (typeof binding.public_key !== 'string' || !HEX64.test(binding.public_key)) {
    return 'bad binding public key';
  }
  if (typeof binding.proof !== 'string') return 'binding proof missing';
  // Optional SID/CARD fields must be well formed when present. They are
  // inside the body, so the fingerprint covers them either way.
  if (binding.sid_id !== undefined && !SID_ID_RE.test(binding.sid_id)) return 'bad binding sid_id';
  if (binding.card_id !== undefined && binding.card_id !== '' && !CARD_ID_RE.test(binding.card_id)) {
    return 'bad binding card_id';
  }
  if (binding.acting_hash !== undefined && !HEX64.test(binding.acting_hash)) {
    return 'bad binding acting_hash';
  }
  // Binding proofs are an Ed25519-issuer feature (the Meshenger door):
  // signature over the SHA-256 digest of the canonical statement.
  if (issuerCurve !== 'ed25519') return 'binding proofs require an Ed25519 issuer';
  const digest = fromHex(digestOf(bindingStatement(identity, binding.curve, binding.public_key, binding.protocol)));
  try {
    const ok = ed25519.verify(fromHex(binding.proof), digest, fromHex(identity));
    return ok ? null : 'binding proof does not verify';
  } catch {
    return 'binding proof does not verify';
  }
}

export interface VerifyCardOptions {
  /** Signalling sender public key that must be authorised by the card. */
  senderPk?: string;
  /** Door the receiving adapter speaks; cards for another door are refused. */
  protocol?: MeshProtocol;
  /** Optional pinned fingerprint (TOFU / contact card). */
  expectedFingerprint?: string;
  /** Override for tests. */
  nowSec?: number;
}

/**
 * Fail-closed Card Genesis verification. Returns the authorised
 * signalling key only when every check passes.
 */
export function verifyCardGenesis(card: unknown, opts: VerifyCardOptions = {}): MeshAuthResult {
  const shape = shapeError(card);
  if (shape) return { ok: false, reason: shape };
  const c = card as MeshCardGenesis;
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);

  if (opts.protocol && c.protocol !== opts.protocol) {
    return { ok: false, reason: `card is for ${c.protocol}, not ${opts.protocol}` };
  }
  if (c.issued_at > now + MAX_CLOCK_SKEW_SEC) return { ok: false, reason: 'card issued in the future' };
  if (c.expiry <= now) return { ok: false, reason: 'card expired' };

  // 1. The fingerprint must be the hash of exactly this body.
  const recomputed = digestOf(bodyOf(c));
  if (recomputed !== c.fingerprint.toLowerCase()) {
    return { ok: false, reason: 'card fingerprint does not match its body' };
  }
  if (opts.expectedFingerprint && opts.expectedFingerprint.toLowerCase() !== recomputed) {
    return { ok: false, reason: 'card fingerprint does not match the pinned contact' };
  }

  // 2. The signature must verify over the fingerprint digest.
  const digest = fromHex(recomputed);
  let signatureOk = false;
  try {
    signatureOk = c.curve === 'secp256k1'
      ? schnorr.verify(fromHex(c.signature), digest, fromHex(c.identity))
      : ed25519.verify(fromHex(c.signature), digest, fromHex(c.identity));
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return { ok: false, reason: 'card signature does not verify' };

  // 3. Every binding proof must verify against the issuer.
  for (const binding of c.bindings as CardBinding[]) {
    const err = verifyBinding(c.identity, c.curve, c.protocol, binding);
    if (err) return { ok: false, reason: err };
  }

  // 4. The card must authorise the signalling sender.
  let authorised: string | null = null;
  if (c.curve === 'secp256k1') authorised = c.identity;
  for (const binding of c.bindings as CardBinding[]) {
    if (binding.curve === 'secp256k1' && !verifyBinding(c.identity, c.curve, c.protocol, binding)) {
      authorised = binding.public_key.toLowerCase();
      break;
    }
  }
  if (!authorised) return { ok: false, reason: 'card does not authorise any signalling key' };
  if (opts.senderPk && opts.senderPk.toLowerCase() !== authorised) {
    return { ok: false, reason: 'card does not authorise this sender' };
  }

  return { ok: true, peerPk: authorised, fingerprint: recomputed };
}

/** Compact one-line label for logs and UI. */
export function cardLabel(card: MeshCardGenesis): string {
  return `${card.protocol}/${card.curve}/${card.identity.slice(0, 12)}… fp=${card.fingerprint.slice(0, 16)}…`;
}
