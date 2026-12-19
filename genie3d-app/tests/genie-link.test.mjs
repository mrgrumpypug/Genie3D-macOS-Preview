import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('Genie3D Link keeps the primary API private and exposes only a bounded image ingress', () => {
  const runtime = read('../../genie3d_api/desktop_runtime.py');
  const server = read('../src-tauri/src/genie_link.rs');
  assert.match(runtime, /host="127\.0\.0\.1"/);
  assert.match(server, /method != Method::POST \|\| path != "\/api\/images"/);
  assert.match(server, /MAX_IMAGE_BYTES: usize = 32 \* 1024 \* 1024/);
  assert.match(server, /MAX_PENDING_IMAGES: usize = 20/);
  assert.match(server, /validated_image_type/);
  assert.match(server, /header::AUTHORIZATION/);
  assert.doesNotMatch(server, /\/generate|\/project|\/export|\/memory/);
});

test('pairing secret stays in the URL fragment and every upload uses bearer authentication', () => {
  const server = read('../src-tauri/src/genie_link.rs');
  const client = read('../src-tauri/link-web/app.js');
  assert.match(server, /#token=\{token\}/);
  assert.match(client, /location\.hash\.slice\(1\)/);
  assert.match(client, /Authorization: `Bearer \$\{token\}`/);
  assert.match(client, /MAX_EDGE = 2400/);
});

test('desktop delivery enters the existing staged image path without starting generation', () => {
  const panel = read('../src/components/GenieLinkPanel.tsx');
  const dropZone = read('../src/components/DropZone.tsx');
  assert.match(panel, /genie-link:image-ready/);
  assert.match(panel, /genie_link_claim_image/);
  assert.match(panel, /await onImagesReceived\(\[decodeImage\(claimed\)\]\);\s+setOpen\(false\);/);
  assert.match(dropZone, /onImagesReceived=\{stageImages\}/);
  assert.match(dropZone, /label: 'Send from phone'/);
  assert.match(dropZone, /phonePanelRef\.current\?\.open\(\)/);
  assert.match(panel, /useImperativeHandle\(ref/);
  assert.doesNotMatch(panel, /\/generate|\/reconstruct/);
});

test('phone shell uses external scripts under a restrictive content policy', () => {
  const html = read('../src-tauri/link-web/index.html');
  const server = read('../src-tauri/src/genie_link.rs');
  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<script(?! src=)/);
  assert.match(server, /script-src 'self'/);
  assert.doesNotMatch(server, /script-src 'self' 'unsafe-inline'/);
});

test('mobile web app provides a liquid glass home-screen popup and Journal-style dark icon', () => {
  const html = read('../src-tauri/link-web/index.html');
  const css = read('../src-tauri/link-web/app.css');
  const js = read('../src-tauri/link-web/app.js');
  const icon = read('../src-tauri/link-web/icon.svg');
  const manifest = JSON.parse(read('../src-tauri/link-web/manifest.webmanifest'));

  // Liquid glass popup elements in HTML
  assert.match(html, /id="install-popup"/);
  assert.match(html, /id="popup-action-btn"/);
  assert.match(html, /id="popup-guide"/);
  assert.match(html, /id="topbar-install"/);

  // Liquid glass styling in CSS
  assert.match(css, /\.liquid-glass-popup\s*\{/);
  assert.match(css, /backdrop-filter:\s*blur/);

  // Dynamic iOS & Android handling in JS
  assert.match(js, /isIOS/);
  assert.match(js, /isAndroid/);
  assert.match(js, /beforeinstallprompt/);
  assert.match(js, /popupActionBtn/);

  // Journal-style dark icon with Genie3D lamp artwork
  assert.match(icon, /viewBox="0 0 512 512"/);
  assert.match(icon, /id="journal-bg"/);
  assert.match(icon, /id="squircle-plate"/);
  assert.match(icon, /id="genie3d-lamp-artwork"/);
  assert.match(icon, /id="lamp-outline"/);

  // Web manifest settings
  assert.equal(manifest.theme_color, '#121524');
  assert.equal(manifest.background_color, '#121524');
  assert.equal(manifest.icons[0].src, '/icon.svg');
});


test('remembered phone reconnects after network loss and foreground without losing pairing', async () => {
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, {
      textContent: '', hidden: false, style: {},
      classList: { add() {}, toggle() {} },
      querySelector: child => node(`${key} ${child}`),
      addEventListener() {}, replaceChildren() {},
    });
    return nodes.get(key);
  };
  const events = {};
  const stored = new Map([['genie3d-link-token', 'remembered-secret']]);
  let result = 200;
  let calls = 0;
  const context = vm.createContext({
    localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
    location: { hash: '', pathname: '/' }, history: {}, URLSearchParams,
    document: { hidden: false, querySelector: node, addEventListener: (name, callback) => { events[name] = callback; } },
    window: { addEventListener: (name, callback) => { events[name] = callback; } },
    setInterval() {}, setTimeout() {}, AbortSignal,
    fetch: async (url, options) => {
      calls++;
      assert.equal(url, '/api/status');
      assert.equal(options.headers.Authorization, 'Bearer remembered-secret');
      if (result === 'offline') throw new TypeError('Failed to fetch');
      return { status: result, ok: result === 200 };
    },
  });
  const script = read('../src-tauri/link-web/app.js').split('// PWA Install')[0];
  vm.runInContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('#connection span').textContent, 'Connected');
  result = 'offline';
  await events.online();
  assert.equal(node('#connection span').textContent, 'Reconnecting...');
  assert.equal(stored.get('genie3d-link-token'), 'remembered-secret');
  result = 200;
  events.visibilitychange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('#connection span').textContent, 'Connected');
  result = 401;
  await events.pageshow();
  assert.equal(node('#connection span').textContent, 'Not paired');
  assert.equal(calls, 4);
});

test('GenieLinkPanel unifies on RemotePairing with honest Windows Phone Link home button states', () => {
  const panel = read('../src/components/GenieLinkPanel.tsx');
  assert.doesNotMatch(panel, /Same Wi-Fi Only/);
  assert.doesNotMatch(panel, /Anywhere \(Remote/);
  assert.match(panel, /<RemotePairing target=\{remoteTarget\} visible=\{open && remotePairingConfigured\} \/>/);
  assert.match(panel, /Connect your phone/);
  assert.match(panel, /Scan with your phone camera or enter the code in Companion\./);
  assert.match(panel, /'Connect phone'/);
  assert.match(panel, /'Connecting…'/);
  assert.match(panel, /'Remote online'/);
  assert.match(panel, /'Remote offline'/);
  assert.doesNotMatch(panel, /['"`](?:Unavailable|Failed)['"`]/);
});

test('RemotePairing uses calm status labels, tight layout, and deduplicates paired devices by name', () => {
  const remote = read('../src/features/phone/RemotePairing.tsx');
  assert.match(remote, /pairedDeviceCount/);
  assert.match(remote, /'Remote online'/);
  assert.match(remote, /'Confirm matching code'/);
  assert.match(remote, /'Connecting…'/);
  assert.match(remote, /'Remote offline · Waiting for phone'/);
  assert.match(remote, /'Ready to pair'/);
  assert.match(remote, /Confirm & Pair/);
  assert.match(remote, /for \(const id of ids\)\s*\{\s*await engine\.revoke\(id\);/);
  assert.doesNotMatch(remote, /['"`](?:Unavailable|Failed)['"`]/);
  assert.doesNotMatch(remote, /Code expired/);
  assert.doesNotMatch(remote, /Ready for a new code/);
  assert.match(remote, /seconds <= 1/);

  const match = remote.match(/export function groupPairedDevices\(devices:[^)]*\):[^{]*\{([\s\S]*?)\n\}/);
  assert.ok(match, 'Expected groupPairedDevices helper in RemotePairing.tsx');
  const fnBody = match[1].replace(/new Map<[^>]+>\(\)/, 'new Map()');
  const groupPairedDevices = vm.runInNewContext(`(function groupPairedDevices(devices) {${fnBody}\n})`);
  const grouped = JSON.parse(JSON.stringify(groupPairedDevices({
    'id-1': { name: 'Genie3D Companion', publicKey: 'pk-1' },
    'id-2': { name: '  genie3d companion ', publicKey: 'pk-2' },
    'id-3': { name: 'iPad Pro', publicKey: 'pk-3' },
  })));
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].name, 'Genie3D Companion');
  assert.deepEqual(grouped[0].ids, ['id-1', 'id-2']);
  assert.equal(grouped[1].name, 'iPad Pro');
  assert.deepEqual(grouped[1].ids, ['id-3']);
});
