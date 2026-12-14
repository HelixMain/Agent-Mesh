import { describe, expect, it } from 'vitest';
import {
  parseSmokeConfig, smokeSkipReason, DEFAULT_SMOKE_RELAYS,
} from '../scripts/layer2-interop-smoke.mjs';

// The Layer-2 interop smoke must skip honestly (not fake a pass)
// when no external endpoint is configured, and its defaults must
// mirror the shipped relays without changing them.
describe('layer2 interop smoke config', () => {
  it('skips when MESH_AGENT_PUBKEY is not set', () => {
    const cfg = parseSmokeConfig({});
    expect(smokeSkipReason(cfg)).toContain('not set');
  });

  it('skips when the pubkey is not 64 hex chars', () => {
    const cfg = parseSmokeConfig({ MESH_AGENT_PUBKEY: 'xyz' });
    expect(smokeSkipReason(cfg)).toContain('64 hex');
  });

  it('defaults relays to the shipped primal + nos.lol pair', () => {
    expect(DEFAULT_SMOKE_RELAYS).toEqual(['wss://relay.primal.net', 'wss://nos.lol']);
    const cfg = parseSmokeConfig({ MESH_AGENT_PUBKEY: 'a'.repeat(64) });
    expect(cfg.relays).toEqual(DEFAULT_SMOKE_RELAYS);
    expect(smokeSkipReason(cfg)).toBeNull();
  });

  it('parses custom relays, direct mode, name and timeouts from env', () => {
    const cfg = parseSmokeConfig({
      MESH_AGENT_PUBKEY: 'A'.repeat(64),
      MESH_AGENT_NAME: 'mesh-voice',
      MESH_RELAY_URLS: 'wss://relay.primal.net, wss://nos.lol',
      MESH_SMOKE_DIRECT: '1',
      MESH_SMOKE_DISCOVERY_TIMEOUT_MS: '45000',
    });
    expect(cfg.agentPubkey).toBe('a'.repeat(64));
    expect(cfg.agentName).toBe('mesh-voice');
    expect(cfg.relays).toEqual(['wss://relay.primal.net', 'wss://nos.lol']);
    expect(cfg.direct).toBe(true);
    expect(cfg.discoveryTimeoutMs).toBe(45000);
  });
});
