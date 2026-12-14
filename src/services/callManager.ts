import { Contact, ActiveCallState, CallStats, InCallChatMessage, CallEvent } from '../types';
import { audioSynth } from './audioSynthesizer';
import { storage } from './storage';
import { NostrRelay, hexToBytes, SignalPayload, DEFAULT_RELAY, sendToRelays, isAnswerExpected } from './nostr';
import { buildSelfCard, verifyLegacyCredential } from './legacyCard';
import { admitPeer, admissionReason } from './mesh/admission';
import type { CardPin } from './mesh/pins';
import { decideLegacyVideo, sdpHasVideo, type LegacyVideoDecision } from './legacyVideo';
import { SignallingRateLimiter, type RateLimitDecision } from './mesh/signallingLimits';
import type { MeshCardGenesis } from './mesh/types';

export type CallStateListener = (state: ActiveCallState, contact: Contact | null) => void;
export type StatsListener = (stats: CallStats) => void;
export type ChatListener = (message: InCallChatMessage) => void;
export type MediaStreamListener = (localStream: MediaStream | null, remoteStream: MediaStream | null) => void;
export type RelayStatusListener = (connected: boolean, url: string) => void;

const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export interface SecurityCounters {
  admissionRefused: number;
  credentialRefused: number;
  pinMismatch: number;
  pinUnreachable: number;
  pinsWritten: number;
  videoOffered: number;
  videoDowngraded: number;
  videoRefused: number;
  lastVideoOutcome: { stage: string; code: string; reason: string } | null;
  rateLimited: number;
  abuseDetected: number;
  malformedSignals: number;
  lastRateOutcome: { stage: string; code: string; reason: string } | null;
}

function randomHex(n = 16): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
}

class CallManager {
  constructor() {
    // Blocking a contact must act on the call in progress, not the next one.
    storage.onContactsChange((contacts) => this._onContactsChanged(contacts));
  }

  // ── state ──────────────────────────────────────────────────────────────
  private currentState: ActiveCallState = 'idle';
  private currentContact: Contact | null = null;
  private isIncoming = false;
  private hasVideo = true;
  private isMuted = false;
  private isCameraOff = false;
  private isSpeakerOn = true;
  private callStartTime = 0;
  private statsInterval: ReturnType<typeof setInterval> | null = null;

  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;

  // ── real WebRTC ────────────────────────────────────────────────────────
  private pc: RTCPeerConnection | null = null;
  private relay: NostrRelay | null = null;
  private activeCallId: string | null = null;
  private pendingCallerPk: string | null = null;
  private pendingOfferSdp: string | null = null;
  /** Card to pin once this call's answer succeeds (offer- or answer-borne). */
  private pendingPeerPin: CardPin | null = null;
  /** Inbound refusals and pin faults, visible to tests and diagnostics. */
  private securityCounters: SecurityCounters = {
    admissionRefused: 0,
    credentialRefused: 0,
    pinMismatch: 0,
    pinUnreachable: 0,
    pinsWritten: 0,
    videoOffered: 0,
    videoDowngraded: 0,
    videoRefused: 0,
    lastVideoOutcome: null,
    rateLimited: 0,
    abuseDetected: 0,
    malformedSignals: 0,
    lastRateOutcome: null,
  };
  private readonly signallingLimiter = new SignallingRateLimiter();
  /** The peer card verified for the live call, if any. */
  private currentPeerCard: MeshCardGenesis | null = null;
  /** The remote offer carries video we must answer inactive. */
  private refuseRemoteVideo = false;
  private isSimulated = false;

  // ── listeners ──────────────────────────────────────────────────────────
  private stateListeners: Set<CallStateListener> = new Set();
  private statsListeners: Set<StatsListener> = new Set();
  private chatListeners: Set<ChatListener> = new Set();
  private mediaListeners: Set<MediaStreamListener> = new Set();
  private relayStatusListeners: Set<RelayStatusListener> = new Set();
  private chatMessages: InCallChatMessage[] = [];
  private dataChannel: RTCDataChannel | null = null;
  private currentRelayUrl = DEFAULT_RELAY;

  // ── init ───────────────────────────────────────────────────────────────

  /** Connect to the Nostr relay. Safe to call multiple times (reconnects). */
  init(): void {
    if (this.relay) {
      this.relay.disconnect();
      this.relay = null;
    }
    const settings = storage.getSettings();
    this.currentRelayUrl = (settings.nostrRelays ?? [])[0] ?? DEFAULT_RELAY;
    try {
      this.relay = NostrRelay.fromHexSeckey(settings.privateKey, this.currentRelayUrl);
      this.relay.onSignal(({ signal, senderPk }) => this._onIncomingSignal(signal, senderPk));
      this.relay.onStatusChange((connected) => {
        this.relayStatusListeners.forEach(cb => cb(connected, this.currentRelayUrl));
      });
      this.relay.connect();
      console.info('[CallManager] relay connecting →', this.currentRelayUrl);
    } catch (err) {
      console.warn('[CallManager] relay init failed:', err);
    }
  }

  /** Contacts changed (block/unblock/delete): apply to the live call now. */
  private _onContactsChanged(contacts: Contact[]): void {
    if (this.currentState === 'idle' || this.currentState === 'ended') return;
    const peerPk = (this.isIncoming ? this.pendingCallerPk : this.currentContact?.publicKey)?.toLowerCase();
    if (!peerPk) return;
    const contact = contacts.find(c => c.publicKey.toLowerCase() === peerPk);
    if (contact && !contact.blocked) return;
    console.info('[CallManager] peer blocked or removed, ending call');
    this.endCall(this.currentState === 'connected' ? undefined : 'incoming_declined');
  }

  /** Disconnect relay and stop receiving calls (go offline). */
  logout(): void {
    if (this.currentState !== 'idle') this.endCall();
    this.relay?.disconnect();
    this.relay = null;
    this.relayStatusListeners.forEach(cb => cb(false, this.currentRelayUrl));
  }

  // ── accessors ──────────────────────────────────────────────────────────

  getState(): ActiveCallState { return this.currentState; }
  getCurrentContact(): Contact | null { return this.currentContact; }
  getIsIncoming(): boolean { return this.isIncoming; }
  getHasVideo(): boolean { return this.hasVideo; }
  getIsMuted(): boolean { return this.isMuted; }
  getIsCameraOff(): boolean { return this.isCameraOff; }
  getIsSpeakerOn(): boolean { return this.isSpeakerOn; }
  getChatMessages(): InCallChatMessage[] { return [...this.chatMessages]; }
  getLocalStream(): MediaStream | null { return this.localStream; }
  getRemoteStream(): MediaStream | null { return this.remoteStream; }
  getCallDuration(): number {
    return this.callStartTime ? Math.floor((Date.now() - this.callStartTime) / 1000) : 0;
  }

  // ── listener registration ──────────────────────────────────────────────

  onStateChange(cb: CallStateListener): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }
  onStatsUpdate(cb: StatsListener): () => void {
    this.statsListeners.add(cb);
    return () => this.statsListeners.delete(cb);
  }
  onChatMessage(cb: ChatListener): () => void {
    this.chatListeners.add(cb);
    return () => this.chatListeners.delete(cb);
  }
  onMediaChange(cb: MediaStreamListener): () => void {
    this.mediaListeners.add(cb);
    return () => this.mediaListeners.delete(cb);
  }
  onRelayStatus(cb: RelayStatusListener): () => void {
    this.relayStatusListeners.add(cb);
    return () => this.relayStatusListeners.delete(cb);
  }
  /** Record a video decision once: named outcome, counted, and logged. */
  private _noteVideo(decision: LegacyVideoDecision, stage: string): void {
    this.securityCounters.lastVideoOutcome = {
      stage,
      code: decision.code,
      reason: decision.reason,
    };
    if (decision.code === 'video_offered') {
      this.securityCounters.videoOffered++;
    } else if (
      decision.refuseRemoteVideo
      || decision.code === 'video_card_invalid'
      || decision.code === 'video_card_mismatch'
      || decision.code === 'video_refused_undeclared'
    ) {
      this.securityCounters.videoRefused++;
    } else {
      this.securityCounters.videoDowngraded++;
    }
    console.info('[CallManager] video', stage, decision.code, decision.reason);
  }

  /** Answer a remote video m-line as inactive, never recvonly. */
  private _refuseRemoteVideo(pc: RTCPeerConnection): void {
    if (typeof pc.getTransceivers !== 'function') return;
    for (const t of pc.getTransceivers()) {
      const recvKind = (t as unknown as { receiver?: { track?: { kind?: string } } })
        .receiver?.track?.kind;
      const sendKind = (t as unknown as { sender?: { track?: { kind?: string } } })
        .sender?.track?.kind;
      if (recvKind === 'video' || sendKind === 'video') t.direction = 'inactive';
    }
  }

  getSecurityCounters(): Readonly<SecurityCounters> {
    return { ...this.securityCounters };
  }
  getRelayUrl(): string { return this.currentRelayUrl; }
  isRelayConnected(): boolean { return this.relay?.isConnected ?? false; }

  private notifyState(): void {
    this.stateListeners.forEach(cb => cb(this.currentState, this.currentContact));
  }
  private notifyMedia(): void {
    this.mediaListeners.forEach(cb => cb(this.localStream, this.remoteStream));
  }
  private _showCallError(message: string): void {
    const existing = document.getElementById('call-error-toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.id = 'call-error-toast';
    toast.style.cssText = `
      position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
      background: #3d1515; border: 1px solid #7f1d1d; color: #fca5a5;
      padding: 12px 20px; border-radius: 12px; font-size: 13px; font-weight: 500;
      box-shadow: 0 8px 30px rgba(0,0,0,0.6); z-index: 2000;
      display: flex; align-items: center; gap: 10px; max-width: 90vw;
    `;
    toast.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
      <span>${message}</span>
    `;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 5000);
  }

  // ── media ──────────────────────────────────────────────────────────────

  private async acquireMedia(video: boolean): Promise<MediaStream> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: video ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' } : false,
      });
    } catch (err) {
      console.warn('[CallManager] real media unavailable, using synthetic stream', err);
      return this._syntheticStream(video, 'Me');
    }
  }

  private _syntheticStream(hasVideo: boolean, label: string): MediaStream {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 480;
    const ctx = canvas.getContext('2d')!;
    let frame = 0;
    const draw = () => {
      frame++;
      const g = ctx.createLinearGradient(0, 0, 640, 480);
      g.addColorStop(0, '#1c1917'); g.addColorStop(1, '#0c0a09');
      ctx.fillStyle = g; ctx.fillRect(0, 0, 640, 480);
      ctx.strokeStyle = '#22c55e'; ctx.lineWidth = 2;
      for (let i = 0; i < 5; i++) {
        const r = 30 + i * 25 + Math.sin(frame * 0.05 + i) * 6;
        ctx.beginPath(); ctx.arc(320, 240, r, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(320, 240, 48, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 24px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(label.slice(0, 2).toUpperCase(), 320, 248);
    };
    const interval = window.setInterval(draw, 1000 / 30);
    const stream = canvas.captureStream(30);
    try {
      const ac = new AudioContext();
      const osc = ac.createOscillator();
      const dst = ac.createMediaStreamDestination();
      const gain = ac.createGain(); gain.gain.value = 0.001;
      osc.connect(gain); gain.connect(dst); osc.start();
      dst.stream.getAudioTracks().forEach(t => stream.addTrack(t));
    } catch {}
    (stream as any)._interval = interval;
    return stream;
  }

  private _stopStream(stream: MediaStream | null): void {
    if (!stream) return;
    stream.getTracks().forEach(t => t.stop());
    const interval = (stream as any)._interval;
    if (interval) clearInterval(interval);
  }

  // ── WebRTC peer connection ─────────────────────────────────────────────

  private async _fetchTurnCreds(): Promise<RTCIceServer | null> {
    const settings = storage.getSettings();
    // Try in order: configured public URL → local agent-voice sidecar
    const candidates = [
      ...(settings.turnCredsUrl ? [settings.turnCredsUrl] : []),
      'http://127.0.0.1:8788/turn-creds',
    ];
    for (const url of candidates) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
        if (r.ok) return await r.json() as RTCIceServer;
      } catch {}
    }
    return null;
  }

  /** Wire (or re-wire) the in-call chat data channel. */
  private _wireDataChannel(dc: RTCDataChannel): void {
    if (this.dataChannel === dc) return;
    this.dataChannel = dc;
    dc.onmessage = (e) => {
      const text = typeof e.data === 'string' ? e.data : '';
      if (text.trim()) this._addPeerChat(text);
    };
  }

  private async _buildPeerConnection(): Promise<RTCPeerConnection> {
    const iceServers: RTCIceServer[] = [...STUN_SERVERS];

    const turn = await this._fetchTurnCreds();
    if (turn) {
      iceServers.push(turn);
      console.info('[CallManager] TURN server added:', (turn as any).urls?.[0]);
    }

    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;

    // In-call chat travels over a real SCTP data channel. Only the
    // caller creates it; the callee wires the receiving end below.
    if (!this.isIncoming) {
      try { this._wireDataChannel(pc.createDataChannel('chat')); } catch { /* chat is best-effort */ }
    }
    pc.ondatachannel = (e) => this._wireDataChannel(e.channel);

    pc.onicecandidate = (e) => {
      if (!e.candidate || !this.activeCallId) return;
      const peerPk = this.isIncoming ? this.pendingCallerPk : this.currentContact?.publicKey;
      if (peerPk && this.relay) {
        this.relay.sendSignal(peerPk, {
          type: 'ice',
          call_id: this.activeCallId,
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.ontrack = (e) => {
      const [stream] = e.streams;
      if (stream && stream !== this.remoteStream) {
        this.remoteStream = stream;
        this.notifyMedia();
        if (this.currentState !== 'connected') {
          this.currentState = 'connected';
          this.callStartTime = Date.now();
          this.notifyState();
          audioSynth.playConnectChime();
          this._startStatsInterval();
        }
      }
    };

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') {
        this.endCall(this.currentState === 'connected' ? undefined : 'outgoing_error');
      }
    };

    return pc;
  }

  private _closePeerConnection(): void {
    if (this.dataChannel) {
      try { this.dataChannel.close(); } catch { /* already closed */ }
      this.dataChannel = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ondatachannel = null;
      this.pc.close();
      this.pc = null;
    }
  }

  // ── incoming Nostr signals ─────────────────────────────────────────────

  private _noteRate(decision: RateLimitDecision, stage: string): void {
    this.securityCounters.rateLimited ??= 0;
    this.securityCounters.abuseDetected ??= 0;
    this.securityCounters.lastRateOutcome = { stage, code: decision.code ?? 'allowed', reason: decision.reason };
    if (decision.code === 'rate_limited') this.securityCounters.rateLimited++;
    if (decision.code === 'abuse_detected') this.securityCounters.abuseDetected++;
    console.warn('[CallManager] signalling refused:', decision.code, decision.reason);
  }

  private _onIncomingSignal(signal: SignalPayload, senderPk: string): void {
    // Rate limiting and abuse detection first (§13): before contacts,
    // credentials, ringing, sessions or media. Malformed shapes are
    // counted per sender; repeat offenders are refused by name.
    this.securityCounters.malformedSignals ??= 0;
    this.signallingLimiter.configure(storage.getSettings().signallingLimits);
    const raw = signal as unknown as Record<string, unknown> | null;
    const shaped = !!raw && typeof raw === 'object'
      && ['offer', 'answer', 'ice', 'hangup', 'chat'].includes(String(raw.type ?? ''))
      && (String(raw.type) !== 'offer' || (typeof raw.call_id === 'string' && raw.call_id.length > 0));
    if (!shaped) {
      this.securityCounters.malformedSignals++;
      const decision = this.signallingLimiter.recordMalformed(senderPk);
      if (!decision.ok) this._noteRate(decision, 'malformed-signal');
      return;
    }
    {
      const decision = this.signallingLimiter.admitSignal(senderPk, signal.type === 'offer' ? 'offer' : 'other');
      if (!decision.ok) {
        this._noteRate(decision, 'incoming-signal');
        return;
      }
    }
    if (signal.type === 'offer') {
      // Authorization, fail closed, before any ringing or media:
      //  1. only a known contact may ring (an unknown verified signer
      //     cannot cold-call the shipped path),
      //  2. a blocked contact can never ring,
      //  3. the credential must verify for this sender (Card Genesis,
      //     or a named refusal when none exists),
      //  4. a card that changed since it was pinned is refused, while an
      //     absent pin (first contact) is allowed and pinned on answer.
      const contacts = storage.getContacts();
      const admission = admitPeer(contacts, senderPk);
      if (admission !== 'allowed') {
        this.securityCounters.admissionRefused++;
        console.warn('[CallManager] offer refused:', admissionReason(admission));
        this.pendingPeerPin = null;
        return;
      }
      const known = contacts.find(c =>
        c.publicKey.toLowerCase() === senderPk.toLowerCase()
      )!;
      const auth = verifyLegacyCredential(
        { card: signal.card, identityBinding: signal.identity_binding },
        senderPk,
        { pinnedFingerprint: known.cardFingerprint, pin: storage.getPeerPin(senderPk) },
      );
      if (!auth.ok) {
        this.securityCounters.credentialRefused++;
        if (auth.code === 'pin_mismatch') this.securityCounters.pinMismatch++;
        console.warn('[CallManager] offer refused:', auth.code, auth.reason);
        this.pendingPeerPin = null;
        return;
      }
      if (auth.pinUnreachable) {
        this.securityCounters.pinUnreachable++;
        console.warn('[CallManager] pin store unreachable; call allowed, not pinned');
      }
      this.pendingPeerPin = auth.pin ?? null;

      // Mid-call renegotiation (e.g. voice -> video upgrade): same
      // call_id, same peer identity, already-connected peer
      // connection. Answer it in place; do not treat it as a new call.
      const renegPeerPk = this.isIncoming ? this.pendingCallerPk : this.currentContact?.publicKey;
      const isRenegotiation =
        this.currentState === 'connected' &&
        !!this.pc &&
        signal.call_id === this.activeCallId &&
        !!renegPeerPk &&
        senderPk.toLowerCase() === renegPeerPk.toLowerCase();
      if (isRenegotiation && signal.sdp) {
        this._handleRenegotiationOffer(signal.sdp, senderPk, signal.card).catch(err =>
          console.warn('[CallManager] renegotiation failed:', err));
        return;
      }
      if (this.currentState !== 'idle') return; // already in a call

      const contact: Contact = known;

      this.pendingCallerPk = senderPk;
      this.activeCallId = signal.call_id;
      this.pendingOfferSdp = signal.sdp ?? null;
      this.isSimulated = false;

      this.currentContact = contact;
      this.isIncoming = true;
      // Same decision point for a callee: the verified card (and its pin)
      // decides whether we send, receive, or refuse the video m-line.
      const incomingPin = storage.getPeerPin(senderPk);
      const incomingVideo = decideLegacyVideo({
        card: signal.card,
        senderPk,
        pin: incomingPin,
        intended: 'both',
        remoteOfferHasVideo: sdpHasVideo(signal.sdp),
      });
      this._noteVideo(incomingVideo, 'incoming-offer');
      this.currentPeerCard = signal.card ?? null;
      this.refuseRemoteVideo = sdpHasVideo(signal.sdp) && !incomingVideo.receive;
      this.hasVideo = incomingVideo.send;
      this.isMuted = false;
      this.isCameraOff = !incomingVideo.send;
      this.chatMessages = [];
      this.currentState = 'ringing';
      this.notifyState();
      audioSynth.startIncomingRinging(storage.getSettings().ringtoneVolume);
      return;
    }

    // Subsequent signals must match the active call
    if (signal.call_id !== this.activeCallId || this.isSimulated) return;

    if (signal.type === 'answer' && this.pc && signal.sdp) {
      // Exactly one answer per offer: ignore duplicates (an endpoint
      // reachable on several relays may answer our fanned-out offer
      // once per relay; later copies arrive in stable state).
      if (!isAnswerExpected(this.pc.signalingState)) return;
      // The callee must prove the same identity as the contact we called.
      const answerAuth = verifyLegacyCredential(
        { card: signal.card, identityBinding: signal.identity_binding },
        senderPk,
        {
          pinnedFingerprint: this.currentContact?.cardFingerprint,
          pin: storage.getPeerPin(senderPk),
        },
      );
      if (!answerAuth.ok) {
        this.securityCounters.credentialRefused++;
        if (answerAuth.code === 'pin_mismatch') this.securityCounters.pinMismatch++;
        console.warn('[CallManager] answer refused:', answerAuth.code, answerAuth.reason);
        return;
      }
      if (answerAuth.pinUnreachable) {
        this.securityCounters.pinUnreachable++;
        console.warn('[CallManager] pin store unreachable; call allowed, not pinned');
      }
      if (signal.card) {
        this.currentPeerCard = signal.card;
        this._noteVideo(decideLegacyVideo({
          card: signal.card,
          senderPk,
          pin: storage.getPeerPin(senderPk),
          intended: 'send',
        }), 'answer');
      }
      this.pc.setRemoteDescription(
        new RTCSessionDescription({ type: 'answer', sdp: signal.sdp })
      ).then(() => {
        // First successful answer pins the callee's card for this peer.
        if (answerAuth.pin && storage.savePeerPin(answerAuth.pin)) {
          this.securityCounters.pinsWritten++;
        }
      }).catch(err => console.warn('[CallManager] setRemoteDescription(answer):', err));
      return;
    }

    if (signal.type === 'ice' && this.pc && signal.candidate) {
      this.pc.addIceCandidate(
        new RTCIceCandidate(signal.candidate)
      ).catch(err => console.warn('[CallManager] addIceCandidate:', err));
      return;
    }

    if (signal.type === 'hangup') {
      this._hangupReceived();
    }
  }

  /** Answer a mid-call renegotiation offer (video upgrade) in place. */
  private async _handleRenegotiationOffer(
    sdp: string,
    senderPk: string,
    card?: MeshCardGenesis,
  ): Promise<void> {
    if (!this.pc || !this.activeCallId) return;
    await this.pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp }));
    // A mid-call upgrade is still a video decision: the card from this
    // offer (already verified by the offer gate) decides send/receive.
    const upgrade = decideLegacyVideo({
      card: card ?? this.currentPeerCard ?? undefined,
      senderPk,
      pin: storage.getPeerPin(senderPk),
      intended: 'both',
      remoteOfferHasVideo: sdpHasVideo(sdp),
    });
    this._noteVideo(upgrade, 'renegotiation');
    if (!upgrade.receive) this._refuseRemoteVideo(this.pc);
    if (upgrade.send && this.localStream && this.localStream.getVideoTracks().length === 0) {
      try {
        const vs = await this.acquireMedia(true);
        const track = vs.getVideoTracks()[0];
        vs.getAudioTracks().forEach(t => t.stop());
        if (track) {
          this.localStream.addTrack(track);
          this.pc.addTrack(track, this.localStream);
        }
      } catch { /* keep audio-only locally */ }
    }
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.hasVideo = upgrade.send || upgrade.receive;
    this.isCameraOff = !upgrade.send;
    this.notifyMedia();
    let renegCard;
    try { renegCard = buildSelfCard(storage.getSettings()); } catch { /* card optional mid-call */ }
    this.relay?.sendSignal(senderPk, {
      type: 'answer', call_id: this.activeCallId, sdp: answer.sdp!, card: renegCard,
    });
  }

  /** Voice -> video escalation within the same call (same call_id/peer). */
  private async _upgradeToVideo(): Promise<void> {
    if (!this.pc || !this.localStream || !this.activeCallId || this.isSimulated) return;
    const peerPk = this.isIncoming ? this.pendingCallerPk : this.currentContact?.publicKey;
    if (!peerPk || !this.relay) return;
    const pin = storage.getPeerPin(peerPk);
    const decision = decideLegacyVideo({
      card: this.currentPeerCard ?? undefined,
      senderPk: peerPk,
      pin,
      pinnedCapabilities: pin.state === 'pinned' ? pin.pin.capabilities : undefined,
      intended: 'send',
    });
    this._noteVideo(decision, 'upgrade');
    if (!decision.send) return; // audio continues, video stays off
    let videoTrack = this.localStream.getVideoTracks()[0];
    if (!videoTrack) {
      const vs = await this.acquireMedia(true);
      videoTrack = vs.getVideoTracks()[0];
      vs.getAudioTracks().forEach(t => t.stop());
      if (!videoTrack) return;
      this.localStream.addTrack(videoTrack);
    }
    this.pc.addTrack(videoTrack, this.localStream);
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.hasVideo = true;
    this.isCameraOff = false;
    this.relay.sendSignal(peerPk, { type: 'offer', call_id: this.activeCallId, sdp: offer.sdp! });
    this.notifyMedia();
    this.notifyState();
  }

  private _hangupReceived(): void {
    audioSynth.stopAll();
    audioSynth.playEndChime();
    this._finishCall(this.currentState === 'connected'
      ? (this.isIncoming ? 'incoming_accepted' : 'outgoing_accepted')
      : (this.isIncoming ? 'incoming_missed' : 'outgoing_missed'));
  }

  // ── public call actions ────────────────────────────────────────────────

  /** Start an outgoing call to a contact via Nostr + WebRTC. */
  async startCall(contact: Contact, video = true): Promise<void> {
    if (this.currentState !== 'idle') return;

    if (!this.relay?.isConnected) {
      this._showCallError(`Not connected to relay — go offline then back online`);
      return;
    }

    this.currentContact = contact;
    this.isIncoming = false;
    // One video decision, read before the media factory: video is offered
    // only when the peer's verified card declares it can receive video.
    const outgoingPin = storage.getPeerPin(contact.publicKey);
    const videoDecision = decideLegacyVideo({
      senderPk: contact.publicKey,
      pin: outgoingPin,
      pinnedCapabilities: outgoingPin.state === 'pinned' ? outgoingPin.pin.capabilities : undefined,
      intended: 'send',
    });
    this._noteVideo(videoDecision, 'outgoing');
    this.refuseRemoteVideo = false;
    video = video && videoDecision.send;
    this.hasVideo = video;
    this.isMuted = false;
    this.isCameraOff = !video;
    this.chatMessages = [];
    this.isSimulated = false;
    this.activeCallId = randomHex(16);
    this.currentState = 'calling';
    this.notifyState();
    audioSynth.startOutgoingRinging(storage.getSettings().ringtoneVolume);

    try {
      this.localStream = await this.acquireMedia(video);
      this.notifyMedia();

      const pc = await this._buildPeerConnection();
      this.localStream.getTracks().forEach(t => pc.addTrack(t, this.localStream!));

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      let selfCard;
      try {
        selfCard = buildSelfCard(storage.getSettings());
      } catch (err) {
        console.warn('[CallManager] cannot mint Card Genesis:', err);
        this._showCallError('Identity card unavailable — re-import your key');
        this.endCall('outgoing_error');
        return;
      }
      const offerSignal: SignalPayload = {
        type: 'offer',
        call_id: this.activeCallId!,
        sdp: offer.sdp!,
        card: selfCard,
      };
      const sent = this.relay.sendSignal(contact.publicKey, offerSignal);
      // Also deliver to any relays the contact specified (they may not share ours)
      const contactRelays = (contact.relays ?? []).filter(r => r !== this.currentRelayUrl);
      if (contactRelays.length) {
        const sk = hexToBytes(storage.getSettings().privateKey);
        sendToRelays(contactRelays, sk, contact.publicKey, offerSignal);
      }
      if (!sent && !contactRelays.length) {
        this._showCallError('Could not reach relay. Check your connection.');
        this.endCall('outgoing_error');
        return;
      }

      this.currentState = 'ringing';
      this.notifyState();

      // Auto-hangup if no answer within 60 s
      setTimeout(() => {
        if (this.currentState === 'calling' || this.currentState === 'ringing') {
          this.endCall('outgoing_missed');
        }
      }, 60_000);
    } catch (err) {
      console.error('[CallManager] startCall error:', err);
      this.endCall('outgoing_error');
    }
  }

  /** Accept an incoming real call (or simulated one). */
  async acceptCall(): Promise<void> {
    if (this.currentState !== 'ringing' || !this.isIncoming) return;
    audioSynth.stopAll();

    if (this.isSimulated) {
      // Simulation path: stay on synthetic streams, mark connected
      this.localStream = await this.acquireMedia(this.hasVideo);
      this._acceptOrConnectSimulated();
      return;
    }

    // Real WebRTC path
    try {
      this.localStream = await this.acquireMedia(this.hasVideo);
      this.notifyMedia();

      const pc = await this._buildPeerConnection();

      if (this.pendingOfferSdp) {
        await pc.setRemoteDescription(
          new RTCSessionDescription({ type: 'offer', sdp: this.pendingOfferSdp })
        );
      }
      if (this.refuseRemoteVideo) this._refuseRemoteVideo(pc);
      this.localStream.getTracks().forEach(t => pc.addTrack(t, this.localStream!));

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      if (this.relay && this.pendingCallerPk && this.activeCallId) {
        let answerCard;
        try {
          answerCard = buildSelfCard(storage.getSettings());
        } catch (err) {
          console.warn('[CallManager] cannot mint Card Genesis:', err);
          this.endCall('incoming_error');
          return;
        }
        this.relay.sendSignal(this.pendingCallerPk, {
          type: 'answer',
          call_id: this.activeCallId,
          sdp: answer.sdp!,
          card: answerCard,
        });
        // The answer went out: this call is answered, so pin the card the
        // caller offered (the first successful answer for this peer).
        if (this.pendingPeerPin) {
          if (storage.savePeerPin(this.pendingPeerPin)) this.securityCounters.pinsWritten++;
          this.pendingPeerPin = null;
        }
      }

      // Connected state fires from pc.ontrack when remote tracks arrive
    } catch (err) {
      console.error('[CallManager] acceptCall error:', err);
      this.endCall('incoming_error');
    }
  }

  /** Hang up or decline. */
  endCall(eventTypeOverride?: CallEvent['type']): void {
    audioSynth.stopAll();
    audioSynth.playEndChime();

    // Send hangup signal if we have an active real call
    if (!this.isSimulated && this.activeCallId) {
      const peerPk = this.isIncoming ? this.pendingCallerPk : this.currentContact?.publicKey;
      if (peerPk && this.relay) {
        this.relay.sendSignal(peerPk, { type: 'hangup', call_id: this.activeCallId, reason: 'bye' });
      }
    }

    this._finishCall(eventTypeOverride);
  }

  private _finishCall(eventTypeOverride?: CallEvent['type']): void {
    // A pin candidate belongs to one call; a declined or ended call must
    // not leave one behind for the next answer to store.
    this.pendingPeerPin = null;
    this.currentPeerCard = null;
    this.refuseRemoteVideo = false;
    const duration = this.getCallDuration();
    const contact = this.currentContact;
    const incoming = this.isIncoming;
    const wasConnected = this.currentState === 'connected';

    if (this.statsInterval) { clearInterval(this.statsInterval); this.statsInterval = null; }
    this._closePeerConnection();
    this._stopStream(this.localStream); this.localStream = null;
    this._stopStream(this.remoteStream); this.remoteStream = null;

    if (contact) {
      let type: CallEvent['type'];
      if (eventTypeOverride) {
        type = eventTypeOverride;
      } else if (wasConnected) {
        type = incoming ? 'incoming_accepted' : 'outgoing_accepted';
      } else {
        type = incoming ? 'incoming_missed' : 'outgoing_missed';
      }
      storage.addEvent({
        id: 'evt-' + Date.now(),
        contactPublicKey: contact.publicKey,
        contactName: contact.name,
        type,
        timestamp: Date.now(),
        duration,
        addressUsed: contact.addresses[0] ?? 'nostr',
        hasVideo: this.hasVideo,
      });
    }

    this.activeCallId = null;
    this.pendingCallerPk = null;
    this.pendingOfferSdp = null;
    this.isSimulated = false;
    this.currentState = 'ended';
    this.notifyState();
    this.notifyMedia();

    setTimeout(() => {
      this.currentState = 'idle';
      this.currentContact = null;
      this.callStartTime = 0;
      this.chatMessages = [];
      this.notifyState();
    }, 1200);
  }

  // ── media controls ─────────────────────────────────────────────────────

  toggleMute(): boolean {
    this.isMuted = !this.isMuted;
    this.localStream?.getAudioTracks().forEach(t => { t.enabled = !this.isMuted; });
    return this.isMuted;
  }

  toggleCamera(): boolean {
    this.isCameraOff = !this.isCameraOff;
    const tracks = this.localStream?.getVideoTracks() ?? [];
    if (!this.isCameraOff && tracks.length === 0 && this.pc && this.currentState === 'connected' && !this.isSimulated) {
      // Turning the camera on during an audio-only call escalates
      // voice -> video in place: acquire a track and renegotiate.
      this._upgradeToVideo().catch(err => console.warn('[CallManager] video upgrade failed:', err));
      return false;
    }
    tracks.forEach(t => { t.enabled = !this.isCameraOff; });
    return this.isCameraOff;
  }

  toggleSpeaker(): boolean {
    this.isSpeakerOn = !this.isSpeakerOn;
    return this.isSpeakerOn;
  }

  // ── in-call chat ───────────────────────────────────────────────────────

  sendChatMessage(text: string): void {
    if (!text.trim()) return;
    const msg: InCallChatMessage = {
      id: 'msg-' + Date.now(), sender: 'self', text: text.trim(), timestamp: Date.now(),
    };
    this.chatMessages.push(msg);
    this.chatListeners.forEach(cb => cb(msg));

    if (this.isSimulated) {
      setTimeout(() => {
        if (this.currentState === 'connected') this._addPeerChat('Mesh ACK: ' + text.trim().slice(0, 40));
      }, 1200);
    } else if (this.dataChannel?.readyState === 'open') {
      // Real calls: actually deliver the message to the peer.
      try { this.dataChannel.send(text.trim()); } catch { /* chat is best-effort */ }
    }
  }

  private _addPeerChat(text: string): void {
    const msg: InCallChatMessage = {
      id: 'msg-' + Date.now(), sender: 'peer', text, timestamp: Date.now(),
    };
    this.chatMessages.push(msg);
    this.chatListeners.forEach(cb => cb(msg));
  }

  // ── stats ──────────────────────────────────────────────────────────────

  private _startStatsInterval(): void {
    if (this.statsInterval) clearInterval(this.statsInterval);
    this.statsInterval = setInterval(() => this._tick(), 1000);
  }

  private async _tick(): Promise<void> {
    if (this.pc && !this.isSimulated) {
      try {
        const stats = await this.pc.getStats();
        let rtt = 0, packetsLost = 0, frameRate = 0;
        stats.forEach((r: RTCStats) => {
          const report = r as any;
          if (report.type === 'remote-inbound-rtp' && report.roundTripTime)
            rtt = Math.round(report.roundTripTime * 1000);
          if (report.type === 'remote-inbound-rtp' && report.packetsLost)
            packetsLost = report.packetsLost;
          if (report.type === 'inbound-rtp' && report.kind === 'video' && report.framesPerSecond)
            frameRate = Math.round(report.framesPerSecond);
        });
        this.statsListeners.forEach(cb => cb({
          resolution: this.hasVideo ? '1280×720' : 'Audio Only',
          frameRate,
          videoBitrate: this.hasVideo ? 'live' : '0 kbps',
          audioBitrate: 'Opus',
          packetsLost,
          rtt,
          codec: this.hasVideo ? 'VP8 / Opus' : 'Opus',
        }));
        return;
      } catch {}
    }
    // Simulated stats fallback
    this.statsListeners.forEach(cb => cb({
      resolution: this.hasVideo ? '1280×720 (sim)' : 'Audio Only (sim)',
      frameRate: this.hasVideo ? 30 : 0,
      videoBitrate: this.hasVideo ? '1.4 Mbps' : '0 kbps',
      audioBitrate: '64 kbps (Opus)',
      packetsLost: Math.random() > 0.9 ? 1 : 0,
      rtt: Math.floor(18 + Math.random() * 12),
      codec: this.hasVideo ? 'VP8 / Opus' : 'Opus',
    }));
  }

  // ── simulation (kept for testing / UI demos) ───────────────────────────

  /** Simulate an incoming call without Nostr — useful for UI testing. */
  simulateIncomingCall(customContact?: Contact): void {
    if (this.currentState !== 'idle') return;

    const contact = customContact ?? storage.getContacts()[0] ?? {
      name: 'Freifunk Node #18',
      publicKey: 'a1f893d9b048123ef6177bc954e7d14872c05e19741b689a7702ec9432bfd12e',
      addresses: ['192.168.1.1:10008'],
      state: 'online' as const,
    };

    this.currentContact = contact;
    this.isIncoming = true;
    this.hasVideo = true;
    this.isMuted = false;
    this.isCameraOff = false;
    this.chatMessages = [];
    this.isSimulated = true;
    this.activeCallId = randomHex(16);
    this.pendingCallerPk = null;
    this.pendingOfferSdp = null;
    this.currentState = 'ringing';
    this.notifyState();
    audioSynth.startIncomingRinging(storage.getSettings().ringtoneVolume);
  }

  private _acceptOrConnectSimulated(): void {
    audioSynth.playConnectChime();
    this.currentState = 'connected';
    this.callStartTime = Date.now();
    this.notifyState();

    this.remoteStream = this._syntheticStream(this.hasVideo, this.currentContact?.name ?? 'Peer');
    this.notifyMedia();
    this._startStatsInterval();

    setTimeout(() => {
      if (this.currentState === 'connected') {
        this._addPeerChat(
          `Simulated P2P — real calls use Nostr signaling + WebRTC.\nAddress: ${this.currentContact?.addresses[0] ?? 'N/A'}`
        );
      }
    }, 1200);
  }
}

export const callManager = new CallManager();
