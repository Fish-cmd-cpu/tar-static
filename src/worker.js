/**

* Tar Client v0.0.142f — Cloudflare Worker (Static Assets pipeline).

*

* ARCHITECTURE (the $0 pipeline):

* - ./public holds the game client PATCHED AT BUILD TIME by GitHub Actions

* (build.js — the exact v0.0.141 serve-time patch pipeline ported to the

* build). Cloudflare serves every matching path from the ASSETS binding

* directly at the edge: 0 Worker invocations, 0 CPU, no request cap for

* patched bundles, the mod, the decompressor worker and mirrored runtime

* assets. This script only ever runs for ASSET MISSES.

* - On a miss (e.g. a brand-new bundle during the 1-10 minute window after

* a server rotation, before Actions finishes patching it) this worker

* reverse-proxies the LIVE file from https://jazzrealm.duckdns.org, so

* players never hit a blank screen or error.

* - Everything that is not static content (the /v1 API, /package texture

* packs, OAuth callbacks, WebSocket upgrades) is reverse-proxied here,

* preserving upstream headers (Set-Cookie included) and rewriting

* Host/Origin.

* - /play/* room sockets terminate in relayRoom (WS-to-WS, frame-preserving,

* with the origin's rejection frames forwarded as close code 4500 + text)

* exactly as in v0.0.94-v0.0.141.

* - Mod features (token switcher, HUD, perf gates, self-heal, route-aware

* joins) live in the patched bundles + /__jr/mod.js from assets — the

* worker is no longer in any hot path.

*/


const VERSION = '0.0.142f';

const UPSTREAM_HOST = 'jazzrealm.duckdns.org';


export default {

async fetch(request, env) {

// v0.0.142a: defensive wrapper — ANY uncaught throw used to surface as a

// bare Cloudflare 1101 error page (the deployed build threw on every

// bodied request this way, which read as "The server didn't answer" in

// the client). Surface the real message + path instead.

try {

return await handle(request, env);

} catch (e) {

return new Response(JSON.stringify({

tarProxyError: String((e && e.stack) || e).slice(0, 600),

path: new URL(request.url).pathname,

method: request.method,

at: new Date().toISOString(),

}, null, 2), {

status: 502,

headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },

});

}

},

};


async function handle(request, env) {

const url = new URL(request.url);


// v0.0.122 behavior kept: the lazy-UI loader resolves chunk specifiers

// document-relative, so root-level /<hash>.js requests 302 onto the

// canonical /client/ module graph (an internal rewrite would evaluate a

// SECOND copy of the chunk under a root URL and throw).

if (/^\/[0-9a-f]{12}\.(js|css)$/.test(url.pathname)) {

return Response.redirect(url.origin + '/client' + url.pathname, 302);

}


// the room socket relay (see relayRoom below) — never an asset.

if (url.pathname.startsWith('/play/')) return relayRoom(url, request);


// diagnostics: what THIS deployment sees from the origin right now, plus

// what THIS deployment actually SERVES (v0.0.142b deployed-asset report —

// a truncated src/mod.js shipped as 0.0.142a and the whole Tar Client

// died with SyntaxError before mounting anything; one status visit now

// answers "is the mod actually live?").

if (url.pathname === '/__jr/status') return statusJson(env);


// v0.0.142: assets-first with seamless fallback. Under the default

// routing (no run_worker_first) this handler is only invoked for ASSET

// MISSES, so this ASSETS.fetch is usually a confirmed 404 — but it makes

// the handler correct under any routing mode, and it is the documented

// fallback point for the brief patch window after a game update.

// v0.0.142a: GET/HEAD ONLY. The assets binding does not accept bodied

// methods (POST/PUT/DELETE), and handing it the incoming Request object

// also disturbs that Request for the reuse in proxy() below — the

// deployed build threw "Worker threw exception" (CF 1101) on EVERY POST

// /v1/* exactly here. Assets can never match a POST anyway.

if (env && env.ASSETS && (request.method === 'GET' || request.method === 'HEAD')) {

try {

const assetRes = await env.ASSETS.fetch(request);

if (assetRes.status !== 404) return assetRes;

} catch (e) { /* fall through to the live proxy */ }

}


return proxy(url, request);

}


/* ---- reverse proxy to the live origin (fallback + all dynamic traffic) ---- */

async function proxy(url, request) {

const upstream = new URL(request.url);

upstream.protocol = 'https:';

upstream.hostname = UPSTREAM_HOST;

upstream.port = '';


// v0.0.142a: build the outgoing request EXPLICITLY. The old form —

// `new Request(upstream, request)` re-using the incoming Request as init —

// is fine for GET/HEAD but throws for bodied methods once that Request

// has been through env.ASSETS.fetch (and the constructor treats bodied

// init-Requests as body-bearing even with a null body). Buffering the

// body into bytes is safe here: every game API body (/v1/me, matchmake,

// skin upload, perf reports) is small JSON/text/binary.

const method = request.method;

const bodied = method !== 'GET' && method !== 'HEAD';

const bodyBuf = bodied ? await request.arrayBuffer() : undefined;


const sub = new Request(upstream.href, {

method,

headers: request.headers,

body: bodyBuf,

redirect: 'manual',

});

if (bodied) {

// reverse-proxy practice for socket upgrades only: normalize Origin to

// the upstream host (what direct-origin clients send) so host-hardening

// cannot tell the difference between proxied and direct sockets. (HTTP

// upgrades are GET — kept for completeness under any routing mode.)

if ((request.headers.get('upgrade') || '').toLowerCase() === 'websocket') {

try { sub.headers.set('origin', 'https://' + UPSTREAM_HOST); } catch (e) {}

}

}


let resp;

try {

// redirect:'manual' hands the origin's 3xx (Location + Set-Cookie) to the

// BROWSER untouched — the OAuth 303 chain must be followed by the popup,

// with its state cookie landing on the popup's own host, not here.

resp = await fetch(sub, { redirect: 'manual' });

} catch (e) {

return new Response('JazzRealm proxy: upstream unreachable: ' + (e && e.message || e), { status: 502 });

}

// headers pass through untouched — Set-Cookie survives (sessions, OAuth

// state); length/encoding only need stripping when the body was rewritten,

// which never happens on this path.

return resp;

}


/* ---- /play/* room-socket relay (WS-to-WS, frame-preserving) ----

Ported verbatim from v0.0.94-v0.0.141. The origin kills Cloudflare-egress

sockets during its hardening windows; the relay surfaces the rejection to

the mod's diagnostics (close code 4500 + the origin's own words) instead of

a bare 1006, and the game's own UDP hidden link bypasses this relay

entirely when the player's network allows it. */

async function relayRoom(url, request) {

if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket')

return new Response('relay: websocket upgrade required', { status: 400 });

if (typeof WebSocketPair === 'undefined')

return new Response('relay: no websocket support in this runtime', { status: 502 });

const target = 'https://' + UPSTREAM_HOST + ':443' + url.pathname + url.search;

const pair = new WebSocketPair();

const server = pair[1];

let upstream;

try {

// present the SAME identity the registration leg presented (cookie +

// user-agent; Origin normalized to the upstream host).

const fwdHeaders = { Upgrade: 'websocket', origin: 'https://' + UPSTREAM_HOST };

for (const hn of ['cookie', 'user-agent']) {

const hv = request.headers.get(hn);

if (hv) { try { fwdHeaders[hn] = hv; } catch (e) {} }

}

const r = await fetch(target, { headers: fwdHeaders, redirect: 'manual' });

if (!r.webSocket) return new Response('relay: origin refused the upgrade', { status: 502 });

upstream = r.webSocket;

upstream.accept();

} catch (e) {

return new Response('relay: origin unreachable: ' + (e && e.message || e), { status: 502 });

}

server.accept();

let lastErr = '';

const shut = (from, to) => {

try {

from.addEventListener('close', (e) => {

try { to.close(e.code, e.reason); } catch (e2) { try { to.close(); } catch (e3) {} }

});

from.addEventListener('error', () => { try { to.close(); } catch (e2) {} });

} catch (e) {}

};

upstream.addEventListener('message', (e) => {

try {

const d = e.data;

if (d && typeof d === 'object' && d.byteLength >= 2) {

const u = new Uint8Array(d);

if (u[0] === 0x0b) {

let s = '';

for (let i = 1; i < u.length && i < 200; i++) s += String.fromCharCode(u[i]);

lastErr = s; // the server's own words, e.g. 'You aren't logged in: ...'

}

}

} catch (e3) {}

try { server.send(e.data); } catch (e2) {}

});

const relayWhy = () =>

(lastErr || 'origin dropped the relayed socket without a message (CF-egress block?)').slice(0, 120);

upstream.addEventListener('close', (e) => {

let code = e.code, reason = e.reason || '';

if (lastErr) { code = 4500; reason = lastErr.slice(0, 120); }

else if (code !== 1000 && !reason) { code = 4500; reason = relayWhy(); }

try { server.close(code, reason); } catch (e2) { try { server.close(); } catch (e3) {} }

});

upstream.addEventListener('error', () => {

try { server.close(4500, relayWhy()); } catch (e2) {}

});

server.addEventListener('message', (e) => { try { upstream.send(e.data); } catch (e2) {} });

shut(server, upstream);

return new Response(null, { status: 101, webSocket: server });

}


/* ---- diagnostics (the old /__jr/status, adapted to the split pipeline) ---- */

async function statusJson(env) {

const out = { version: VERSION, mode: 'static-assets+fallback', at: new Date().toISOString() };

// v0.0.142b: read the DEPLOYED assets back through the binding and report

// exactly what a browser receives for / and /__jr/mod.js. If the repo's

// src/mod.js is truncated/corrupt again, `deployed.modEndsClean` goes

// false and `modBytes` drops (~135 KB is healthy) — visible instantly.

try {

if (env && env.ASSETS) {

const modRes = await env.ASSETS.fetch(new Request('https://assets/__jr/mod.js'));

const modText = await modRes.text();

const idxRes = await env.ASSETS.fetch(new Request('https://assets/'));

const idxText = await idxRes.text();

out.deployed = {

indexStatus: idxRes.status,

indexHasModTag: idxText.indexOf('/__jr/mod.js') !== -1,

// v0.0.142e: which build the DEPLOYED assets actually are. Compare

// with out.upstream.jrBuild to see rotation lag at a glance — the

// 12-29 "Failed to join server" report was a stale 526 client

// meeting a 528 server until CI caught up (plus the auth DB reset,

// which 142e's mod heals). The game's own update watchdog re-checks

// every 5 min now, so tabs catch the newer deploy quickly.

deployedJrBuild: (idxText.match(/<meta name="jr-build" content="([^"]*)"/) || ['', ''])[1],

modStatus: modRes.status,

modBytes: modText.length,

modHealthy: modText.length > 100000 &&

modText.indexOf('window.__TAR_MOD') !== -1 &&

/\}\s*\)\s*\(\s*\)\s*;?\s*$/.test(modText),

modTail: modText.trimEnd().slice(-60),

};

}

} catch (e) {

out.deployedError = String((e && e.message) || e);

}

try {

const idxResp = await fetch('https://' + UPSTREAM_HOST + '/', {

headers: { 'user-agent': 'TarClient/' + VERSION },

cf: { cacheTtl: 0 },

});

const idxText = await idxResp.text();

const refs = idxText.match(/\/client\/[0-9a-f]{12}\.js/g) || [];

out.upstream = {

status: idxResp.status,

jrBuild: (idxText.match(/<meta name="jr-build" content="([^"]*)"/) || ['', ''])[1],

bundleRefs: refs.length,

challengeLike: /just a moment|challenge|cf-browser-verification|access denied|error code: 1\d{3}|attention required/i.test(idxText),

};

} catch (e) {

out.upstreamError = String((e && e.message) || e);

}

return new Response(JSON.stringify(out, null, 2), {

headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },

});

}

