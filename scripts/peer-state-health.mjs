#!/usr/bin/env node
/**
 * Health check for a signed Agent-Mesh peer-state archive (S14).
 *
 * Usage: node scripts/peer-state-health.mjs [archive.json]
 *
 * Tri-state, skip is never a pass:
 *   exit 0  HEALTH ok    signature, version and basic record shape pass
 *   exit 1  HEALTH fail  archive present but refused (corrupt, wrong
 *                        version, bad signature, missing pin/contact fields)
 *   exit 2  HEALTH skip  no archive file given (nothing was checked)
 *
 * This checks integrity without importing anything. Full record
 * shape validation and restore live in the app
 * (verifyPeerStateArchive in src/services/peerStateArchive.ts);
 * this script re-derives the same canonical digest and signature
 * check so a backup file can be sanity-checked from a terminal.
 */

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';

const FORMAT = 'agent-mesh-peer-state';
const VERSION = 1;

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function digestOf(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest();
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function fail(reason) {
  console.log(`HEALTH fail reason=${JSON.stringify(reason)}`);
  process.exit(1);
}

const file = process.argv[2];
if (!file || file === '--help' || file === '-h') {
  console.log('HEALTH skip reason="no archive file given; usage: node scripts/peer-state-health.mjs <archive.json>"');
  process.exit(2);
}

let raw;
try {
  raw = await readFile(file, 'utf8');
} catch (err) {
  fail(`cannot read archive file: ${err instanceof Error ? err.message : String(err)}`);
}

let data;
try {
  data = JSON.parse(raw);
} catch {
  fail('archive is not valid JSON');
}
if (!data || typeof data !== 'object' || Array.isArray(data)) fail('archive is not a JSON object');
if (data.format !== FORMAT) fail(`unexpected format ${JSON.stringify(data.format)}`);
if (data.version !== VERSION) fail(`unsupported version ${JSON.stringify(data.version)}`);
if (typeof data.signerPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(data.signerPubkey)) {
  fail('signerPubkey missing or invalid');
}
if (typeof data.signature !== 'string' || !/^[0-9a-f]{128}$/i.test(data.signature)) {
  fail('signature missing or malformed');
}
if (!data.payload || !Array.isArray(data.payload.contacts) || !Array.isArray(data.payload.pins)) {
  fail('payload needs contacts and pins arrays');
}

const unsigned = {
  format: data.format,
  version: data.version,
  exportedAt: data.exportedAt,
  signerPubkey: data.signerPubkey.toLowerCase(),
  payload: data.payload,
};
let signatureOk = false;
try {
  signatureOk = schnorr.verify(
    hexToBytes(data.signature),
    digestOf(unsigned),
    hexToBytes(data.signerPubkey.toLowerCase()),
  );
} catch {
  signatureOk = false;
}
if (!signatureOk) fail('signature does not verify');

for (const [i, c] of data.payload.contacts.entries()) {
  if (!c || typeof c.publicKey !== 'string' || typeof c.name !== 'string') {
    fail(`contacts[${i}] missing publicKey/name`);
  }
}
for (const [i, p] of data.payload.pins.entries()) {
  if (!p || typeof p.peerPk !== 'string' || typeof p.fingerprint !== 'string' || typeof p.keyBinding !== 'string') {
    fail(`pins[${i}] missing peerPk/fingerprint/keyBinding`);
  }
}

console.log(
  `HEALTH ok signer=${data.signerPubkey.toLowerCase()} contacts=${data.payload.contacts.length} pins=${data.payload.pins.length}`,
);
