import { describe, expect, it } from 'vitest';
import { validateProviderConfig } from '../src/services/mesh/providerContract';
import { MESHENGER_CAPABILITIES, NATIVE_CAPABILITIES } from '../src/services/mesh/types';

// §5 consumer side: what Agent-Mesh needs from a provider registry.
// Read-only contract, fail closed on an unknown provider id.

const KNOWN = ['agent-mesh-default', 'mesh-voice-lan'];

function valid(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    providerId: 'agent-mesh-default',
    displayName: 'Agent-Mesh default',
    door: 'agent-mesh-native',
    relayUrls: ['wss://relay.primal.net', 'wss://nos.lol'],
    turn: {
      urls: ['turn:turn.example.org:3478?transport=udp'],
      credentialUrl: 'https://turn.example.org/creds',
    },
    capabilities: NATIVE_CAPABILITIES,
    ...overrides,
  };
}

describe('provider config contract', () => {
  it('accepts a complete known provider', () => {
    const result = validateProviderConfig(valid(), KNOWN);
    expect(result.ok).toBe(true);
    expect(result.provider?.providerId).toBe('agent-mesh-default');
    expect(result.provider?.relayUrls).toEqual(['wss://relay.primal.net', 'wss://nos.lol']);
    expect(result.provider?.turn?.urls[0]).toContain('turn:');
    expect(result.errors).toEqual([]);
  });

  it('rejects an unknown provider id and hands back no provider', () => {
    const result = validateProviderConfig(valid({ providerId: 'mystery-provider' }), KNOWN);
    expect(result.ok).toBe(false);
    expect(result.provider).toBeUndefined();
    expect(result.errors.join(' ')).toMatch(/unknown providerId/);
  });

  it('rejects an unknown door and a bad version', () => {
    expect(validateProviderConfig(valid({ door: 'carrier-pigeon' }), KNOWN).ok).toBe(false);
    expect(validateProviderConfig(valid({ version: 2 }), KNOWN).ok).toBe(false);
  });

  it('rejects plain ws relays outside a local network', () => {
    const result = validateProviderConfig(valid({ relayUrls: ['ws://relay.example.org'] }), KNOWN);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/wss/);
  });

  it('allows loopback ws with a warning', () => {
    const result = validateProviderConfig(valid({ relayUrls: ['ws://127.0.0.1:7777'] }), KNOWN);
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/plain ws/);
  });

  it('rejects a turn credential URL that is not https or loopback', () => {
    const result = validateProviderConfig(valid({
      turn: { urls: ['turn:turn.example.org:3478'], credentialUrl: 'http://turn.example.org/creds' },
    }), KNOWN);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/credentialUrl/);
  });

  it('rejects a Meshenger provider that claims ICE trickle', () => {
    const result = validateProviderConfig(valid({
      providerId: 'mesh-voice-lan',
      door: 'meshenger-compat',
      capabilities: { ...MESHENGER_CAPABILITIES, trickleIce: true },
    }), KNOWN);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/trickleIce/);
  });

  it('accepts the Meshenger door with its real capabilities and warns on no audio', () => {
    const ok = validateProviderConfig(valid({
      providerId: 'mesh-voice-lan',
      door: 'meshenger-compat',
      capabilities: { ...MESHENGER_CAPABILITIES, chat: true },
    }), KNOWN);
    expect(ok.ok).toBe(true);

    const textOnly = validateProviderConfig(valid({
      capabilities: { ...NATIVE_CAPABILITIES, audio: false },
    }), KNOWN);
    expect(textOnly.ok).toBe(true);
    expect(textOnly.warnings.join(' ')).toMatch(/no live audio/);
  });

  it('rejects malformed capabilities and endpoint', () => {
    expect(validateProviderConfig(valid({ capabilities: { audio: 'yes' } }), KNOWN).ok).toBe(false);
    expect(validateProviderConfig(valid({ endpoint: 'not a host' }), KNOWN).ok).toBe(false);
  });

  it('treats a provider id case-insensitively but keeps it normalized', () => {
    const result = validateProviderConfig(valid({
      providerId: 'Mesh-Voice-LAN',
      door: 'meshenger-compat',
      capabilities: { ...MESHENGER_CAPABILITIES, chat: true },
    }), KNOWN);
    expect(result.ok).toBe(true);
    expect(result.provider?.providerId).toBe('mesh-voice-lan');
  });
});
