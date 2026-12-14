/**
 * Provider-selection contract (consumer side, read-only).
 *
 * Agent-Mesh does not implement a provider registry. OMO and
 * card-protocol own the shape of that registry; this module only
 * declares what this repo needs to receive from it and validates a
 * supplied config, failing closed on anything it cannot trust.
 *
 * A provider is the answer to: which door do we open, which relays
 * carry its signalling, which TURN server relays media when a direct
 * path fails, and what can that door actually do.
 */

import {
  MESHENGER_CAPABILITIES,
  NATIVE_CAPABILITIES,
  type MeshCapabilities,
  type MeshProtocol,
} from './types';

export interface ProviderTurnConfig {
  /** TURN URLs, e.g. turn:turn.example.org:3478?transport=udp */
  urls: string[];
  /** Optional HTTPS endpoint that mints short-lived credentials. */
  credentialUrl?: string;
}

export interface MeshProviderConfig {
  /** Registry id, e.g. "agent-mesh-native-default". */
  providerId: string;
  displayName?: string;
  door: MeshProtocol;
  /** Relays that carry this door's signalling. */
  relayUrls: string[];
  /** TURN config, or null when the provider has no relayed media path. */
  turn: ProviderTurnConfig | null;
  capabilities: MeshCapabilities;
  /** Optional direct endpoint (host:port) for a LAN-only provider. */
  endpoint?: string;
  /** Registry schema version this config was written against. */
  version: 1;
}

export interface ProviderValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** Present only when ok: fail closed, never hand back a partial provider. */
  provider?: MeshProviderConfig;
}

const DOORS: MeshProtocol[] = ['agent-mesh-native', 'meshenger-compat'];
const CAPABILITY_KEYS: Array<keyof MeshCapabilities> = [
  'audio', 'videoSend', 'videoReceive', 'chat', 'trickleIce', 'storeAndForward',
];

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
    || h.startsWith('10.') || h.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

function parseUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return new URL(raw.trim()); } catch { return null; }
}

function checkRelay(raw: unknown, errors: string[], warnings: string[]): string | null {
  const url = parseUrl(raw);
  if (!url) { errors.push(`relay is not a URL: ${String(raw)}`); return null; }
  const href = url.pathname === '/' && !url.search && !url.hash ? url.origin : url.toString();
  if (url.protocol === 'wss:') return href;
  if (url.protocol === 'ws:') {
    if (isLoopbackHost(url.hostname)) {
      warnings.push(`plain ws relay on a local network: ${href}`);
      return href;
    }
    errors.push(`relay must use wss outside a local network: ${url.toString()}`);
    return null;
  }
  errors.push(`relay must be ws:// or wss://: ${url.toString()}`);
  return null;
}

function checkTurn(raw: unknown, errors: string[], warnings: string[]): ProviderTurnConfig | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') { errors.push('turn must be an object or null'); return null; }
  const t = raw as Record<string, unknown>;
  if (!Array.isArray(t.urls) || t.urls.length === 0) {
    errors.push('turn.urls must be a non-empty array');
    return null;
  }
  const urls: string[] = [];
  for (const u of t.urls) {
    const parsed = parseUrl(String(u).replace(/^turn(s)?:/, 'https:'));
    if (!parsed || !/^turns?:/.test(String(u))) {
      errors.push(`turn url is not turn:/turns:: ${String(u)}`);
      continue;
    }
    urls.push(String(u));
  }
  let credentialUrl: string | undefined;
  if (t.credentialUrl !== undefined) {
    const cred = parseUrl(t.credentialUrl);
    if (!cred || (cred.protocol !== 'https:' && !(cred.protocol === 'http:' && isLoopbackHost(cred.hostname)))) {
      errors.push('turn.credentialUrl must be https:// (http:// only on loopback)');
    } else {
      credentialUrl = cred.toString();
      if (cred.protocol === 'http:') warnings.push('turn credential URL is loopback HTTP');
    }
  }
  if (errors.length) return null;
  return { urls, ...(credentialUrl ? { credentialUrl } : {}) };
}

function checkCapabilities(raw: unknown, door: MeshProtocol, errors: string[], warnings: string[]): MeshCapabilities | null {
  if (!raw || typeof raw !== 'object') { errors.push('capabilities must be an object'); return null; }
  const c = raw as Record<string, unknown>;
  for (const key of CAPABILITY_KEYS) {
    if (typeof c[key] !== 'boolean') {
      errors.push(`capability ${key} must be a boolean`);
      return null;
    }
  }
  const caps = Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, c[k]])) as unknown as MeshCapabilities;

  // The door fixes a hard wire fact: the Meshenger door has no ICE
  // trickle channel. A config that claims it is wrong, not optimistic.
  if (door === 'meshenger-compat' && caps.trickleIce) {
    errors.push('meshenger-compat cannot declare trickleIce');
    return null;
  }
  const doorCaps = door === 'meshenger-compat' ? MESHENGER_CAPABILITIES : NATIVE_CAPABILITIES;
  for (const key of CAPABILITY_KEYS) {
    if (caps[key] && !doorCaps[key] && !(door === 'meshenger-compat' && (key === 'chat' || key === 'videoSend'))) {
      warnings.push(`capability ${key} exceeds the ${door} defaults`);
    }
  }
  if (!caps.audio) warnings.push('provider declares no live audio: text-only door');
  return caps;
}

/**
 * Validate a provider config supplied by a registry consumer.
 * `knownProviderIds` is the caller's allowlist; an id outside it is an
 * error even if the rest of the config is well formed.
 */
export function validateProviderConfig(
  input: unknown,
  knownProviderIds: readonly string[],
): ProviderValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['provider config must be an object'], warnings };
  }
  const raw = input as Record<string, unknown>;

  if (raw.version !== 1) errors.push('unsupported provider config version');

  const providerId = typeof raw.providerId === 'string' ? raw.providerId.trim().toLowerCase() : '';
  if (!providerId) {
    errors.push('providerId is required');
  } else if (!knownProviderIds.map((id) => id.trim().toLowerCase()).includes(providerId)) {
    // Fail closed: never guess a provider, never fall back to a default.
    errors.push(`unknown providerId: ${providerId}`);
  }

  const door = raw.door as MeshProtocol;
  if (!DOORS.includes(door)) errors.push(`unknown door: ${String(raw.door)}`);

  const relayUrls: string[] = [];
  if (!Array.isArray(raw.relayUrls) || raw.relayUrls.length === 0) {
    errors.push('relayUrls must be a non-empty array');
  } else {
    for (const relay of raw.relayUrls) {
      const parsed = checkRelay(relay, errors, warnings);
      if (!parsed) continue;
      if (relayUrls.includes(parsed)) {
        warnings.push(`duplicate relay ignored: ${parsed}`);
      } else {
        relayUrls.push(parsed);
      }
    }
  }

  const turn = checkTurn(raw.turn, errors, warnings);
  const capabilities = DOORS.includes(door)
    ? checkCapabilities(raw.capabilities, door, errors, warnings)
    : null;

  let endpoint: string | undefined;
  if (raw.endpoint !== undefined) {
    if (typeof raw.endpoint !== 'string' || !/^[a-zA-Z0-9.\-\[\]:]{3,253}$/.test(raw.endpoint)) {
      errors.push('endpoint must be host:port');
    } else {
      endpoint = raw.endpoint;
    }
  }

  if (errors.length) return { ok: false, errors, warnings };

  return {
    ok: true,
    errors: [],
    warnings,
    provider: {
      providerId,
      ...(typeof raw.displayName === 'string' && raw.displayName.trim()
        ? { displayName: raw.displayName.trim().slice(0, 64) }
        : {}),
      door,
      relayUrls,
      turn,
      capabilities: capabilities!,
      ...(endpoint ? { endpoint } : {}),
      version: 1,
    },
  };
}
