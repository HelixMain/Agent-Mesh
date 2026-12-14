/**
 * MeshRoom: one room, many peers, one agent endpoint (WAVE 1, 7B).
 *
 * Responsibilities:
 *  - Card Genesis check before any media object is created (item 2).
 *  - Per-peer call sessions so three or more peers can talk to the
 *    agent at once with zero crosstalk: every signal, audio track and
 *    chat line is routed by (peer public key, call id) (item 3).
 *  - Degraded-network behaviour: a relay drop degrades signalling but
 *    never tears down live media; a peer that drops and rejoins inside
 *    the rejoin window gets its session back, after it the session is
 *    cleaned up (item 4).
 *
 * The room owns no WebRTC API directly; media comes from a factory so
 * the same routing logic is testable with fake devices.
 */

import type {
  MeshAdapter,
  MeshCapabilities,
  MeshCardGenesis,
  MeshMediaPort,
  MeshPeer,
  MeshSignalPayload,
} from './types';
import { intersectCapabilities, supportsLiveAudio } from './types';
import { verifyCardGenesis } from './card';
import { admitPeer, admissionReason, type PeerAdmission } from './admission';
import { SignallingRateLimiter, type SignallingLimits } from './signallingLimits';
import {
  checkPin,
  pinFromCard,
  readPin,
  writePin,
  PIN_MISMATCH_CODE,
  type CardPin,
  type CardPinStore,
} from './pins';

export type PeerSessionState =
  | 'dialing'
  | 'ringing'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'reconnecting'
  | 'ended';

export type MeshDirection = 'in' | 'out';

export interface MeshSessionInfo {
  callId: string;
  peerPk: string;
  peerName?: string;
  direction: MeshDirection;
  state: PeerSessionState;
  capabilities: MeshCapabilities;
  cardFingerprint?: string;
  startedAt: number;
  /** Inbound offer SDP held while ringing (autoAnswer off). */
  pendingOfferSdp?: string;
}

export type MeshRoomEvent =
  | { type: 'peer'; peer: MeshPeer }
  | { type: 'session'; session: MeshSessionInfo }
  | { type: 'audio'; session: MeshSessionInfo; track: MediaStreamTrack }
  | { type: 'video'; session: MeshSessionInfo; track: MediaStreamTrack }
  | { type: 'chat'; session: MeshSessionInfo; direction: MeshDirection; text: string }
  | { type: 'chat-queued'; session: MeshSessionInfo; text: string }
  | { type: 'refused'; peerPk: string; callId?: string; reason: string }
  | { type: 'crosstalk-blocked'; callId: string; senderPk: string; code: 'nostr_author_mismatch' }
  | { type: 'transport'; connected: boolean };

export interface MeshMediaFactoryArgs {
  callId: string;
  peerPk: string;
  role: 'caller' | 'callee';
  capabilities: MeshCapabilities;
}

export interface MeshRoomOptions {
  adapter: MeshAdapter;
  createMedia: (args: MeshMediaFactoryArgs) => MeshMediaPort;
  /** Our own signed card, attached to outbound offers. */
  selfCard?: MeshCardGenesis;
  /** Auto-answer inbound calls (agent endpoint behaviour). */
  autoAnswer?: boolean;
  /** How long a dropped peer may take to rejoin before its call ends. */
  peerRejoinWindowMs?: number;
  now?: () => number;
  maxSessions?: number;
  /**
   * Who may reach this endpoint: `allowed`, `blocked` or `unknown`.
   * Checked before the credential, before the media factory and before a
   * session enters `ringing`. Default admits everyone (library default);
   * the shipped app passes its contact list.
   */
  admitPeer?: (peerPk: string) => PeerAdmission;
  /** Persistent card pins; a mismatch is refused, absence is pinned on answer. */
  pinStore?: CardPinStore;
  /** Inbound signalling rate limits (§13); defaults from signallingLimits.ts. */
  signallingLimits?: Partial<SignallingLimits>;
}

interface Session {
  info: MeshSessionInfo;
  media: MeshMediaPort;
  answered: boolean;
  mediaConnected: boolean;
  pendingChat: string[];
  rejoinTimer: ReturnType<typeof setTimeout> | null;
  unsub: Array<() => void>;
  /** Card to pin once this session's answer has succeeded. */
  pin?: CardPin;
}

/**
 * Peer rejoin window. 60 s matches Mesh-Voice's RESUME_WINDOW_S so both
 * sides of a call recover (or give up) on the same schedule.
 */
export const DEFAULT_REJOIN_WINDOW_MS = 60_000;

function randomCallId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isSignalPayload(value: unknown): value is MeshSignalPayload {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return typeof s.call_id === 'string' && s.call_id.length > 0
    && ['offer', 'answer', 'ice', 'hangup', 'chat'].includes(String(s.type));
}

export class MeshRoom {
  private readonly adapter: MeshAdapter;
  private readonly createMedia: MeshRoomOptions['createMedia'];
  private readonly selfCard?: MeshCardGenesis;
  private readonly autoAnswer: boolean;
  private readonly rejoinWindowMs: number;
  private readonly now: () => number;
  private readonly maxSessions: number;
  private admit: (peerPk: string) => PeerAdmission;
  private pinStore?: CardPinStore;
  private readonly signallingLimiter: SignallingRateLimiter;

  private readonly sessionsByCall = new Map<string, Session>();
  private readonly sessionByPeer = new Map<string, Session>();
  private readonly peers = new Map<string, MeshPeer>();
  private readonly listeners: Array<(e: MeshRoomEvent) => void> = [];
  private readonly unsub: Array<() => void> = [];
  private joined = false;
  private transportConnected = false;
  private readonly counters = {
    answersActedOn: 0,
    duplicateAnswersIgnored: 0,
    crosstalkBlocked: 0,
    refused: 0,
    admissionRefused: 0,
    pinMismatch: 0,
    pinUnreachable: 0,
    rateLimited: 0,
    abuseDetected: 0,
    malformedSignals: 0,
  };

  constructor(opts: MeshRoomOptions) {
    this.adapter = opts.adapter;
    this.createMedia = opts.createMedia;
    this.selfCard = opts.selfCard;
    this.autoAnswer = opts.autoAnswer ?? true;
    this.rejoinWindowMs = opts.peerRejoinWindowMs ?? DEFAULT_REJOIN_WINDOW_MS;
    this.now = opts.now ?? Date.now;
    this.maxSessions = opts.maxSessions ?? 8;
    this.admit = opts.admitPeer ?? (() => 'allowed');
    this.pinStore = opts.pinStore;
    this.signallingLimiter = new SignallingRateLimiter(opts.signallingLimits, opts.now);
  }

  signallingLimitsInfo(): { limits: SignallingLimits; trackedKeys: number } {
    return { limits: this.signallingLimiter.getLimits(), trackedKeys: this.signallingLimiter.trackedKeyCount() };
  }

  /** Swap the admission policy (e.g. after the contact list changed). */
  setAdmission(policy: (peerPk: string) => PeerAdmission): void {
    this.admit = policy;
  }

  setPinStore(store: CardPinStore | undefined): void {
    this.pinStore = store;
  }

  /**
   * Re-apply admission to live sessions: a peer blocked or removed while
   * a call is up is dropped now, not on the next offer.
   */
  applyAdmission(): void {
    for (const session of [...this.sessionsByCall.values()]) {
      if (this.admit(session.info.peerPk) === 'allowed') continue;
      this.refuse(session.info.peerPk, session.info.callId, admissionReason(
        this.admit(session.info.peerPk) as Exclude<PeerAdmission, 'allowed'>,
      ));
      this.endSession(session.info.callId, { notifyPeer: false, state: 'ended' });
    }
  }

  // ── lifecycle ───────────────────────────────────────────────────────

  join(): void {
    if (this.joined) return;
    this.joined = true;
    for (const peer of this.adapter.discover()) this.rememberPeer(peer);
    this.unsub.push(
      this.adapter.onPeer((peer) => this.rememberPeer(peer)),
      this.adapter.onStatus((connected) => this.handleTransport(connected)),
      this.adapter.onSignal(({ signal, senderPk }) => {
        this.handleSignal(senderPk, signal).catch((err) => {
          console.warn('[MeshRoom] signal handling failed:', err);
        });
      }),
    );
  }

  close(): void {
    for (const session of [...this.sessionsByCall.values()]) {
      this.endSession(session.info.callId, { notifyPeer: true, state: 'ended' });
    }
    this.unsub.forEach((u) => u());
    this.unsub.length = 0;
    this.adapter.close();
    this.joined = false;
  }

  onEvent(cb: (e: MeshRoomEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      const i = this.listeners.indexOf(cb);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  private emit(e: MeshRoomEvent): void {
    this.listeners.forEach((cb) => cb(e));
  }

  getCounters(): Readonly<typeof this.counters> {
    return this.counters;
  }

  getPeers(): MeshPeer[] {
    return [...this.peers.values()];
  }

  getSessions(): MeshSessionInfo[] {
    return [...this.sessionsByCall.values()].map((s) => ({ ...s.info }));
  }

  getSession(callId: string): MeshSessionInfo | null {
    const s = this.sessionsByCall.get(callId);
    return s ? { ...s.info } : null;
  }

  // ── peers ───────────────────────────────────────────────────────────

  private rememberPeer(peer: MeshPeer): void {
    const existing = this.peers.get(peer.publicKey);
    this.peers.set(peer.publicKey, peer);
    if (!existing) this.emit({ type: 'peer', peer });

    // A peer coming back from a drop resumes its session if still inside the window.
    const session = this.sessionByPeer.get(peer.publicKey);
    if (session && session.info.state === 'reconnecting') {
      if (session.rejoinTimer) clearTimeout(session.rejoinTimer);
      session.rejoinTimer = null;
      this.setSessionState(session, session.mediaConnected ? 'connected' : 'connecting');
      this.emit({ type: 'peer', peer });
    }
  }

  /**
   * The transport or discovery reported this peer gone. Live media can
   * keep flowing; only the session state changes while we wait for a
   * rejoin inside the window.
   */
  handlePeerLost(peerPk: string): void {
    const session = this.sessionByPeer.get(peerPk.toLowerCase());
    if (!session) return;
    this.setSessionState(session, 'reconnecting');
    if (session.rejoinTimer) clearTimeout(session.rejoinTimer);
    session.rejoinTimer = setTimeout(() => {
      session.rejoinTimer = null;
      if (session.info.state === 'reconnecting') {
        this.endSession(session.info.callId, { notifyPeer: false, state: 'ended' });
      }
    }, this.rejoinWindowMs);
  }

  private handleTransport(connected: boolean): void {
    this.transportConnected = connected;
    this.emit({ type: 'transport', connected });
    for (const session of this.sessionsByCall.values()) {
      if (session.info.state === 'ended') continue;
      if (!connected) {
        this.setSessionState(session, 'degraded');
      } else {
        this.setSessionState(session, session.mediaConnected ? 'connected' : 'connecting');
        this.flushChat(session);
      }
    }
  }

  // ── outbound ────────────────────────────────────────────────────────

  async startCall(peer: MeshPeer, opts: { audio?: boolean; video?: boolean } = {}): Promise<string | null> {
    if (!this.joined) this.join();
    if (this.sessionByPeer.has(peer.publicKey)) {
      this.refuse(peer.publicKey, undefined, 'peer already has a session');
      return null;
    }
    if (this.sessionsByCall.size >= this.maxSessions) {
      this.refuse(peer.publicKey, undefined, 'room is at capacity');
      return null;
    }
    if (!supportsLiveAudio(peer.capabilities)) {
      this.refuse(peer.publicKey, undefined, 'peer declares no live audio');
      return null;
    }
    const auth = verifyCardGenesis(peer.card, {
      senderPk: peer.publicKey,
      protocol: this.adapter.protocol,
    });
    if (!auth.ok) {
      this.refuse(peer.publicKey, undefined, auth.reason ?? 'peer card rejected');
      return null;
    }

    const capabilities = intersectCapabilities(this.adapter.capabilities, peer.capabilities);
    if (!capabilities.audio) {
      this.refuse(peer.publicKey, undefined, 'no shared audio capability');
      return null;
    }

    const callId = randomCallId();
    const media = this.createMedia({ callId, peerPk: peer.publicKey, role: 'caller', capabilities });
    const session: Session = {
      info: {
        callId,
        peerPk: peer.publicKey.toLowerCase(),
        peerName: peer.name,
        direction: 'out',
        state: 'dialing',
        capabilities,
        cardFingerprint: auth.fingerprint,
        startedAt: this.now(),
      },
      media,
      answered: false,
      mediaConnected: false,
      pendingChat: [],
      rejoinTimer: null,
      unsub: [],
    };
    this.track(session);

    const sdp = await media.createOffer({ audio: true, video: Boolean(opts.video && capabilities.videoSend) });
    const sent = this.adapter.offer(this.peerFor(session), callId, sdp, { card: this.selfCard });
    if (!sent) {
      this.endSession(callId, { notifyPeer: false, state: 'ended', reason: 'transport send failed' });
      return null;
    }
    return callId;
  }

  attachLocalAudio(callId: string, track: MediaStreamTrack): boolean {
    const session = this.sessionsByCall.get(callId);
    if (!session) return false;
    session.media.attachLocalAudio(track);
    return true;
  }

  attachLocalVideo(callId: string, track: MediaStreamTrack): boolean {
    const session = this.sessionsByCall.get(callId);
    if (!session || !session.info.capabilities.videoSend) return false;
    session.media.attachLocalVideo(track);
    return true;
  }

  sendChat(peerPk: string, text: string): boolean {
    const session = this.sessionByPeer.get(peerPk.toLowerCase());
    if (!session || !text.trim()) return false;
    if (!session.info.capabilities.chat) return false;
    const ok = this.adapter.sendChat(this.peerFor(session), session.info.callId, text.trim());
    if (ok) {
      this.emit({ type: 'chat', session: { ...session.info }, direction: 'out', text: text.trim() });
    } else {
      session.pendingChat.push(text.trim());
      this.emit({ type: 'chat-queued', session: { ...session.info }, text: text.trim() });
    }
    return ok;
  }

  hangup(callId: string): void {
    this.endSession(callId, { notifyPeer: true, state: 'ended' });
  }

  /** Accept a ringing inbound call when autoAnswer is off. */
  async accept(callId: string): Promise<boolean> {
    const session = this.sessionsByCall.get(callId);
    if (!session || session.info.state !== 'ringing' || !session.info.pendingOfferSdp) return false;
    await this.answerOffer(session, session.info.pendingOfferSdp);
    return true;
  }

  // ── inbound ─────────────────────────────────────────────────────────

  private async handleSignal(senderPk: string, raw: unknown): Promise<void> {
    // Rate limiting and abuse detection before admission, credentials,
    // sessions or media (§13). Malformed shapes are counted per sender;
    // a flood trips a named, counted refusal and leaves other peers alone.
    if (!isSignalPayload(raw)) {
      this.counters.malformedSignals++;
      const decision = this.signallingLimiter.recordMalformed(senderPk);
      if (!decision.ok) {
        if (decision.code === 'abuse_detected') this.counters.abuseDetected++;
        else this.counters.rateLimited++;
        const callId = (raw as { call_id?: unknown } | null)?.call_id;
        this.refuse(senderPk, typeof callId === 'string' ? callId : undefined, decision.reason);
      }
      return;
    }
    {
      const decision = this.signallingLimiter.admitSignal(senderPk, raw.type === 'offer' ? 'offer' : 'other');
      if (!decision.ok) {
        if (decision.code === 'abuse_detected') this.counters.abuseDetected++;
        else this.counters.rateLimited++;
        this.refuse(senderPk, raw.call_id, decision.reason);
        return;
      }
    }
    const signal = raw;
    const sender = senderPk.toLowerCase();
    const existing = this.sessionsByCall.get(signal.call_id);

    // Admission is decided before anything else: a blocked or unknown
    // peer cannot ring, cannot renegotiate, and cannot keep a live call.
    const admission = this.admit(sender);
    if (admission !== 'allowed') {
      this.counters.admissionRefused++;
      if (signal.type === 'offer') {
        this.refuse(sender, signal.call_id, admissionReason(admission));
      } else if (existing) {
        this.endSession(signal.call_id, { notifyPeer: false, state: 'ended' });
      }
      return;
    }

    if (signal.type === 'offer') {
      if (existing) {
        if (existing.info.peerPk !== sender) {
          this.crosstalkBlocked(signal.call_id, sender);
          return;
        }
        // Mid-call renegotiation (voice -> video) on the same session.
        if (signal.sdp && existing.mediaConnected) {
          const answer = await existing.media.acceptOfferAndAnswer(signal.sdp);
          this.adapter.answer(this.peerFor(existing), signal.call_id, answer, { card: this.selfCard });
        }
        return;
      }
      await this.handleInboundOffer(sender, signal);
      return;
    }

    if (!existing) return;
    if (existing.info.peerPk !== sender) {
      this.crosstalkBlocked(signal.call_id, sender);
      return;
    }

    if (signal.type === 'answer') {
      if (existing.answered || !signal.sdp) {
        this.counters.duplicateAnswersIgnored++;
        return;
      }
      // The callee's Card Genesis rides on the answer (Mesh-Voice is
      // callee-only). Authenticate it before accepting audio, and take
      // the callee's declared capabilities from the answer.
      const auth = verifyCardGenesis(signal.card, {
        senderPk: sender,
        protocol: this.adapter.protocol,
        expectedFingerprint: this.peers.get(sender)?.card?.fingerprint
          ?? existing.info.cardFingerprint,
      });
      if (!auth.ok) {
        this.refuse(sender, signal.call_id, auth.reason ?? 'callee card rejected');
        this.endSession(signal.call_id, { notifyPeer: false, state: 'ended' });
        return;
      }
      const answerPin = readPin(this.pinStore, sender);
      if (answerPin.state === 'pinned') {
        const verdict = checkPin(answerPin.pin, signal.card!);
        if (verdict.status === 'mismatch') {
          this.counters.pinMismatch++;
          this.refuse(sender, signal.call_id, `${PIN_MISMATCH_CODE}: ${verdict.reason}`);
          this.endSession(signal.call_id, { notifyPeer: false, state: 'ended' });
          return;
        }
      } else if (answerPin.state === 'unreachable') {
        this.counters.pinUnreachable++;
      }
      if (signal.caps) {
        const negotiated = intersectCapabilities(existing.info.capabilities, signal.caps);
        existing.info.capabilities = negotiated;
        if (!negotiated.audio) {
          this.refuse(sender, signal.call_id, 'callee answer declares no live audio');
          this.endSession(signal.call_id, { notifyPeer: false, state: 'ended' });
          return;
        }
      }
      existing.answered = true;
      this.counters.answersActedOn++;
      await existing.media.acceptAnswer(signal.sdp);
      // First successful answer pins the callee's card for this peer.
      writePin(this.pinStore, pinFromCard(signal.card!, sender, this.now()));
      this.setSessionState(existing, existing.mediaConnected ? 'connected' : 'connecting');
      return;
    }

    if (signal.type === 'ice' && signal.candidate) {
      if (!existing.info.capabilities.trickleIce) {
        return; // this door carries candidates inside the SDP
      }
      await existing.media.addRemoteCandidate(signal.candidate);
      return;
    }

    if (signal.type === 'chat' && typeof signal.text === 'string' && signal.text.trim()) {
      if (!existing.info.capabilities.chat) return;
      this.emit({ type: 'chat', session: { ...existing.info }, direction: 'in', text: signal.text.trim() });
      return;
    }

    if (signal.type === 'hangup') {
      this.endSession(signal.call_id, { notifyPeer: false, state: 'ended' });
    }
  }

  private async handleInboundOffer(sender: string, signal: MeshSignalPayload): Promise<void> {
    if (this.sessionByPeer.has(sender)) {
      this.refuse(sender, signal.call_id, 'peer already has a session');
      return;
    }
    if (this.sessionsByCall.size >= this.maxSessions) {
      this.refuse(sender, signal.call_id, 'room is at capacity');
      return;
    }
    // Authentication happens before the media factory is called, so a
    // bad card cannot open a peer connection or move a byte of audio.
    const auth = verifyCardGenesis(signal.card, {
      senderPk: sender,
      protocol: this.adapter.protocol,
    });
    if (!auth.ok) {
      this.refuse(sender, signal.call_id, auth.reason ?? 'peer card rejected');
      return;
    }
    const pinRead = readPin(this.pinStore, sender);
    if (pinRead.state === 'pinned') {
      const verdict = checkPin(pinRead.pin, signal.card!);
      if (verdict.status === 'mismatch') {
        this.counters.pinMismatch++;
        this.refuse(sender, signal.call_id, `${PIN_MISMATCH_CODE}: ${verdict.reason}`);
        return;
      }
    } else if (pinRead.state === 'unreachable') {
      this.counters.pinUnreachable++;
    }

    const declared = signal.caps ?? this.peers.get(sender)?.capabilities;
    if (!declared) {
      this.refuse(sender, signal.call_id, 'peer declared no capabilities');
      return;
    }
    const capabilities = intersectCapabilities(this.adapter.capabilities, declared);
    if (!capabilities.audio) {
      this.refuse(sender, signal.call_id, 'peer declares no live audio');
      return;
    }
    if (!signal.sdp) {
      this.refuse(sender, signal.call_id, 'offer carries no SDP');
      return;
    }

    const media = this.createMedia({
      callId: signal.call_id,
      peerPk: sender,
      role: 'callee',
      capabilities,
    });
    const session: Session = {
      info: {
        callId: signal.call_id,
        peerPk: sender,
        peerName: this.peers.get(sender)?.name,
        direction: 'in',
        state: this.autoAnswer ? 'connecting' : 'ringing',
        capabilities,
        cardFingerprint: auth.fingerprint,
        startedAt: this.now(),
      },
      media,
      answered: true,
      mediaConnected: false,
      pendingChat: [],
      rejoinTimer: null,
      unsub: [],
      pin: pinFromCard(signal.card!, sender, this.now()),
    };
    this.track(session);

    if (this.autoAnswer) {
      await this.answerOffer(session, signal.sdp);
    } else {
      session.info.pendingOfferSdp = signal.sdp;
    }
  }

  private async answerOffer(session: Session, sdp: string): Promise<void> {
    const answer = await session.media.acceptOfferAndAnswer(sdp);
    this.adapter.answer(this.peerFor(session), session.info.callId, answer, { card: this.selfCard });
    // The answer went out: this call is answered, so pin the caller's card.
    if (session.pin) writePin(this.pinStore, session.pin);
    this.setSessionState(session, session.mediaConnected ? 'connected' : 'connecting');
  }

  // ── session plumbing ────────────────────────────────────────────────

  private track(session: Session): void {
    this.sessionsByCall.set(session.info.callId, session);
    this.sessionByPeer.set(session.info.peerPk, session);
    session.unsub.push(session.media.onRemoteTrack((track) => {
      const type = track.kind === 'video' ? 'video' : 'audio';
      if (type === 'audio') session.mediaConnected = true;
      this.emit({ type, session: { ...session.info }, track });
      if (type === 'audio') this.setSessionState(session, 'connected');
    }));
    session.unsub.push(session.media.onLocalCandidate((candidate) => {
      if (!session.info.capabilities.trickleIce) return;
      this.adapter.sendCandidate(this.peerFor(session), session.info.callId, candidate);
    }));
    this.emit({ type: 'session', session: { ...session.info } });
  }

  private peerFor(session: Session): MeshPeer {
    return this.peers.get(session.info.peerPk) ?? {
      publicKey: session.info.peerPk,
      protocol: this.adapter.protocol,
      name: session.info.peerName,
      relays: [],
      capabilities: session.info.capabilities,
    };
  }

  private setSessionState(session: Session, state: PeerSessionState): void {
    if (session.info.state === state) return;
    session.info.state = state;
    this.emit({ type: 'session', session: { ...session.info } });
  }

  private endSession(
    callId: string,
    opts: { notifyPeer: boolean; state: PeerSessionState; reason?: string },
  ): void {
    const session = this.sessionsByCall.get(callId);
    if (!session) return;
    if (opts.notifyPeer) {
      try { this.adapter.hangup(this.peerFor(session), callId, opts.reason ?? 'bye'); } catch { /* best effort */ }
    }
    if (session.rejoinTimer) clearTimeout(session.rejoinTimer);
    session.unsub.forEach((u) => u());
    try { session.media.close(); } catch { /* already closed */ }
    session.info.state = 'ended';
    this.sessionsByCall.delete(callId);
    this.sessionByPeer.delete(session.info.peerPk);
    this.emit({ type: 'session', session: { ...session.info } });
  }

  private flushChat(session: Session): void {
    if (!session.pendingChat.length) return;
    const queued = [...session.pendingChat];
    session.pendingChat.length = 0;
    for (const text of queued) {
      const ok = this.adapter.sendChat(this.peerFor(session), session.info.callId, text);
      if (!ok) session.pendingChat.push(text);
    }
  }

  private refuse(peerPk: string, callId: string | undefined, reason: string): void {
    this.counters.refused++;
    this.emit({ type: 'refused', peerPk, callId, reason });
  }

  private crosstalkBlocked(callId: string, senderPk: string): void {
    // The event is correctly signed, but its author is not the peer
    // this live call belongs to: refuse it by name, no side effect.
    this.counters.crosstalkBlocked++;
    this.emit({ type: 'crosstalk-blocked', callId, senderPk, code: 'nostr_author_mismatch' });
  }
}
