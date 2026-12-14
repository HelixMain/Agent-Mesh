/**
 * Nostr signaling transport for Agent-Mesh.
 *
 * Wire format matches agent-voice/caller/index.html and agent-phone:
 *   - All signals are kind:1059 events
 *   - Content = NIP-44 v2 encrypt(signal_json, conv_key)
 *   - conv_key = ECDH(our_seckey, sender_pubkey)
 *   - Inbound: event.pubkey IS the sender (1-layer wrap from agent-voice)
 *   - Inbound 3-layer NIP-17: inner is kind:13 seal → decrypt with seal.pubkey
 *   - Signal payload: {type, call_id, sdp?, candidate?, reason?}
 *   - Authentication (round 4): the outer kind:1059 event signature
 *     and id hash are verified before decrypting, and for 3-layer
 *     NIP-17 the inner kind:13 seal signature/hash are verified too.
 *     A signal handler only ever sees a senderPk that has been
 *     cryptographically verified — tampered or wrong-signer events
 *     are dropped.
 *   - NIP-42: relay AUTH challenges are answered with a signed
 *     kind:22242 event (relay + challenge tags) on the same socket.
 */

import { schnorr } from '@noble/curves/secp256k1.js';
import type { MeshCardGenesis } from './mesh/types';
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  getEventHash,
  nip44,
} from 'nostr-tools';

export type SecKey = Uint8Array;
export type PubKeyHex = string; // 64 lowercase hex chars

export interface SignalPayload {
  type: 'offer' | 'answer' | 'ice' | 'hangup';
  call_id: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit;
  reason?: string;
  /** Signed Card Genesis; the legacy shipped path refuses offers without one. */
  card?: MeshCardGenesis;
  /** Optional `helix.agent-identity-binding/1` record (refused today: see legacyCard). */
  identity_binding?: unknown;
}

export interface IncomingSignal {
  signal: SignalPayload;
  senderPk: PubKeyHex;
}

export function generateNostrKeypair(): { secretKey: SecKey; publicKey: PubKeyHex } {
  const sk = generateSecretKey();
  return { secretKey: sk, publicKey: getPublicKey(sk) };
}

export function pubkeyFromSeckey(sk: SecKey): PubKeyHex {
  return getPublicKey(sk);
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (clean.length !== 64) throw new Error(`expected 64 hex chars, got ${clean.length}`);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Decode an even-length hex string (already shape-checked by callers). */
function hexDecode(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  return Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
}

/**
 * True only while a locally created offer is awaiting its answer.
 * Exactly one answer per offer may be acted on: a duplicate answer
 * (e.g. an endpoint subscribed on two relays answers our fanned-out
 * offer once per relay) arrives in `stable` state and must be
 * ignored, not fed to setRemoteDescription.
 */
export function isAnswerExpected(signalingState: string): boolean {
  return signalingState === 'have-local-offer';
}

/** Structural shape of a signed Nostr event as received from a relay. */
export interface SignedEventLike {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

function isHexLen(s: unknown, len: number): boolean {
  return typeof s === 'string' && s.length === len && /^[0-9a-fA-F]+$/.test(s);
}

/**
 * Named refusal codes for incoming signalling events (MASTER S13,
 * Nostr half). Every inbound event is checked against this list
 * BEFORE decryption consumers, room state, ringing or media see it.
 */
export type NostrRefusalCode =
  | 'nostr_missing_signature'
  | 'nostr_bad_id'
  | 'nostr_bad_signature'
  | 'nostr_unknown_kind'
  | 'nostr_malformed_event'
  | 'nostr_replay'
  | 'nostr_author_mismatch';

export interface NostrEventRefusalRecord {
  code: NostrRefusalCode;
  reason: string;
  eventId?: string;
}

/** Thrown by assertValidSignedEvent; carries the refusal code. */
export class NostrEventRefusal extends Error {
  readonly code: NostrRefusalCode;
  constructor(code: NostrRefusalCode, reason: string) {
    super(reason);
    this.name = 'NostrEventRefusal';
    this.code = code;
  }
}

/**
 * Bounded set of already-accepted event ids, for replay refusal.
 * Entries expire after ttlMs and the oldest are evicted past
 * maxEntries, so a flood cannot grow memory without limit. In
 * memory only: it does not survive a restart or reload, and it is
 * per transport instance (per tab/connection), not shared.
 */
export interface SeenEventIdsOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

export class BoundedSeenEventIds {
  private readonly seen = new Map<string, number>(); // id -> expiry (epoch ms)
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  constructor(opts: SeenEventIdsOptions = {}) {
    const max = opts.maxEntries ?? 4096;
    this.maxEntries = Number.isFinite(max) && max > 0 ? Math.min(Math.floor(max), 100000) : 4096;
    const ttl = opts.ttlMs ?? 15 * 60_000;
    this.ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : 15 * 60_000;
    this.nowFn = opts.now ?? Date.now;
  }
  /** True when the id was already recorded (a replay). Records it otherwise. */
  checkAndRecord(id: string): boolean {
    const key = id.toLowerCase();
    const now = this.nowFn();
    this.prune(now);
    if (this.seen.has(key)) return true;
    this.seen.set(key, now + this.ttlMs);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return false;
  }
  has(id: string): boolean {
    this.prune(this.nowFn());
    return this.seen.has(id.toLowerCase());
  }
  size(): number {
    this.prune(this.nowFn());
    return this.seen.size;
  }
  private prune(now: number): void {
    for (const [id, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(id);
    }
  }
}

/**
 * Verify that an event's id matches its hash and its signature is
 * valid for its claimed pubkey. Throws a NostrEventRefusal (with a
 * named code) on any failure; callers that prefer a boolean should
 * use verifySignedEvent.
 */
export function assertValidSignedEvent(event: SignedEventLike, expectedKind?: number): void {
  if (!event || typeof event !== 'object') throw new NostrEventRefusal('nostr_malformed_event', 'event is not an object');
  if (expectedKind !== undefined && event.kind !== expectedKind) {
    throw new NostrEventRefusal('nostr_unknown_kind', `unexpected event kind ${event.kind}, expected ${expectedKind}`);
  }
  if (!isHexLen(event.id, 64)) throw new NostrEventRefusal('nostr_bad_id', 'event id is not 64 hex chars');
  if (!isHexLen(event.pubkey, 64)) throw new NostrEventRefusal('nostr_malformed_event', 'event pubkey is not 64 hex chars');
  if (!isHexLen(event.sig, 128)) throw new NostrEventRefusal('nostr_missing_signature', 'event sig is not 128 hex chars');
  if (typeof event.created_at !== 'number' || !Number.isFinite(event.created_at)) {
    throw new NostrEventRefusal('nostr_malformed_event', 'event created_at is not a number');
  }
  if (!Array.isArray(event.tags) || !event.tags.every(t => Array.isArray(t) && t.every(x => typeof x === 'string'))) {
    throw new NostrEventRefusal('nostr_malformed_event', 'event tags are malformed');
  }
  if (typeof event.content !== 'string') throw new NostrEventRefusal('nostr_malformed_event', 'event content is not a string');
  if (getEventHash(event) !== event.id.toLowerCase()) throw new NostrEventRefusal('nostr_bad_id', 'event id hash mismatch');
  // Verify the Schnorr signature directly. nostr-tools' verifyEvent
  // caches a `verified` symbol on the event object (set true by
  // finalizeEvent), and a spread copy of a locally built event
  // inherits it: a forged signature on such a copy would pass.
  // Relay-parsed JSON has no symbol, but the gate must not depend on
  // how the object was produced.
  let signatureOk = false;
  try {
    signatureOk = schnorr.verify(hexDecode(event.sig), hexToBytes(event.id), hexToBytes(event.pubkey));
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) throw new NostrEventRefusal('nostr_bad_signature', 'invalid event signature');
}

export function verifySignedEvent(event: unknown, expectedKind?: number): boolean {
  try {
    assertValidSignedEvent(event as SignedEventLike, expectedKind);
    return true;
  } catch {
    return false;
  }
}

export type IncomingSignalEventVerdict =
  | { ok: true; event: SignedEventLike }
  | { ok: false; code: NostrRefusalCode; reason: string; eventId?: string };

/**
 * The pre-effect gate for an incoming call-signal event: kind is a
 * known signalling kind, id matches the serialized event, the
 * Schnorr signature verifies against the author pubkey, the author
 * matches the expected peer when one is named, and the id has not
 * been seen before. The seen-set is recorded only after every other
 * check passes, so a forged first copy cannot poison a later genuine
 * event with the same id. Note the author check here is the OUTER
 * event pubkey; for 3-layer wraps the authoritative sender is the
 * inner seal signer, which decryptSignalEvent verifies and the room
 * then matches against the expected peer.
 */
export function verifyIncomingSignalEvent(
  event: unknown,
  seen?: BoundedSeenEventIds,
  opts: { expectedKinds?: number[]; expectedAuthorPk?: string } = {},
): IncomingSignalEventVerdict {
  const expectedKinds = opts.expectedKinds ?? [1059];
  const eventId = (event as SignedEventLike | null)?.id;
  try {
    const e = event as SignedEventLike;
    if (!e || typeof e !== 'object') {
      throw new NostrEventRefusal('nostr_malformed_event', 'event is not an object');
    }
    if (typeof e.kind !== 'number' || !expectedKinds.includes(e.kind)) {
      throw new NostrEventRefusal('nostr_unknown_kind', `unexpected event kind ${String(e.kind)}`);
    }
    assertValidSignedEvent(e, e.kind);
    if (opts.expectedAuthorPk && e.pubkey.toLowerCase() !== opts.expectedAuthorPk.toLowerCase()) {
      throw new NostrEventRefusal('nostr_author_mismatch', 'event author does not match the expected peer');
    }
    if (seen && seen.checkAndRecord(e.id)) {
      throw new NostrEventRefusal('nostr_replay', 'event id already seen (replay)');
    }
    return { ok: true, event: e };
  } catch (err) {
    if (err instanceof NostrEventRefusal) {
      return { ok: false, code: err.code, reason: err.message, eventId: typeof eventId === 'string' ? eventId : undefined };
    }
    return { ok: false, code: 'nostr_malformed_event', reason: err instanceof Error ? err.message : 'malformed event', eventId: typeof eventId === 'string' ? eventId : undefined };
  }
}

export function emptyRefusalCounters(): Record<NostrRefusalCode, number> {
  return {
    nostr_missing_signature: 0,
    nostr_bad_id: 0,
    nostr_bad_signature: 0,
    nostr_unknown_kind: 0,
    nostr_malformed_event: 0,
    nostr_replay: 0,
    nostr_author_mismatch: 0,
  };
}

/** NIP-42 authentication event kind. */
export const AUTH_KIND = 22242;

/**
 * Build the signed kind:22242 response to a relay AUTH challenge.
 * The relay tag must be the exact URL of the relay that issued the
 * challenge; the challenge tag echoes its challenge string.
 */
export function buildAuthEvent(ourSk: SecKey, relayUrl: string, challenge: string) {
  if (!challenge || challenge.length > 512) throw new Error('invalid AUTH challenge');
  if (!relayUrl) throw new Error('missing relay URL for AUTH event');
  return finalizeEvent({
    kind: AUTH_KIND,
    content: '',
    tags: [['relay', relayUrl], ['challenge', challenge]],
    created_at: Math.floor(Date.now() / 1000),
  }, ourSk);
}

// Build a 1-layer kind:1059 gift wrap (content = NIP-44 encrypt, signed by sender)
export function buildSignalEvent(senderSk: SecKey, recipientPk: PubKeyHex, payload: string): object {
  const convKey = nip44.v2.utils.getConversationKey(senderSk, recipientPk);
  return finalizeEvent({
    kind: 1059,
    content: nip44.v2.encrypt(payload, convKey),
    tags: [['p', recipientPk]],
    created_at: Math.floor(Date.now() / 1000),
  }, senderSk);
}

// Decrypt a kind:1059 event — handles both 1-layer and 3-layer NIP-17.
// The outer signature/hash is verified BEFORE decrypting, and for
// 3-layer events the inner seal signature/hash is verified before
// the rumor is trusted. Throws on any verification failure, so a
// tampered or wrong-signer event never yields a senderPk.
export function decryptSignalEvent(
  event: SignedEventLike,
  ourSk: SecKey,
): { plaintext: string; senderPk: PubKeyHex } {
  assertValidSignedEvent(event, 1059);

  // Outer layer: ECDH(our_seckey, event.pubkey)
  const outerConvKey = nip44.v2.utils.getConversationKey(ourSk, event.pubkey);
  const outer = nip44.v2.decrypt(event.content, outerConvKey);

  // Probe for 3-layer NIP-17: outer decrypts to a kind:13 seal JSON
  let inner: Record<string, unknown> | null = null;
  try { inner = JSON.parse(outer) as Record<string, unknown>; } catch { inner = null; }
  if (inner?.kind === 13) {
    const seal = inner as unknown as SignedEventLike;
    // Inner signature verification: seal id hash + signature must be
    // valid for the seal's claimed pubkey (the authenticated sender).
    assertValidSignedEvent(seal, 13);
    const sealConvKey = nip44.v2.utils.getConversationKey(ourSk, seal.pubkey);
    const rumorStr = nip44.v2.decrypt(seal.content, sealConvKey);
    const rumor = JSON.parse(rumorStr) as Record<string, unknown>;
    // The rumor author must be the seal signer; if the rumor carries
    // an id, its hash must match the rumor contents.
    if (typeof rumor?.pubkey === 'string' && rumor.pubkey !== seal.pubkey) {
      throw new Error('rumor pubkey does not match seal signer');
    }
    if (typeof rumor?.id === 'string') {
      const expected = getEventHash(rumor as unknown as SignedEventLike);
      if (expected !== (rumor.id as string).toLowerCase()) {
        throw new Error('rumor id hash mismatch');
      }
    }
    const content = rumor?.kind === 14 && typeof rumor.content === 'string'
      ? rumor.content as string
      : rumorStr;
    return { plaintext: content, senderPk: seal.pubkey };
  }

  // 1-layer: outer IS the signal JSON (event.pubkey = verified sender)
  return { plaintext: outer, senderPk: event.pubkey };
}

// Shipped default relays. Primal and nos.lol are proven live from the
// development host (WebSocket signalling and MKD-20 discovery); the
// previous omokoda relay timed out from there and is no longer default.
export const DEFAULT_RELAY = 'wss://relay.primal.net';
export const FALLBACK_RELAYS = ['wss://nos.lol'];

export class NostrRelay {
  readonly ourPk: PubKeyHex;
  private ws: WebSocket | null = null;
  private subId: string;
  private closed = false;
  private reconnectMs = 2000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalHandlers: Array<(s: IncomingSignal) => void> = [];
  private statusHandlers: Array<(connected: boolean) => void> = [];
  private authHandlers: Array<(authenticated: boolean) => void> = [];
  private authenticated = false;
  private authEventId: string | null = null;
  private answeredChallenges = new Map<string, number>(); // challenge -> expiry (epoch ms)
  private readonly seenEventIds = new BoundedSeenEventIds();
  private readonly refusalCounters = emptyRefusalCounters();
  private refusalHandlers: Array<(r: NostrEventRefusalRecord) => void> = [];

  constructor(
    private readonly url: string,
    private readonly ourSk: SecKey,
  ) {
    this.ourPk = getPublicKey(ourSk);
    this.subId = 'am-' + Math.random().toString(36).slice(2, 10);
  }

  static fromHexSeckey(hexSk: string, relayUrl?: string): NostrRelay {
    const sk = hexToBytes(hexSk);
    return new NostrRelay(relayUrl ?? DEFAULT_RELAY, sk);
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** True once this relay has accepted our NIP-42 AUTH response. */
  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  onAuthChange(cb: (authenticated: boolean) => void): () => void {
    this.authHandlers.push(cb);
    return () => { this.authHandlers = this.authHandlers.filter(h => h !== cb); };
  }

  onSignal(cb: (s: IncomingSignal) => void): () => void {
    this.signalHandlers.push(cb);
    return () => { this.signalHandlers = this.signalHandlers.filter(h => h !== cb); };
  }

  /** Named refusals for incoming events that failed verification. */
  onEventRefusal(cb: (r: NostrEventRefusalRecord) => void): () => void {
    this.refusalHandlers.push(cb);
    return () => { this.refusalHandlers = this.refusalHandlers.filter(h => h !== cb); };
  }

  getRefusalCounters(): Readonly<Record<NostrRefusalCode, number>> {
    return { ...this.refusalCounters };
  }

  private noteRefusal(record: NostrEventRefusalRecord): void {
    this.refusalCounters[record.code]++;
    console.warn('[NostrRelay] signal refused:', record.code, record.reason);
    this.refusalHandlers.forEach(h => h(record));
  }

  onStatusChange(cb: (connected: boolean) => void): () => void {
    this.statusHandlers.push(cb);
    return () => { this.statusHandlers = this.statusHandlers.filter(h => h !== cb); };
  }

  connect(): void {
    this.closed = false;
    this._doConnect();
  }

  disconnect(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.answeredChallenges.clear();
    this.authEventId = null;
    this._setAuthenticated(false);
    this.ws?.close();
    this.ws = null;
  }

  private _setAuthenticated(value: boolean): void {
    if (this.authenticated === value) return;
    this.authenticated = value;
    this.authHandlers.forEach(h => h(value));
  }

  private _doConnect(): void {
    if (this.closed) return;
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.onopen = () => {
        this.reconnectMs = 2000;
        const since = Math.floor(Date.now() / 1000) - 300;
        ws.send(JSON.stringify([
          'REQ', this.subId,
          { kinds: [1059], '#p': [this.ourPk], since },
        ]));
        this.statusHandlers.forEach(h => h(true));
      };

      ws.onmessage = (e: MessageEvent) => {
        try {
          const msg = JSON.parse(e.data as string) as unknown[];
          if (msg[0] === 'AUTH' && typeof msg[1] === 'string') {
            this._answerAuthChallenge(msg[1], ws);
          } else if (msg[0] === 'OK' && this.authEventId && msg[1] === this.authEventId) {
            const ok = msg[2] === true;
            if (!ok) console.warn('[NostrRelay] relay rejected AUTH:', String(msg[3] ?? ''));
            this._setAuthenticated(ok);
          } else if (msg[0] === 'EVENT' && msg[1] === this.subId) {
            this._handleEvent(msg[2] as Record<string, unknown>);
          }
        } catch {}
      };

      ws.onerror = () => {};
      ws.onclose = () => {
        this.authEventId = null;
        this._setAuthenticated(false);
        this.statusHandlers.forEach(h => h(false));
        if (!this.closed) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectMs = Math.min(this.reconnectMs * 1.5, 30000);
            this._doConnect();
          }, this.reconnectMs);
        }
      };
    } catch {}
  }

  /** Answer a NIP-42 AUTH challenge from this relay on this socket. */
  private _answerAuthChallenge(challenge: string, ws: WebSocket): void {
    const now = Date.now();
    for (const [c, expiry] of this.answeredChallenges) {
      if (expiry <= now) this.answeredChallenges.delete(c);
    }
    if (this.answeredChallenges.has(challenge)) return; // answer each challenge once
    try {
      const authEvent = buildAuthEvent(this.ourSk, this.url, challenge);
      this.answeredChallenges.set(challenge, now + 5 * 60_000);
      this.authEventId = authEvent.id;
      ws.send(JSON.stringify(['AUTH', authEvent]));
    } catch (err) {
      console.warn('[NostrRelay] failed to answer AUTH challenge:', err);
    }
  }

  private _handleEvent(event: Record<string, unknown>): void {
    // Verification gate BEFORE decrypt consumers or any signal
    // handler: kind, id hash, Schnorr signature, replay. A refusal
    // here has no side effect beyond the named counter.
    const verdict = verifyIncomingSignalEvent(event, this.seenEventIds);
    if (!verdict.ok) {
      this.noteRefusal({ code: verdict.code, reason: verdict.reason, eventId: verdict.eventId });
      return;
    }
    try {
      const { plaintext, senderPk } = decryptSignalEvent(verdict.event, this.ourSk);
      const signal = JSON.parse(plaintext) as SignalPayload;
      if (!signal?.type || !signal?.call_id) {
        this.noteRefusal({ code: 'nostr_malformed_event', reason: 'signal payload is malformed', eventId: verdict.event.id });
        return;
      }
      this.signalHandlers.forEach(h => h({ signal, senderPk }));
    } catch (err) {
      if (err instanceof NostrEventRefusal) {
        this.noteRefusal({ code: err.code, reason: err.message, eventId: verdict.event.id });
      } else {
        this.noteRefusal({ code: 'nostr_malformed_event', reason: err instanceof Error ? err.message : 'signal decrypt failed', eventId: verdict.event.id });
      }
    }
  }

  sendSignal(recipientPk: PubKeyHex, signal: SignalPayload): boolean {
    if (!this.isConnected) return false;
    try {
      const event = buildSignalEvent(this.ourSk, recipientPk, JSON.stringify(signal));
      this.ws!.send(JSON.stringify(['EVENT', event]));
      return true;
    } catch (err) {
      console.warn('[NostrRelay] send failed:', err);
      return false;
    }
  }
}

/**
 * Fire-and-forget: publish a signal event to a list of extra relay
 * URLs (used for contacts on different relays). If a relay answers
 * with a NIP-42 AUTH challenge, we respond with a signed AUTH event
 * and re-send the signal once the relay accepts it.
 */
export function sendToRelays(urls: string[], senderSk: SecKey, recipientPk: PubKeyHex, signal: SignalPayload): void {
  if (!urls.length) return;
  const event = buildSignalEvent(senderSk, recipientPk, JSON.stringify(signal)) as SignedEventLike;
  for (const url of urls) {
    try {
      const ws = new WebSocket(url);
      let authEventId: string | null = null;
      let resentAfterAuth = false;
      const timer = setTimeout(() => ws.close(), 10000);
      ws.onopen = () => {
        ws.send(JSON.stringify(['EVENT', event]));
      };
      ws.onmessage = (e: MessageEvent) => {
        try {
          const msg = JSON.parse(e.data as string) as unknown[];
          if (msg[0] === 'AUTH' && typeof msg[1] === 'string') {
            const authEvent = buildAuthEvent(senderSk, url, msg[1]);
            authEventId = authEvent.id;
            ws.send(JSON.stringify(['AUTH', authEvent]));
          } else if (msg[0] === 'OK' && authEventId && msg[1] === authEventId && msg[2] === true && !resentAfterAuth) {
            resentAfterAuth = true;
            ws.send(JSON.stringify(['EVENT', event]));
          } else if (msg[0] === 'OK' && msg[1] === event.id) {
            clearTimeout(timer);
            ws.close();
          }
        } catch {}
      };
      ws.onerror = () => { clearTimeout(timer); ws.close(); };
      ws.onclose = () => clearTimeout(timer);
    } catch {}
  }
}

