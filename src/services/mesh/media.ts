/**
 * WebRTC implementation of MeshMediaPort.
 *
 * Thin on purpose: the mesh adapter owns discovery, auth and
 * signalling; this owns one peer connection. CallManager keeps its
 * own connection today, so wiring the adapter later changes no
 * shipped behaviour.
 */

import type { MeshMediaPort } from './types';

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export class WebRtcMeshPort implements MeshMediaPort {
  private pc: RTCPeerConnection;
  private readonly trackHandlers: Array<(track: MediaStreamTrack) => void> = [];
  private readonly candidateHandlers: Array<(c: RTCIceCandidateInit) => void> = [];
  private readonly localStream: MediaStream;
  private closed = false;

  constructor(iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS) {
    this.localStream = new MediaStream();
    this.pc = new RTCPeerConnection({ iceServers });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) this.candidateHandlers.forEach((h) => h(e.candidate!.toJSON()));
    };
    this.pc.ontrack = (e) => {
      const track = e.track ?? e.streams[0]?.getTracks()[0];
      if (track) this.trackHandlers.forEach((h) => h(track));
    };
  }

  onLocalCandidate(cb: (c: RTCIceCandidateInit) => void): () => void {
    this.candidateHandlers.push(cb);
    return () => {
      const i = this.candidateHandlers.indexOf(cb);
      if (i >= 0) this.candidateHandlers.splice(i, 1);
    };
  }

  onRemoteTrack(cb: (track: MediaStreamTrack) => void): () => void {
    this.trackHandlers.push(cb);
    return () => {
      const i = this.trackHandlers.indexOf(cb);
      if (i >= 0) this.trackHandlers.splice(i, 1);
    };
  }

  attachLocalAudio(track: MediaStreamTrack): void {
    this.localStream.addTrack(track);
    this.pc.addTrack(track, this.localStream);
  }

  attachLocalVideo(track: MediaStreamTrack): void {
    this.localStream.addTrack(track);
    this.pc.addTrack(track, this.localStream);
  }

  async createOffer(): Promise<string> {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    return offer.sdp ?? '';
  }

  async acceptOfferAndAnswer(sdp: string): Promise<string> {
    await this.pc.setRemoteDescription({ type: 'offer', sdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    return answer.sdp ?? '';
  }

  async acceptAnswer(sdp: string): Promise<void> {
    if (this.pc.signalingState !== 'have-local-offer') return; // one answer only
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
  }

  async addRemoteCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    try { await this.pc.addIceCandidate(candidate); } catch { /* stale candidate */ }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.localStream.getTracks().forEach((t) => t.stop());
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.close();
  }
}
