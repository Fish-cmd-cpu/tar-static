/**
 * Tar Client v0.0.142h — Cloudflare Worker (Static Assets pipeline).
 *
 * ARCHITECTURE (the $0 pipeline):
 *   - ./public holds the game client PATCHED AT BUILD TIME by GitHub Actions
 *     (build.js — the exact v0.0.141 serve-time patch pipeline ported to the
 *     build). Cloudflare serves every matching path from the ASSETS binding
 *     directly at the edge: 0 Worker invocations, 0 CPU, no request cap for
 *     patched bundles, the mod, the decompressor worker and mirrored runtime
 *     assets. This script only ever runs for ASSET MISSES.
 *   - On a miss (e.g. a brand-new bundle during the 1-10 minute window after
 *     a server rotation, before Actions finishes patching it) this worker
 *     reverse-proxies the LIVE file from https://jazzrealm.duckdns.org, so
 *     players never hit a blank screen or error.
 *   - Everything that is not static content (the /v1 API, /package texture
 *     packs, OAuth callbacks, WebSocket upgrades) is reverse-proxied here,
 *     preserving upstream headers (Set-Cookie included) and rewriting
 *     Host/Origin.
 *   - /play/* room sockets terminate in relayRoom. v0.0.142h: the relay is a
 *     cloudflare:sockets TCP/TLS TUNNEL (relayRoom v2) that performs the
 *     upstream upgrade itself with a full browser-faithful HTTP/1.1 header
 *     set — the 12-30 origin matrix proved the anti-CF kill is
 *     UPGRADE-SPECIFIC (the same egress IPs' /v1 fetches succeed) — with the
 *     v0.0.94-v0.0.141 fetch-based WS-to-WS relay kept as the fallback leg.
 *     Both legs forward the origin's rejection frames as close code 4500
 *     with a 'tar-relay:' reason prefix so the mod's verdicts can tell a
 *     transport kill from an in-protocol refusal.
 *   - v0.0.142j: TWO 142i KILLERS FIXED. (1) `sock.write is not a function`
 *     — cloudflare:sockets TCPSocket has no .write(); the tunnel crashed
 *     ~210ms into EVERY join (relayLog proved it) and the fetch leg ran
 *     alone. Writes now go through sock.writable.getWriter(). (2) THE RACE —
 *     the 101 used to come only AFTER a leg dialed (~0.2-0.8s), but the
 *     client (dials via the core12.b-cdn.net Bunny edge when the page is
 *     served from there — the 142i trace proves the game page, mod and all
 *     ran from that host) got its own 101 from Bunny instantly and the net
 *     worker's socket was killed code=1006 ~3ms after open, before any leg
 *     existed. relayRoom now accept()s and returns the 101 in the same tick,
 *     buffers client frames until a leg answers, then bridges both ways.
 *   - v0.0.142i: THE DIAGNOSTIC CONTRACT. The relay ring lived in per-isolate
 *     memory, so a /__jr/status visit usually landed on an isolate that never
 *     saw the joins (142h's relayLog:[] while joins were dying). The ring AND
 *     the browser's join traces now persist through caches.default (shared
 *     across every isolate of the serving colo); the mod posts each failed
 *     join's evidence to /__jr/trace and /__jr/status returns it as
 *     out.clientTrace — one status screenshot now carries BOTH sides. Tunnel
 *     legs time out at 3.5s so a hanging origin dial resolves before the
 *     game's own 10s connect deadline kills the join silently.
 *   - v0.0.142n: THE MATCHMAKE VANTAGE PIN. The 142m live test reached
 *     in-world on every route yet softlocked: netLost rs=1 pid=8152 — the
 *     origin assigned a player id, streamed the room, then closed 4102
 *     'no answer' at a watchdog-exact ~9.1s on BOTH the tunnel and the Bunny
 *     edge. The mod's v0.0.132 finding explains it: the origin binds a
 *     logged-in session to the vantage that fired /v1/matchmake/, and every
 *     142h+ path MIXED vantages — a fetch-pool (or Bunny-edge) POST against
 *     a sockets-pool room tunnel. 0.0.130 worked because both legs shared
 *     the fetch pool. POST /v1/matchmake/ is now performed THROUGH the same
 *     connect() tunnel the room socket uses (matchmakeRoute below — one
 *     vantage, one TLS stack), with the fetch proxy kept as the fallback
 *     leg so a tunnel failure degrades to the 142m pairing, never to a dead
 *     registration.
 *   - v0.0.142o: THE REGISTRATION NEVER REACHED THE TUNNEL. The 142n status
 *     showed tunnel-tls sessions closing 4102 'no answer' but NOT ONE
 *     matchmake-tunnel note. Two causes, both fixed. (1) MOD SIDE: the
 *     registration was re-fired at the DEPLOY HOST (workers.dev —
 *     TLS-blocked on the reporter's network, dead in the handshake) with a
 *     synthetic no-cors twin that ALSO dropped the game's
 *     X-Authorization-Token header; 142o re-fires the game's OWN request at
 *     location.host, which fronts this worker, so matchmakeRoute runs on the
 *     same reachable host the room socket rides. (2) WORKER SIDE:
 *     tunnelMatchmake consumed the request body itself, so any mid-flow
 *     tunnel failure left the fetch-pool fallback re-reading a CONSUMED
 *     body — it threw, the 502 tarProxyError page answered the game, and the
 *     opaque no-cors POST read that as a commit. The fallback now rides a
 *     request.clone() (independent body), both registration legs report
 *     their own outcome, and matchmake notes get a dedicated 8-slot ring
 *     (out.matchmakeLog) that session retries can never evict.
 *   - v0.0.142p: THE 4102 KILLER FOUND — BINARY FRAMES DIED AS EMPTY
 *     PAYLOADS. The live matrix (scripts/matrix142p.mjs, guest tokens, the
 *     game's own [17,11]-challenge/[17,12]-answer port from the 544 net
 *     chunk) proved the join DID reach the origin through the tunnel
 *     (0x0a 'joined' came back, the room streamed) but every client
 *     BINARY frame arrived as a VALID ZERO-LENGTH frame: workerd delivers
 *     pair-end binary messages as a BLOB (binaryType defaults to 'blob'),
 *     and toFrame() read d.buffer/d.byteOffset/d.byteLength — ALL undefined
 *     on a Blob — which V8 coerces to new Uint8Array(0). So the origin
 *     processed the join, sent its [17,11] challenges (10 in 9.3s, ~5x
 *     slower than the direct leg's 96-in-20s), got empty frames back for
 *     every answer, and closed 4102 'no answer' ~9s in — with chat and
 *     movement frames ALSO empty (matches every symptom since 142m: chat
 *     visible downstream, sends ignored, no player admission). The old
 *     fetch relay survived only because it passed e.data straight to
 *     send() (Blob passthrough); the tunnel leg's manual re-encode broke
 *     it. Fix: server.binaryType = 'arraybuffer' on the pair end (+ a
 *     defensive Blob->arrayBuffer fallback in the message handler, in
 *     case any runtime path still hands over Blobs). Local workerd matrix
 *     (scripts/local4102): uncompressed AND permessage-deflate-compressed
 *     binary answers now land byte-exact at the origin; the live matrix
 *     through the DEPLOYED 142o worker reproduced the empty-frame death
 *     on both workers.dev and the Bunny edge, direct-origin control legs
 *     stayed stable 20s+.
 *   - Mod features (token switcher, HUD, perf gates, self-heal, route-aware
 *     joins) live in the patched bundles + /__jr/mod.js from assets — the
 *     worker is no longer in any hot path.
 */

const VERSION = '0.0.142p';
const UPSTREAM_HOST = 'jazzrealm.duckdns.org';

/* v0.0.142i: CACHE-BACKED DIAG STORE. RELAY_LOG below is per-isolate memory
 * — a /play/ upgrade and the /__jr/status visit usually land on DIFFERENT
 * isolates, so the status saw relayLog:[] while joins were dying. The ring
 * and the client join traces now ALSO live in caches.default (shared across
 * every isolate of the serving colo). L1 = in-isolate rings (zero latency),
 * L2 = the cache (what a status visit reads). Best-effort: any cache failure
 * just leaves L1 — diagnostics can never break the relay. */
const DIAG_URL = 'https://tar-diag.invalid/__jr-diag';
const DIAG_TRACES = [];

async function diagPersist(ctx) {
  const put = (async () => {
    try {
      let d = null;
      try { const c = await caches.default.match(DIAG_URL); if (c) d = await c.json(); } catch (e) {}
      if (!d || typeof d !== 'object' || !Array.isArray(d.relay)) d = { relay: [], traces: [] };
      /* v0.0.142k: FRESHNESS WINS. The old `RELAY_LOG.length >= d.relay.length`
       * merge kept a LONGER STALE ring forever — the 142j status showed the
       * dead 22:40 sock.write notes while the 23:11 joins' notes were thrown
       * away, which read as "no traffic reached the relay". A join isolate's
       * notes are always the newest truth; only an empty ring defers to the
       * cache. */
      if (RELAY_LOG.length) d.relay = RELAY_LOG.slice(-12);
      if (MATCHMAKE_LOG.length) d.matchmake = MATCHMAKE_LOG.slice(-8);
      if (DIAG_TRACES.length) d.traces = DIAG_TRACES.slice(-6);
      d.at = new Date().toISOString();
      await caches.default.put(DIAG_URL, new Response(JSON.stringify(d), { headers: { 'content-type': 'application/json' } }));
    } catch (e) {}
  })();
  try { if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put; } catch (e) {}
}

/* v0.0.142h: RELAY DIAGNOSTIC RING. Every /play/ relay attempt lands here
 * (last 12), surfaced through /__jr/status as out.relayLog — the next status
 * screenshot names the leg used (tunnel vs fetch), how long the upstream
 * leg lived, and WHY it died, with no browser-side evidence needed.
 * v0.0.142i: takes ctx and mirrors the ring into the cache-backed store. */
const RELAY_LOG = [];
/* v0.0.142o: the registration evidence lives in its OWN ring. The 142n
 * status rotated the 12-slot session ring ~3 entries per join retry, so the
 * matchmake-tunnel notes were evicted within ~40s and "did the registration
 * ever reach the worker?" became unanswerable from one screenshot. The
 * matchmake ring (last 8) is mirrored into the cache-backed store like
 * RELAY_LOG and returned as out.matchmakeLog by /__jr/status. */
const MATCHMAKE_LOG = [];
function relayNote(ctx, via, outcome, ms, note) {
  try {
    const entry = { at: new Date().toISOString(), via, outcome, ms, note: String(note || '').slice(0, 160) };
    RELAY_LOG.push(entry);
    if (RELAY_LOG.length > 12) RELAY_LOG.shift();
    if (String(via || '').indexOf('matchmake') === 0) {
      MATCHMAKE_LOG.push(entry);
      if (MATCHMAKE_LOG.length > 8) MATCHMAKE_LOG.shift();
    }
  } catch (e) {}
  diagPersist(ctx);
}

export default {
  async fetch(request, env, ctx) {
    // v0.0.142a: defensive wrapper — ANY uncaught throw used to surface as a
    // bare Cloudflare 1101 error page (the deployed build threw on every
    // bodied request this way, which read as "The server didn't answer" in
    // the client). Surface the real message + path instead.
    try {
      return await handle(request, env, ctx);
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

async function handle(request, env, ctx) {
  const url = new URL(request.url);

  // v0.0.122 behavior kept: the lazy-UI loader resolves chunk specifiers
  // document-relative, so root-level /<hash>.js requests 302 onto the
  // canonical /client/ module graph (an internal rewrite would evaluate a
  // SECOND copy of the chunk under a root URL and throw).
  if (/^\/[0-9a-f]{12}\.(js|css)$/.test(url.pathname)) {
    return Response.redirect(url.origin + '/client' + url.pathname, 302);
  }

  // the room socket relay (see relayRoom below) — never an asset.
  if (url.pathname.startsWith('/play/')) return relayRoom(url, request, ctx);

  /* v0.0.142n: the matchmake registration rides the SAME tunnel vantage the
   * room socket rides — see matchmakeRoute below. The mod re-fires every
   * relay-mode registration at this host; on any tunnel failure the fetch
   * proxy still answers, degrading to the legacy (142m) pairing. */
  if (url.pathname === '/v1/matchmake/' && request.method === 'POST') return matchmakeRoute(url, request, ctx);

  // diagnostics: what THIS deployment sees from the origin right now, plus
  // what THIS deployment actually SERVES (v0.0.142b deployed-asset report —
  // a truncated src/mod.js shipped as 0.0.142a and the whole Tar Client
  // died with SyntaxError before mounting anything; one status visit now
  // answers "is the mod actually live?").
  if (url.pathname === '/__jr/status') return statusJson(env);

  /* v0.0.142i: the browser's join trace lands here (see traceIn). Must sit
   * above the assets fallback like /__jr/status. */
  if (url.pathname === '/__jr/trace') return traceIn(request, ctx);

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

/* ---- v0.0.142i: the browser's join trace ----
   One small JSON blob per failed join, posted by the mod (reason, route,
   dial URL, nw beacons, close codes, __tarNetLost verdicts). Stored in the
   same cache-backed store as the relay ring; /__jr/status returns the last
   6 as out.clientTrace. The next status screenshot carries BOTH sides of a
   failed join with no devtools needed. Never throws at the client. */
async function traceIn(request, ctx) {
  if (request.method !== 'POST') return new Response('trace: POST required', { status: 405 });
  try {
    const raw = await request.text();
    if (raw.length > 16384) return new Response('trace: payload too large', { status: 413 });
    let t = null;
    try { t = JSON.parse(raw); } catch (e) { return new Response('trace: bad json', { status: 400 }); }
    if (t && typeof t === 'object' && !Array.isArray(t)) {
      t.at = new Date().toISOString();
      DIAG_TRACES.push(t);
      if (DIAG_TRACES.length > 6) DIAG_TRACES.shift();
      await diagPersist(ctx);
    }
    return new Response(null, { status: 204 });
  } catch (e) {
    return new Response('trace: ' + String((e && e.message) || e), { status: 500 });
  }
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

/* ---- /play/* room-socket relay ----
   v0.0.142h: TWO LEGS, TUNNEL FIRST.

   LEG 2 (v0.0.94-v0.0.141, fetch-based WS-to-WS): fetch() the upstream
   upgrade. Dead against the migrated origin — the anti-CF egress kill
   accepts the upgrade then drops the socket with zero frames (re-probed
   live 12-29 and 12-30). Kept as the fallback for runtimes without
   cloudflare:sockets and as the comparison leg in the diagnostic ring.

   LEG 1 (v2 tunnel): connect() a raw TCP+TLS socket to the origin:443 and
   WRITE the upgrade request ourselves — a full browser-faithful HTTP/1.1
   header set (UA, cookie, accept-language, sec-websocket-* forwarded from
   the incoming dial). Evidence this can pass where fetch cannot: the kill
   is upgrade-specific (the SAME egress IPs' /v1 fetches all succeed), so
   the distinguishing factor is the request's shape/stack, not its source
   IP. The tunnel speaks raw WebSocket framing both ways after the 101:
   client frames are masked (RFC 6455 client->server), server frames are
   parsed and re-emitted through the WebSocketPair (text stays text, binary
   stays binary, pings answered, fragmentation assembled).

   Transport-kill closes carry reason prefix 'tar-relay:' (the mod's verdict
   parser flips routes on it); in-protocol rejections keep the origin's own
   0x0b frame text, forwarded as 4500 exactly like v0.0.94-v0.0.141. */
async function relayRoom(url, request, ctx) {
  if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket')
    return new Response('relay: websocket upgrade required', { status: 400 });
  if (typeof WebSocketPair === 'undefined')
    return new Response('relay: no websocket support in this runtime', { status: 502 });
  const t0 = Date.now();

  /* v0.0.142j: ANSWER THE UPGRADE IMMEDIATELY. The 142i shape — dial a leg
   * first, return the 101 only when it resolves (~0.2-0.8s) — lost every
   * join that arrived through the Bunny edge: Bunny self-answers the
   * browser's 101, forwards the upgrade to this worker, and the game's net
   * worker saw the room socket OPEN then killed code=1006 ~3ms later, while
   * both legs were still dialing and the join packet had nowhere to go. So:
   * accept() + 101 in the same tick, BUFFER client frames until a leg is
   * up, then bridge. The legs race in waitUntil below. */
  /* v0.0.142l: THE PAIR ENDS WERE REVERSED SINCE 142h — THE ACTUAL JOIN
   * KILLER. The documented contract (developers.cloudflare.com/workers/
 * runtime-apis/websockets): accept() the SERVER end (pair[1]) and return
   * the CLIENT end (pair[0]) in the 101 — the runtime bridges the incoming
   * network connection to the RETURNED end. Returning the accepted server
   * end bridged the network to the object we listen on and stranded the
   * real client end: the session died with a bare EOF ~0ms after the 101 on
   * EVERY vantage (the 142j/142k sandbox probes, the ~2-12ms 1006 kills in
   * the 142i/142j/142k traces), while the tunnel legs ran on to their
   * 10s-deadline 'origin EOF' notes. The tunnel/writer/buffer work stands. */
  const pair = new WebSocketPair();
  const client = pair[0]; // returned to the runtime — bridged to the network
  const server = pair[1]; // accepted + listened on — the worker's handler end
  server.accept();
  /* v0.0.142p: THE 4102 KILLER. Without this, workerd delivers every
   * client->origin BINARY frame as a Blob; toFrame() coerced it to a
   * ZERO-length Uint8Array and the origin received empty frames for the
   * [17,12] challenge answers, chat and movement — close 4102 'no answer'
   * ~9s in on every joined session. Text frames (the join) always passed,
   * which is why the room streamed and the player never came alive. */
  try { server.binaryType = 'arraybuffer'; } catch (e) {}
  let dead = false;
  let lastErr = '';
  let up = null; // { kind:'tunnel', sock, writer, reader, wq } | { kind:'fetch', ws }
  const pre = []; // client frames that arrived before any leg answered
  let preBytes = 0;
  relayNote(ctx, 'session', 'start', Date.now() - t0, url.pathname + url.search);
  const shutUp = () => {
    try { if (up && up.reader) up.reader.cancel(); } catch (e) {}
    try { if (up && up.sock) up.sock.close(); } catch (e2) {}
    try { if (up && up.ws) up.ws.close(); } catch (e3) {}
  };
  const closeClient = (code, reason) => {
    if (dead) return; dead = true;
    try { server.close(code, reason); } catch (e) { try { server.close(); } catch (e2) {} }
    shutUp();
  };
  const toFrame = (d) => typeof d === 'string'
    ? { op: 1, bytes: new TextEncoder().encode(d) }
    : d instanceof ArrayBuffer
      ? { op: 2, bytes: new Uint8Array(d) }
      : { op: 2, bytes: new Uint8Array(d.buffer, d.byteOffset, d.byteLength) };
  /* client -> origin. Before a leg exists the frames (the join packet!) are
   * buffered and flushed the instant one answers; afterwards they are
   * masked client-role and written to the tunnel, or passed to the fetch
   * leg's own WebSocket. */
  const pushUp = (op, bytes) => {
    if (dead) return;
    if (!up) {
      preBytes += bytes.length;
      if (preBytes > 1048576) closeClient(4500, 'tar-relay: client burst before the upstream leg answered');
      else pre.push({ op, bytes });
      return;
    }
    try {
      if (up.kind === 'tunnel') up.wq = up.wq.then(() => up.writer.write(wsFrameEncode(op, bytes, true))).catch(() => {});
      else up.ws.send(op === 1 ? new TextDecoder().decode(bytes) : bytes);
    } catch (e) {}
  };
  /* v0.0.142p: Blob-safe message path. With binaryType = 'arraybuffer'
   * above, e.data is a string or ArrayBuffer. If any runtime path still
   * hands over a Blob, decode it asynchronously through a serialized queue
   * so frame order survives (the join is text and never hits this; binary
   * payloads do). */
  let blobQ = Promise.resolve();
  server.addEventListener('message', (e) => {
    try {
      const d = e.data;
      if (d && typeof d === 'object' && !(d instanceof ArrayBuffer) && typeof d.arrayBuffer === 'function' && typeof d.size === 'number') {
        blobQ = blobQ.then(() => d.arrayBuffer()).then((ab) => {
          try { const f = toFrame(ab); pushUp(f.op, f.bytes); } catch (e4) {}
        }).catch(() => {});
        return;
      }
      const f = toFrame(d); pushUp(f.op, f.bytes);
    } catch (e2) {}
  });
  server.addEventListener('close', () => { if (!dead) { dead = true; relayNote(ctx, 'session', 'client-close', 0, 'client ended the session'); shutUp(); } });
  server.addEventListener('error', () => { if (!dead) { dead = true; relayNote(ctx, 'session', 'client-error', 0, 'client error event'); shutUp(); } });

  /* v0.0.142k: BARE PUMP, NOT waitUntil. The 142j shape ran the legs inside
   * ctx.waitUntil and the session died with a bare EOF ~0ms after the 101 on
   * EVERY vantage (sandbox-probed direct AND via the Bunny edge, with and
   * without frames). The v0.0.94-v0.0.141 relay ran its bridge as a plain
   * async task with no waitUntil and held sessions for months — whatever the
   * runtime does to waitUntil sessions at the 101 boundary, that proven shape
   * is what ships. The 101 still returns instantly (the 142j fix stands). */
  (async () => {
    /* ---- leg 1: the v0.0.142h raw-TLS tunnel (writer fixed in 142j) ---- */
    try {
      up = await tunnelConnect(url, request);
      up.kind = 'tunnel'; up.wq = Promise.resolve();
      relayNote(ctx, 'tunnel-tls', 'up', Date.now() - t0, url.pathname + url.search);
    } catch (e) {
      relayNote(ctx, 'tunnel-tls', 'fail', Date.now() - t0, (e && e.message) || e);
      up = null;
      /* ---- leg 2: the fetch-based fallback (v0.0.94-v0.0.141) ---- */
      try {
        const target = 'https://' + UPSTREAM_HOST + ':443' + url.pathname + url.search;
        // present the SAME identity the registration leg presented (cookie +
        // user-agent; Origin normalized to the upstream host).
        const fwdHeaders = { Upgrade: 'websocket', origin: 'https://' + UPSTREAM_HOST };
        for (const hn of ['cookie', 'user-agent']) {
          const hv = request.headers.get(hn);
          if (hv) { try { fwdHeaders[hn] = hv; } catch (e3) {} }
        }
        const r = await tunnelTimeout(fetch(target, { headers: fwdHeaders, redirect: 'manual' }), 3500, 'tar-relay: fetch leg timed out (3.5s)');
        if (r.webSocket) {
          const uw = r.webSocket;
          uw.accept();
          up = { kind: 'fetch', ws: uw };
          relayNote(ctx, 'fetch', 'up', Date.now() - t0, target.slice(0, 120));
        } else {
          relayNote(ctx, 'fetch', 'refused', Date.now() - t0, 'HTTP ' + r.status);
        }
      } catch (e2) {
        relayNote(ctx, 'fetch', 'fail', Date.now() - t0, (e2 && e2.message) || e2);
      }
    }
    if (dead) { shutUp(); return; }
    if (!up) { closeClient(4500, 'tar-relay: both upstream legs failed (tunnel + fetch) — see relayLog in /__jr/status'); return; }
    // flush what the client sent before the leg answered — the join packet
    // is sent immediately after the browser's 101, i.e. BEFORE now.
    const frames = pre.splice(0, pre.length);
    for (const f of frames) pushUp(f.op, f.bytes);
    if (up.kind === 'fetch') {
      up.ws.addEventListener('message', (e) => {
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
          try { server.send(d); } catch (e2) {}
        } catch (e3) {}
      });
      const relayWhy = () =>
        (lastErr || 'tar-relay: origin dropped the relayed socket without a message (CF-egress kill survives the fetch leg)').slice(0, 120);
      up.ws.addEventListener('close', (e) => {
        let code = e.code, reason = e.reason || '';
        if (lastErr) { code = 4500; reason = lastErr.slice(0, 120); }
        else if (code !== 1000 && !reason) { code = 4500; reason = relayWhy(); }
        relayNote(ctx, 'fetch', 'close', 0, 'code=' + code + ' ' + String(reason).slice(0, 100));
        closeClient(code, reason);
      });
      up.ws.addEventListener('error', () => {
        relayNote(ctx, 'fetch', 'down', 0, relayWhy());
        closeClient(4500, relayWhy());
      });
    } else {
      tunnelPump(up, server, ctx, 'tunnel-tls', closeClient, () => dead);
    }
  })().catch(() => {});
  /* v0.0.142m: PERMESSAGE-DEFLATE CONTEXT FIX — the second real-browser join
   * killer, found by joining the real headless game through the local relay.
   * The runtime auto-negotiates permessage-deflate whenever the browser
   * offers it, but it compresses EVERY server.send() as an independent
   * deflate stream while ADVERTISING context takeover ON — illegal per RFC
   * 7692. Local workerd matrix (deflate_takeover_test.py): with the default
   * negotiation, msg 0 inflates and msg 1 dies ('invalid stored block
   * lengths') with a takeover-ON inflater, and takeover-ON client echoes
   * decode 0/4. That is EXACTLY the headless game's relay death: the join
   * reached the origin (it answered 4102 'no answer' — a joined-but-silent
   * close, not an idle EOF), the first room frames decoded, and the rest
   * turned to garbage so the engine never answered the challenge. The
   * direct route joins and plays for minutes, so the relay leg was the only
   * defect left. Fix: advertise the parameters that make the runtime's
   * behavior legal — BOTH contexts reset per message. Local matrix:
   * 4/4 server messages + 4/4 client echoes decode. Clients that offer no
   * extensions never see the header (the runtime omits it; probe-verified)
   * and keep the raw path. Custom Response headers pass to the 101
   * verbatim, replacing the auto-negotiation (probe-verified). */
  const respInit = { status: 101, webSocket: client };
  if ((request.headers.get('sec-websocket-extensions') || '').toLowerCase().includes('permessage-deflate'))
    respInit.headers = { 'sec-websocket-extensions': 'permessage-deflate; client_no_context_takeover; server_no_context_takeover' };
  return new Response(null, respInit);
}

/* ---- v0.0.142n tunnel plumbing ---- */
const tunnelTimeout = (p, ms, tag) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(tag)), ms))]);

/* v0.0.142n: the matchmake registration over the room-socket tunnel. The
   origin binds a logged-in session to the vantage that fired /v1/matchmake/
   (the mod's v0.0.132 finding), and every 142h+ join mixed vantages — a
   fetch-pool (or Bunny-edge) POST against this sockets-pool tunnel — so the
   origin assigned the player id, streamed the room, and closed 4102 'no
   answer' ~9.1s in without ever registering the player (the 142m softlock:
   no player list, chat rejected, client-side respawns). Performing the POST
   through the same connect() tunnel gives registration and room socket ONE
   vantage and ONE TLS stack — the property that made 0.0.130 (both legs on
   the fetch pool) work. The fetch proxy stays as the fallback leg so a
   tunnel failure degrades to the 142m behavior instead of killing the
   registration. */
async function matchmakeRoute(url, request, ctx) {
  /* v0.0.142o: THE FALLBACK NEEDS ITS OWN BODY. 142n let tunnelMatchmake
     consume request.arrayBuffer() itself — on ANY mid-flow tunnel failure
     (origin silent, early close) the fetch-pool fallback then re-read a
     CONSUMED body, threw, and the 502 tarProxyError page answered the game
     as the registration; the mod's opaque no-cors POST read that as a
     commit and dialed into a session the origin had no registration for —
     the exact 4102 'no answer' softlock with zero matchmake notes in the
     ring. The fallback now rides request.clone() (an independent body),
     and BOTH registration legs report their own outcome to the ring. */
  const reqFallback = request.clone();
  try {
    const r = await tunnelMatchmake(url, request, ctx);
    return new Response(r.body, {
      status: r.status,
      headers: { 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' },
    });
  } catch (e) {
    relayNote(ctx, 'matchmake-tunnel', 'fail', 0, String((e && e.message) || e).slice(0, 140));
    /* fetch-pool fallback — the registration still fires from the legacy
       vantage; the join then degrades to the exact 142m pairing. */
    try {
      const resp = await proxy(url, reqFallback);
      relayNote(ctx, 'matchmake-fetch', 'up', 0, 'HTTP ' + resp.status + ' (fetch-pool fallback committed)');
      return resp;
    } catch (e2) {
      relayNote(ctx, 'matchmake-fetch', 'fail', 0, String((e2 && e2.message) || e2).slice(0, 140));
      return new Response(JSON.stringify({
        tarProxyError: String((e2 && e2.stack) || e2).slice(0, 600),
        path: url.pathname,
        method: request.method,
        at: new Date().toISOString(),
      }, null, 2), { status: 502, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
  }
}

/* POST the matchmake body to the origin over a raw TLS tunnel — the SAME
   connect() shape relayRoom's leg 1 uses, so the registration egresses from
   the same vantage and TLS stack as the room socket. Bounded at 3.5s per
   stage like every other leg; throws on any failure so matchmakeRoute
   falls back to the fetch proxy. */
async function tunnelMatchmake(url, request, ctx) {
  const t0 = Date.now();
  const { connect } = await import('cloudflare:sockets');
  const sock = connect(UPSTREAM_HOST + ':443', { secureTransport: 'on', allowUntrusted: false });
  try {
    await tunnelTimeout(sock.opened, 3500, 'tar-relay: matchmake TLS handshake timed out (3.5s)');
  } catch (e) {
    try { sock.close(); } catch (e2) {}
    throw e;
  }
  const body = new Uint8Array(await request.arrayBuffer());
  const lines = [
    'POST ' + (url.pathname + (url.search || '')) + ' HTTP/1.1',
    'Host: ' + UPSTREAM_HOST,
    'Accept: */*',
    'Connection: close',
    'User-Agent: ' + (request.headers.get('user-agent') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
  ];
  for (const hn of ['content-type', 'cookie', 'origin', 'referer', 'x-authorization-token']) {
    const hv = request.headers.get(hn);
    if (hv) lines.push(hn.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase()) + ': ' + hv);
  }
  lines.push('Content-Length: ' + body.length);
  const head = lines.join('\r\n') + '\r\n\r\n';
  const writer = sock.writable.getWriter();
  await writer.write(new TextEncoder().encode(head));
  if (body.length) await writer.write(body);
  const reader = sock.readable.getReader();
  let buf = new Uint8Array(0);
  let end = headEnd(buf);
  while (end === -1) {
    const r = await tunnelTimeout(reader.read(), 3500, 'tar-relay: no matchmake answer from the origin (3.5s)');
    if (r.done) { try { sock.close(); } catch (e2) {} throw new Error('tar-relay: origin closed before the matchmake answer'); }
    buf = bytesConcat(buf, r.value);
    if (buf.length > 65536) { try { sock.close(); } catch (e2) {} throw new Error('tar-relay: runaway matchmake answer'); }
    end = headEnd(buf);
  }
  const headLines = new TextDecoder().decode(buf.slice(0, end)).split('\r\n');
  const sm = /HTTP\/1\.[01] (\d{3})/.exec(headLines[0] || '');
  const status = sm ? parseInt(sm[1], 10) : 502;
  let clen = -1, chunked = false;
  for (let i = 1; i < headLines.length; i++) {
    const l = headLines[i].toLowerCase();
    if (l.indexOf('content-length:') === 0) clen = parseInt(l.slice(15).trim(), 10) || 0;
    else if (l.indexOf('transfer-encoding:') === 0 && l.indexOf('chunked') !== -1) chunked = true;
  }
  let bodyBuf = buf.slice(end + 4);
  const deadline = Date.now() + 3500;
  while (chunked ? !chunkedDone(bodyBuf) : (clen >= 0 && bodyBuf.length < clen)) {
    if (Date.now() > deadline) break;
    const r = await tunnelTimeout(reader.read(), 3500, 'tar-relay: matchmake body timed out (3.5s)');
    if (r.done) break;
    bodyBuf = bytesConcat(bodyBuf, r.value);
    if (bodyBuf.length > 1048576) break;
  }
  if (chunked) bodyBuf = chunkedDecode(bodyBuf);
  else if (clen >= 0 && bodyBuf.length > clen) bodyBuf = bodyBuf.slice(0, clen);
  try { sock.close(); } catch (e2) {}
  relayNote(ctx, 'matchmake-tunnel', 'up', Date.now() - t0, 'HTTP ' + status + ' ' + bodyBuf.length + 'B ' + (url.pathname + (url.search || '')));
  return { status, body: bodyBuf };
}

/* minimal chunked-transfer helpers for the tunnel POST answer */
function chunkedDone(buf) {
  for (let i = 0; i + 4 < buf.length; i++)
    if (buf[i] === 48 && buf[i + 1] === 13 && buf[i + 2] === 10 && buf[i + 3] === 13 && buf[i + 4] === 10) return true;
  return false;
}
function chunkedDecode(buf) {
  const out = new Uint8Array(buf.length);
  let o = 0, i = 0;
  while (i < buf.length) {
    let j = i;
    while (j + 1 < buf.length && !(buf[j] === 13 && buf[j + 1] === 10)) j++;
    if (j + 1 >= buf.length) break;
    const n = parseInt(new TextDecoder().decode(buf.slice(i, j)).split(';')[0], 16);
    if (!n || isNaN(n)) break;
    i = j + 2;
    if (i + n > buf.length) break;
    out.set(buf.slice(i, i + n), o); o += n;
    i += n + 2;
  }
  return out.slice(0, o);
}

/* open the raw TLS socket to the origin and perform the upgrade by hand.
   Resolves { sock, writer, reader, pend } where pend is any bytes that
   arrived past the 101 header (the first frames, usually none). Throws
   (with the status line) on any non-101 answer so the caller falls back to
   the fetch leg. */
async function tunnelConnect(url, request) {
  const { connect } = await import('cloudflare:sockets');
  const sock = connect(UPSTREAM_HOST + ':443', { secureTransport: 'on', allowUntrusted: false });
  // v0.0.142i: 3.5s — the game's own connect deadline (DOT) is 10s; a leg
  // that hangs the full old 8s left the browser no time to see ANY answer,
  // so the join died on the client's watchdog with a generic dialog and
  // zero diagnostic signal. 3.5s (TLS from CF egress normally <300ms) keeps
  // both legs inside the window.
  try {
    await tunnelTimeout(sock.opened, 3500, 'tar-relay: tunnel TLS handshake timed out (3.5s)');
  } catch (e) {
    try { sock.close(); } catch (e2) {}
    throw e;
  }
  // RFC 4122-ish client key: 16 random bytes, base64 (the origin only needs
  // a well-formed Sec-WebSocket-Key; it never sees ours again).
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  let key = '';
  for (let i = 0; i < raw.length; i++) key += String.fromCharCode(raw[i]);
  key = btoa(key);
  const lines = [
    'GET ' + (url.pathname + (url.search || '')) + ' HTTP/1.1',
    'Host: ' + UPSTREAM_HOST,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: ' + key,
    'Sec-WebSocket-Version: 13',
    'Origin: https://' + UPSTREAM_HOST,
    'User-Agent: ' + (request.headers.get('user-agent') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
  ];
  for (const [hn, def] of [['sec-websocket-protocol', null], ['cookie', null], ['accept-language', 'en-US,en;q=0.9']]) {
    const hv = request.headers.get(hn);
    const val = hv || def;
    if (val) lines.push(hn.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase()) + ': ' + val);
  }
  const head = lines.join('\r\n') + '\r\n\r\n';
  /* v0.0.142j: THE 142i CRASH — 'sock.write is not a function', three call
     sites (this upgrade write, the client-frame write and the pong in the
     pump). cloudflare:sockets TCPSocket has NO .write(); writes go through
     the Writers API — sock.writable.getWriter() — and ONE writer is held
     for the whole socket life (getWriter also serializes concurrent
     writes, which the pump relied on). */
  const writer = sock.writable.getWriter();
  await writer.write(new TextEncoder().encode(head));
  // read the handshake answer
  const reader = sock.readable.getReader();
  let buf = new Uint8Array(0);
  let end = headEnd(buf);
  while (end === -1) {
    const r = await tunnelTimeout(reader.read(), 3500, 'tar-relay: no upgrade answer from the origin (3.5s)');
    if (r.done) throw new Error('tar-relay: origin closed the tunnel before answering the upgrade');
    buf = bytesConcat(buf, r.value);
    if (buf.length > 65536) throw new Error('tar-relay: runaway upgrade answer');
    end = headEnd(buf);
  }
  const statusLine = new TextDecoder().decode(buf.slice(0, headEnd0(buf, end))).split('\r\n')[0];
  if (!/^HTTP\/1\.[01] 101\b/.test(statusLine)) {
    try { sock.close(); } catch (e) {}
    throw new Error('tar-relay: tunnel upgrade answered ' + statusLine.slice(0, 120));
  }
  return { sock, writer, reader, pend: buf.slice(end + 4) };
}

function headEnd(buf) {
  for (let i = 0; i + 3 < buf.length; i++)
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  return -1;
}
function headEnd0(buf, end) {
  return end < 0 ? buf.length : end;
}
function bytesConcat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}
const utf8 = (u8) => new TextDecoder().decode(u8);

/* RFC 6455 frame encode. mask=true for client->server frames (mandatory). */
function wsFrameEncode(opcode, payload, mask) {
  const n = payload.length;
  let hlen = 2;
  if (n >= 126) hlen = n < 65536 ? 4 : 10;
  if (mask) hlen += 4;
  const out = new Uint8Array(hlen + n);
  out[0] = 0x80 | opcode;
  let hp = 2;
  if (n < 126) out[1] = n;
  else if (n < 65536) { out[1] = 126; out[2] = (n >> 8) & 255; out[3] = n & 255; hp = 4; }
  else {
    out[1] = 127;
    const hi = Math.floor(n / 4294967296), lo = n >>> 0;
    out[2] = (hi >>> 24) & 255; out[3] = (hi >>> 16) & 255; out[4] = (hi >>> 8) & 255; out[5] = hi & 255;
    out[6] = (lo >>> 24) & 255; out[7] = (lo >>> 16) & 255; out[8] = (lo >>> 8) & 255; out[9] = lo & 255;
    hp = 10;
  }
  if (mask) {
    out[1] |= 0x80;
    const mk = out.subarray(hp, hp + 4);
    crypto.getRandomValues(mk);
    for (let i = 0; i < n; i++) out[hlen + i] = payload[i] ^ mk[i & 3];
  } else {
    out.set(payload, hlen);
  }
  return out;
}

/* try to peel ONE complete server frame off the front of buf (server frames
   are unmasked per RFC 6455; a masked one is unmasked defensively). */
function wsFrameTry(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0, len7 = b1 & 0x7f;
  let off = 2, len = len7;
  if (len7 === 126) { if (buf.length < 4) return null; len = (buf[2] << 8) | buf[3]; off = 4; }
  else if (len7 === 127) {
    if (buf.length < 10) return null;
    len = 0; for (let i = 2; i < 10; i++) len = len * 256 + buf[i];
    off = 10;
  }
  let mk = null;
  if (masked) { if (buf.length < off + 4) return null; mk = buf.subarray(off, off + 4); off += 4; }
  if (buf.length < off + len) return null;
  const payload = buf.slice(off, off + len);
  if (mk) for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3];
  return { fin, opcode, payload, rest: buf.slice(off + len) };
}

/* origin -> browser over the raw tunnel: parse frames off the stream and
 * forward through the pair that relayRoom ALREADY answered (v0.0.142j — the
 * 101 + accept happen in relayRoom before any leg dials, so this is only
 * the origin-side half of the bridge). Client -> origin frames are NOT
 * handled here: relayRoom's pushUp owns that direction through the shared
 * writer (client-role masking, serialized by the stream). */
function tunnelPump({ sock, writer, reader, pend }, server, ctx, via, closeClient, isDead) {
  let lastErr = '';
  (async () => {
    let buf = pend && pend.length ? pend : new Uint8Array(0);
    let frag = null; // { opcode, parts: [] } while a fragmented message is open
    const deliver = (opcode, payload) => {
      if (opcode === 1) { try { server.send(utf8(payload)); } catch (e) {} return; }
      if (opcode !== 2) return;
      if (payload.length >= 2 && payload[0] === 0x0b) {
        try { lastErr = utf8(payload.slice(1)); } catch (e) {} // the origin's own words (v0.0.94 contract)
      }
      try { server.send(payload); } catch (e) {}
    };
    try {
      while (true) {
        for (;;) {
          const f = wsFrameTry(buf);
          if (!f) break;
          buf = f.rest;
          if (f.opcode === 8) {
            let code = 1005, reason = '';
            if (f.payload.length >= 2) {
              code = (f.payload[0] << 8) | f.payload[1];
              reason = utf8(f.payload.slice(2));
            }
            if (lastErr) { code = 4500; reason = lastErr.slice(0, 120); }
            else if (code !== 1000 && !reason) { code = 4500; reason = 'tar-relay: origin closed the tunnel socket (no reason)'; }
            relayNote(ctx, via, 'close', 0, 'code=' + code + ' ' + String(reason).slice(0, 100));
            closeClient(code, reason);
            return;
          }
          if (f.opcode === 9) { try { writer.write(wsFrameEncode(10, f.payload, true)).catch(() => {}); } catch (e) {} continue; }
          if (f.opcode === 10) continue;
          if (f.opcode === 0 || f.opcode === 1 || f.opcode === 2) {
            if (frag || !f.fin) {
              if (f.opcode !== 0) frag = { opcode: f.opcode, parts: [f.payload] };
              else if (frag) {
                frag.parts.push(f.payload);
                if (!f.fin) continue;
                const whole = bytesConcatN(frag.parts);
                const op = frag.opcode; frag = null;
                deliver(op, whole);
              }
              continue;
            }
            deliver(f.opcode, f.payload);
          }
        }
        const r = await reader.read();
        if (r.done) {
          if (!isDead()) relayNote(ctx, via, 'down', 0, 'origin EOF on the tunnel with no close frame');
          closeClient(4500, 'tar-relay: origin EOF on the tunnel with no close frame');
          return;
        }
        buf = bytesConcat(buf, r.value);
        if (buf.length > 33554432) {
          relayNote(ctx, via, 'down', 0, 'runaway frame buffer (32MB)');
          closeClient(4500, 'tar-relay: runaway frame buffer (32MB)');
          return;
        }
      }
    } catch (e) {
      const why = 'tunnel read error: ' + String((e && e.message) || e).slice(0, 90);
      if (!isDead()) relayNote(ctx, via, 'down', 0, why);
      closeClient(4500, 'tar-relay: ' + why);
    }
  })();
}
function bytesConcatN(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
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
        // v0.0.142i: exact BYTE length (the old .length counted UTF-16 code
        // units and under-reported every build that carries multibyte
        // comments — the 142h status said 141756 while the asset was
        // 142241 bytes, which read as a stale deploy for nothing).
        modBytes: new TextEncoder().encode(modText).length,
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
  // v0.0.142i: the relay ring + client join traces from the cache-backed
  // store (cross-isolate truth), falling back to this isolate's rings. A
  // status visit now sees the notes its own isolate never served.
  let relayOut = RELAY_LOG.slice();
  let matchmakeOut = MATCHMAKE_LOG.slice();
  let traceOut = DIAG_TRACES.slice();
  try {
    const c = await caches.default.match(DIAG_URL);
    if (c) {
      const d = await c.json();
      if (Array.isArray(d.relay) && d.relay.length >= relayOut.length) relayOut = d.relay.slice(-12);
      if (Array.isArray(d.matchmake) && d.matchmake.length >= matchmakeOut.length) matchmakeOut = d.matchmake.slice(-8);
      if (Array.isArray(d.traces) && d.traces.length) traceOut = d.traces.slice(-6);
    }
  } catch (e) {}
  out.relayLog = relayOut;
  out.matchmakeLog = matchmakeOut;
  out.clientTrace = traceOut;
  return new Response(JSON.stringify(out, null, 2), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
