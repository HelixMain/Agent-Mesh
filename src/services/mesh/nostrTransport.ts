/**
 * Browser WebSocket transport for the shared mesh adapter.
 *
 * It reuses the proven Agent-Mesh wire pieces (verified kind:1059
 * decrypt, NIP-42 AUTH answering, reconnect with backoff) but keeps a
 * separate instance from CallManager so wiring the adapter later
 * cannot change today's shipped call path.
 *
 * MKD-20 discovery is fed in separately (see discovery.ts); this
 * transport only carries signals.
 */

import { getPublicKey } from 'nostr-tools';
import {
  BoundedSeenEventIds,
  NostrEventRefusal,
  buildAuthEvent,
  buildSignalEvent,
  decryptSignalEvent,
  emptyRefusalCounters,
  hexToBytes,
  verifyIncomingSignalEvent,
  DEFAULT_RELAY,
  type NostrEventRefusalRecord,
  type NostrRefusalCode,
  type SignedEventLike,
} from '../nostr';
import { buildNip17SignalEvent } from './nip17';
import type { InboundMeshSignal, MeshSignalPayload, MeshTransport } from './types';

export interface NostrTransportOptions {
  relayUrl?: string;
  /** Initial reconnect delay; doubles up to 30 s. */
  reconnectMs?: number;
}

export class NostrMeshTransport implements MeshTransport {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectMs: number;
  private readonly sk: Uint8Array;
  private subId = 'mm-' + Math.random().toString(36).slice(2, 10);
  private signalHandlers: Array<(s: InboundMeshSignal) => void> = [];
  private statusHandlers: Array<(connected: boolean) => void> = [];
  private authEventId: string | null = null;
  private answeredChallenges = new Set<string>();
  private readonly ourPk: string;
  private readonly seenEventIds = new BoundedSeenEventIds();
  private readonly refusalCounters = emptyRefusalCounters();
  private refusalHandlers: Array<(r: NostrEventRefusalRecord) => void> = [];

  constructor(
    privateKeyHex: string,
    private readonly opts: NostrTransportOptions = {},
  ) {
    this.sk = hexToBytes(privateKeyHex);
    this.ourPk = getPublicKey(this.sk);
    this.reconnectMs = opts.reconnectMs ?? 2000;
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.closed = false;
    this.open();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
    this.authEventId = null;
    this.answeredChallenges.clear();
  }

  onSignal(cb: (s: InboundMeshSignal) => void): () => void {
    this.signalHandlers.push(cb);
    return () => { this.signalHandlers = this.signalHandlers.filter((h) => h !== cb); };
  }

  /** Named refusals for incoming events that failed verification. */
  onEventRefusal(cb: (r: NostrEventRefusalRecord) => void): () => void {
    this.refusalHandlers.push(cb);
    return () => { this.refusalHandlers = this.refusalHandlers.filter((h) => h !== cb); };
  }

  getRefusalCounters(): Readonly<Record<NostrRefusalCode, number>> {
    return { ...this.refusalCounters };
  }

  private noteRefusal(record: NostrEventRefusalRecord): void {
    this.refusalCounters[record.code]++;
    console.warn('[MeshTransport] signal refused:', record.code, record.reason);
    this.refusalHandlers.forEach((h) => h(record));
  }

  onStatus(cb: (connected: boolean) => void): () => void {
    this.statusHandlers.push(cb);
    return () => { this.statusHandlers = this.statusHandlers.filter((h) => h !== cb); };
  }

  private open(): void {
    if (this.closed) return;
    const url = this.opts.relayUrl ?? DEFAULT_RELAY;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectMs = this.opts.reconnectMs ?? 2000;
      ws.send(JSON.stringify([
        'REQ', this.subId,
        { kinds: [1059], '#p': [this.ourPk], since: Math.floor(Date.now() / 1000) - 300 },
      ]));
      this.statusHandlers.forEach((h) => h(true));
    };

    ws.onmessage = (e: MessageEvent) => {
      let msg: unknown[];
      try { msg = JSON.parse(e.data as string) as unknown[]; } catch { return; }
      if (msg[0] === 'AUTH' && typeof msg[1] === 'string') {
        this.answerChallenge(url, msg[1], ws);
        return;
      }
      if (msg[0] === 'OK' && this.authEventId && msg[1] === this.authEventId) {
        if (msg[2] !== true) console.warn('[MeshTransport] relay rejected AUTH:', String(msg[3] ?? ''));
        return;
      }
      if (msg[0] === 'EVENT' && msg[1] === this.subId) {
        this.handleEvent(msg[2]);
      }
    };

    ws.onerror = () => {};
    ws.onclose = () => {
      this.authEventId = null;
      this.statusHandlers.forEach((h) => h(false));
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 1.5, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private answerChallenge(relayUrl: string, challenge: string, ws: WebSocket): void {
    if (this.answeredChallenges.has(challenge)) return;
    try {
      const authEvent = buildAuthEvent(this.sk, relayUrl, challenge);
      this.answeredChallenges.add(challenge);
      this.authEventId = authEvent.id;
      ws.send(JSON.stringify(['AUTH', authEvent]));
    } catch (err) {
      console.warn('[MeshTransport] AUTH answer failed:', err);
    }
  }

  private handleEvent(raw: unknown): void {
    // Verification gate BEFORE any room, ring or media path can see
    // the signal: kind, id hash, Schnorr signature, replay. A
    // refusal is named and counted and surfaces no sender.
    const verdict = verifyIncomingSignalEvent(raw, this.seenEventIds);
    if (!verdict.ok) {
      this.noteRefusal({ code: verdict.code, reason: verdict.reason, eventId: verdict.eventId });
      return;
    }
    try {
      const decoded = decryptSignalEvent(verdict.event, this.sk);
      const payload = JSON.parse(decoded.plaintext) as MeshSignalPayload;
      if (!payload || typeof payload.call_id !== 'string' || !payload.type) {
        this.noteRefusal({ code: 'nostr_malformed_event', reason: 'signal payload is malformed', eventId: verdict.event.id });
        return;
      }
      this.signalHandlers.forEach((h) => h({ signal: payload, senderPk: decoded.senderPk }));
    } catch (err) {
      if (err instanceof NostrEventRefusal) {
        this.noteRefusal({ code: err.code, reason: err.message, eventId: verdict.event.id });
      } else {
        this.noteRefusal({ code: 'nostr_malformed_event', reason: err instanceof Error ? err.message : 'signal decrypt failed', eventId: verdict.event.id });
      }
    }
  }

  send(
    recipientPk: string,
    payload: MeshSignalPayload,
    options: { wrap?: 'plain' | 'nip17' } = {},
  ): boolean {
    if (!this.isConnected || !this.ws) return false;
    try {
      const event = options.wrap === 'nip17'
        ? buildNip17SignalEvent(this.sk, recipientPk, payload)
        : buildSignalEvent(this.sk, recipientPk, JSON.stringify(payload)) as SignedEventLike;
      this.ws.send(JSON.stringify(['EVENT', event]));
      return true;
    } catch (err) {
      console.warn('[MeshTransport] send failed:', err);
      return false;
    }
  }
}
