// Layer 2 interop smoke (on-demand, not shipped app code).
//
// Drives the shipped Agent-Mesh UI (built dist/) in headless Chrome
// against an external mesh-voice-style Layer-2 endpoint supplied by
// env/config, so the cross-repo pairing can be re-run without code
// edits:
//
//   npm run build
//   MESH_AGENT_PUBKEY=<64-hex Layer-2 pubkey> npm run smoke:layer2
//
// Env: MESH_AGENT_PUBKEY (required), MESH_RELAY_URLS (comma list,
// default shipped primal+nos.lol), MESH_AGENT_NAME (direct mode),
// MESH_SMOKE_DIRECT=1 (seed contact directly, skip discovery),
// MESH_SMOKE_DISCOVERY_TIMEOUT_MS, CHROME_BIN.
// No endpoint configured -> honest SKIP, exit 0. Fake Chrome
// camera/mic only; this never proves a physical device.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { generateSecretKey, getPublicKey } from 'nostr-tools';

export const DEFAULT_SMOKE_RELAYS = ['wss://relay.primal.net', 'wss://nos.lol'];

export function parseSmokeConfig(env = process.env) {
  const relays = (env.MESH_RELAY_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    agentPubkey: (env.MESH_AGENT_PUBKEY || '').trim().toLowerCase(),
    agentName: env.MESH_AGENT_NAME || 'external-agent',
    relays: relays.length ? relays : [...DEFAULT_SMOKE_RELAYS],
    direct: env.MESH_SMOKE_DIRECT === '1',
    chromeBin: env.CHROME_BIN || '',
    discoveryTimeoutMs: parseInt(env.MESH_SMOKE_DISCOVERY_TIMEOUT_MS || '180000', 10) || 180000,
  };
}

export function smokeSkipReason(cfg) {
  if (!cfg.agentPubkey) return 'MESH_AGENT_PUBKEY is not set';
  if (!/^[0-9a-f]{64}$/.test(cfg.agentPubkey)) return 'MESH_AGENT_PUBKEY must be 64 hex chars';
  if (!cfg.relays.length) return 'no relays configured (set MESH_RELAY_URLS)';
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

function findChrome(cfg) {
  const candidates = [cfg.chromeBin, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  const pathDirs = (process.env.PATH || '').split(':');
  for (const name of ['google-chrome', 'chromium']) {
    for (const d of pathDirs) { const p = join(d, name); if (existsSync(p)) return p; }
  }
  return '';
}

async function serveDist(distDir) {
  const server = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
      const file = join(distDir, rel);
      if (!file.startsWith(distDir)) { res.writeHead(403); return res.end(); }
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(data);
    } catch { res.writeHead(404); res.end('not found'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

async function waitFor(page, fn, arg, label, timeout = 40000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = arg === undefined ? await page.evaluate(fn) : await page.evaluate(fn, arg);
      if (v) return v;
    } catch { /* loading */ }
    await sleep(500);
  }
  throw new Error('timeout waiting: ' + label);
}
export async function runSmoke(cfg) {
  const results = { mode: cfg.direct ? 'direct' : 'discovery', relays: cfg.relays, agentPubkey: cfg.agentPubkey };
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const distDir = join(root, 'dist');
  if (!existsSync(join(distDir, 'index.html'))) throw new Error('dist/index.html missing — run `npm run build` first');
  const chrome = findChrome(cfg);
  if (!chrome) throw new Error('no Chrome/Chromium found (set CHROME_BIN)');
  const { server, url } = await serveDist(distDir);
  let browser;
  let page;
  try {
    browser = await puppeteer.launch({
      executablePath: chrome, headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    });
    const create = browser.createBrowserContext || browser.createIncognitoContext;
    const context = await create.call(browser);
    page = await context.newPage();
    const mySk = generateSecretKey();
    const mePk = getPublicKey(mySk);
    const seedContacts = cfg.direct ? [{
      name: cfg.agentName, publicKey: cfg.agentPubkey, addresses: [],
      relays: cfg.relays, state: 'offline', addedAt: Date.now(),
    }] : [];
    const settings = {
      userName: 'SmokeHuman-' + Date.now().toString(36), publicKey: mePk, privateKey: hex(mySk),
      nostrRelays: cfg.relays, turnCredsUrl: '', listenPort: 10008,
      addresses: [], activeAddresses: [], enableVideoDefault: true,
      theme: 'dark', ringtoneVolume: 0.8, vibrate: true, discoverable: true,
    };
    await page.evaluateOnNewDocument((s, contacts) => {
      localStorage.setItem('meshenger_settings_v1', JSON.stringify(s));
      localStorage.setItem('meshenger_contacts_v1', JSON.stringify(contacts));
      window.__warns = []; window.__errors = []; window.__webrtc = {};
      addEventListener('error', (e) => window.__errors.push(String(e.message || e.error).slice(0, 400)));
      addEventListener('unhandledrejection', (e) => window.__errors.push('unhandled: ' + String(e.reason && e.reason.message ? e.reason.message : e.reason).slice(0, 400)));
      const origWarn = console.warn.bind(console);
      console.warn = (...args) => {
        window.__warns.push(args.map((a) => (a instanceof Error ? a.name + ': ' + a.message : String(a))).join(' ').slice(0, 400));
        origWarn(...args);
      };
      const origGetStats = RTCPeerConnection.prototype.getStats;
      RTCPeerConnection.prototype.getStats = async function (...a) {
        const rep = await origGetStats.apply(this, a);
        try {
          rep.forEach((r) => {
            if (r.type === 'outbound-rtp' && r.kind === 'video') window.__webrtc.videoFramesSent = r.framesSent;
            if (r.type === 'outbound-rtp' && r.kind === 'audio') window.__webrtc.audioFramesSent = r.framesSent;
          });
        } catch {}
        return rep;
      };
    }, settings, seedContacts);
    page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#btn-connect', { timeout: 20000 });
    await page.click('#btn-connect');
    const relayUp = () => [...document.querySelectorAll('*')].some((e) => e.title === 'Relay connected');
    await waitFor(page, relayUp, undefined, 'relay connected', 25000);
    results.headerBefore = await page.evaluate(() => (document.querySelector('#header-node-status') || {}).textContent || '');
    results.myPk = mePk;
    const chatHas = (t) => {
      const c = document.querySelector('#chat-messages-container');
      return Boolean(c && c.textContent.includes(t));
    };
    if (!cfg.direct) {
      const needle = cfg.agentPubkey.slice(0, 8);
      await waitFor(page, (n) => {
        const rows = document.querySelector('.nearby-rows');
        return Boolean(rows && rows.textContent.includes(n));
      }, needle, 'agent in nearby peers', cfg.discoveryTimeoutMs);
      results.discovered = true;
      await page.evaluate((n) => {
        const rows = [...document.querySelectorAll('.nearby-rows > div')];
        const row = rows.find((r) => r.textContent.includes(n));
        if (!row) throw new Error('nearby row not found');
        row.querySelector('button').click();
      }, needle);
      await sleep(1200);
    } else {
      results.discovered = 'direct (discovery skipped by config)';
    }
    results.addedContact = await page.evaluate(() => {
      const cs = JSON.parse(localStorage.getItem('meshenger_contacts_v1') || '[]');
      return cs.length === 1 ? cs[0] : null;
    });
    results.addedPkMatches = Boolean(results.addedContact && results.addedContact.publicKey === cfg.agentPubkey);
    if (!results.addedPkMatches) throw new Error('stored contact pubkey does not match configured agent pubkey: ' + JSON.stringify(results.addedContact));
    const callBtn = cfg.direct ? '.btn-audio-call' : '.btn-audio-call';
    await page.click(callBtn);
    const connected = () => {
      const v = document.querySelector('#remote-video');
      const s = v && v.srcObject;
      const st = (document.querySelector('#call-status-text') || {}).textContent || '';
      return Boolean(s && s.getAudioTracks().length > 0) && !st.includes('Connecting') ? st : false;
    };
    results.callStatus = await waitFor(page, connected, undefined, 'audio connected', 60000);
    results.callContactName = await page.evaluate(() => (document.querySelector('#call-contact-name') || {}).textContent || '');
    const token = 'l2smoke' + Date.now();
    await page.click('#btn-toggle-chat');
    await sleep(300);
    await page.type('#call-chat-input', token + '-pre');
    await page.keyboard.press('Enter');
    await sleep(1200);
    results.preChatSentInUi = await page.evaluate(chatHas, token + '-pre');
    results.durationPre = await page.evaluate(() => (document.querySelector('#call-duration-timer') || {}).textContent || '');
    await page.click('#btn-toggle-cam');
    results.localVideoTracks = await waitFor(page, () => {
      const v = document.querySelector('#local-video');
      const s = v && v.srcObject;
      const st = (document.querySelector('#call-status-text') || {}).textContent || '';
      return Boolean(s && s.getVideoTracks().length > 0 && v.videoWidth > 0) && !st.includes('Connecting') ? s.getVideoTracks().length : false;
    }, undefined, 'local video track after camera toggle', 30000);
    await sleep(3500);
    results.webrtcAfterUpgrade = await page.evaluate(() => window.__webrtc || {});
    await sleep(2000);
    results.webrtcLater = await page.evaluate(() => window.__webrtc || {});
    results.warns = await page.evaluate(() => window.__warns || []);
    results.durationPost = await page.evaluate(() => (document.querySelector('#call-duration-timer') || {}).textContent || '');
    await page.type('#call-chat-input', token + '-post');
    await page.keyboard.press('Enter');
    await sleep(1200);
    results.postChatSentInUi = await page.evaluate(chatHas, token + '-post');
    results.contextKept = await page.evaluate(chatHas, token + '-pre');
    results.headerAfter = await page.evaluate(() => (document.querySelector('#header-node-status') || {}).textContent || '');
    await page.evaluate(() => { const b = document.querySelector('#btn-close-chat'); if (b) b.click(); });
    await sleep(300);
    await page.evaluate(() => { document.querySelector('#btn-hangup').click(); });
    try {
      await waitFor(page, () => {
        const st = (document.querySelector('#call-status-text') || {}).textContent || '';
        if (st.includes('Call Ended')) return true;
        const v = document.querySelector('#remote-video');
        if (!v || !v.srcObject) return true;
        const tracks = v.srcObject.getTracks();
        return tracks.length > 0 && tracks.every((t) => t.readyState === 'ended');
      }, undefined, 'hangup clean', 20000);
      results.hangupClean = true;
    } catch { results.hangupClean = false; }
    results.errors = await page.evaluate(() => window.__errors || []);
    const framesUp = (results.webrtcLater.videoFramesSent || 0) - (results.webrtcAfterUpgrade.videoFramesSent || 0);
    results.videoFramesSentDelta = framesUp;
    const pass = results.addedPkMatches && Boolean(results.callStatus) && results.preChatSentInUi &&
      results.localVideoTracks > 0 && (results.webrtcLater.videoFramesSent || 0) > 0 && framesUp > 0 &&
      results.durationPost && results.durationPost !== results.durationPre &&
      results.postChatSentInUi && results.contextKept && results.hangupClean &&
      results.headerAfter === results.headerBefore && results.errors.length === 0;
    results.verdict = pass ? 'PASS' : 'FAIL';
    results.note = 'Chat is sent over the in-call data channel; remote receipt is endpoint-side. Fake Chrome camera/mic only.';
    return results;
  } catch (e) {
    try { results.warns = await page.evaluate(() => window.__warns || []); } catch {}
    try { results.errors = await page.evaluate(() => window.__errors || []); } catch {}
    try { results.statusText = await page.evaluate(() => (document.querySelector('#call-status-text') || {}).textContent || ''); } catch {}
    e.results = results;
    throw e;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const cfg = parseSmokeConfig(process.env);
  const skip = smokeSkipReason(cfg);
  if (skip) {
    console.log(`SKIP layer2-interop-smoke: ${skip}.`);
    console.log('Set MESH_AGENT_PUBKEY=<64-hex Layer-2 pubkey> (optional MESH_RELAY_URLS, MESH_SMOKE_DIRECT=1, CHROME_BIN), run `npm run build`, then `npm run smoke:layer2`.');
    process.exit(0);
  }
  try {
    const results = await runSmoke(cfg);
    console.log('SUMMARY_JSON ' + JSON.stringify(results));
    console.log('VERDICT ' + results.verdict);
    process.exit(results.verdict === 'PASS' ? 0 : 1);
  } catch (e) {
    if (e && e.results) console.log('SUMMARY_JSON ' + JSON.stringify(e.results));
    console.log('VERDICT FAIL error: ' + String(e && e.stack ? e.stack : e).slice(0, 1000));
    process.exit(1);
  }
}
