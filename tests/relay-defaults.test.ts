import { describe, expect, it } from 'vitest';
import { DEFAULT_RELAY, FALLBACK_RELAYS } from '../src/services/nostr';
import { LEGACY_DEFAULT_RELAY, resolveStoredRelays } from '../src/services/storage';

const SHIPPED = ['wss://relay.primal.net', 'wss://nos.lol'];

describe('shipped relay defaults', () => {
  it('defaults to primal with nos.lol as fallback', () => {
    expect(DEFAULT_RELAY).toBe('wss://relay.primal.net');
    expect(FALLBACK_RELAYS).toEqual(['wss://nos.lol']);
    expect([DEFAULT_RELAY, ...FALLBACK_RELAYS]).toEqual(SHIPPED);
  });

  it('uses shipped defaults when nothing is stored', () => {
    expect(resolveStoredRelays(undefined)).toEqual(SHIPPED);
    expect(resolveStoredRelays([])).toEqual(SHIPPED);
  });

  it('migrates the previous single omokoda default to shipped defaults', () => {
    expect(LEGACY_DEFAULT_RELAY).toBe('wss://omokoda.duckdns.org:3443');
    expect(resolveStoredRelays([LEGACY_DEFAULT_RELAY])).toEqual(SHIPPED);
  });

  it('leaves custom relay lists untouched', () => {
    const custom = ['wss://custom.example.com'];
    expect(resolveStoredRelays(custom)).toEqual(custom);
    const withLegacyPlusCustom = [LEGACY_DEFAULT_RELAY, 'wss://custom.example.com'];
    expect(resolveStoredRelays(withLegacyPlusCustom)).toEqual(withLegacyPlusCustom);
  });
});
