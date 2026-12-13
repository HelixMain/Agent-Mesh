/**
 * Opt-in peer discovery for Agent-Mesh (MKD-20).
 *
 * Decisions (Bino; agent-phone presence is NIP-65 kind 10002, so
 * discovery must NOT reuse 10002):
 *  - Announce: ephemeral kind 22242, tag `d=agent-mesh-nearby-v1`,
 *    content JSON {v:1, pubkey, name, relays, ts}.
 *  - Shares display name + pubkey only. Relay-only reachability: the
 *    user's configured signalling relays, NO IP addresses
 *    (`NearbyPeer.addresses` stays empty).
 *  - "Nearby" = reachable on the same configured relays. Only relays
 *    already configured for signalling are used; none are added.
 *  - Memory-only peer list (nothing persisted). Announces every 60s;
 *    peers expire after ~3 missed intervals, judged by the event
 *    `created_at`. Opt-out stops timers/subscriptions immediately
 *    and clears the list.
 */

import { finalizeEvent, getEventHash, getPublicKey, verifyEvent } from 'nostr-tools';
import { hexToBytes } from './nostr';
import type { NearbyPeer } from '../types';

export const DISCOVERY_KIND = 22242;
export const DISCOVERY_TAG = 'agent-mesh-nearby-v1';
export const ANNOUNCE_INTERVAL_MS = 60_000;
export const PEER_TTL_MS = 3 * ANNOUNCE_INTERVAL_MS;
export const SWEEP_INTERVAL_MS = 15_000;

const MIN_ANNOUNCE_INTERVAL_MS = 15_000;
const MAX_CLOCK_SKEW_SEC = 300;
const MAX_NAME_LENGTH = 64;
const MAX_RELAYS = 10;
const HEX64 = /^[0-9a-f]{64}$/;

export interface DiscoveryAnnouncementPayload {
  v: 1;
  pubkey: string;
  name: string;
  relays: string[];
  ts: number;
}

export interface DiscoveryConfig {
  privateKeyHex: string;
  publicKey: string;
  userName: string;
  relays: string[];
}

function sanitizeRelays(relays: unknown): string[] | null {
  if (!Array.isArray(relays)) return null;
  if (relays.length > MAX_RELAYS) return null;
  const out: string[] = [];
  for (const relay of relays) {
    if (typeof relay !== 'string') continue;
    const url = relay.trim();
    if (!url.startsWith('ws://') && !url.startsWith('wss://')) continue;
    if (url.length > 200) continue;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

export function buildAnnouncementPayload(
  input: { publicKey: string; name: string; relays: string[] },
  tsSec: number = Math.floor(Date.now() / 1000),
): DiscoveryAnnouncementPayload {
  return {
    v: 1,
    pubkey: input.publicKey.toLowerCase(),
    name: input.name.trim().slice(0, MAX_NAME_LENGTH) || 'My Node',
    relays: sanitizeRelays(input.relays) ?? [],
    ts: tsSec,
  };
}

export function buildAnnouncementEvent(
  secretKey: Uint8Array,
  input: { name: string; relays: string[] },
  tsSec: number = Math.floor(Date.now() / 1000),
) {
  const payload = buildAnnouncementPayload(
    { publicKey: getPublicKey(secretKey), name: input.name, relays: input.relays },
    tsSec,
  );
  return finalizeEvent(
    {
      kind: DISCOVERY_KIND,
      tags: [['d', DISCOVERY_TAG]],
      content: JSON.stringify(payload),
      created_at: tsSec,
    },
    secretKey,
  );
}

/**
 * Validate a raw announcement event and convert it to a NearbyPeer.
 * Returns null for anything invalid: wrong kind/tag, bad signature,
 * payload pubkey != event pubkey, malformed fields, stale timestamps.
 * IP addresses are never part of an announcement (relay-only).
 */
export function validateAnnouncementEvent(
  event: unknown,
  opts?: { nowMs?: number },
): NearbyPeer | null {
  if (!event || typeof event !== 'object') return null;
  const e = event as Record<string, unknown>;
  if (e.kind !== DISCOVERY_KIND) return null;
  if (typeof e.pubkey !== 'string' || !HEX64.test(e.pubkey)) return null;
  if (typeof e.created_at !== 'number' || !Number.isFinite(e.created_at) || e.created_at <= 0) return null;
  if (typeof e.content !== 'string' || !e.content) return null;
  if (typeof e.sig !== 'string' || typeof e.id !== 'string') return null;
  const tags = e.tags as unknown;
  if (!Array.isArray(tags) || !tags.some((t) => Array.isArray(t) && t[0] === 'd' && t[1] === DISCOVERY_TAG)) return null;

  // The id must be the hash of the event contents, and the signature
  // must verify over that id, before we trust any field. (verifyEvent
  // alone only checks the signature against the claimed id.)
  try {
    if (getEventHash(e as never).toLowerCase() !== (e.id as string).toLowerCase()) return null;
    if (!verifyEvent(e as never)) return null;
  } catch {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(e.content);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (p.v !== 1) return null;
  if (typeof p.pubkey !== 'string' || p.pubkey.toLowerCase() !== e.pubkey.toLowerCase()) return null;
  if (typeof p.name !== 'string') return null;
  const name = p.name.trim();
  if (!name || name.length > MAX_NAME_LENGTH) return null;
  const relays = sanitizeRelays(p.relays);
  if (!relays) return null;
  if (typeof p.ts !== 'number' || !Number.isFinite(p.ts)) return null;
  if (Math.abs(p.ts - e.created_at) > MAX_CLOCK_SKEW_SEC) return null;

  const lastSeen = e.created_at * 1000;
  const nowMs = opts?.nowMs ?? Date.now();
  if (nowMs - lastSeen > PEER_TTL_MS) return null; // already expired

  return {
    publicKey: e.pubkey.toLowerCase(),
    name,
    addresses: [], // relay-only reachability by design; never IP addresses
    relays,
    lastSeen,
  };
}

export function isPeerExpired(peer: NearbyPeer, nowMs: number, ttlMs: number = PEER_TTL_MS): boolean {
  return nowMs - peer.lastSeen > ttlMs;
}

export function sortPeers(peers: Iterable<NearbyPeer>): NearbyPeer[] {
  return [...peers].sort((a, b) => b.lastSeen - a.lastSeen);
}

/** Remove expired peers from the map (in place); returns the live list. */
export function pruneExpiredPeers(
  peers: Map<string, NearbyPeer>,
  nowMs: number,
  ttlMs: number = PEER_TTL_MS,
): NearbyPeer[] {
  for (const [key, peer] of peers) {
    if (isPeerExpired(peer, nowMs, ttlMs)) peers.delete(key);
  }
  return sortPeers(peers.values());
}

/** Per-pubkey flood protection: at most one accepted announcement per interval. */
export class AnnouncementRateLimiter {
  private lastAccepted = new Map<string, number>();
  constructor(private readonly minIntervalMs: number = MIN_ANNOUNCE_INTERVAL_MS) {}

  tryAcquire(pubkey: string, nowMs: number): boolean {
    const key = pubkey.toLowerCase();
    const prev = this.lastAccepted.get(key);
    if (prev !== undefined && nowMs - prev < this.minIntervalMs) return false;
    this.lastAccepted.set(key, nowMs);
    return true;
  }

  prune(nowMs: number, ttlMs: number = PEER_TTL_MS): void {
    for (const [key, at] of this.lastAccepted) {
      if (nowMs - at > ttlMs) this.lastAccepted.delete(key);
    }
  }

  clear(): void {
    this.lastAccepted.clear();
  }
}

export interface DiscoveryServiceOptions {
  config: DiscoveryConfig;
  isBlocked?: (publicKey: string) => boolean;
  onPeers: (peers: NearbyPeer[]) => void;
}

/**
 * Publishes our announcement every 60s to the configured relays and
 * subscribes for other opted-in peers on the same relays. Memory-only:
 * the peer map is never written to storage. `stop()` closes every
 * socket/timer and clears the list (opt-out).
 */
export class DiscoveryService {
  private readonly secretKey: Uint8Array;
  private readonly ownPublicKey: string;
  private readonly peers = new Map<string, NearbyPeer>();
  private readonly rateLimiter = new AnnouncementRateLimiter();
  private readonly sockets = new Map<string, WebSocket>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly subId = 'am-disc-' + Math.random().toString(36).slice(2, 10);
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly opts: DiscoveryServiceOptions) {
    this.secretKey = hexToBytes(opts.config.privateKeyHex);
    this.ownPublicKey = getPublicKey(this.secretKey).toLowerCase();
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** True when an existing service already matches this config (no restart needed). */
  matches(config: DiscoveryConfig): boolean {
    const c = this.opts.config;
    return (
      c.privateKeyHex.toLowerCase() === config.privateKeyHex.toLowerCase() &&
      c.publicKey.toLowerCase() === config.publicKey.toLowerCase() &&
      c.userName === config.userName &&
      c.relays.join('\n') === config.relays.join('\n')
    );
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.announce();
    this.announceTimer = setInterval(() => this.announce(), ANNOUNCE_INTERVAL_MS);
    this.sweepTimer = setInterval(() => {
      const before = this.peers.size;
      const live = pruneExpiredPeers(this.peers, Date.now());
      this.rateLimiter.prune(Date.now());
      if (live.length !== before) this.emit(live);
    }, SWEEP_INTERVAL_MS);
    for (const relay of this.relays()) this.connectSubscribe(relay);
  }

  stop(): void {
    this.running = false;
    if (this.announceTimer) clearInterval(this.announceTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.announceTimer = null;
    this.sweepTimer = null;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const ws of this.sockets.values()) {
      try { ws.close(); } catch { /* already closed */ }
    }
    this.sockets.clear();
    this.peers.clear();
    this.rateLimiter.clear();
    this.emit([]);
  }

  /** Current live peer list (pruned), newest first. */
  getPeers(): NearbyPeer[] {
    return pruneExpiredPeers(this.peers, Date.now());
  }

  private relays(): string[] {
    return sanitizeRelays(this.opts.config.relays) ?? [];
  }

  private emit(peers: NearbyPeer[]): void {
    this.opts.onPeers(sortPeers(peers));
  }

  private announce(): void {
    if (!this.running) return;
    try {
      const event = buildAnnouncementEvent(this.secretKey, {
        name: this.opts.config.userName,
        relays: this.relays(),
      });
      for (const relay of this.relays()) this.publish(relay, event);
    } catch (err) {
      console.warn('[Discovery] announce failed:', err);
    }
  }

  private publish(relay: string, event: unknown): void {
    try {
      const ws = new WebSocket(relay);
      const kill = setTimeout(() => { try { ws.close(); } catch { /* noop */ } }, 4000);
      ws.onopen = () => {
        try { ws.send(JSON.stringify(['EVENT', event])); } catch { /* noop */ }
        setTimeout(() => { clearTimeout(kill); try { ws.close(); } catch { /* noop */ } }, 250);
      };
      ws.onerror = () => { clearTimeout(kill); try { ws.close(); } catch { /* noop */ } };
    } catch {
      // Relay unreachable right now; next announce tick retries.
    }
  }

  private connectSubscribe(relay: string): void {
    if (!this.running) return;
    try {
      const ws = new WebSocket(relay);
      this.sockets.set(relay, ws);
      ws.onopen = () => {
        const since = Math.floor(Date.now() / 1000) - Math.floor(PEER_TTL_MS / 1000);
        ws.send(JSON.stringify([
          'REQ', this.subId,
          { kinds: [DISCOVERY_KIND], '#d': [DISCOVERY_TAG], since },
        ]));
      };
      ws.onmessage = (e: MessageEvent) => {
        try {
          const msg = JSON.parse(e.data as string) as unknown[];
          if (msg[0] === 'EVENT' && msg[1] === this.subId) this.handleEvent(msg[2]);
        } catch { /* ignore malformed frames */ }
      };
      ws.onclose = () => {
        this.sockets.delete(relay);
        if (!this.running) return;
        const timer = setTimeout(() => this.connectSubscribe(relay), 5000);
        this.reconnectTimers.set(relay, timer);
      };
      ws.onerror = () => { try { ws.close(); } catch { /* noop */ } };
    } catch {
      const timer = setTimeout(() => this.connectSubscribe(relay), 5000);
      this.reconnectTimers.set(relay, timer);
    }
  }

  private handleEvent(event: unknown): void {
    const peer = validateAnnouncementEvent(event);
    if (!peer) return;
    if (peer.publicKey === this.ownPublicKey) return; // drop self
    if (this.opts.isBlocked?.(peer.publicKey)) return; // drop blocked
    if (!this.rateLimiter.tryAcquire(peer.publicKey, Date.now())) return;
    this.peers.set(peer.publicKey, peer);
    this.emit(pruneExpiredPeers(this.peers, Date.now()));
  }
}
