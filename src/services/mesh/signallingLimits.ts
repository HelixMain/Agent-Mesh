/**
 * Inbound signalling rate limiting and abuse detection (MASTER S13).
 * Enforced on both receive paths BEFORE admission, credential checks,
 * ringing, session or media creation. One bucket per identity: the
 * verified sender public key when there is one, otherwise a
 * per-connection key. Buckets are timestamp lists pruned on every use
 * and the tracked-key count is capped, so a flood cannot grow memory
 * without limit. Per-instance only: no cross-tab coordination and no
 * network-level DDoS defence.
 */
export interface SignallingLimits {
  maxOffersPerWindow: number;
  maxSignalsPerWindow: number;
  maxMalformedPerWindow: number;
  windowMs: number;
  maxTrackedKeys: number;
}
export const DEFAULT_SIGNALLING_LIMITS: SignallingLimits = {
  maxOffersPerWindow: 6,
  maxSignalsPerWindow: 120,
  maxMalformedPerWindow: 10,
  windowMs: 60000,
  maxTrackedKeys: 512,
};
function positiveInt(value: unknown, fallback: number, cap: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n > 0) return Math.min(n, cap);
  return fallback;
}
export function resolveSignallingLimits(input?: Partial<SignallingLimits> | null): SignallingLimits {
  const src = input ?? {};
  return {
    maxOffersPerWindow: positiveInt(src.maxOffersPerWindow, DEFAULT_SIGNALLING_LIMITS.maxOffersPerWindow, 100000),
    maxSignalsPerWindow: positiveInt(src.maxSignalsPerWindow, DEFAULT_SIGNALLING_LIMITS.maxSignalsPerWindow, 1000000),
    maxMalformedPerWindow: positiveInt(src.maxMalformedPerWindow, DEFAULT_SIGNALLING_LIMITS.maxMalformedPerWindow, 100000),
    windowMs: positiveInt(src.windowMs, DEFAULT_SIGNALLING_LIMITS.windowMs, 24 * 60 * 60 * 1000),
    maxTrackedKeys: positiveInt(src.maxTrackedKeys, DEFAULT_SIGNALLING_LIMITS.maxTrackedKeys, 100000),
  };
}
export type RateLimitCode = 'rate_limited' | 'abuse_detected';
export interface RateLimitDecision {
  ok: boolean;
  code?: RateLimitCode;
  reason: string;
  key: string;
}
interface Bucket {
  offers: number[];
  signals: number[];
  malformed: number[];
  abuseUntil: number;
  lastSeen: number;
}
export function rateLimitKey(senderPk: string | null | undefined): string {
  const pk = (senderPk ?? '').trim().toLowerCase();
  return pk.length > 0 ? pk : 'connection:unknown';
}
export class SignallingRateLimiter {
  private limits: SignallingLimits;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, Bucket>();
  constructor(limits?: Partial<SignallingLimits> | null, nowFn: () => number = Date.now) {
    this.limits = resolveSignallingLimits(limits);
    this.nowFn = nowFn;
  }
  configure(limits?: Partial<SignallingLimits> | null): void {
    this.limits = resolveSignallingLimits(limits);
    this.pruneAll(this.nowFn());
    this.enforceBound();
  }
  getLimits(): SignallingLimits { return { ...this.limits }; }
  trackedKeyCount(): number {
    this.pruneAll(this.nowFn());
    return this.buckets.size;
  }
  reset(): void { this.buckets.clear(); }
  admitSignal(senderPk: string | null | undefined, kind: 'offer' | 'other'): RateLimitDecision {
    const key = rateLimitKey(senderPk);
    const now = this.nowFn();
    const bucket = this.bucketFor(key, now);
    if (bucket.abuseUntil > now) {
      return { ok: false, code: 'abuse_detected', key, reason: 'abuse_detected: sender is refused until ' + new Date(bucket.abuseUntil).toISOString() };
    }
    this.pruneBucket(bucket, now);
    if (kind === 'offer' && bucket.offers.length >= this.limits.maxOffersPerWindow) {
      return { ok: false, code: 'rate_limited', key, reason: 'rate_limited: offer limit ' + this.limits.maxOffersPerWindow + ' per ' + this.limits.windowMs + 'ms exceeded' };
    }
    if (bucket.signals.length >= this.limits.maxSignalsPerWindow) {
      return { ok: false, code: 'rate_limited', key, reason: 'rate_limited: signal limit ' + this.limits.maxSignalsPerWindow + ' per ' + this.limits.windowMs + 'ms exceeded' };
    }
    bucket.signals.push(now);
    if (kind === 'offer') bucket.offers.push(now);
    bucket.lastSeen = now;
    this.enforceBound();
    return { ok: true, key, reason: 'allowed' };
  }
  recordMalformed(senderPk: string | null | undefined): RateLimitDecision {
    const key = rateLimitKey(senderPk);
    const now = this.nowFn();
    const bucket = this.bucketFor(key, now);
    if (bucket.abuseUntil > now) {
      return { ok: false, code: 'abuse_detected', key, reason: 'abuse_detected: sender is refused until ' + new Date(bucket.abuseUntil).toISOString() };
    }
    this.pruneBucket(bucket, now);
    bucket.malformed.push(now);
    bucket.lastSeen = now;
    if (bucket.malformed.length > this.limits.maxMalformedPerWindow) {
      bucket.abuseUntil = now + this.limits.windowMs;
      bucket.malformed = [];
      this.enforceBound();
      return { ok: false, code: 'abuse_detected', key, reason: 'abuse_detected: malformed signal limit exceeded; sender refused for ' + this.limits.windowMs + 'ms' };
    }
    this.enforceBound();
    return { ok: true, key, reason: 'malformed signal counted' };
  }
  private bucketFor(key: string, now: number): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { offers: [], signals: [], malformed: [], abuseUntil: 0, lastSeen: now };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
  private pruneBucket(bucket: Bucket, now: number): void {
    const cutoff = now - this.limits.windowMs;
    bucket.offers = bucket.offers.filter((t) => t > cutoff);
    bucket.signals = bucket.signals.filter((t) => t > cutoff);
    bucket.malformed = bucket.malformed.filter((t) => t > cutoff);
    if (bucket.abuseUntil > 0 && now >= bucket.abuseUntil) bucket.abuseUntil = 0;
  }
  private pruneAll(now: number): void {
    for (const [key, bucket] of [...this.buckets.entries()]) {
      this.pruneBucket(bucket, now);
      if (bucket.offers.length === 0 && bucket.signals.length === 0 && bucket.malformed.length === 0 && bucket.abuseUntil === 0) {
        this.buckets.delete(key);
      }
    }
  }
  private enforceBound(): void {
    while (this.buckets.size > this.limits.maxTrackedKeys) {
      let oldestKey: string | null = null;
      let oldestSeen = Number.POSITIVE_INFINITY;
      for (const [key, bucket] of this.buckets.entries()) {
        if (bucket.lastSeen < oldestSeen) { oldestSeen = bucket.lastSeen; oldestKey = key; }
      }
      if (oldestKey === null) break;
      this.buckets.delete(oldestKey);
    }
  }
}
