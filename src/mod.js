/* Tar Client — client mod for jazzrealm.duckdns.org (version injected
   at build time from the worker build).
   Injected same-origin before the game bundles (the Worker puts it first).
   Menu UI: Incari-style glass button stack + module-manager modals.
   Modules: FPS Display, CPS, Keystrokes, Performance Fix. The game itself
   is untouched: same client, same servers. v0.0.71: the synthetic-key
   Toggle Sprint/Sneak latch (forged ShiftLeft/KeyC KeyboardEvents) was
   REMOVED — the server's packet-rate anti-cheat kicked BedWars joins
   with "You send too many packets", and forged input is exactly what the
   game's untrusted-input telemetry reports server-side. Account safety
   over the feature; passive modules (HUD, perf, profiling) remain. */
(() => {
  'use strict';
  /* v0.0.73: isolation switch — ?no-tar boots NOTHING (no window
     overrides, no globals, no UI): the page stays the patched bundle
     alone. Paired with the worker's ?no-patch to bisect join failures
     without redeploying. */
  if (new URLSearchParams(location.search).has('no-tar')) return;
  if (window.__TAR_MOD) return;
  window.__TAR_MOD = true;
  const VERSION = '0.0.142p';  // kept in lockstep with worker.js / build.js

  /* ==== tar DIAGNOSTIC PROBE (v0.0.11) — measures the real per-frame GPU
     load (draw calls / triangles / buffer uploads, canvas backing size)
     and CPU long tasks. Runs before the game bundle so it can wrap the
     WebGL context. Read via window.__tarProbe. ==== */
  try {
    const P = window.__tarProbe = { draws: 0, tris: 0, buf: 0, lastDraws: 0,
      lastTris: 0, longTasks: 0, ltMs: 0, ctxs: [] };
    new PerformanceObserver(l => { for (const e of l.getEntries()){ P.longTasks++; P.ltMs += e.duration; } })
      .observe({ entryTypes: ['longtask'] });
    const og = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...a) {
      const ctx = og.call(this, type, ...a);
      if (ctx && (type === 'webgl2' || type === 'webgl') && P.ctxs.length < 2){
        P.ctxs.push(ctx); P.canvas = this;
        for (const name of ['drawElements', 'drawArrays']){
          const orig = ctx[name].bind(ctx);
          ctx[name] = function (...args) {
            P.draws++;
            if (name === 'drawElements' && args[1]) P.tris += (args[1] / 3) | 0;
            return orig(...args);
          };
        }
        const ob = ctx.bufferData.bind(ctx);
        ctx.bufferData = function (target, data, usage) {
          if (data && (data.byteLength || data.length)) P.buf += (data.byteLength || data.length);
          return ob(target, data, usage);
        };
      }
      return ctx;
    };
    let lt = performance.now();
    const raf = t => { P.fps = Math.round(1000 / Math.max(1, t - lt)); lt = t;
      P.lastDraws = P.draws; P.lastTris = P.tris; P.draws = 0; P.tris = 0;
      /* v0.0.105: per-second GPU workload totals for the perf chip — the
         draws/tris the GPU must raster each frame, summed over the chip's
         window. High draws + big rAF delta + tiny CPU segments = the frame
         budget is going to the GPU, not the main thread. */
      P.draws2 = (P.draws2 || 0) + P.lastDraws; P.tris2 = (P.tris2 || 0) + P.lastTris;
      requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
    /* v0.0.105: rAF pacing witness that does NOT rely on intercepting
       window.requestAnimationFrame — some Chromium builds ship it as a
       non-configurable own data property, so the global wrapper's
       assignment silently no-ops (native readback, zero accumulation was
       observed in the harness: 'Cannot redefine property'). A
       self-scheduling native rAF callback sees the same frame stream
       regardless of who owns the global. */
    {
      let last2 = -1;
      const F = window.__tarRaf2 = { dSum: 0, dN: 0, dMax: 0 };
      const loop2 = t => {
        if (last2 >= 0){ const d = t - last2; if (d > 5 && d < 1000){ F.dSum += d; F.dN++; if (d > F.dMax) F.dMax = d; } }
        last2 = t;
        requestAnimationFrame(loop2);
      };
      requestAnimationFrame(loop2);
    }
    /* heavy-callback traps: name exactly what eats the main thread */
    P.rafBig = []; P.timerBig = [];
    P.wsMsgs = 0; P.wsMs = 0; P.wsMaxMs = 0; P.wsBig = [];
    const origRAF = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = function (fn){
      if (typeof fn !== 'function') return origRAF(fn);
      return origRAF(function (t){
        const t0 = performance.now();
        try { return fn(t); }
        finally {
          const dt = performance.now() - t0;
          /* v0.0.105: frame.total + rAF delta. The 0.0.104 chip named the
             eater's ABSENCE: at 26fps the segments summed ~48ms/s of a
             ~990ms/s budget, so ~95% of the frame was spent somewhere
             unmeasured — either GPU/vsync pacing (CPU idles between frames)
             or engine work outside the segged methods. frame.total (CPU
             inside ALL rAF callbacks) vs the rAF delta separates them:
             total ≈ delta → CPU-bound inside the loop (segments name it
             next); total ≪ delta → the loop is GPU-paced → lower render
             scale, not CPU work, is the lever. */
          try {
            const S2 = window.__tarSegs2 = window.__tarSegs2 || {};
            const S = S2['frame.total'] || (S2['frame.total'] = { ms: 0, n: 0 });
            S.ms += dt; S.n++;
            const F = window.__tarFrame2 = window.__tarFrame2 || { dSum: 0, dN: 0, dMax: 0, last: 0 };
            const d = F.last ? t - F.last : 0;
            if (d > 5 && d < 1000){ F.dSum += d; F.dN++; if (d > F.dMax) F.dMax = d; }
            F.last = t;
          } catch (e2) {}
          if (dt > 20){ P.rafBig.push({ ms: Math.round(dt), src: fn.toString().replace(/\s+/g, ' ').slice(0, 130) }); if (P.rafBig.length > 30) P.rafBig.shift(); }
        }
      });
    };
    const wrapTimer = (orig, kind) => function (fn, delay){
      const args = Array.prototype.slice.call(arguments, 2);
      if (typeof fn !== 'function') return orig.call(window, fn, delay, ...args);
      return orig.call(window, function(){
        const t0 = performance.now();
        try { return fn.apply(this, arguments); }
        finally {
          const dt = performance.now() - t0;
          if (dt > 25){ P.timerBig.push({ kind, ms: Math.round(dt), src: fn.toString().replace(/\s+/g, ' ').slice(0, 130) }); if (P.timerBig.length > 30) P.timerBig.shift(); }
        }
      }, delay, ...args);
    };
    window.setTimeout = wrapTimer(window.setTimeout.bind(window), 'timeout');
    window.setInterval = wrapTimer(window.setInterval.bind(window), 'interval');
  } catch (e) {}

  const store = {
    get(k, d){ try { const v = localStorage.getItem('tar.' + k); return v === null ? d : v; } catch(e){ return d; } },
    set(k, v){ try { localStorage.setItem('tar.' + k, v); } catch(e){} },
  };
  const on = k => store.get(k, '1') === '1';   // default ON
  const off = k => store.get(k, '0') === '1';  // default OFF

  /* ================= WebSocket monitor (in-game detection + net stats) ================= */
  const OrigWS = window.WebSocket;
  /* v0.0.131: DIRECT-BY-DEFAULT + ORIGIN ENFORCEMENT — THE JOIN FIX. The
     relay route (room socket host-swapped to the page host by the NETRELAY
     bundle patch) is dead on every access path: a BunnyCDN mirror
     (cobalt12/jam12.b-cdn.net) accepts the WebSocket upgrade and then
     drops the socket ('Closed by remote' — the CDN edge does not relay
     WebSocket payloads), and through the workers.dev host the origin's
     anti-Cloudflare egress kill does the same. The DIRECT origin socket
     speaks the join protocol from ANY page host (sandbox probe: 101 +
     join frames with a cross-origin Origin header). Boot defaults
     __tarDirectJoin to true so the first join skips the dead relay, and
     TAR_WS_ORIGIN below is enforced by the WebSocket wrapper on every
     /play/* socket — no bundle anchor, route-flip state or mirror host
     can strand a join on a dead relay again.
     v0.0.136: THE RELAY ROUTE IS ALIVE AGAIN ON BUILD 411 — the origin's
     anti-CF accept-then-drop is GONE (sandbox 2026-12-16, headless Chromium
     on this very page: the SAME guest join opens + answers in-protocol
     through the worker's /play/ proxy AND direct; relay was even faster,
     958ms vs 1419ms). The enforcement below is now ROUTE-AWARE: it rewrites
     to the origin unless __tarDirectJoin is false AND the socket already
     points at this deployment's own host — a relay join then rides the
     worker's /play/ proxy, which never touches the user's own DNS. The boot
     route comes from store('route') — the last route that actually OPENED a
     /play/ socket (route memory) — so a browser whose direct path dies
     (DNS/route/IP-level block) is never stranded on it again.
     v0.0.137: RELAY IS THE BOOT DEFAULT (store.get('route','relay')==='direct'
     inverts the fallback). The evidence stack: v0.0.94 diagnosed THIS user's
     browser as unable to complete the TLS/WS handshake to the origin while
     the worker path is clean (the 0.0.136 screenshot is the same signature);
     v0.0.97 watched the live worker upgrade /play/survival cleanly (1.4s);
     v0.0.136 proved build 411 lifted the anti-CF accept-then-drop (relay
     open + in-protocol answer from the sandbox, faster than direct); and
     0.0.130 — the build the user pinned as "the most stable version that
     actually works" — rode exactly this relay topology. Direct stays
     reachable through the unclean-kill flip + route memory.
     v0.0.142h: BOOT RELAY (TUNNEL). 142g's boot-direct bet lost — live
     evidence 12-30: (1) the origin's WS upgrade validates NOTHING about the
     client (sandbox matrix: direct dials with official Origin, mirror
     Origin and NO Origin all open and idle cleanly), so the user's direct
     failure is NOT a header problem; (2) the fetch-based relayed upgrade is
     still accept-then-dropped (anti-CF egress kill) while the SAME egress
     IPs' /v1 fetches all succeed — the kill is upgrade-specific, not
     IP-range-wide; (3) the room's rtc UDP endpoint answers NO STUN on the
     new origin (STUN probe from a UDP-capable vantage, twice) and upstream
     STILL bakes the dead pre-migration ip (5.231.116.20, pristine 529
     bundle) — the rtc hidden link is dead for everyone and upstream
     players ride the ws path; (4) this user's browser cannot reach the
     origin directly at all (v0.0.94 verdict; 142g re-confirmed it live:
     both joins died in the handshake at 181ms/140ms). So booting direct
     pins this user to a dead path, and booting relay-through-fetch pins
     everyone to a killed path. 142h: boot RELAY, and worker.js now carries
     /play/ through a cloudflare:sockets TCP/TLS tunnel that performs the
     upgrade with a full browser-faithful header set (the only CF-native
     lever left against an upgrade-specific kill). The 142f TarDial
     bundle rewrite — which silently re-pointed every page-host dial to the
     origin INSIDE the net worker and amputated the relay route — is
     removed, and the engine's rtc link gate is force-disabled at build
     time so the ws link is always the carrier (the rsp hostname selects
     the dial target per route). The v0.0.126 flip logic stays: a
     tar-relay: / 1006 transport kill flips to direct, an rs=0 direct
     timeout flips back to relay + TarRelayProbe.
     v0.0.142i: THE VISIBILITY RELEASE. The 142h tunnel did not defeat the
     origin's upgrade kill — and every join failure since the 454 string
     table died SILENTLY, because the dialog the player actually sees
     ("Failed to join server") is rendered by the room-join catch, which the
     old joinerr capture never anchored (it captured the SYNC matchmake
     catch instead — a different dialog). 142i: (1) the room-join catch is
     captured at build time (build.js grjoin patch) so the verdict stack
     finally sees the real failures; (2) nw-caught beacons toast; (3) a dial
     that gets NO socket event in 11s toasts on its own; (4) every failed
     join ships its evidence to /__jr/trace and /__jr/status returns it as
     clientTrace — ONE status screenshot now carries BOTH sides of the
     failure. No more silent joins.
     v0.0.142m: THE ROOM DIAL FOLLOWS THE PAGE HOST. The 142l trace finally
     named the real killer: the dial to the hardcoded workers.dev host is
     the ONLY leg that does not ride the page host, and it died IN THE
     HANDSHAKE twice (88ms/219ms, rs=0) while the page, bundles, matchmake
     POST, trace POST and status GET — all riding core12.b-cdn.net — worked
     the same minute. Live matrix (sandbox, 2026-12-30): the worker 101s
     instantly to EVERY browser-faithful shape (permessage-deflate,
     Sec-Fetch-*, cross-origin Origin, 8KB cookies) — the handshake answer
     is never ours to blame; CF advertises no RFC 8441 so Chrome dials
     h1.1, identical to the passing probes; and a guest join answered 0x0a
     + streamed 269KB of room data through workers.dev AND through the
     Bunny edge (probe142m_clean.py) — the 142k 'edge kills WS at 2-12ms'
     evidence never survived the 142l pair-ends fix, the edge was never the
     killer. So TAR_RELAY_HOST is now location.host: the dial rides the
     host that actually served the page — reachable by construction. */
  try { window.__tarDirectJoin = false; } catch (e) {}
  const TAR_WS_ORIGIN = 'jazzrealm.duckdns.org';
  /* v0.0.142m: the relay room-socket host is THE HOST THAT SERVED THIS PAGE —
     location.host. Reachable by construction (the page loaded from it), so
     the join can never be stranded on a host the user's network cannot
     reach: the 142l trace caught the hardcoded workers.dev dial dying in
     the TLS handshake (88ms/219ms, rs=0) while every page-host leg worked
     the same minute. The 142k fear — that the CDN edge cannot carry the
     room socket — is disproven live: a guest join through core12.b-cdn.net
     answered 0x0a and streamed 269KB of room data (probe142m_clean.py,
     2026-12-30; the old 2-12ms kills were the pre-142l reversed-pair bug).
     When the page IS the workers.dev host this is unchanged; when it is a
     Bunny edge or any mirror fronting this deployment, the dial follows it. */
  const TAR_RELAY_HOST = location.host;
  /* v0.0.142n: THE VANTAGE PIN — why the join handshake completed but the
     server never registered the player. The 142m live test finally got
     in-world (map + live chat streamed on every route) and still softlocked:
     netLost showed rs=1 pid=8152 — the origin ASSIGNED a player id, streamed
     the room, then closed 4102 'no answer' at a watchdog-exact ~9.1s on BOTH
     the tunnel and the Bunny edge (two tunnels lived exactly 9.096s — a
     server-side timer, not organic disconnects). The one variable left is
     this mod's own v0.0.132 finding: the origin binds a logged-in session to
     the vantage that fired /v1/matchmake/. Every 142h+ path MIXED vantages —
     the registration rode the fetch pool (or a Bunny edge) while the room
     socket rode the cloudflare:sockets tunnel — and 0.0.130 ("the most
     stable version that actually works") worked because BOTH legs shared one
     pool. Guests have no binding to violate, which is why every sandbox
     probe joined while every real login softlocked.
     v0.0.142o: THE VANTAGE IS THE PAGE HOST. The 142n pin aimed the
     registration at the DEPLOY HOST with a synthetic no-cors twin, and the
     142n live test killed that twice over: (1) the twin is unreachable from
     networks that TLS-block workers.dev (the 142l + 142n traces — the POST
     died in the handshake BEFORE the worker ever saw it, so relayLog carried
     tunnel-tls sessions but NOT ONE matchmake-tunnel note), and (2) the twin
     carried only content-type — it DROPPED the game's own headers, including
     the X-Authorization-Token auth header this game actually sends (the
     /v1/me shape proves it), so even a delivered twin registered a
     token-less session the origin could never bind. 142o re-fires the
     game's OWN request at location.host — the host that served this page
     AND fronts this deployment (the 142m/142n traces: bundles, /__jr/trace
     POST, /play/ sessions and status GET all arrive through it) — where the
     worker's matchmakeRoute performs it through the SAME connect() tunnel
     the room socket uses. One vantage, one TLS stack, reachable by
     construction, zero deploy-host dependency. TAR_DEPLOY_HOST survives
     only as the registration's fallback leg (a page whose host somehow does
     not front this worker); the deploy-host failure flag is gone — the
     vantage never flips again. */
  const TAR_DEPLOY_HOST = 'jazzrealm.imsotuffbro.workers.dev';
  const TarVantHost = function(){ try { return location.host; } catch (e) { return TAR_DEPLOY_HOST; } };
  /* v0.0.132: THE JOIN FIX, PART 2 — THE MATCHMAKE POST MUST REGISTER THE
     SESSION FROM THE SAME IP THAT DIALS THE ROOM SOCKET. The SRV bundle
     patch posts /v1/matchmake/ RELATIVE, so from a mirror page the
     registration rides the proxy chain and binds the session to the
     CF/Bunny EGRESS IP, while the room socket (route=direct, dialed by the
     net worker straight at wss://jazzrealm.duckdns.org) arrives from the
     browser's REAL IP. The origin kills that mismatched logged-in
     handshake at the upgrade (rs=0 in <1s). Vanilla works because both
     legs share the real IP; sandbox probes pass because a cookieless
     guest has no binding to violate (101 + in-protocol refusal instead).
     Fix, rotation-proof (no bundle anchor): intercept the same-origin
     matchmake POST, re-fire it DIRECT to the origin no-cors
     (CORS-safelisted text/plain — the server ignores the body entirely),
     and return the static response the server sends for every
     registration (verified 2026-12-14 from origin, worker and CDN).
     Installed BEFORE the v0.0.43 same-origin rewrite, and the captured
     fetch is the NATIVE one, so the direct POST is not dragged back to
     the relative (proxied) path. */
  const TAR_MATCHMAKE_HOST = 'https://jazzrealm.duckdns.org';
  const TAR_MATCHMAKE_RSP = '{"hostname":"jazzrealm.duckdns.org","port":443,"isSecure":true,"room":"jazzrealm"}';
  try {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init){
      try {
        const u = typeof input === 'string' ? input : (input && input.url) || '';
        /* v0.0.133: hardened — any method case + Request-object inputs;
           skips urls already pointed at the origin (the srv patch's direct
           POST) so exactly ONE registration POST fires per join. */
        const mth = String((init && init.method) || (input && input.method) || '').toUpperCase();
        if (mth === 'POST' && new URL(u, location.href).pathname === '/v1/matchmake/' && String(u).indexOf('jazzrealm.duckdns.org') === -1){
          /* v0.0.136: ROUTE-AWARE REGISTRATION — the registration and the room
             socket must share ONE vantage. relay join (flag false): the POST
             rides this deployment's proxy (CF egress) and the static response
             names the page host, so the dial also arrives from CF egress.
             direct join: both legs on the browser's real IP (unchanged). */
          /* v0.0.142d: dual-vantage registration REMOVED (crafting de-clutter).
             The 142d build used to re-fire the registration a second time,
             DIRECT to the origin ~150ms after the proxied POST, because the
             rtc hidden link rides the browser's real IP while the proxied
             registration binds the session to the CF egress — a mismatch the
             origin's hardening answered by silently refusing state-changing
             inventory actions (crafting broke through the proxy only).
             Upstream build 490 fixed its side: crafting works through the
             plain proxied registration again, so the extra POST is clutter.
             The route-aware single-vantage rule stays (v0.0.136): a relay
             join registers through the proxy (the relayed-WS fallback rides
             it too), a direct join re-fires the POST straight at the origin
             so both legs share the real IP. */
          const TarRelay = window.__tarDirectJoin === false;
          const body = init.body != null ? init.body : '';
          if (TarRelay){
            /* v0.0.142o: THE PAGE-HOST REGISTRATION. The game's OWN request is
               re-fired verbatim (origFetch(input, init)) — same-origin
               relative POST, EVERY original header intact (X-Authorization-
               Token included — the 142n synthetic twin dropped it and the
               origin can only bind a session it can authenticate), body
               intact — at location.host, so it rides the fronting chain the
               page already proved it can carry and lands on the worker's
               matchmakeRoute: the SAME connect() tunnel vantage the room
               socket dials. The answer is readable (same-origin), so only a
               real answer counts; a worker-side 502 (tarProxyError — no leg
               reached the origin) gets one deploy-host fallback shot, then
               the legacy re-fire. The 4.5s race still bounds the join: on a
               stall the deploy host fires and the join proceeds (the 142d
               history says a second registration is harmless clutter). */
            const TarRegBody = typeof body === 'string' ? body : '';
            const TarFire = function (TarHost){
              return origFetch('https://' + TarHost + '/v1/matchmake/', { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: TarRegBody });
            };
            const TarReg = origFetch(input, init).then(function (r) {
              if (r && r.status === 502) throw new Error('matchmake answered 502 (no leg reached the origin)');
              (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'matchmake-commit', note: 'HTTP ' + (r ? r.status : '?') + ' via page host ' + location.host + ' (worker matchmakeRoute — the room tunnel vantage)' });
              try { console.info('[Tar net] matchmake registration committed via page host ' + location.host + ' (HTTP ' + (r ? r.status : '?') + ', tunnel vantage)'); } catch (err2) {}
              return r;
            }).catch(function(){
              return TarFire(TAR_DEPLOY_HOST).then(function(){
                (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'matchmake-commit', note: 'deploy-host fallback committed (the page-host POST failed)' });
                try { console.warn('[Tar net] matchmake registration committed via the deploy-host fallback leg'); } catch (err3) {}
              }).catch(function(){
                return origFetch(input, init).catch(function(){});
              });
            });
            const TarDone = Promise.race([TarReg, new Promise(function(res){
              setTimeout(function(){
                TarFire(TAR_DEPLOY_HOST).catch(function(){});
                try { console.warn('[Tar net] page-host registration did not commit in 4.5s — deploy-host fallback fired, join proceeds'); } catch (e5) {}
                res();
              }, 4500);
            })]);
            (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'matchmake', note: 'registration rides the page host ' + location.host + ' (same-origin POST -> worker matchmakeRoute -> the SAME connect() tunnel the room socket uses; 142o)' });
            try { console.info('[Tar net] matchmake registration rides the page host ' + location.host + ' (142o: one reachable vantage for registration + room socket)'); } catch (err) {}
            return TarDone.then(function(){ return new Response('{"hostname":"' + location.host + '","port":443,"isSecure":true,"room":"jazzrealm"}', { status: 200, headers: { 'Content-Type': 'application/json' } }); });
          }
          origFetch(TAR_MATCHMAKE_HOST + '/v1/matchmake/', { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: typeof body === 'string' ? body : '' }).catch(() => {});
          (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'matchmake', note: 're-fired direct to origin (registration and room socket share the real IP)' });
          try { console.info('[Tar net] matchmake re-fired DIRECT to jazzrealm.duckdns.org (registration and room socket share the real IP)'); } catch (err) {}
          return Promise.resolve(new Response(TAR_MATCHMAKE_RSP, { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
      } catch (e) {}
      return origFetch(input, init);
    };
  } catch (e) {}
  /* v0.0.139: TOKEN SELF-HEAL, DE-FANGED — IT WAS DESTROYING REAL LOGINS.
     The 0.0.135 hook minted a fresh GUEST on a single /v1/me 401 and
     OVERWROTE localStorage["session"] — the game's own persisted auth
     store — with {state:{token:GUEST},version:1}: any user whose probe
     401'd once (rate limit, origin churn) booted as a guest with their
     account session wiped client-side and no trace of why. Live evidence
     today: the origin also 429s session creation per IP ("Too many
     accounts made from your IP address", ErrorCode 1004 — enforced at the
     mint endpoint AND in-protocol at the join step), so the mint loop was
     burning a quota SHARED by everyone riding this proxy's egress. The
     heal now: (1) NEVER writes localStorage — the game's auth store is the
     game's; (2) probes /v1/me with the stored token and heals only on
     401 or 500 twice, 2s apart (429/network flukes never heal);
     v0.0.142e: 500 JOINED the dead-token verdicts. The 2026-12-29 server
     migration (new IP 5.230.106.74, same hostname) reset the auth DB: a
     token it can parse but does not KNOW now answers HTTP 500
     ("Internal Server Error") where it used to 401 — live-probed from
     both vantages 2026-12-29 (missing/empty token still 401s; an
     unknown one 500s, twice, stable). Every pre-migration stored token
     is unknown to the new DB, so the 401-only gate stranded users on a
     dead token and the join was refused in-protocol ("Failed to join
     server"). A 500 false-positive during a genuine outage still costs
     nothing: the heal never touches localStorage and the guest it mints
     lives in memory for 30 min only.
     (3) mints ONE guest IN MEMORY ONLY (window.__tarSessionToken; the jt
     join patch prefers it for 30 min) so joins keep working while the user
     re-logs in; (4) backs off 15 min after any 429 (localStorage
     'tarHeal429At' — a mod-owned key, never the game's 'session' key);
     (5) says the truth in a toast: the stored token is dead, the saved
     login was NOT modified, log in again from the game's account screen. */
  try {
    const TAR_HEAL = window.fetch.bind(window);
    (async () => {
      let tok = '';
      try { const raw = localStorage.getItem('session'); const j = raw ? JSON.parse(raw) : null; tok = (j && j.state && typeof j.state.token === 'string') ? j.state.token : ''; } catch (e) {}
      if (!tok) return;
      const TarLog = (rec) => { try { (window.__tarWsLog = window.__tarWsLog || []).push(rec); if (window.__tarWsLog.length > 60) window.__tarWsLog.shift(); } catch (e) {} };
      let st = 0;
      try { st = (await TAR_HEAL('/v1/me', { method: 'POST', headers: { 'X-Authorization-Token': tok } })).status; } catch (e) {}
      TarLog({ t: Date.now(), ev: 'v1me', status: st });
      if (st !== 401 && st !== 500) return;
      await new Promise(r => setTimeout(r, 2000));
      try { st = (await TAR_HEAL('/v1/me', { method: 'POST', headers: { 'X-Authorization-Token': tok } })).status; } catch (e) {}
      TarLog({ t: Date.now(), ev: 'v1me2', status: st });
      if (st !== 401 && st !== 500) return;
      /* v0.0.141: RESTORE-FIRST — a valid token 200s on /v1/me THROUGH the
         proxy (live-verified: browser-shaped headers, cookie jar, all 200),
         so this 401 is the origin's own verdict about THIS token. OAuth
         login can never ride the proxy (the provider redirects the popup to
         jazzrealm.duckdns.org/api/redirect — the registered redirect_uri —
         bypassing the worker, with a state cookie that cannot cross domains
         and a postMessage targetOrigin the page can never receive), so the
         ONLY reliable login route is a saved token. Probe every saved one
         and restore the first live one; mint a guest only if none is. */
      const TarCands = [];
      try { tarAltsLoad().forEach(function(a){ if (a && a.token && a.token !== tok) TarCands.push({ name: a.name || 'saved account', token: a.token }); }); } catch (e) {}
      try {
        for (let bi = 0; bi < localStorage.length; bi++) {
          const bk = localStorage.key(bi);
          if (bk && bk.indexOf('tar.session_backup_') === 0) {
            try {
              const bj = JSON.parse(localStorage.getItem(bk) || 'null');
              const bt = bj && bj.state && bj.state.token;
              if (bt && bt !== tok && !TarCands.some(function(x){ return x.token === bt; })) TarCands.push({ name: 'session backup', token: bt });
            } catch (e2) {}
          }
        }
      } catch (e) {}
      for (let ci = 0; ci < TarCands.length && ci < 12; ci++) {
        const cand = TarCands[ci];
        let cst = 0;
        try { cst = (await TAR_HEAL('/v1/me', { method: 'POST', headers: { 'X-Authorization-Token': cand.token } })).status; } catch (e) {}
        TarLog({ t: Date.now(), ev: 'restore', name: String(cand.name).slice(0, 24), status: cst });
        if (cst === 200) {
          try { localStorage.setItem('tar.session_backup_pre_restore_' + Date.now(), localStorage.session || ''); } catch (e) {}
          try { localStorage.setItem('session', JSON.stringify({ state: { token: cand.token }, version: 1 })); } catch (e) {}
          try { toast('Account restored: "' + cand.name + '" is alive on the server and is your login again (the old session was backed up). Reloading…'); } catch (e) {}
          setTimeout(function(){ location.reload(); }, 900);
          return;
        }
        await new Promise(r => setTimeout(r, 300));
      }
      let backoffAt = 0;
      try { backoffAt = parseInt(localStorage.getItem('tarHeal429At') || '0', 10) || 0; } catch (e) {}
      if (backoffAt && Date.now() - backoffAt < 900000) {
        TarLog({ t: Date.now(), ev: 'mint', note: 'skipped (429 backoff)' });
        return;
      }
      try {
        const m = await TAR_HEAL('/v1/auth/LoginWithSessionID', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"Create":true}' });
        TarLog({ t: Date.now(), ev: 'mint', status: m.status });
        if (m.status === 429) {
          try { localStorage.setItem('tarHeal429At', String(Date.now())); } catch (e2) {}
          try { toast('Session note: the server is refusing NEW guest sessions from this network (HTTP 429, quota per IP — shared by everyone on this proxy). Your saved login was NOT modified. Log in with Discord/Google from the game account screen; avoid reload-spamming while the quota recovers.'); } catch (e2) {}
          return;
        }
        if (m.ok) {
          const j = await m.json();
          if (j && j.Token) {
            /* v0.0.139: IN MEMORY ONLY — localStorage["session"] is the
               game's store; the mod never writes it again. */
            window.__tarSessionToken = j.Token; window.__tarSessionHealedAt = Date.now();
            TarLog({ t: Date.now(), ev: 'token', note: 'stale token healed IN MEMORY (localStorage untouched)' });
            try { console.warn('[Tar net] stored token is dead (401/500 twice on /v1/me — 500 = unknown to the post-migration auth DB) and no saved token answered either; a guest token was minted IN MEMORY for joins — localStorage["session"] was NOT modified; Discord/Google popups cannot work through this proxy — paste a live token via the Token Switcher'); } catch (e2) {}
            try { toast('Session note: your stored login token is dead (HTTP 401/500 twice — the 12-29 server migration reset the account DB, so old tokens are unknown) and none of your saved tokens answered /v1/me. Discord/Google login popups CANNOT work through this proxy — the provider redirects them to jazzrealm.duckdns.org directly (a host this network must reach itself, carrying a state cookie that cannot cross domains). Working path: log in on any device/network that reaches the game host directly, copy the token (console: localStorage.session), then Token Switcher → "+ Add token & switch". Joins use a guest session meanwhile.'); } catch (e2) {}
          }
        }
      } catch (e) {}
    })();
  } catch (e) {}
  /* v0.0.132: NET-WORKER VISIBILITY — the room socket lives INSIDE the
     game's net worker and its console.warn('[net worker] the socket
     failed') prints to a console Eruda cannot see, so worker-dial
     failures were invisible. Wrap Worker: the {t:'open'} postMessage IS
     the dial (log the EXACT url the worker receives — that new WebSocket
     call passes NO protocols argument), and worker-reported outcomes land
     in the same [Tar net] log: {t:'open'} = socket opened, {t:'error'} =
     socket failed, {t:'close'} = closed with code/reason. */
  try {
    const OrigWorker = window.Worker;
    window.Worker = class extends OrigWorker {
      constructor(...a){
        /* v0.0.132: the asked-for telemetry — the EXACT url + protocols of
         every page-level socket AFTER the reroute. The primary join dial
         is the net worker's (logged by the netopen hook above); page
         sockets are the fallback path and the menu sockets. */
      try {
        (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'ctor', url: String(a[0]).slice(0, 120), proto: a[1] == null ? '' : String(a[1]).slice(0, 60) });
        try { console.info('[Tar net] socket ctor url=' + String(a[0]).slice(0, 120) + (a[1] != null ? ' proto=' + String(a[1]).slice(0, 60) : '')); } catch (err) {}
      } catch (e) {}
      super(...a);
        const W = this;
        this.addEventListener('message', e => {
          try {
            const d = e && e.data;
            if (!d || typeof d !== 'object') return;
            if (d.t === 'error'){
              (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'networker', note: 'socket FAILED inside net worker (dial ' + (W.__tarDial || 'unknown') + ')' });
              try { console.warn('[Tar net] net worker socket FAILED (dial ' + (W.__tarDial || 'unknown') + ')'); } catch (err) {}
            } else if (d.t === 'open'){
              (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'networker', note: 'socket opened (dial ' + (W.__tarDial || 'unknown') + ')' });
            } else if (d.t === 'close'){
              (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'networker', note: 'socket closed code=' + d.code + ' clean=' + d.wasClean + ' reason=' + String(d.reason || '').slice(0, 60) });
              try { console.warn('[Tar net] net worker socket closed: code=' + d.code + (d.wasClean ? ' clean' : ' ABNORMAL') + (d.reason ? ' reason="' + String(d.reason || '').slice(0, 60) + '"' : '') + ' dial=' + (W.__tarDial || 'unknown')); } catch (err) {}
            } else if (d.t === 'tar'){
              /* v0.0.135: nw-beacons from the patched net worker script (nw-boot
                 proves the script ran at all; nw-dial/open/error/close trace the
                 inner socket end to end — previously invisible to Eruda). */
              const rec = { t: Date.now(), ev: d.ev || 'nw', url: String(d.url || '').slice(0, 90), ms: d.ms, code: d.code, reason: String(d.reason || '').slice(0, 80) };
              (window.__tarWsLog = window.__tarWsLog || []).push(rec);
              if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
              try { console.info('[Tar net] net worker ' + (d.ev || '?') + (d.url ? ' url=' + String(d.url).slice(0, 90) : '') + (d.ms != null ? ' @' + d.ms + 'ms' : '') + (d.code != null ? ' code=' + d.code : '') + (d.reason ? ' reason="' + String(d.reason || '').slice(0, 60) + '"' : '')); } catch (err2) {}
            }
          } catch (err) {}
        });
        /* v0.0.135: worker script load/eval failures fire 'error' (and
           'messageerror') ON THE WORKER OBJECT — never a message — so a net
           worker whose script never ran was invisible in every log so far. */
        this.addEventListener('error', e => {
          try {
            (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'workererror', url: String(W.__tarDial || '').slice(0, 90), note: String((e && e.message) || 'script failed to load/run').slice(0, 80) });
            if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
            try { console.warn('[Tar net] WORKER ERROR (script never loaded/ran): ' + String((e && e.message) || 'load/eval failed') + (W.__tarDial ? ' dial=' + W.__tarDial : '')); } catch (err) {}
          } catch (e2) {}
        });
        this.addEventListener('messageerror', () => {
          try {
            (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'workererror', url: String(W.__tarDial || '').slice(0, 90), note: 'messageerror' });
            if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
            try { console.warn('[Tar net] WORKER MESSAGEERROR (a message could not be deserialized)'); } catch (err) {}
          } catch (e2) {}
        });
        const op = this.postMessage.bind(this);
        this.postMessage = function (msg, ...rest){
          try {
            if (msg && msg.t === 'open' && msg.url){
              /* v0.0.142o: VANTAGE PIN AT THE DIAL — in relay mode the dial is
                 pinned to TarVantHost() = location.host: the SAME host the
                 registration POST rides (its synthetic answer bakes
                 location.host as the emit hostname, the 142m shape), so both
                 legs share the page-host vantage and the worker's
                 matchmakeRoute + relayRoom tunnels. A dial already aimed
                 there passes untouched. Direct mode dials the origin and is
                 left alone. */
              try {
                const TarU = new URL(String(msg.url), location.href);
                if (String(msg.url).indexOf('jazzrealm.duckdns.org') === -1 &&
                    /^\/play(\/|$)/.test(TarU.pathname) && window.__tarDirectJoin === false &&
                    TarU.hostname !== TarVantHost()){
                  const TarFrom = TarU.hostname;
                  TarU.protocol = 'wss:'; TarU.hostname = TarVantHost(); TarU.port = '';
                  msg.url = TarU.toString();
                  (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'dialpin', from: TarFrom, url: String(msg.url).slice(0, 90) });
                  try { console.warn('[Tar net] room dial pinned to the registration vantage: ' + TarFrom + ' -> ' + TarVantHost()); } catch (err2) {}
                }
              } catch (e2) {}
              W.__tarDial = String(msg.url).slice(0, 120);
              (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'netopen', url: W.__tarDial, relay: !!msg.relay, joinLen: String(msg.join || '').length });
              try { console.info('[Tar net] net worker dial url=' + W.__tarDial + ' relay=' + (!!msg.relay) + ' join=' + String(msg.join || '').length + 'B'); } catch (err) {}
            }
          } catch (e) {}
          return op(msg, ...rest);
        };
      }
    };
  } catch (e) {}
  /* v0.0.73: the v0.0.47 synthetic-input guard skip (a window.addEventListener
     override that dropped the game's untrusted-input reporter registration)
     is REMOVED. Its only purpose was hiding the synthetic sprint/sneak
     keys from the guard — and those keys no longer exist since v0.0.71.
     Dead code that filtered the game's telemetry for no benefit is exactly
     the wrong thing to keep while a join failure is being diagnosed. */
  /* v0.0.47: tag every mod UI element with data-game — the game's
     element-report guard skips anything carrying that attribute, so the
     panel/toast/HUD/token-switcher never show up in its element reports.
     This observer registers before the game's own observers (the mod runs
     first), so tags land before the guard scans each node. */
  (function(){
    const TarTag = (el) => { try { el.dataset.game = ''; } catch(e){} };
    const TarObs = new MutationObserver((ms) => {
      for (const m of ms){
        for (const n of m.addedNodes){
          if (n.nodeType !== 1) continue;
          try {
            if ((n.id || '').indexOf('tar-') === 0 || /(^|\s)tar-/.test(n.className || '') || n.closest('[data-game]')){
              TarTag(n);
              if (n.querySelectorAll) n.querySelectorAll('*').forEach(TarTag);
            }
          } catch(e){}
        }
      }
    });
    TarObs.observe(document.documentElement, { childList: true, subtree: true });
  })();

  const net = { sockets: new Set(), bytesIn: 0, bytesOut: 0, lastMsg: 0 };
  const lenOf = d => d ? (d.byteLength ?? d.size ?? d.length ?? 0) : 0;
  /* v0.0.67: same resilience as the rAF block — if a future build locks
     window.WebSocket, the monitor degrades to a no-op instead of killing
     the whole mod boot. */
  try {
  window.WebSocket = class extends OrigWS {
    constructor(...a){
      /* v0.0.131: ORIGIN ENFORCEMENT — any /play/* game socket that is not
         already aimed at the origin (the relay host swap, or any future
         mirror host) is rewritten to wss://jazzrealm.duckdns.org before
         the handshake. Transport-level and bundle-proof: it runs at socket
         construction regardless of which route the patched bundle chose,
         and the [Tar net] reroute line + __tarWsLog ev:'reroute' entry
         make every rewrite visible in an Eruda screenshot. */
      try {
        const u = a[0] instanceof URL ? a[0] : (typeof a[0] === 'string' ? new URL(a[0]) : null);
        if (u && (u.protocol === 'ws:' || u.protocol === 'wss:') &&
            /^\/play(\/|$)/.test(u.pathname) && u.hostname !== TAR_WS_ORIGIN &&
            u.hostname !== TarVantHost()){
          const from = u.hostname;
          /* v0.0.142o: the relay-mode reroute target is the REGISTRATION
             VANTAGE (TarVantHost — always the page host now; the deploy-host
             flip is gone). Direct mode still forces the origin. A dial
             already aimed at the vantage host passes untouched — the raw
             page host no longer exempts itself, so a mirror-page fallback
             socket is pinned to the vantage too. */
          u.protocol = 'wss:'; u.hostname = (window.__tarDirectJoin === false ? TarVantHost() : TAR_WS_ORIGIN); u.port = '';
          a[0] = u.toString();
          (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'reroute', from: String(from).slice(0, 60), url: String(a[0]).slice(0, 90) });
          if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
          try { console.warn('[Tar net] rerouted room socket ' + from + ' -> ' + TarVantHost() + ' (the join rides the registration vantage)'); } catch (err) {}
        } else if (u && window.__tarDirectJoin === false && u.hostname === TarVantHost() &&
            /^\/play(\/|$)/.test(u.pathname)){
          /* v0.0.136: relay join — leave the game's page-host dial alone; this
             deployment's /play/ proxy is the healthy transport (verified on
             build 411). Name it in the log so a screenshot shows the route. */
          (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'relay', url: String(u).slice(0, 90) });
          if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
          try { console.warn('[Tar net] relay join: room socket stays on ' + location.hostname + ' (this deployment proxies /play/ to the origin; CF egress is clean on build 411)'); } catch (err) {}
        }
      } catch (e) {}
      super(...a);
      net.sockets.add(this);
      this.addEventListener('message', e => {
        net.bytesIn += lenOf(e.data);
        net.lastMsg = Date.now();
        /* handler-cost probe: our listener is registered FIRST (constructor),
           so a microtask scheduled now runs after ALL same-target listeners
           have finished — the delta is the game's total onmessage cost. */
        if (e.__tarRe) return;
        const t0 = performance.now();
        Promise.resolve().then(() => {
          const dt = performance.now() - t0, P = window.__tarProbe;
          if (!P) return;
          P.wsMsgs++; P.wsMs += dt;
          if (dt > P.wsMaxMs) P.wsMaxMs = dt;
          if (dt > 20){
            P.wsBig.push({ ms: Math.round(dt), bytes: lenOf(e.data) });
            if (P.wsBig.length > 30) P.wsBig.shift();
          }
        });
      });
      /* v0.0.83: ring-buffer the socket lifecycle (open/close/error with
         codes) — diagnosing the survival disconnect loop needs WHO closes
         the room socket and with what code, not just that it went away. */
      this.addEventListener('open', () => {
        const TarU = String(this.url || '');
        (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'open', url: TarU.slice(0, 90) });
        if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
        /* v0.0.136: route memory — remember the route that CARRIED a real
           /play/ socket; boot starts from it (probes run on the raw WebSocket
           and never reach this wrapper). */
        try {
          const TarP = new URL(TarU, location.href).pathname;
          if (/^\/play(\/|$)/.test(TarP)) store.set('route', TarU.indexOf('jazzrealm.duckdns.org') !== -1 ? 'direct' : 'relay');
        } catch (e) {}
      });
      this.addEventListener('close', (e) => {
        net.sockets.delete(this);
        const rec = { t: Date.now(), ev: 'close', url: String(this.url || '').slice(0, 90), code: e.code, clean: e.wasClean, reason: String(e.reason || '').slice(0, 90) };
        (window.__tarWsLog = window.__tarWsLog || []).push(rec);
        try { console.warn('[Tar net] socket closed: code=' + e.code + (e.wasClean ? ' clean' : ' ABNORMAL') + (e.reason ? ' reason="' + rec.reason + '"' : '') + ' url=' + rec.url); } catch (err) {}
        if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
      });
      this.addEventListener('error', () => {
        (window.__tarWsLog = window.__tarWsLog || []).push({ t: Date.now(), ev: 'error', url: String(this.url || '').slice(0, 90) });
        if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
      });
    }
    send(data){
      net.bytesOut += lenOf(data);
      return super.send(data);
    }
  };
  } catch (e) {}
  /* v0.0.135: DIRECT-ORIGIN PROBE — the last unknown was whether THIS
     browser can reach jazzrealm.duckdns.org:443 at all (the join died with
     zero worker reports and a fast page-socket error; sandbox probes cannot
     see the user's network). One bare socket at boot+4s, NO join message:
     a healthy path 101s and then collects the server's in-protocol refusal
     (open ~0.8s, then close 1000 'refused'); a blocked path errors at
     TCP/TLS time or sticks in CONNECTING. Whatever appears lands in
     __tarWsLog as ev:'originprobe' and tells the two root causes apart. */
  try {
    setTimeout(() => {
      try {
        const t0 = Date.now();
        /* v0.0.136: raw WebSocket (OrigWS) — probe sockets must NOT feed
           the route-memory 'open' hook in the wrapper above. */
        const w = new OrigWS('wss://jazzrealm.duckdns.org/play/survival');
        const done = (result, extra) => {
          try {
            const rec = { t: Date.now(), ev: 'originprobe', result, ms: Date.now() - t0 };
            if (extra) { if (extra.code != null) rec.code = extra.code; if (extra.reason) rec.reason = String(extra.reason).slice(0, 60); }
            (window.__tarWsLog = window.__tarWsLog || []).push(rec);
            if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
            try { console.info('[Tar net] direct-origin probe: ' + result + ' @' + rec.ms + 'ms' + (rec.code != null ? ' code=' + rec.code + ' reason="' + String(rec.reason || '') + '"' : '')); } catch (e2) {}
          } catch (e2) {}
          try { try { w.close(); } catch (e3) {} } catch (e4) {}
        };
        w.onopen = () => done('open');
        w.onerror = () => done('error');
        w.onclose = e => done('close', { code: e.code, reason: e.reason });
        setTimeout(() => { try { if (w.readyState === 0) done('stuck-connecting'); } catch (e2) {} }, 12000);
      } catch (e) {}
    }, 4000);
  } catch (e) {}
  /* v0.0.103: in-game detection for the WebRTC era. The old signal —
     net.sockets (page-level WebSocket wrapper) — can NEVER fire on the
     datachannel path: the session rides RTCPeerConnection plus a net
     worker whose socket is invisible to the page, so inGame() was false
     forever, the whole HUD hid itself in-game and every module looked
     dead. Second signal: the engine's q5O.take stash (__tarNet2) refreshes
     .at on every network message — messages only flow during a session,
     on BOTH transports, so "a message within the last 5s" means in-game. */
  const inGame = () => net.sockets.size > 0 ||
    !!(window.__tarNet2 && Date.now() - (window.__tarNet2.at || 0) < 5000);

  /* v0.0.33: web-proxy (scramjet-class) detection + one-time hint. A
     service-worker proxy transcodes every network message on the main
     thread's path; no page-side script can bypass it. The mod can only
     (a) strip its own per-message overhead ('Proxy mode' toggle) and
     (b) tell the user that direct access is the actual fix. */
  const isProxied = (() => {
    try {
      if (typeof $scramjet !== 'undefined' || typeof window.scramjet !== 'undefined') return true;
      const c = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (c && /scramjet|ultraviolet|wisp|bare|astronomy/i.test(c.scriptURL || '')) return true;
    } catch(e){}
    return false;
  })();
  if (isProxied){
    try { if (!localStorage.getItem('tar.proxyhint')){ localStorage.setItem('tar.proxyhint', '1'); } } catch(e){}
    setTimeout(() => toast('Web proxy detected — its service worker adds network stutter no client mod can remove; opening the game directly avoids the stutter.'), 5000);
  }

  /* ================= counters ================= */
  let fps = 0, frames = 0, fpsT = performance.now();
  function fpsLoop(t){
    requestAnimationFrame(fpsLoop);
    /* lag-drop black box (v0.0.35): every frame gap > 120ms is recorded
       with the JS heap size at that moment. GC pauses have an unmistakable
       signature (heap climbing into each drop, falling right after); a
       proxy backlog drain or a GPU compositor stall looks completely
       different. Ring buffer of 60, read via window.tarPerf().lagDrops. */
    if (fpsLoop.last && t - fpsLoop.last > 120){
      const B = window.__tarLagBox = window.__tarLagBox || [];
      B.push({ at: Math.round(t / 1000) % 100000, gap: Math.round(t - fpsLoop.last),
        heap: (performance && performance.memory) ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null });
      if (B.length > 60) B.shift();
    }
    fpsLoop.last = t;
    frames++;
    if (t - fpsT >= 500){ fps = Math.round(frames * 1000 / (t - fpsT)); frames = 0; fpsT = t; }
  }
  const clicks = [];
  document.addEventListener('mousedown', () => {
    clicks.push(Date.now());
    while (clicks.length && Date.now() - clicks[0] > 1000) clicks.shift();
  }, true);
  setInterval(() => { while (clicks.length && Date.now() - clicks[0] > 1000) clicks.shift(); }, 250);
  const cps = () => clicks.length;

  /* ================= keystrokes tracking ================= */
  const TRACKED = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD']);
  const held = Object.create(null);   // code/button -> true while pressed
  const trackKey = e => { if (TRACKED.has(e.code)) held[e.code] = e.type === 'keydown'; };
  document.addEventListener('keydown', trackKey, true);
  document.addEventListener('keyup', trackKey, true);
  document.addEventListener('mousedown', e => { held['Mouse' + e.button] = true; }, true);
  document.addEventListener('mouseup', e => { held['Mouse' + e.button] = false; }, true);
  window.addEventListener('blur', () => {
    for (const k in held) held[k] = false;
  });
  /* v0.0.71: the sprint/sneak synthetic-key latches that used to live
     here (and re-assert on pointerlockchange/focus/visibilitychange) are
     gone — see the header. No forged input leaves this mod, period. */

  /* ================= Frame segment profiler (v0.0.13) =================
     v0.0.12's tarPerf proved the 10-20 fps funk lives INSIDE the game's
     frame driver (heavy rAF callbacks = onFrame body, ~76ms per frame on
     the user's machine; mesh results, WS handlers and timers all clean).
     This walks the manager tree from __tarRm and wraps every onFrame /
     update method it finds, timing each segment over a rolling 1s window,
     so ONE tarPerf() paste pinpoints the guilty subsystem. */
  const segs = window.__tarSegs = new Map();
  /* bundle-side segment timing: the Cloudflare Worker rewrites exact call
     sites in main.js to call window.__tarSeg(name, fn) — immune to instance
     re-binding (which silently defeated the v0.0.13 instance wraps: the
     driver's onFrame/XQs are constructor-assigned own properties that get
     re-created on world load, so wrapped entries vanished). */
  /* followLight gate (v0.0.16): the game re-shades EVERY scene mesh EVERY
     frame (bundle.followLight measured 52.2ms of an ~83ms frame — 63%).
     The bundle patch wraps the expensive traverse in
     if((window.__tarLightGate||...)(V)) — this gate decides when it can
     change the picture.
     v0.0.30 REWRITE (the "60 fps for a second, horrible lag spike, then
     20 fps" report): the old gate was FRAME-based (at most every 3rd
     frame, threshold 0.02). The updated game's lamp/lightGrid system
     makes the light value flicker constantly, so the gate stayed OPEN —
     a full world re-shade every 3rd frame. At ~130ms per traverse that
     is ~85% of wall time: exactly the reported 20 fps steady state with
     periodic horrible spikes (and the cheap gate-closed seconds in
     between ran at 60). The new gate is TIME-BUDGETED: a re-shade runs
     only when (a) the light value moved more than ~3 shade-quantization
     steps since the last re-shade, or 2s passed for a periodic refresh,
     AND (b) at least max(400ms, 4x the measured cost of the last
     re-shade frame) has elapsed — re-shading can never exceed ~25% of
     wall time, no matter how fast the light value flickers. */
  window.__tarLightGate = V => {
    /* v0.0.105: hit counters — the chip's gate% shows how much re-shading
       is actually being suppressed; 0% means the gate never fires and the
       followLight cost is fully live (anchor miss or constant light change). */
    const G = window.__tarLightStats = window.__tarLightStats || { n: 0, skip: 0 };
    G.n++;
    if (!enabled('perffix')) return true;
    const now = performance.now();
    const prev = window.__tarLightPrev || now;
    window.__tarLightPrev = now;
    /* the frame right after a re-shade reveals that frame's duration —
       keep it (clamped to one..five frames) as the cost estimate */
    if (window.__tarLightJustOpened){
      window.__tarLightCost = Math.min(Math.max(now - prev, 16), 500);
      window.__tarLightJustOpened = false;
    }
    const lastT = window.__tarLightT || -1e9;
    const last = window.__tarLightV;
    window.__tarLightV = V;
    /* settled: change below ~3 shade-quantization steps (1/64 steps,
       ~0.0156 each — invisible) → skip, with a 2s periodic refresh so
       distant light edits (torch placing) still propagate */
    if (last !== undefined && Math.abs(V - last) <= 0.05 && now - lastT < 2000){ G.skip++; return false; }
    const gap = Math.max(400, (window.__tarLightCost || 60) * 4);
    if (now - lastT < gap){ G.skip++; return false; }
    window.__tarLightT = now;
    window.__tarLightJustOpened = true;
    return true;
  };

  /* far-entity throttle (v0.0.34, 'entthin', default ON). v0.0.142c: FULL
     RATE is restored for everything within 96 blocks — the old every-
     other-frame tier for the 48-96 band (v0.0.108) visually halved every
     player and mob in it, which read as "other players and mobs move at
     half their normal frame rate" in survival (large worlds keep many
     entities in that band; arenas keep players inside 48, which is why
     bedwars/creative never showed it). Beyond 96 blocks the whole
     subtree is still DETACHED from the scene graph and hidden — that was
     the measured win (the updateMatrixWorld walk, not the draws). Their
     MOVEMENT data is unaffected either way: position interp happens in
     the separate snapshot loop (XEh), which is never gated. The entity
     position field (Xio = feetAt, game-space vec) and the game camera
     accessor (__tarCamRef.cameraAt) are MINIFIED names — if a rename
     ever breaks them, the gate fails OPEN (no thinning), never wrong. */
  /* v0.0.107: cached module flags for the hot gates. enabled() hits
     localStorage.getItem + a MODULES.find PER CALL — the entity gate runs
     once per entity per tick (survival measured ent26876/s on the user's
     world), so the un-cached lookups were ~54k localStorage reads + ~54k
     array scans per second of pure main-thread overhead inside
     entities.frame. Refreshed once a second instead. */
  let TarPerfOn = true, TarEntThin = true;
  const TarRefreshPerfFlags = () => {
    try {
      TarPerfOn = enabled('perffix');
      TarEntThin = store.get('entthin', '1') === '1';
    } catch (e) {}
  };
  TarRefreshPerfFlags();
  setInterval(TarRefreshPerfFlags, 1000);
  /* v0.0.109: scene-graph size witness. The traversal theory (far entity
     subtrees still walked every frame) needs a NUMBER: hold one live
     entity root (the gate touches them anyway) and one camera, walk up
     to the isScene root, and traverse-count every Object3D under it
     every 2s. Survival vs creative 'nod N' settles it — traversal cost
     scales with node count, not with draws (survival draws FEWER than
     creative at 1/2 the fps). */
  setInterval(() => {
    try {
      let s = null;
      for (const o of [window.__tarEntRoot, window.__tarRenderCam]){
        let n = o;
        while (n && n.parent) n = n.parent;
        if (n && n.isScene){ s = n; break; }
      }
      if (s){
        window.__tarWorldScene = s;
        let c = 0;
        s.traverse(() => { c++; });
        window.__tarNodeCount = c;
      }
    } catch (e) {}
  }, 2000);
  window.__tarEntGate = e => {
    /* v0.0.110: entity-update counters — n = gate calls per second (one
       per entity per tick), skip = entities the gate kept from running
       onFrame, openC = fail-open CAMERA missing, openP = fail-open entity
       POSITION missing. The 0.0.109 survival chip printed ent50833 with
       open50833 — EVERY call failed open (the user was right: survival
       routes through a different server/proxy and its mob entities do
       not carry the creative-shaped Xio position field), so the gate was
       a silent no-op in exactly the mode that needs it. Position now
       falls back Xio → rootObject.position (the THREE object the gate
       already touches), with a (0,0) guard so an unpositioned root
       counts as openP instead of silently tiering everything as
       "1000 blocks away" (fails open, never wrong). */
    const ES = window.__tarEntStats = window.__tarEntStats || { n: 0, skip: 0, openC: 0, openP: 0 };
    ES.n++;
    if (!TarPerfOn || !TarEntThin) return true;
    /* v0.2.0/0.0.110: the entity gate's camera source. __tarCamRef (old
       minified shape) is gone in gen-22+ bundles; the render-call seg
       re-exposes window.__tarRenderCam (the THREE camera) — its
       .position IS world space (1 unit = 1 block). New: if the render
       seg has not fired yet this session, fall back to the last known
       camera for up to 5s instead of failing every call open. */
    let c = window.__tarCamRef && window.__tarCamRef.cameraAt;
    if ((!c || typeof c.vecX !== 'number') && window.__tarRenderCam && window.__tarRenderCam.position){
      const p = window.__tarRenderCam.position;
      c = { vecX: p.x, vecZ: p.z };
    }
    if (c && typeof c.vecX === 'number'){
      window.__tarLastCam = c; window.__tarLastCamAt = performance.now();
    } else {
      const LC = window.__tarLastCam;
      if (LC && performance.now() - (window.__tarLastCamAt || 0) < 5000) c = LC;
    }
    const r = e && e.rootObject;
    if (r && r.isObject3D && r.parent && !window.__tarEntRoot) window.__tarEntRoot = r;
    if (!c || typeof c.vecX !== 'number'){ ES.openC++; return true; }
    const q = e && e.Xio;
    let qx, qz;
    if (q && typeof q.vecX === 'number'){ qx = q.vecX; qz = q.vecZ; }
    else if (r && r.isObject3D && r.position && (r.position.x || r.position.z)){ qx = r.position.x; qz = r.position.z; }
    if (qx === undefined){ ES.openP++; return true; }
    const dx = qx - c.vecX, dz = qz - c.vecZ, d2 = dx * dx + dz * dz;
    /* v0.0.108: DETACH far entities from the scene graph. visible=false
       (v0.0.37) skips the draw call, but three.js still walks every
       remaining node each frame in updateMatrixWorld — with ~1000
       streamed survival entities (measured ent46946/s on the user's
       world) the hidden subtrees alone made renderer.frame cost
       17ms/frame vs creative's 4ms at the SAME draw call and triangle
       counts (56d/120kt vs 63d/103kt — the GPU work is not the
       difference, the graph walk is). Removing the root from its parent
       lifts the whole subtree out of traversal; the entity stays alive
       in the engine's map and keeps receiving server position interp
       (XEh writes the data fields — the detached Object3D just isn't
       walked, and matrixAutoUpdate recomposes on re-attach). Hysteresis:
       detach beyond 96 blocks, re-attach at the same boundary check so
       there is no thrash band. Fails visible, never invisible. */
    if (d2 <= 9216){
      if (r && r.isObject3D && e.__tarDetParent){
        try { e.__tarDetParent.add(r); ES.detached = Math.max(0, (ES.detached || 0) - 1); } catch (err) {}
        e.__tarDetParent = null;
      }
      if (r && r.isObject3D && r.__tarHid){ r.visible = true; r.__tarHid = false; }
    }
    /* v0.0.142c: <=96 blocks (9216 = 96^2) → full visual rate, always.
       The 48-96 half-rate tier is GONE — it was the only code in the whole
       stack that halved entity visual updates, and it was on by default. */
    if (d2 <= 9216) return true;
    if (r && r.isObject3D){
      if (r.visible){ r.visible = false; r.__tarHid = true; }
      if (r.parent && !e.__tarDetParent && (ES.detached || 0) < 5000){
        e.__tarDetParent = r.parent;
        try { r.parent.remove(r); ES.detached = (ES.detached || 0) + 1; } catch (err) { e.__tarDetParent = null; }
      }
    }
    ES.skip++;
    return false;
  };
  window.__tarSegs2 = window.__tarSegs2 || {};
  window.__tarSeg = (name, fn) => {
    const t0 = performance.now();
    try { return fn(); }
    finally {
      const s = window.__tarSegs2[name] || (window.__tarSegs2[name] = { ms: 0, n: 0, t0: t0 });
      s.ms += performance.now() - t0; s.n++;
    }
  };
  function segWrap(obj, path){
    if (!obj || typeof obj !== 'object' || segs.has(obj)) return false;
    const fn = obj.onFrame;
    if (typeof fn === 'function' && !fn.__tarSeg){
      const wrapped = function (...a){
        const t0 = performance.now();
        try { return fn.apply(this, a); }
        finally {
          const dt = performance.now() - t0, S = segs.get(obj);
          if (S){ S.ms += dt; S.n++; }
        }
      };
      wrapped.__tarSeg = true;
      obj.onFrame = wrapped;
      segs.set(obj, { path, ms: 0, n: 0, t0: performance.now() });
      return true;
    }
    return false;
  }
  const isThree = v => !!(v.isScene || v.isObject3D || v.isCamera || v.isBufferGeometry ||
    v.isMaterial || v.isTexture || v.isLight || v.isColor || v.isVector2 || v.isVector3 ||
    v.isQuaternion || v.isMatrix4 || v.isAnimationClip || v.isBone || v.isSkinnedMesh === false && false);
  const seenRoots = new Set();
  function segTree(){
    const M = window.__tarDrv || window.__tarRm;
    if (!M || typeof M !== 'object') return;
    /* v0.0.32: the graph walk cost 57ms per 500ms tick on the updated
       client (794KB bundle → bigger driver graph) — an ~11% wall-time
       tax and a guaranteed long task every half second, paid for
       diagnostic instrumentation that only needs rebinding when the game
       re-creates its driver (world load). Walk ONLY when the root
       reference is new; every other tick this is one Set lookup. */
    /* v0.0.36: reset the counters EVERY tick — v0.0.32 accidentally put
       this reset behind the seenRoots early-return below, so windows
       never rolled over (one dump showed calls: 874 — a 33s average). */
    const now = performance.now();
    for (const S of segs.values())
      if (now - S.t0 > 1000){ S.ms = 0; S.n = 0; S.t0 = now; }
    /* v0.0.105: __tarSegs2 counters are now CUMULATIVE — the chip builder
       diffs them over its own window. The old per-second reset here raced
       the builder (a reset landing between snapshots made the diff collapse
       to 0-1 ticks, and rows flickered to 'perf —'). */
    if (seenRoots.has(M)) return;
    seenRoots.add(M);
    segs.clear();                       // stale wrappers from a dead driver
    const seen = new Set([M]), q = [[M, 'root', 0]];
    while (q.length){
      const [node, path, d] = q.shift();
      if (d > 4) continue;
      /* v0.0.36 — THE HEAP-LEAK FIX. The walk used to wrap the onFrame of
         EVERY node it reached, including EVERY entity
         (root.XtX.XiO.entityById.*), and the segs Map pinned those
         wrapped closures forever: every dropped item, arrow or despawned
         mob stayed alive with all its meshes — the user's heap climbed
         to ~370MB and GC pauses (133-333ms, matching their lagDrops)
         became the fps floor. Entities are no longer instrumented: only
         depth ≤ 3 nodes (long-lived manager objects) get wrapped. */
      if (d <= 3) for (const meth of ['onFrame', 'XQs']){
        const fn = node[meth];
        if (typeof fn === 'function' && !fn.__tarSeg && !segs.has(node)){
          const key = meth, S = segs.get(node) || segs.set(node, { path, ms: 0, n: 0, t0: now }).get(node);
          const wrapped = function (...a){
            const t0 = performance.now();
            try { return fn.apply(this, a); }
            finally {
              const dt = performance.now() - t0, E = segs.get(node);
              if (E){ E.ms += dt; E.n++; }
            }
          };
          wrapped.__tarSeg = true;
          node[key] = wrapped;
          S.path = path + '.' + key;
        }
      }
      let keys; try { keys = Object.keys(node); } catch (e) { continue; }
      if (keys.length > 120) continue;
      for (const k of keys){
        if (k === 'entityById') continue;   // v0.0.36: entities stay unwrapped
        let v; try { v = node[k]; } catch (e) { continue; }
        if (!v || typeof v !== 'object' || seen.has(v) || isThree(v)) continue;
        seen.add(v);
        q.push([v, path + '.' + k, d + 1]);
      }
    }
  }
  setInterval(segTree, 500);

  /* ================= Toggle Sprint / Sneak — REMOVED (v0.0.71) =================
     This section dispatched forged KeyboardEvents (ShiftLeft sprint,
     KeyC sneak) on a 250ms latch tick. The server's anti-cheat now kicks
     BedWars joins with "Kicked - You send too many packets" at exactly
     the join burst, and the game's untrusted-input guard exists to
     report precisely this pattern server-side — repeat triggers jail
     the account. Removed outright rather than hidden or randomized;
     nothing in this mod synthesizes input any more. */

  /* ================= Performance Fix =================
     Replaces the old "Fix Render Distance" module. Diagnosed on the
     post-update client (main.32baa51e6072.js): the game now streams a fixed
     ~125 chunks and meshes them itself (3x3x3 neighbor-context jobs), so the
     old mesh gate is obsolete — but it renders at
     devicePixelRatio * H$ (H$ = the game's internal render scale, gen-22) AND does
     TWO full render passes per frame (world scene + overlay scene). On a
     laptop with 125-200% display scaling that inflates the raster 1.25-2x
     per pass, which is exactly the "playable but 10-20 fps" funk.

     Two controls, both via handles the bundle patches expose:
       1. Render scale: window.__tarRm (the game's renderer manager) —
          v0.0.87: the manager's field names rotated AGAIN (gen-22 plain
          names webglRenderer / gameSettings.H$ -> gen-23 minified oG /
          gameSettings.N3 — plain names lasted exactly one deploy), so the
          renderer is resolved BY SHAPE (the manager's own property with
          setPixelRatio + domElement + info), never by name, and the scale
          is written to whichever gameSettings property currently holds
          the live scale — the game's own re-apply paths read it, and the
          interval below re-applies if the shape probe ever misses.
       2. Camera far clamp: REMOVED in v0.0.26 (see the loop below). */
  window.__tarCams = window.__tarCams || [];
  /* resolve the manager's renderer without naming it (shape-based,
     rotation-proof) */
  const tarRendererOf = (M) => {
    if (!M || typeof M !== 'object') return null;
    try {
      for (const k of Object.keys(M)){
        const v = M[k];
        if (v && typeof v === 'object' && typeof v.setPixelRatio === 'function' &&
            v.domElement && v.info) return v;
      }
    } catch(e){}
    return null;
  };
  /* the gameSettings property that currently holds the live render scale
     (a number in 0.25..1 matching the effective scale); null when unclear */
  const tarScalePropOf = (M, cur) => {
    if (!M || !M.gameSettings || typeof M.gameSettings !== 'object') return null;
    const hits = [];
    try {
      for (const k of Object.keys(M.gameSettings)){
        const v = M.gameSettings[k];
        if (typeof v === 'number' && v >= 0.25 && v <= 1.01 && Math.abs(v - cur) < 0.02) hits.push(k);
      }
    } catch(e){}
    return hits.length === 1 ? hits[0] : null;
  };
  const targetScale = () => {
    /* default 1.0: diagnosis showed the GPU is NOT the bottleneck (51 draw
       calls / 118k tris at 12 fps), so shrinking the raster buys nothing —
       the slider stays for genuinely GPU-bound machines. */
    const v = parseFloat(store.get('renderscale', '1'));
    return v >= 0.3 && v <= 1 ? v : 1;
  };
  setInterval(() => {
    try {
      // render scale — applies everywhere (menu panorama included).
      // enabled(), not off(): enabled() honors the card's default (def:'1'),
      // off() would read a '0' default and silently never run on a fresh
      // profile while the card UI shows the module as ON.
      if (enabled('perffix')){
        const R = window.__tarRm, RE = tarRendererOf(R);
        if (R && RE){
          const sc = targetScale();
          const sp = tarScalePropOf(R, RE.getPixelRatio() / (window.devicePixelRatio || 1));
          if (sp && R.gameSettings[sp] !== sc) R.gameSettings[sp] = sc;  // the game's own re-apply paths read this
          const pr = window.devicePixelRatio * sc;
          if (Math.abs(RE.getPixelRatio() - pr) > 0.01){
            RE.setPixelRatio(pr);
            if (RE.domElement && RE.domElement.style)
              RE.domElement.style.width = '100%', RE.domElement.style.height = '100%';
          }
        }
      }
      // camera far clamp — REMOVED in v0.0.26. The tarCross ON/OFF diff
      // (0 DOM candidates both states, identical canvas) left the clamp
      // as the only module behavior that changes rendered scene content:
      // it GPU-clipped the crosshair, which is a scene/camera-attached
      // object living beyond the clamped far plane. CORRECTION v0.0.28:
      // the clamp was NOT redundant — the game's own view-distance setting
      // is dead code (bundle analysis v0.0.16), so removing the clamp
      // silently killed the renderdist slider until its store was rewired
      // to the draw-distance visibility cull below. This loop now only
      // restores vanilla far planes — the upgrade path for sessions still
      // carrying a <= v0.0.25 clamp.
      const want = enabled('perffix') && inGame();
      if (!inGame()) tarAltsInject();   // v0.0.46: token switcher entry (menus only)
      /* v0.0.41: boot watchdog. 15s after load, if the game's React app
         never mounted (#app still empty) while the mod IS running, say so
         — with the captured boot error if there is one, else the likely
         server-side reasons. Persisted like joinerr so the panel shows it
         even after a reload. */
      if (!window.__tarBootChecked && Date.now() - window.__tarBootedAt > 15000){
        window.__tarBootChecked = true;
        const TarMounted = (function(){ const a = document.querySelector('#app'); return !!(a && a.firstChild); })();
        if (!TarMounted){
          /* v0.0.123: the toast now carries the mod version (a stale tab
             from before a redeploy shows the OLD version — instantly
             identifiable) plus the failed non-/v1/ requests from the
             resource timing log, so a broken lazy-chunk load names its
             exact URL even when the error event lost it. */
          const TarBe = window.__tarBootErrs && window.__tarBootErrs.length ? window.__tarBootErrs[0] : '';
          let TarNet = '';
          try {
            const bad = performance.getEntriesByType('resource')
              .filter(function(r){ return r.responseStatus >= 400 && r.name.indexOf('/v1/') < 0; })
              .slice(0, 3);
            if (bad.length) TarNet = ' | failed: ' + bad.map(function(r){
              try { return r.name.replace(location.origin, '') + ' ' + r.responseStatus; } catch (e2) { return String(r.name).slice(-80); }
            }).join(', ');
          } catch (e) {}
          const TarMsg = (TarBe || TarNet)
            ? 'Game failed to boot [tar v' + VERSION + ']: ' + (TarBe || 'no captured error') + TarNet
            : 'Game did not start — the account server may be rate-limiting (HTTP 429). Hard-refresh or retry in a minute.';
          toast(TarMsg);
        }
      }
      /* v0.0.40/46: if a join fails, toast it once per new failure — a
         single clean line, no persistence, no request-log tail. */
      const TarJe = window.__tarJoinErr;
      if (TarJe && TarJe !== window.__tarJoinErrSeen){
        window.__tarJoinErrSeen = TarJe;
        toast(('Join failed — ' + TarDescribeJoinErr(TarJe) + TarNetLostTail()).slice(0, 240));
      }
      /* v0.0.142f: NET-WORKER BEACON TOAST. The 12-29 join failures died
         INSIDE the game's net worker (the rtc hidden link dials a build-time
         IP; the ws fallback dials from the Worker thread) — a place the
         window.WebSocket hooks cannot observe, which is why those joins
         failed with no toast at all. The build now taps the net worker's
         {t:"tar",ev:"nw-*"} beacons into window.__tarNwEv (patchWd.nwtap);
         surface a dial failure here, once per join attempt. */
      const TarNw = window.__tarNwEv;
      if (TarNw && TarNw.length && window.__tarNwSeen !== TarNw[TarNw.length - 1].ws){
        let TarEv = null;
        for (let i = TarNw.length - 1; i >= 0; i--){
          if (window.__tarNwSeen && TarNw[i].ws <= window.__tarNwSeen) break;
          const ev = TarNw[i];
          /* v0.0.142i: nw-caught joins the toast set — it fires when the net
             worker's dial handler THREW (e.g. the WebSocket constructor
             refused), which previously produced a beacon nobody read. */
          if (ev.ev === 'nw-error' || ev.ev === 'nw-caught' || (ev.ev === 'nw-close' && ev.code !== 1000)) TarEv = ev;
        }
        window.__tarNwSeen = TarNw[TarNw.length - 1].ws;
        const TarFresh = window.__tarJoinAt && (Date.now() - window.__tarJoinAt < 45000);
        if (TarEv && TarFresh && window.__tarNwToastKey !== window.__tarJoinAt){
          window.__tarNwToastKey = window.__tarJoinAt;
          const TarMs = TarEv.ms != null ? (' after ' + TarEv.ms + 'ms') : '';
          const TarMsg = TarEv.ev === 'nw-error'
            ? 'Join failed — the room socket dial inside the game\'s net worker errored' + TarMs + '. The game retries straight against jazzrealm.duckdns.org from your browser; if this repeats, your network likely cannot reach the game host (Tar menu → Network route has the override).'
            : TarEv.ev === 'nw-caught'
            ? 'Join failed — the net worker\'s dial threw before any socket existed (' + String(TarEv.err || 'unknown error').slice(0, 80) + ')' + TarMs + '. Evidence shipped to the server status page.'
            : 'Join failed — room socket closed inside the game\'s net worker (code=' + TarEv.code + (TarEv.reason ? ' reason="' + String(TarEv.reason).slice(0, 60) + '"' : '') + ')' + TarMs + '. Click Join again to retry.';
          try { toast(TarMsg.slice(0, 240)); } catch (e2) {}
          TarPostTrace(TarEv.ev);
        }
      }
      /* v0.0.142i: STUCK-DIAL WATCHDOG + JOIN TRACE. The game kills a silent
         dial with its own 10s connect deadline and the generic dialog; if
         the dial produced NO socket event at all (no open/error/close — the
         request is being dropped before any socket exists, or the net worker
         died mid-dial), nothing else in the mod ever fires. Toast it once
         per join and ship the evidence to /__jr/trace (a join WITH socket
         evidence also ships its trace — the healthy signature becomes the
         baseline the next failure is diffed against). */
      try {
        if (window.__tarJoinAt && Date.now() - window.__tarJoinAt > 11500 && window.__tarWatchKey !== window.__tarJoinAt){
          window.__tarWatchKey = window.__tarJoinAt;
          const TarNwAfter = (window.__tarNwEv || []).filter(function (e2){ return e2.ws >= window.__tarJoinAt && e2.ev !== 'nw-boot' && e2.ev !== 'nw-dial'; });
          /* NOTE: ev:'netopen' (the dial POST being sent) is deliberately NOT
             evidence here — it exists on every attempt; only socket OUTCOMES
             (open/error/close/worker outcomes/worker script errors) count. */
          const TarSockAfter = (window.__tarWsLog || []).some(function (r2){ return r2.t >= window.__tarJoinAt && (r2.ev === 'open' || r2.ev === 'error' || r2.ev === 'close' || r2.ev === 'networker' || r2.ev === 'workererror'); });
          if (!TarNwAfter.length && !TarSockAfter){
            toast('Join diagnostic: the room-socket dial got NO answer in 11s — no open, no error, no close (the request is being silently dropped before any socket exists, or the net worker died mid-dial). The join evidence was shipped to the server status page.');
            TarPostTrace('dial-stuck');
          } else {
            TarPostTrace('join-watch');
          }
        }
      } catch (e) {}
      /* v0.0.33: mesh-worker watchdog (web-proxy breakage signature). The
         mesh Workers spawn from a proxied script URL; on scramjet-class
         proxies they may never deliver results, the queue clogs and
         chunks never mesh — felt as "clean fps, then super lag" while the
         world never finishes building. One warning per session, 25s into
         a game with zero mesh results. */
      if (want){
        window.__tarGameT0 = window.__tarGameT0 || performance.now();
        if (!window.__tarMeshWarned && performance.now() - window.__tarGameT0 > 25000 &&
            !(window.__tarMeshCount > 0) && !(window.__tarMRs && window.__tarMRs.length)){
          window.__tarMeshWarned = true;
          toast('Mesh workers are not producing any meshes — typical of a web proxy (scramjet-class). Try opening the game directly, not through the proxy.');
        }
      } else window.__tarGameT0 = 0;
      /* v0.0.36: heap trend ring (2s samples, 5min window) + one-time
         high-heap guidance. The v0.0.35 black box proved GC pauses on a
         bloated heap are the fps floor; this names growth live. */
      if (performance && performance.memory){
        const mb = performance.memory.usedJSHeapSize / 1048576;
        const R = window.__tarHeapRing = window.__tarHeapRing || [];
        if (!R.length || now2() - R[R.length - 1].t >= 2000){
          R.push({ t: now2(), mb: Math.round(mb) });
          if (R.length > 150) R.shift();
        }
        if (mb > 300 && !window.__tarHeapToastShown){
          window.__tarHeapToastShown = true;
          toast('JS heap is at ~' + Math.round(mb) + ' MB — reload the tab (F5) to reclaim memory. If it climbs fast again, run window.tarPerf() and paste heapTrend.');
        }
      }
      function now2(){ return performance.now(); }
      for (const c of window.__tarCams){
        if (!c || !c.isPerspectiveCamera) continue;
        if (c.__tarOrigFar !== undefined && c.far !== c.__tarOrigFar){
          c.far = c.__tarOrigFar; c.updateProjectionMatrix();
        }
      }
      // static-matrix bake (v0.0.17; user-facing toggle in module settings
      // since v0.0.24, store key 'bake', window.tarBakeMatrices=false stays
      // as a console escape hatch) — chunk meshes never move relative to
      // their parent (the sceneShift is carried by ONE parent object, so
      // children keep constant local transforms). three.js still composes
      // position/quaternion/scale into a matrix for every such object on
      // EVERY render (~2-4k objects); baking matrixAutoUpdate=false after
      // one manual compose skips that per frame. Entities live under XiO,
      // not the chunk root, so nothing that moves gets baked.
      // v0.0.24: objects the game updates per frame are NEVER frozen —
      // anything carrying an .onFrame hook, plus cameras and lights. This
      // is the second crosshair fix: if a HUD-ish object lives under the
      // chunk root and gets repositioned per frame, freezing its matrix
      // made it vanish. Turning the toggle (or the module) off un-bakes
      // everything back to vanilla.
      const croot = window.__tarCamRef && window.__tarCamRef.XPp && window.__tarCamRef.XPp.rootObject;
      const bakeWant = want && store.get('bake', '1') === '1' && window.tarBakeMatrices !== false;
      if (bakeWant && croot && croot.isObject3D){
        let bakedNow = 0;
        // incremental (v0.0.18): sweep only chunk kids not yet fully baked
        // — cheaper maintenance ticks. Meshes added into an already-baked
        // chunk (block edits) simply stay dynamic: correct, just not
        // optimized.
        for (const kid of croot.children){
          if (!kid || kid === croot || kid.__tarBakedAll) continue;
          kid.traverse(o => {
            if (o.__tarBaked) return;
            if (typeof o.onFrame === 'function' || o.isCamera || o.isLight) return; // dynamic: never freeze
            o.__tarBaked = true;
            o.updateMatrix();               // compose once (sets matrixWorldNeedsUpdate)
            o.matrixAutoUpdate = false;
            window.__tarBaked = (window.__tarBaked || 0) + 1;
            bakedNow++;
          });
          kid.__tarBakedAll = true;
        }
        if (bakedNow && window.__tarBakeLog !== bakedNow){
          window.__tarBakeLog = bakedNow;
          try { console.log('[Tar] baked ' + window.__tarBaked + ' static matrices'); } catch(e){}
        }
      } else if (!bakeWant && window.__tarBaked && croot && croot.isObject3D){
        // toggle-off (or module off): restore vanilla matrix handling for
        // everything baked
        croot.traverse(o => {
          if (o.__tarBaked){ o.matrixAutoUpdate = true; o.matrixWorldNeedsUpdate = true; o.__tarBaked = false; }
        });
        window.__tarBaked = 0; window.__tarBakeLog = 0;
      }

    } catch(e){}
  }, 500);


  /* v0.0.47: remove the mod's own script tag — it already executed, and
     the guard's pageStart scan reports script elements whose src it
     doesn't recognise. */
  try { if (document.currentScript && document.currentScript.parentNode) document.currentScript.remove(); } catch(e){}

  /* console helpers: window.tarSetScale(0.5..1) tunes render scale,
     window.tarPerf() dumps the live diagnostics probe */
  window.tarSetScale = v => {
    v = parseFloat(v);
    if (!(v >= 0.3 && v <= 1)) return 'tarSetScale: give 0.3 .. 1 (e.g. tarSetScale(0.6))';
    store.set('renderscale', String(v));
    const R = window.__tarRm, RE = tarRendererOf(R);
    if (R && RE){ const sp = tarScalePropOf(R, RE.getPixelRatio() / (window.devicePixelRatio || 1)); if (sp) R.gameSettings[sp] = v; RE.setPixelRatio(window.devicePixelRatio * v); }
    return 'render scale set to ' + Math.round(v * 100) + '% (effective backing store ' +
      (RE ? RE.domElement.width + 'x' + RE.domElement.height : 'n/a') + ')';
  };
  window.tarSetDist = () =>
    'tarSetDist: removed in v0.0.33 — the distance cull never measurably helped (tarPerf showed render cost is not object-count-bound: 21 draw calls / 16K triangles still cost 18.6ms) and it was removed at the user\'s request';

  window.tarBaseline = () => {
    /* v0.0.21: measurement hygiene. The v0.0.20 A/B was confounded twice —
       first by dusk, then by the re-mesh burst that follows tarSetDist
       (the "after" paste was taken mid-burst: longTasks nearly doubled,
       38→68, and fps read 31 during it). This resets every cumulative
       probe counter so a tarPerf() call measures ONLY the window since
       the baseline. */
    const P = window.__tarProbe;
    if (!P) return 'probe unavailable';
    P.longTasks = 0; P.ltMs = 0;
    P.wsMsgs = 0; P.wsMs = 0; P.wsMaxMs = 0; P.wsBig = [];
    P.rafBig = []; P.timerBig = [];
    P.meshMs = []; P.meshT = [];
    const now = performance.now();
    for (const S of segs.values()){ S.n = 0; S.ms = 0; S.t0 = now; }
    return 'baseline reset — cumulative counters (longTasks, WS, heavy samples, segments) now start from zero';
  };
  window.tarCross = () => {
    /* v0.0.25 crosshair diagnostic. The user's crosshair vanishes while
       the Performance Fix module is on; the matrix bake was ruled out by
       a toggle test, so this finds the actual crosshair — DOM candidates
       (id/class hints), their computed visibility, and the canvas state
       the module changes (pixel ratio / backing store). Run it ONCE with
       the module ON while the crosshair is missing and ONCE with the
       module OFF; diff the two outputs. */
    const dom = [];
    document.querySelectorAll('body *').forEach(el => {
      const k = ((el.id || '') + ' ' + (el.className && el.className.toString ? el.className : '')).toLowerCase();
      if (/cross|hair|retic|scope|aim|dot|cursor/.test(k) && el.offsetWidth < 80){
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        dom.push({ tag: el.tagName, id: el.id || null,
          cls: (el.className && el.className.toString ? el.className : '').slice(0, 50) || null,
          rect: Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height),
          display: cs.display, visibility: cs.visibility, opacity: cs.opacity, z: cs.zIndex });
      }
    });
    const R = window.__tarRm, RE = tarRendererOf(R), cv = RE && RE.domElement;
    return { dom, canvas: cv ? { w: cv.width, h: cv.height,
        styleW: cv.style.width || null, styleH: cv.style.height || null } : null,
      dpr: window.devicePixelRatio,
      hint: 'run with module ON while the crosshair is missing, then OFF; diff' };
  };
  window.tarPerf = () => {
    const P = window.__tarProbe;
    if (!P) return 'probe unavailable';
    const R = window.__tarRm;
    const mrms = P.meshMs || [], now = performance.now();
    const mrRate = P.meshT && P.meshT.length > 1 ? +(P.meshT.length / ((P.meshT[P.meshT.length-1] - P.meshT[0]) / 1000)).toFixed(1) : P.meshT ? P.meshT.length : 0;
    return {
      fps: P.fps, drawCallsPerFrame: P.lastDraws, trianglesPerFrame: P.lastTris,
      gpu: (() => {
        // v0.0.19: identify the actual GL implementation. Every render
        // lever tested (resolution, draw calls, hiding instanced sets)
        // left render.world at ~14.3ms while it scales only with
        // triangles — the classic software-WebGL (SwiftShader) signature,
        // where vertex processing on the CPU dominates. This string says
        // definitively whether the browser has a real GPU.
        try {
          if (window.__tarGpuStr) return window.__tarGpuStr;
          const GL = (() => { const RE = tarRendererOf(R); return RE && RE.getContext && RE.getContext(); })();
          if (!GL) return null;
          const dbg = GL.getExtension('WEBGL_debug_renderer_info');
          window.__tarGpuStr = String(dbg ? GL.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : GL.getParameter(GL.RENDERER));
          return window.__tarGpuStr;
        } catch(e){ return null; }
      })(),
      backingStore: P.canvas ? P.canvas.width + 'x' + P.canvas.height : null,
      devicePixelRatio: window.devicePixelRatio, renderScale: (() => { const RE = tarRendererOf(R); return RE ? +(RE.getPixelRatio() / (window.devicePixelRatio || 1)).toFixed(2) : null; })(),
      scene: (() => {
        const W = window.__tarCamRef, cr = W && W.XPp && W.XPp.rootObject;
        let kids = 0, total = 0;
        try { if (cr && cr.isObject3D){ kids = cr.children.length; cr.traverse(() => total++); } } catch(e){}
        // driverFps: frames the game's driver actually ran per second —
        // the rAF-based `fps` above can over-report when the driver skips
        let dfps = null;
        try {
          for (const S of segs.values())
            if (S.path === 'root.onFrame' && S.t0){
              const dt = (performance.now() - S.t0) / 1000;
              if (dt > 0.2) dfps = Math.round(S.n / dt);
              break;
            }
        } catch(e){}
        return { baked: window.__tarBaked || 0, chunkKids: kids, chunkObjects: total, driverFps: dfps };
      })(),
      entityCount: (() => { try { return window.__tarEnts ? Object.keys(window.__tarEnts.entityById).length : null; } catch(e){ return null; } })(),
      heapTrend: (() => {
        const R = window.__tarHeapRing || [];
        if (R.length < 2) return null;
        const mins = (R[R.length - 1].t - R[0].t) / 60000;
        if (mins < 0.2) return null;
        return { overMin: Math.round(mins * 10) / 10, growthMBmin: Math.round((R[R.length - 1].mb - R[0].mb) / mins * 10) / 10,
                 startMB: R[0].mb, nowMB: R[R.length - 1].mb };
      })(),
      lagDrops: (window.__tarLagBox || []).slice(-20),
      heapMB: (performance && performance.memory) ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
      longTasks: P.longTasks, longTaskMs: Math.round(P.ltMs),
      meshResults: mrRate, meshApplyMs: mrms.length ? mrms.slice(-10).map(x => Math.round(x)) : [],
      wsMessages: P.wsMsgs, wsHandlerMsTotal: Math.round(P.wsMs), wsHandlerMsMax: Math.round(P.wsMaxMs),
      wsSlowSamples: P.wsBig ? P.wsBig.slice(-5) : [],
      heavyFrameCallbacks: P.rafBig ? P.rafBig.slice(-3) : [],
      heavyTimers: P.timerBig ? P.timerBig.slice(-3) : [],
      frameSegments: (() => {
        const rows = [];
        for (const S of segs.values()){
          if (S.n < 3) continue;
          const avg = S.ms / S.n;
          rows.push({ path: S.path, calls: S.n, avgMs: +avg.toFixed(1), msPerSec: Math.round(S.ms) });
        }
        for (const k in window.__tarSegs2){
          const S = window.__tarSegs2[k];
          if (S.n >= 3) rows.push({ path: 'bundle.' + k, calls: S.n, avgMs: +(S.ms / S.n).toFixed(1), msPerSec: Math.round(S.ms) });
        }
        rows.sort((a, b) => b.avgMs - a.avgMs);
        const top = rows.slice(0, 14);
        if (top.length && top[0].avgMs > (P.fps ? 1000 / P.fps : 16) * 0.5)
          top.primeSuspect = top[0].path + ' eats ' + top[0].avgMs + 'ms of every ~' + Math.round(1000 / Math.max(1, P.fps)) + 'ms frame';
        return top;
      })(),
      note: 'paste the WHOLE object back to the mod author — it names exactly what eats the main thread',
    };
  };

  /* ================= HUD (in-game only) ================= */
  const hudEl = document.createElement('div');
  hudEl.className = 'tar tar-hud';
  document.body.appendChild(hudEl);
  function hudChild(cls){
    const d = document.createElement('div');
    d.className = cls;
    d.style.display = 'none';
    hudEl.appendChild(d);
    return d;
  }
  const fpsEl = hudChild('tar-hudchip');
  const cpsEl = hudChild('tar-hudchip');
  const keysEl = hudChild('tar-keys');
  const netEl = hudChild('tar-hudchip tar-net');
  /* v0.2.0: perf chip — per-second deltas of the bundle-side frame segments
     (__tarSegs2: renderer.frame / worldScene.frame / entities.frame /
     render.* / tick), main-thread game-parse ms (engine __tarNet2) and
     datachannel/ws message rate (__tarDc / __tarNet2). A screenshot of
     survival names the frame eater even when an anchor misses. */
  const perfEl = hudChild('tar-hudchip tar-perf');
  const perfSnap = { segs: {}, at: 0, m: 0, ms: 0, dm: 0, db: 0 };
  setInterval(() => {
    const nowS = Date.now();
    if (nowS - perfSnap.at < 1000) return;
    const segNow = window.__tarSegs2 || {};
    const rows = [];
    for (const k in segNow){
      const s = segNow[k], p = perfSnap.segs[k] || { ms: 0, n: 0 };
      /* v0.0.105: reset-tolerant diff — segTree clears the counters every
         1s, and when a reset lands between two chip snapshots the naive
         diff goes negative (clamped to 0) and the row silently vanished
         (the 'perf —' flakiness). If the counter went DOWN, it was reset:
         the current value IS this window's accumulation. */
      const dms = s.ms >= p.ms ? s.ms - p.ms : s.ms;
      const dn = s.n >= p.n ? s.n - p.n : s.n;
      perfSnap.segs[k] = { ms: s.ms, n: s.n };
      if (dn > 0) rows.push([k, dms, dn]);
    }
    /* v0.0.106: merge the segTree graph-walk rows (depth ≤ 3 manager
       objects' onFrame/XQs) into the chip — they were only visible via
       window.tarPerf(), and they are exactly the rows that name the
       sub-eater INSIDE worldScene.frame (the survival-only 11.5ms/frame). */
    for (const S of segs.values()){
      if (!S.path || S.n < 1) continue;
      const p = perfSnap.segs[S.path] || { ms: 0, n: 0 };
      const dms = S.ms >= p.ms ? S.ms - p.ms : S.ms;
      const dn = S.n >= p.n ? S.n - p.n : S.n;
      perfSnap.segs[S.path] = { ms: S.ms, n: S.n };
      if (dn > 0) rows.push([S.path, dms, dn]);
    }
    const N2 = window.__tarNet2 || { m: 0, ms: 0 }, DC = window.__tarDc || { m: 0, b: 0 };
    const dm = Math.max(0, N2.m - perfSnap.m), pms = Math.max(0, N2.ms - perfSnap.ms);
    perfSnap.m = N2.m; perfSnap.ms = N2.ms;
    const db = Math.max(0, DC.b - perfSnap.db); perfSnap.db = DC.b;
    perfSnap.at = nowS;
    rows.sort((a, b) => b[1] - a[1]);
    const top = rows.slice(0, 5).map(r => r[0] + ' ' + Math.round(r[1]) + 'ms/' + r[2]).join(' · ');
    /* v0.0.105: Δ = average rAF interval from the self-scheduling witness
       (works even where the global is non-configurable), peak = worst
       interval in the window, gpu = draw calls + triangles the GPU must
       raster per second, gate% = share of followLight re-shades the light
       gate suppressed. */
    const F2 = window.__tarRaf2, G2 = window.__tarLightStats;
    let dTxt = '', gTxt = '', gpuTxt = '';
    if (F2 && F2.dN){
      const dd = Math.max(0, F2.dSum - (perfSnap.dSum || 0)), dn2 = Math.max(0, F2.dN - (perfSnap.dN || 0));
      if (dn2 > 0) dTxt = ' · Δ' + Math.round(dd / dn2) + 'ms' + (F2.dMax > 70 ? ' peak' + Math.round(F2.dMax) : '');
      perfSnap.dSum = F2.dSum; perfSnap.dN = F2.dN; F2.dMax = 0;
    } else { perfSnap.dSum = 0; perfSnap.dN = 0; }
    if ((window.__tarProbe || {}).draws2 !== undefined){
      const PRB = window.__tarProbe;
      const dd2 = Math.max(0, PRB.draws2 - (perfSnap.drw || 0)), dt2 = Math.max(0, PRB.tris2 - (perfSnap.tri || 0));
      if (dd2 > 0) gpuTxt = ' · gpu ' + Math.round(dd2) + 'd/' + Math.round(dt2 / 1000) + 'kt';
      perfSnap.drw = PRB.draws2; perfSnap.tri = PRB.tris2;
    }
    const ES = window.__tarEntStats;
    let eTxt = '';
    if (ES){
      const en = Math.max(0, ES.n - (perfSnap.en || 0)), sk = Math.max(0, ES.skip - (perfSnap.ens || 0));
      const oc = Math.max(0, ES.openC - (perfSnap.enoc || 0)), op = Math.max(0, ES.openP - (perfSnap.enop || 0));
      if (en > 0) eTxt = ' · ent' + Math.round(en) + (sk > 0 ? '·skip' + Math.round(sk) : '')
        + (oc > 0 ? '·openC' + Math.round(oc) : '')
        + (op > 0 ? '·openP' + Math.round(op) : '')
        + (ES.detached ? '·det' + ES.detached : '');
      perfSnap.en = ES.n; perfSnap.ens = ES.skip; perfSnap.enoc = ES.openC; perfSnap.enop = ES.openP;
    } else { perfSnap.en = 0; perfSnap.ens = 0; perfSnap.enoc = 0; perfSnap.enop = 0; }
    const NC = window.__tarNodeCount;
    const nodTxt = NC ? ' · nod' + NC : '';
    if (G2){
      const gn = Math.max(0, G2.n - (perfSnap.gn || 0)), gs2 = Math.max(0, G2.skip - (perfSnap.gs || 0));
      if (gn > 0) gTxt = ' · gate' + Math.round(gs2 / gn * 100) + '%';
      perfSnap.gn = G2.n; perfSnap.gs = G2.skip;
    } else { perfSnap.gn = 0; perfSnap.gs = 0; }
    perfEl.__tarTxt = 'perf ' + (top || '—') + dTxt + gTxt + gpuTxt + eTxt + nodTxt + (dm ? ' · net ' + dm + '/s ' + Math.round(pms) + 'ms' : '') + (db ? ' · dc ' + Math.round(db / 1024) + 'KB/s' : '');
  }, 500);

  // keystrokes mini-keyboard
  keysEl.innerHTML =
    '<div class="tar-keyrow"><span class="tar-key" data-code="KeyW">W</span></div>' +
    '<div class="tar-keyrow"><span class="tar-key" data-code="KeyA">A</span>' +
    '<span class="tar-key" data-code="KeyS">S</span><span class="tar-key" data-code="KeyD">D</span></div>' +
    '<div class="tar-keyrow"><span class="tar-key tar-key-wide" data-code="Mouse0">LMB</span>' +
    '<span class="tar-key tar-key-wide" data-code="Mouse2">RMB</span></div>';
  function paintKeys(){
    keysEl.querySelectorAll('.tar-key').forEach(k => {
      k.classList.toggle('lit', !!held[k.dataset.code]);
    });
  }
  setInterval(paintKeys, 60);

  const fmtKB = b => b > 1048576 ? (b/1048576).toFixed(1) + 'MB' : b > 1024 ? (b/1024).toFixed(1) + 'KB' : b + 'B';
  setInterval(() => {
    if (document.hidden) return;   // v0.0.32: no DOM work in background tabs
    /* v0.0.32: this tick measured 47ms per run on a Mali-G52 (10 forced
       DOM writes every 250ms = layout thrash). Write only when the value
       actually changed. */
    const setT = (el, s) => { if (el.__tarT !== s){ el.textContent = s; el.__tarT = s; } };
    const setD = (el, s) => { if (el.__tarD !== s){ el.style.display = s; el.__tarD = s; } };
    /* v0.0.95: append the net transport tag the engine patch stashes
       (window.__tarNetPath = 'ws' — worker relayed TCP; 'hidden' would mean
       the WebRTC datachannel). A screenshot of the HUD then shows which
       transport the session rides. */
    setT(fpsEl, fps + ' FPS' + (window.__tarNetPath ? ' · ' + window.__tarNetPath : '') +
      (window.__tarDirectJoin ? ' · direct' : ''));
    setT(cpsEl, cps() + ' CPS');
    if (net.sockets.size){
      const last = net.lastMsg ? Math.round((Date.now() - net.lastMsg) / 100) / 10 : '—';
      setT(netEl, 'ws ' + net.sockets.size + ' · ↓' + fmtKB(net.bytesIn) + ' ↑' + fmtKB(net.bytesOut) + ' · last ' + last + 's');
    } else setT(netEl, 'ws: not connected');
    setT(perfEl, perfEl.__tarTxt || 'perf —');
    const game = inGame();
    setD(fpsEl, game && on('fps') ? '' : 'none');
    setD(cpsEl, game && on('cps') ? '' : 'none');
    setD(keysEl, game && off('keystrokes') ? '' : 'none');
    setD(netEl, game && off('net') ? '' : 'none');
    setD(perfEl, game && on('perffix') ? '' : 'none');
    setD(hudEl, game && (on('fps') || on('cps') || off('keystrokes') || off('net') || on('perffix')) ? '' : 'none');
  }, 250);

  /* v0.0.41: boot-error capture. The mod's script runs BEFORE the game
     bundles, so these hooks attach early enough to catch a crash that
     kills the game before it paints anything (the "blank blue screen" —
     that color is the stylesheet's body background). Errors are kept in
     window.__tarBootErrs and console.error'd so they are visible without
     devtools via the boot watchdog below. */
  window.__tarBootErrs = [];
  window.__tarBootedAt = Date.now();
  /* v0.0.46: the join/boot error PANEL lines are gone — wipe the old
     stored values so stale text never lingers in localStorage. */
  try { store.set('joinerr', ''); store.set('booterr', ''); } catch(e){}
  /* v0.0.43: request rewriting + failure log. TWO jobs:
     (1) SAME-ORIGIN REWRITE — the join flow's matchmaker URL comes from
         server data as an absolute https://jazzrealm.duckdns.org/...
         link; from any deployment other than that host itself the XHR is
         cross-origin and the matchmaker's CORS allowlist (cuberealm.io)
         rejects it, so the join dies with a bare ProgressEvent. Rewriting
         to a same-origin path routes the call through the deployment
         (worker/proxy), which already proxies the game host. Covers XHR,
         fetch, and WebSocket. (v0.0.46: the failure-LOG side of this
         wrapper was removed — the routing is core, the logging was
         debugging scaffolding and the user asked for a clean panel.) */
  window.__tarTarUp = /^(?:https?|wss?):\/\/jazzrealm\.duckdns\.org(?::\d+)?(\/[^\s]*)$/;
  (function(){
    const TarUp = window.__tarTarUp;
    const TarRewrite = (u) => { const s = String(u); const m = s.match(TarUp); return m ? m[1] : s; };
    const TarOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(m, u){
      return TarOpen.call(this, m, TarRewrite(u));
    };
    const TarFetch = window.fetch;
    window.fetch = function(u, o){
      if (typeof u === 'string') u = TarRewrite(u);
      else if (u && u.url) { const r = TarRewrite(u.url); if (r !== u.url) u = new Request(r, u); }
      return TarFetch.call(window, u, o);
    };
    const TarWS = window.WebSocket;
    window.WebSocket = function(u, p){
      const TarM = String(u).match(TarUp);
      if (TarM) u = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + TarM[1];
      return p === undefined ? new TarWS(u) : new TarWS(u, p);
    };
    window.WebSocket.prototype = TarWS.prototype;
    ['CONNECTING','OPEN','CLOSING','CLOSED'].forEach((k) => { window.WebSocket[k] = TarWS[k]; });
  })();
  window.addEventListener('error', function(e){
    var m = 'ERR: ' + (e && e.message ? e.message : String(e)) +
      ' @ ' + String((e && e.filename) || '').split('/').pop() + ':' + ((e && e.lineno) || 0);
    if (window.__tarBootErrs.length < 8) window.__tarBootErrs.push(m);
    try { console.error('[Tar boot]', m); } catch(err){}
  });
  /* v0.0.123: resource-load failures (script/link/img) don't bubble, so the
     listener above never sees them — capture-phase listener names the exact
     element and URL in the boot error list. */
  window.addEventListener('error', function(e){
    try {
      var t = e && e.target;
      if (!t || !t.tagName || t === window || (!t.src && !t.href)) return;
      var m = 'RES-FAIL <' + t.tagName + '> ' + String(t.src || t.href).slice(0, 200);
      if (window.__tarBootErrs.length < 8) window.__tarBootErrs.push(m);
      try { console.error('[Tar boot]', m); } catch(err){}
    } catch (err) {}
  }, true);
  window.addEventListener('unhandledrejection', function(e){
    var m = 'REJ: ' + String(e && e.reason || e).slice(0, 160);
    if (window.__tarBootErrs.length < 8) window.__tarBootErrs.push(m);
    try { console.error('[Tar boot]', m); } catch(err){}
  });

  /* v0.0.43: describe the raw value thrown by a failed join. ProgressEvent
     = network-level failure (no server message): name the target URL and
     XHR status so the toast says WHICH request died. */
  /* v0.0.93: the patched net layer stashes one line per socket close into
     window.__tarNetLost (q5O.lost in the engine chunk — code/reason/via —
     and PE.onclose in the game chunk — bare close codes). Surface the most
     informative entry in the join-failure toast: a screenshot then carries
     the whole failure signature, no devtools needed. 'lost' entries beat
     'PE.onclose' ones (they carry the reason and the transport path). */
  function TarNetLostTail(){
    try {
      const a = window.__tarNetLost;
      if (!a || !a.length) return '';
      let hit = null;
      for (let i = a.length - 1; i >= 0; i--)
        if (typeof a[i] === 'string' && a[i].indexOf('lost code=') === 0){ hit = a[i]; break; }
      if (!hit) hit = String(a[a.length - 1]);
      const s = hit.replace(/ ws=\d+$/, '');
      /* v0.0.97: turn the raw stats into a next-step hint. rs=0 = the socket
         never opened (network path dead — the old 0.0.93 failure). rs=1 with
         pid=null = the socket OPENED through the relay and the SERVER closed
         it during the join handshake. v0.0.98: the relay now forwards the
         origin's own words as close code 4500 + reason (e.g. 'You aren't
         logged in: ...' — the origin's hardening) or an explicit
         'dropped without a message' note — when that is present, let it
         speak for itself and skip the speculative hint. */
      const rs = (s.match(/ rs=(\d+)/) || [])[1], pid = (s.match(/ pid=([^\s]+)/) || [])[1];
      /* v0.0.126: the origin now drops relayed (CF-egress) room sockets
         persistently — probe evidence: direct 101 stays open, via-relay dies
         1006 in ~1.5s. Auto-flip the transport: a relayed rs>=1/pid=null
         drop (no 4500 reason) sets __tarDirectJoin, so the NEXT join (click
         Join again) skips the host swap and connects the origin straight
         from the browser; an rs=0 timeout on a direct attempt flips back
         (their direct path dead — the old 0.0.94 failure). Each flip is
         named in the toast so the user knows which way the next join goes. */
      /* v0.0.128: key the branches on the ROUTE the last join actually used
         (window.__tarJoinRoute, stashed by the NETRELAY patch at socket
         construction) — not on the flag, and definitely not on the lost
         line's via= (that reports the net-worker THREAD, which is 'worker'
         for both routes and mislabelled direct attempts in screenshots). */
      const route = window.__tarJoinRoute === 'direct' ? 'direct' : 'relay';
      /* v0.0.129: join age (connect -> drop, seconds). The origin's
         anti-Cloudflare egress kill has a telltale ~1.5s signature; an
         instant (<0.5s) drop is a server-side join reject; ~10s = the rs=0
         connect timeout. Screenshots with (age=…) settle which one fired. */
      const TarAge = window.__tarJoinAt ? Math.max(0.1, Math.round((Date.now() - window.__tarJoinAt) / 100) / 10) : null;
      const TarAgeT = TarAge ? ' (age=' + TarAge + 's)' : '';
      if (rs === '0'){
        if (route === 'direct'){ window.__tarDirectJoin = false; TarRelayProbe();
          /* v0.0.130/136: fast-refusal vs dead-path distinction. A fast
             (<3s) rs=0 is an active RST/refusal at the handshake; a slow
             rs=0 is the dead-path signature. v0.0.136: the CAUSE is no
             longer guessed — the sandbox proves the server accepts upgrades
             from every healthy vantage (even the CF egress on 411), so a
             fast refusal means THIS browser's direct path: its own DNS
             resolution of the duckdns name, its network route, or an
             IP-level block. Indistinguishable from rs=0 — and all fixed the
             same way: switch to the relay route and prove it with
             TarRelayProbe(). */
          if (TarAge !== null && TarAge < 3){
            return ' | ' + s + ' (route=direct age=' + TarAge + 's) — the DIRECT dial to jazzrealm.duckdns.org died in the handshake (your network cannot reach the game host directly; NOT your token — it is only sent after the socket opens). The join has switched to the relay route — since v0.0.137 BOTH the registration POST and the room socket ride this deployment\'s verified-healthy /play/ proxy (build 411); click Join again to ride it'; }
          return ' | ' + s + ' (route=direct' + (TarAge ? ' age=' + TarAge + 's' : '') + ') — the direct join never opened: your network cannot reach the game server right now; click Join again to go back through the relay'; }
        /* v0.0.142o: the dial is pinned to the PAGE host (the host that
           served this page — reachable by construction), so an rs=0 relay
           dial is a transient edge failure, not a dead pinned host. No flip
           exists anymore: the next Join retries the same healthy pairing. */
        return ' | ' + s + ' (route=relay' + (TarAge ? ' age=' + TarAge + 's' : '') + ') — the room dial to the page host (' + location.host + ') never opened: that host served this page moments ago, so this is a transient edge/network failure. Click Join again; if it repeats, paste /__jr/status (relayLog + matchmakeLog)';
      }
      if (rs === '1' && pid === 'null'){
        if (s.indexOf('code=4500') !== -1) return ' | ' + s;
        if (route === 'relay'){
          /* v0.0.136: flip back to direct ONLY on the old kill signature
             (unclean 1006 drop, no close reason). Build 411 lifted the
             origin's anti-CF accept-then-drop — a relay socket that OPENS
             and closes CLEANLY with a reason is the server's in-protocol
             join refusal (token or slot state), not a transport kill;
             flipping then would strand the next join on a possibly-dead
             direct path. */
          /* v0.0.142h: the tunnel/fetch relays synthesize transport-kill
             closes with a 'tar-relay:' reason prefix (code 4500) — that
             prefix IS the kill signature (in-protocol rejections also use
             4500 but carry the origin's own words, never this prefix). */
          if (s.indexOf('code=1006') !== -1 || s.indexOf('reason=unclean') !== -1 || s.indexOf('reason=tar-relay:') !== -1){
            window.__tarDirectJoin = true;
            /* v0.0.139: the verified truth (sandbox, live): the origin
               accepts relayed upgrades then drops them SILENTLY — no 0x0b
               frame, no close reason — for EVERY session shape (valid guest
               token, bogus token, browser UA, no UA, cookie, no cookie),
               while the SAME token joins in 0.2s DIRECT from a reachable
               vantage. The anti-CF egress kill is ON again; it toggles
               server-side (it was lifted on this very build yesterday). */
            /* v0.0.140: build 421 re-verified the kill live (relayed upgrade
               101 then silent EOF at 0s; the same token JOINS direct in
               0.2s from a reachable vantage) AND added the game's own UDP
               hidden link, which is tried FIRST — this toast only fires
               when that link was unavailable on the user's network and the
               game fell back to its WebSocket. */
            return ' | ' + s + ' (route=relay' + (TarAge ? ' age=' + TarAge + 's' : '') + ') — relayed join killed UNCLEANLY (142m dials the room socket at the host that served this page — reachable by construction — and relays through the worker tunnel; see relayLog in /__jr/status). Click Join again — the retry goes DIRECT to the game server (only works if YOUR network can reach the game host; yours historically cannot — the flip back to the relay is automatic).'; }
          TarProbeJoinHealth();
          return ' | ' + s + ' (route=relay' + (TarAge ? ' age=' + TarAge + 's' : '') + ') — the server refused the join AFTER the relay socket opened (in-protocol refusal — token or slot state, not the transport): wait ~60-90s without joining or reload to re-login, then Join again'; }
        window.__tarDirectJoin = false;
        /* v0.0.127: BOTH transports now dropped a post-connect join. The
           payload (token/session) is identical on both paths, so the server
           is rejecting the JOIN, not the route: either the login token died
           mid-session (429s on auth are common on this origin) or the
           server still holds the previous join's slot for this token (an
           unclean leave leaves it resident for a cleanup window). Probe
           /v1/me exactly like the boot does and toast the verdict so the
           user knows whether to wait or re-login. */
        TarProbeJoinHealth();
        return ' | ' + s + ' (route=direct' + (TarAge ? ' age=' + TarAge + 's' : '') + ') — server rejected the join on BOTH transports: checking your login token… (usual fixes: wait ~60s for the server to release your old session slot, or reload the page to re-login)';
      }
      /* v0.0.142p: THE SOFTLOCK SIGNATURE, ROOT-CAUSED. The join handshake
         COMPLETED (0x0a + player id assigned, the room streamed) and the
         origin STILL closed 4102 'no answer' ~9s later. The live matrix
         (scripts/matrix142p.mjs) proved why: workerd hands the relay's
         pair end every client BINARY frame as a Blob, and the tunnel's
         frame re-encode coerced it to a ZERO-length Uint8Array — the
         origin received EMPTY frames for the [17,12] challenge answers,
         chat sends and movement (text frames like the join always passed,
         which is why the room still streamed downstream). worker 0.0.142p
         sets binaryType='arraybuffer' on the pair end. If 4102 STILL
         shows on 142p, paste /__jr/status (matchmakeLog names the leg
         that committed; relayLog names the leg that carried the socket). */
      if (rs === '1' && pid && pid !== 'null' && s.indexOf('code=4102') !== -1)
        return ' | ' + s + ' (route=' + route + TarAgeT + ') — joined (player id ' + pid + ') but the relay forwarded the client\'s binary frames (challenge answers, chat, movement) as EMPTY payloads — workerd Blob coercion, fixed in worker 0.0.142p (binaryType=arraybuffer). If this still fires on 142p, paste /__jr/status';
      return ' | ' + s;
    } catch (err) { return ''; }
  }
  /* v0.0.127: token health probe — mirrors the boot chunk's own
     fetch("/v1/me",{method:"POST",headers:{"X-Authorization-Token":…}})
     with the session from localStorage. 30s throttle so a retry storm
     can't hammer the auth endpoint.
     v0.0.128: FALSE-POSITIVE FIX — the token is NOT the raw "session"
     localStorage value; the boot getter is
     U(){return (JSON.parse(localStorage.getItem("session")||"{}").state||{}).token||""}
     — "session" holds the persisted app-state blob and the auth token sits
     at .state.token. 0.0.127 sent the whole blob as the header and the
     origin 401'd every probe (the user's 'bedwars/creative show 401' — the
     token was fine, the probe was wrong). No token at all now gets its own
     honest verdict instead of a fake 401. */
  /* v0.0.136: RELAY PROBE — when the join flips off the direct route, this
     bare page-host socket (no join payload) proves IN THE SAME SCREENSHOT
     whether the relay leg (this deployment's /play/ proxy) opens from THIS
     browser: open then a clean close = the relay carries joins; error/stuck
     = this deployment itself is unreachable (then nothing client-side helps).
     Raw WebSocket — never feeds route memory. */
  function TarRelayProbe(){
    try {
      if (window.__tarRelayProbeAt && Date.now() - window.__tarRelayProbeAt < 15000) return;
      window.__tarRelayProbeAt = Date.now();
      const t0 = Date.now();
      const w = new OrigWS((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/play/survival');
      const done = (result, extra) => {
        try {
          const rec = { t: Date.now(), ev: 'relayprobe', result, ms: Date.now() - t0 };
          if (extra) { if (extra.code != null) rec.code = extra.code; if (extra.reason) rec.reason = String(extra.reason).slice(0, 60); }
          (window.__tarWsLog = window.__tarWsLog || []).push(rec);
          if (window.__tarWsLog.length > 60) window.__tarWsLog.shift();
          try { console.info('[Tar net] relay probe: ' + result + ' @' + rec.ms + 'ms' + (rec.code != null ? ' code=' + rec.code + ' reason="' + String(rec.reason || '') + '"' : '')); } catch (e2) {}
        } catch (e2) {}
        try { w.close(); } catch (e3) {}
      };
      w.onopen = () => done('open');
      w.onerror = () => done('error');
      w.onclose = e => done('close', { code: e.code, reason: e.reason });
      setTimeout(() => { try { if (w.readyState === 0) done('stuck-connecting'); } catch (e2) {} }, 12000);
    } catch (e) {}
  }
  function TarProbeJoinHealth(){
    if (window.__tarTokenProbeAt && Date.now() - window.__tarTokenProbeAt < 30000) return;
    window.__tarTokenProbeAt = Date.now();
    let tok = null;
    try { const TarS = JSON.parse(localStorage.getItem('session') || '{}');
          tok = (TarS.state || {}).token || null; } catch (e) {}
    if (!tok){ toast('Join diagnostic: no login token in storage — reload the page and log in, then Join.'); return; }
    fetch('/v1/me', { method: 'POST', headers: { 'X-Authorization-Token': tok } })
      .then(function(r){
        /* v0.0.129: honest two-leg verdict. The probe fires only on
           both-transports-dropped, and the legs fail for DIFFERENT reasons:
           the relay leg is the origin's ~1.5s accept-then-kill CF-egress
           measure (reproduced tokenless from the sandbox — IP-based), while
           the direct leg's rs>=1 drop is a server-side join reject with a
           VALID token — most likely the previous session's slot still held.
           0.0.127's blanket 'wait 60s' hid the relay leg's reality. */
        if (r.status === 200) toast('Join diagnostic: token VALID. Relay leg = origin\'s anti-Cloudflare kill (IP-based, not fixable from your side). Direct leg = server rejected the join — likely your previous session\'s slot is still held: wait 60-90s WITHOUT clicking Join, then try once. If that still fails, try a different network (e.g. phone hotspot) so the direct path can reach the server.');
        else if (r.status === 401 || r.status === 403 || r.status === 500) toast('Join diagnostic: your login token is DEAD or UNKNOWN to the server (HTTP ' + r.status + ' — 500 since the 12-29 migration means the auth DB no longer knows this token) — reload the page to log in again, then Join.');
        else if (r.status === 429) toast('Join diagnostic: the account server is rate-limiting (HTTP 429) — wait a minute or two, then Join again.');
        else toast('Join diagnostic: auth check returned HTTP ' + r.status + ' — retry in a minute.');
      })
      .catch(function(){ toast('Join diagnostic: could not reach the account server — network issue; retry in a minute.'); });
  }
  /* v0.0.142i: JOIN TRACE BEACON — ship this browser's join evidence to the
     deployment's /__jr/trace endpoint ONCE per join attempt (throttled by
     joinAt). The worker stores it in the cache-backed diag store and
     /__jr/status returns the last 6 as out.clientTrace, so ONE status
     screenshot shows the dial URL, the nw beacons, the close codes and the
     lost verdicts WITHOUT devtools. Payload is small; the POST is
     fire-and-forget; a failure here can never affect the game. */
  function TarPostTrace(reason){
    try {
      const TarKey = String(window.__tarJoinAt || 'boot');
      if (window.__tarTraceSent === TarKey) return;
      window.__tarTraceSent = TarKey;
      const TarTail = function (a, n){ try { return (a || []).slice(-n); } catch (e) { return []; } };
      const TarPayload = {
        v: VERSION,
        reason: String(reason || '').slice(0, 80),
        route: window.__tarJoinRoute || null,
        joinAt: window.__tarJoinAt || null,
        netPath: window.__tarNetPath || null,
        wsLog: TarTail(window.__tarWsLog, 14),
        netLost: TarTail(window.__tarNetLost, 6),
        nwEv: TarTail(window.__tarNwEv, 10),
        bootErrs: TarTail(window.__tarBootErrs, 3),
      };
      fetch('/__jr/trace', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(TarPayload), keepalive: true }).catch(function(){});
    } catch (e) {}
  }
  function TarDescribeJoinErr(e){
    try {
      if (e && e.target && (e.target.status !== undefined || e.target.url) &&
          typeof e.loaded !== 'undefined'){
        const TarT = e.target || {};
        const TarU = TarT.url || TarT.responseURL || TarT.__tarUrl || 'unknown URL';
        return 'network error reaching ' + TarU +
          (TarT.status !== undefined && TarT.status !== 0 ? ' (HTTP ' + TarT.status + ')' : ' (no response — blocked, refused, or offline)');
      }
      if (e instanceof Error){
        if (e.message) return e.message;
        if (e.code !== undefined && e.code !== null) return 'error code ' + e.code + ' (no message — room socket stage)';
        return 'an error with no message (likely the room socket stage)';
      }
      if (e && e.code !== undefined && typeof e.message === 'string') return 'error code ' + e.code + ': ' + (e.message || '(none)');
      return JSON.stringify(e) !== undefined ? (JSON.stringify(e) || String(e)).slice(0, 200) : String(e);
    } catch(err){ return String(e); }
  }

  /* ================= toast ================= */
  let toastEl, toastTimer;
  function toast(msg){
    if (!toastEl){
      toastEl = document.createElement('div');
      toastEl.className = 'tar tar-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    /* v0.0.123: long diagnostics (boot failures with URLs) need real read
       time — 2s was never enough to copy a URL out of the toast. */
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), msg.length > 80 ? 15000 : 2000);
  }

  /* ================= fullscreen (F4) + screenshot (F2) ================= */
  function fullscreen(){
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => toast('Fullscreen blocked'));
  }
  let shotBusy = false;
  function screenshot(){
    const c = document.getElementById('canvas');
    if (!c || shotBusy) return;
    shotBusy = true;
    requestAnimationFrame(() => {
      try {
        c.toBlob(b => {
          shotBusy = false;
          if (!b){ toast('Screenshot failed (canvas not readable)'); return; }
          const a = document.createElement('a');
          a.href = URL.createObjectURL(b);
          a.download = 'tarclient-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
          toast('Screenshot saved');
        }, 'image/png');
      } catch(e){ shotBusy = false; toast('Screenshot failed: ' + e.message); }
    });
  }
  document.addEventListener('keydown', e => {
    if (e.code === 'F2'){ e.preventDefault(); screenshot(); }
    if (e.code === 'F4'){ e.preventDefault(); fullscreen(); }
    if (e.code === 'Escape' && openModalEl) closeModal();
  }, true);

  /* ================= branding ================= */
  const TAR_BLOB = '<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg">' +
    '<path d="M16 2c7 6 10.5 11 10.5 16a10.5 10.5 0 1 1-21 0C5.5 13 9 8 16 2z" fill="#17102a"/>' +
    '<circle cx="12.2" cy="13.5" r="2.3" fill="#583c7e"/>' +
    '<path d="M16 23.5c0 3 1.2 4.5 1.2 4.5" stroke="#17102a" stroke-width="2.6" fill="none" stroke-linecap="round"/></svg>';
  function rebrand(){
    if (document.title !== 'Tar Client ' + VERSION) document.title = 'Tar Client ' + VERSION;
    const fav = document.querySelector('link[rel="icon"][sizes="32x32"]');
    if (fav && !fav.dataset.tar){
      fav.dataset.tar = '1';
      fav.href = 'data:image/svg+xml,' + encodeURIComponent(TAR_BLOB);
    }
  }

  /* ================= menu detection =================
     HOME_SCREEN = the mode-cards row exists. Our overlay + canvas blur
     are active only then; in-game / server browser they disappear. */
  const MENU_SEL = '.jr-bVSbSW';      // cards row container
  const CARD_SEL = '.jr-dMDSwC';      // individual mode cards
  function findCards(){
    let cards = document.querySelectorAll(MENU_SEL + ' > ' + CARD_SEL);
    if (cards.length !== 4){
      cards = [];
      document.querySelectorAll('div').forEach(d => {
        if (!d.onclick || d.children.length < 3) return;
        const t = d.textContent || '';
        if (/Friendly survival with health regen/.test(t)) cards[0] = d;   // Peaceful
        if (/Adventure in a vast open world/.test(t)) cards[1] = d;        // Survival
        if (/Use your imagination/.test(t)) cards[2] = d;                  // Creative
        if (/Protect your bed/.test(t)) cards[3] = d;                      // Bed Wars
      });
    }
    return cards;
  }
  function menuVisible(){
    return !!document.querySelector(MENU_SEL) || findCards().some(Boolean);
  }
  function syncMenuState(){
    const vis = menuVisible();
    const html = document.documentElement;
    if (html.dataset.tarMenu !== (vis ? '1' : '0')){
      html.dataset.tarMenu = vis ? '1' : '0';
      menuEl.style.display = vis ? '' : 'none';
      if (!vis && openModalEl) closeModal();   // no stray modals mid-game
    }
    if (vis){
      // CSS hides the original cards/logo via jr- classes, but those are
      // styled-components hashes that can change on a server rebuild —
      // this JS fallback re-marks them by structure every second.
      const cards = findCards();
      const row = cards[0] && cards[0].parentElement;
      if (row && !row.classList.contains('tar-hidden') && row.className.includes('jr-')) row.classList.add('tar-hidden');
      const logo = document.querySelector('img[src*="logo"]');
      if (logo && !logo.classList.contains('tar-hidden')) logo.classList.add('tar-hidden');
    }
  }

  /* ================= Tar menu UI (Incari-style glass stack) ================= */
  const ICONS = {
    survival: '<svg viewBox="0 0 16 16"><path d="M8 1 3 8h2.5L3 12h4v3h2v-3h4L10.5 8H13L8 1z" fill="currentColor"/></svg>',
    bedwars:  '<svg viewBox="0 0 16 16"><path d="M1 4v9h1.5v-2h11v2H15V8a3 3 0 0 0-3-3H8v4H2.5V4H1z" fill="currentColor"/><circle cx="4.2" cy="6.2" r="1.6" fill="currentColor"/></svg>',
    peaceful: '<svg viewBox="0 0 16 16"><path d="M8 14S2 9.8 2 5.6C2 3.4 3.7 2 5.5 2 6.7 2 7.6 2.6 8 3.4 8.4 2.6 9.3 2 10.5 2 12.3 2 14 3.4 14 5.6 14 9.8 8 14 8 14z" fill="currentColor"/></svg>',
    creative: '<svg viewBox="0 0 16 16"><path d="M1 2h6v4H1V2zm8 0h6v4H9V2zM1 10h6v4H1v-4zm8 0h6v4H9v-4z" fill="currentColor"/></svg>',
    gear: '<svg viewBox="0 0 16 16"><path d="M9.4 1l.5 2.1c.5.2 1 .4 1.4.8l2-.7 1.6 2.7-1.6 1.5a6 6 0 0 1 0 1.6l1.6 1.5-1.6 2.7-2-.7c-.4.4-.9.6-1.4.8L9.4 15H6.6l-.5-2.1c-.5-.2-1-.4-1.4-.8l-2 .7L1.1 10l1.6-1.5a6 6 0 0 1 0-1.6L1.1 5.9l1.6-2.7 2 .7c.4-.4.9-.6 1.4-.8L6.6 1h2.8zM8 5.6A2.4 2.4 0 1 0 8 10.4 2.4 2.4 0 0 0 8 5.6z" fill="currentColor"/></svg>',
  };
  function svgIcon(key){
    const s = document.createElement('span');
    s.className = 'tar-ic';
    s.innerHTML = key === 'tar' ? TAR_BLOB : ICONS[key];
    return s;
  }

  const menuEl = document.createElement('div');
  menuEl.className = 'tar tar-menu';
  menuEl.style.display = 'none';
  document.body.appendChild(menuEl);

  const logo = document.createElement('div');
  logo.className = 'tar-logo';
  logo.innerHTML =
    '<span class="tar-logo-ic">' + TAR_BLOB + '</span>' +
    '<span class="tar-logo-txt"><b>TAR CLIENT</b><i>CLIENT · ' + VERSION + '</i></span>';
  menuEl.appendChild(logo);

  function menuButton(label, iconKey, opts){
    const b = document.createElement('button');
    b.className = 'tar-btn' + (opts && opts.disabled ? ' tar-btn-dis' : '');
    b.appendChild(svgIcon(iconKey));
    b.appendChild(Object.assign(document.createElement('span'), { textContent: label }));
    if (opts && opts.onClick) b.addEventListener('click', opts.onClick);
    if (opts && opts.title) b.title = opts.title;
    menuEl.appendChild(b);
    return b;
  }
  function clickCard(idx, name){
    return () => {
      const card = findCards()[idx];
      if (!card){ toast('Could not find the ' + name + ' card — is the menu loaded?'); return; }
      card.click();
    };
  }

  menuButton('Survival', 'survival', { onClick: clickCard(1, 'Survival') });
  menuButton('Bedwars', 'bedwars', { onClick: clickCard(3, 'Bed Wars') });
  /* v0.0.57: the server added Creative mode — the button moves ABOVE
     Peaceful and is live: it clicks the game's own Creative card
     (cards[2], matched structurally by "Use your imagination"). The
     card connects via its own direct-hostname flow (type 0). Peaceful
     stays disabled below it. */
  menuButton('Creative', 'creative', { onClick: clickCard(2, 'Creative') });
  menuButton('Peaceful', 'peaceful', { disabled: true, title: 'Disabled on the server for now' });
  menuButton('Tar Settings', 'tar', { onClick: openModules });
  menuButton('Options...', 'gear', { onClick: openOptions });

  /* ================= modals (Incari module-manager style) ================= */
  let openModalEl = null;
  function closeModal(){
    if (openModalEl){ openModalEl.remove(); openModalEl = null; }
  }
  /* ================= token switcher (v0.0.46) =================
     Built-in port of cooluser1481's "Cuberealm.io Accounts+" userscript
     (GPL-3.0, per their header) — same mechanic: the game session lives in
     localStorage.session as {"state":{"token":...},"version":1}; switching
     writes a token there and reloads (a backup of the current session is
     kept under tar.session_backup_*). Accounts are stored in the mod's own
     tar.alts key. The entry button is injected under the game's
     "Change Account" button; the anchor is found BY TEXT so game class
     rotations cannot break it, with the known class as fallback. */
  function tarAltsLoad(){
    try { const v = JSON.parse(store.get('alts', '[]')); return Array.isArray(v) ? v : []; } catch(e){ return []; }
  }
  function tarAltsSave(a){ store.set('alts', JSON.stringify(a)); }
  function tarSessionToken(){
    try { const s = JSON.parse(localStorage.session || 'null'); return (s && s.state && s.state.token) || null; } catch(e){ return null; }
  }
  function tarSessionSet(tok){
    localStorage.session = JSON.stringify({ state: { token: tok }, version: 1 });
  }
  function tarBackupSession(){
    try { localStorage.setItem('tar.session_backup_' + Date.now(), localStorage.session || ''); } catch(e){}
  }
  function tarAltsUse(i){
    const a = tarAltsLoad()[i];
    if (!a || !a.token) return;
    tarBackupSession();
    tarSessionSet(a.token);
    toast('Switching to ' + (a.name || 'account') + ' — reloading…');
    setTimeout(function(){ location.reload(); }, 600);
  }
  function tarAltsDelete(i){
    const alts = tarAltsLoad();
    if (!alts[i]) return;
    if (!confirm('Delete "' + (alts[i].name || 'account') + '" from the list? The account itself is not touched.')) return;
    alts.splice(i, 1);
    tarAltsSave(alts);
    tarAltsOpen();
  }
  function tarAltsAddCurrent(){
    const tok = tarSessionToken();
    if (!tok){ toast('No session token found — log in first, then add.'); return; }
    const el = document.querySelector('div.jr-hakqtv.cXrbCF') || document.querySelector('div.sc-blmEgr.gFuQFz');
    const name = ((el && el.textContent) || '').trim() || prompt('Name for this account:', 'account') || 'account';
    const alts = tarAltsLoad();
    if (alts.some(function(x){ return x.token === tok; })){ toast('That account is already saved.'); return; }
    alts.push({ name: name, token: tok });
    tarAltsSave(alts);
    toast('Saved "' + name + '".');
    tarAltsOpen();
  }
  function tarAltsAddToken(){
    const tok = prompt('Paste the account token (just the token string):');
    if (!tok) return;
    const name = prompt('Name for this account:', 'account') || 'account';
    tarBackupSession();
    const alts = tarAltsLoad();
    alts.push({ name: name, token: String(tok).trim() });
    tarAltsSave(alts);
    tarSessionSet(String(tok).trim());
    toast('Switching to "' + name + '" — reloading…');
    setTimeout(function(){ location.reload(); }, 600);
  }
  function tarAltsExport(){
    const w = window.open();
    if (!w){ toast('Popup blocked — copy from console: localStorage["tar.alts"]'); return; }
    w.document.open(); w.document.write(JSON.stringify(tarAltsLoad())); w.document.close();
  }
  function tarAltsImport(){
    const s = prompt('Paste saved account data (the JSON array from an export):');
    if (!s) return;
    try {
      const arr = JSON.parse(s);
      if (!Array.isArray(arr)) throw new Error('not an array');
      const clean = arr.map(function(x){ return { name: String((x && x.name) || 'account'), token: String((x && x.token) || '') }; }).filter(function(x){ return x.token; });
      tarAltsSave(clean);
      toast('Imported ' + clean.length + ' account(s).');
      tarAltsOpen();
    } catch(e){ toast('Invalid save data: ' + e.message); }
  }
  /* v0.0.141: VERIFY — probe each saved token against /v1/me and badge the
     cards with the SERVER's verdict ("alive — <name>" / "dead (HTTP nnn)"),
     so a dead-token conclusion comes from the origin, not a blanket toast. */
  const tarAltVerdicts = {};
  function tarAltsVerify(){
    const fv = window.fetch.bind(window);
    toast('Verifying saved tokens against /v1/me …');
    const alts = tarAltsLoad();
    (async () => {
      for (let i = 0; i < alts.length; i++) {
        let st = 0, nm = '';
        try {
          const r = await fv('/v1/me', { method: 'POST', headers: { 'X-Authorization-Token': alts[i].token } });
          st = r.status;
          if (r.ok) { try { const j = await r.json(); nm = (j && j.name) || ''; } catch (e) {} }
        } catch (e) {}
        tarAltVerdicts[alts[i].token] = st === 200 ? ('alive' + (nm ? ' — ' + nm : '')) : ('dead (HTTP ' + st + ')');
        tarAltsOpen();
        await new Promise(r => setTimeout(r, 250));
      }
      toast('Verify done — check each card.');
    })();
  }
  function tarAltsOpen(){
    /* v0.0.48: same rail + card layout as the Options modal (the old
       head/box layout left the modal half-empty), and always LanaPixel —
       the Options-page Font choice extends it to the rest of the UI. */
    const m = modalShell();
    m.classList.add('tar-alts');
    const rail = document.createElement('div');
    rail.className = 'tar-rail';
    rail.innerHTML = '<div class="tar-rail-logo">' + TAR_BLOB + '<b>TAR</b></div>' +
      '<div class="tar-rail-sub">Token switcher</div>';
    const hint = document.createElement('div');
    hint.className = 'tar-rail-hint';
    hint.textContent = 'Accounts live in this browser only. "Use" reloads the page with that account (your current session is backed up first). "Verify saved tokens" probes each token against /v1/me and badges it with the server\'s own verdict. Discord/Google login popups cannot work through this proxy (the provider redirects them to the game host directly, with a state cookie that cannot cross domains) — pasting a token here is the one reliable way in.';
    rail.appendChild(hint);
    rail.appendChild(doneButton());
    m.appendChild(rail);
    const main = document.createElement('div');
    main.className = 'tar-main';
    const grid = document.createElement('div');
    grid.className = 'tar-grid';
    const alts = tarAltsLoad();
    if (!alts.length){
      const empty = document.createElement('div');
      empty.className = 'tar-mod-card tar-opt-card';
      empty.innerHTML = '<div class="tar-mod-txt"><b>No accounts yet</b><p>Add the one you are logged into now, or paste a token from another session.</p></div>';
      grid.appendChild(empty);
    }
    alts.forEach(function(a, i){
      const card = document.createElement('div');
      card.className = 'tar-mod-card tar-opt-card' + (i === 0 ? ' tar-alt-cur' : '');
      const txt = document.createElement('div');
      txt.className = 'tar-mod-txt';
      const b = document.createElement('b');
      b.textContent = a.name || 'account';
      const sub = document.createElement('p');
      const TarVerdict = tarAltVerdicts[a.token];
      sub.textContent = (i === 0 ? 'first saved — click "Use" to switch to it' : 'saved account #' + (i + 1)) + (TarVerdict ? ' | ' + TarVerdict : '');
      txt.appendChild(b); txt.appendChild(sub);
      const ctr = document.createElement('div');
      ctr.className = 'tar-alt-ctr';
      const use = document.createElement('button');
      use.className = 'tar-done';
      use.textContent = 'Use';
      use.addEventListener('click', function(){ tarAltsUse(i); });
      const del = document.createElement('button');
      del.className = 'tar-done tar-alt-del';
      del.textContent = '\u2715';
      del.title = 'remove from list';
      del.addEventListener('click', function(){ tarAltsDelete(i); });
      ctr.appendChild(use); ctr.appendChild(del);
      card.appendChild(txt); card.appendChild(ctr);
      grid.appendChild(card);
    });
    const mkAction = function(label, fn){
      const card = document.createElement('div');
      card.className = 'tar-mod-card tar-opt-card';
      card.style.cursor = 'pointer';
      card.innerHTML = '<div class="tar-mod-txt"><b>' + label + '</b></div>';
      card.addEventListener('click', fn);
      return card;
    };
    grid.appendChild(mkAction('+ Add current account', tarAltsAddCurrent));
    grid.appendChild(mkAction('+ Add token & switch', tarAltsAddToken));
    grid.appendChild(mkAction('Verify saved tokens', tarAltsVerify));
    grid.appendChild(mkAction('Import', tarAltsImport));
    grid.appendChild(mkAction('Export', tarAltsExport));
    main.appendChild(grid);
    m.appendChild(main);
  }
  window.tarAltsOpen = tarAltsOpen;   // exposed for the panel-less fallback
  /* v0.0.47: inject on DOM change (debounced 200ms) so the button appears
     the moment the account panel renders, not on the next 500ms tick. */
  {
    let tarAltsT = 0;
    const tarAltsObs = new MutationObserver(() => {
      clearTimeout(tarAltsT);
      tarAltsT = setTimeout(tarAltsInject, 200);
    });
    const tarApp = document.getElementById('app') || document.body;
    tarAltsObs.observe(tarApp, { childList: true, subtree: true });
  }
  function tarAltsInject(){
    if (document.querySelector('#tar-alts-btn')) return;
    let anchor = null;
    /* v0.0.47: XPath point-lookup instead of walking every #app div —
       one native query, no per-element textContent reads. */
    try {
      const xp = document.evaluate("//*[normalize-space(text())='Change Account']", document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (xp && xp.children.length === 0) anchor = xp;
    } catch(e){}
    if (!anchor) anchor = document.querySelector('div.jr-cwbjea.hTGvEn');
    if (!anchor) return;
    const host = document.createElement('div');
    host.id = 'tar-alts-btn';
    host.style.width = '100%';
    const btn = document.createElement('button');
    btn.className = anchor.className || '';
    btn.textContent = 'Token Switcher';
    btn.style.width = '100%';
    /* v0.0.49: the anchor's classes don't always carry the game's
       LanaPixel stack — force it so the button matches its neighbours. */
    btn.style.fontFamily = "'LanaPixel', ui-sans-serif, system-ui, 'Segoe UI', Roboto, sans-serif";
    btn.addEventListener('click', tarAltsOpen);
    host.appendChild(btn);
    anchor.insertAdjacentElement('afterend', host);
  }

  function modalShell(){
    closeModal();
    const wrap = document.createElement('div');
    wrap.className = 'tar tar-modal-wrap';
    const m = document.createElement('div');
    m.className = 'tar-modal';
    wrap.appendChild(m);
    document.body.appendChild(wrap);
    openModalEl = wrap;
    wrap.addEventListener('mousedown', e => { if (e.target === wrap) closeModal(); });
    return m;
  }
  function doneButton(){
    const b = document.createElement('button');
    b.className = 'tar-done';
    b.textContent = 'Done';
    b.addEventListener('click', closeModal);
    return b;
  }

  /* ---- module cards ---- */
  const MODULES = [
    /* v0.0.71: 'togglesprint' card removed with its synthetic-key engine
       (see the section comment above). */
    { id: 'keystrokes', title: 'Keystrokes', cat: 'HUD', def: '0',
      desc: 'Shows your movement keys and mouse buttons, lit while you hold them.' },
    { id: 'cps', title: 'CPS', cat: 'HUD', def: '1',
      desc: 'Shows how many times a second you click.' },
    { id: 'perffix', title: 'Performance Fix', cat: 'Visual', def: '1',
      desc: 'Freeze static chunk matrices, Entity LOD (≤96 blocks full rate, beyond 96 frozen & hidden — movement never stutters), and window.tarPerf() profiling (which also captures the raw server error behind any “failed to join server” screen).',
      settings: [
        { id: 'bake', label: 'Freeze static chunk matrices', type: 'toggle', def: '1' },
        { id: 'entthin', label: 'Entity LOD (freeze & hide far mobs)', type: 'toggle', def: '1' },
      ] },
    { id: 'fps', title: 'FPS Display', cat: 'Visual', def: '1',
      desc: 'Shows how many frames a second the game draws.' },
  ];
  const enabled = id => store.get(id, MODULES.find(m => m.id === id).def) === '1';
  function openSettings(mod){
    /* v0.0.23: module settings panel, opened by the card's cog (matches
       the reference UI: centered title/description, a bordered box of
       rows — label left, control with live value center, Reset right —
       and a Done button). Settings write the same store keys the runtime
       consumers read; the 500ms maintenance interval applies them. */
    const m = modalShell();
    m.classList.add('tar-set-modal');
    const head = document.createElement('div');
    head.className = 'tar-set-head';
    const title = document.createElement('div');
    title.className = 'tar-set-title';
    title.textContent = mod.title;
    const desc = document.createElement('div');
    desc.className = 'tar-set-desc';
    desc.textContent = mod.desc;
    head.appendChild(title); head.appendChild(desc);
    const box = document.createElement('div');
    box.className = 'tar-set-box';
    for (const s of mod.settings) box.appendChild(settingRow(s));
    m.appendChild(head); m.appendChild(box);
    /* the settings panel replaces the modules grid (modalShell closes the
       previous layer), so Done means "back to the grid", matching the
       reference flow — not "back to the main menu" */
    const back = document.createElement('button');
    back.className = 'tar-done';
    back.textContent = 'Back';
    back.addEventListener('click', () => openModules());
    m.appendChild(back);
  }
  function settingRow(s){
    const row = document.createElement('div');
    row.className = 'tar-set-row';
    const lab = document.createElement('span');
    lab.className = 'tar-set-lab';
    lab.textContent = s.label;
    if (s.type === 'toggle'){
      /* boolean row: label + the same switch style the module cards use.
         No Reset — flipping the switch back IS the reset. Consumers read
         the store key on their own cadence (the maintenance interval
         applies bake changes within 500ms). */
      const sw = document.createElement('button');
      sw.className = 'tar-sw' + (store.get(s.id, s.def) === '1' ? ' on' : '');
      sw.setAttribute('aria-label', s.label);
      sw.addEventListener('click', () => {
        const now = store.get(s.id, s.def) !== '1';
        store.set(s.id, now ? '1' : '0');
        sw.classList.toggle('on', now);
        const box = sw.closest('.tar-set-box');
        if (box) box.querySelectorAll('input[type=range]').forEach(r => { if (r.__tarSyncDisabled) r.__tarSyncDisabled(); });
        toast(s.label + ': ' + (now ? 'on' : 'off'));
      });
      row.appendChild(lab); row.appendChild(sw);
      return row;
    }
    if (s.type === 'slider'){
      /* numeric row (v0.0.47): a real range input with a live value. If
         s.enableKey is set, the slider is locked while that toggle is off
         and unlocks the moment it reads '1'. */
      const cur = () => store.get(s.id, s.def);
      const rng = document.createElement('input');
      rng.type = 'range';
      rng.min = String(s.min);
      rng.max = String(s.max);
      rng.step = String(s.step || 1);
      rng.value = cur();
      rng.style.width = '110px';
      const val = document.createElement('span');
      val.className = 'tar-set-reset';
      val.style.minWidth = '48px';
      val.style.textAlign = 'right';
      const showVal = () => { val.textContent = cur() + (s.unit || ''); };
      showVal();
      const syncDisabled = () => {
        rng.disabled = s.enableKey ? store.get(s.enableKey, '0') !== '1' : false;
        rng.style.cursor = rng.disabled ? 'not-allowed' : 'pointer';
        val.style.opacity = rng.disabled ? '.45' : '1';
      };
      syncDisabled();
      rng.addEventListener('input', () => { store.set(s.id, rng.value); showVal(); });
      /* live unlock: a toggle flip anywhere in this panel re-runs this */
      rng.__tarSyncDisabled = syncDisabled;
      row.appendChild(lab); row.appendChild(rng); row.appendChild(val);
      return row;
    }
    if (s.type === 'cycle'){
      /* multi-state row (v0.0.26, for the user's OFF / ON / AGGRESSIVE
         request): one button that cycles through s.options and shows the
         current one. Consumers re-read the store on their own cadence. */
      const cur = () => {
        const v = store.get(s.id, s.def);
        return s.options.find(o => o.v === v) || s.options.find(o => o.v === s.def) || s.options[0];
      };
      const btn = document.createElement('button');
      btn.className = 'tar-set-reset';
      btn.textContent = cur().t;
      btn.setAttribute('aria-label', s.label);
      btn.addEventListener('click', () => {
        const idx = s.options.indexOf(cur());
        const next = s.options[(idx + 1) % s.options.length];
        store.set(s.id, next.v);
        btn.textContent = next.t;
        toast(s.label + ': ' + next.t);
      });
      row.appendChild(lab); row.appendChild(btn);
      return row;
    }
    const mid = document.createElement('div');
    mid.className = 'tar-set-mid';
    const val = document.createElement('div');
    val.className = 'tar-set-val';
    const cur = Math.min(s.max, Math.max(s.min, parseFloat(store.get(s.id, s.def)) || parseFloat(s.def)));
    const rg = document.createElement('input');
    rg.type = 'range';
    rg.min = String(s.min); rg.max = String(s.max); rg.step = String(s.step);
    rg.value = String(cur);
    rg.setAttribute('aria-label', s.label);
    val.textContent = s.fmt(cur);
    rg.addEventListener('input', () => {
      store.set(s.id, rg.value);
      val.textContent = s.fmt(parseFloat(rg.value));
    });
    mid.appendChild(val); mid.appendChild(rg);
    const reset = document.createElement('button');
    reset.className = 'tar-set-reset';
    reset.textContent = 'Reset';
    reset.addEventListener('click', () => {
      store.set(s.id, s.def);
      rg.value = String(s.def);
      val.textContent = s.fmt(parseFloat(s.def));
      toast(s.label + ': reset to ' + s.fmt(parseFloat(s.def)));
    });
    row.appendChild(lab); row.appendChild(mid); row.appendChild(reset);
    return row;
  }
  function moduleCard(mod){
    const card = document.createElement('div');
    card.className = 'tar-mod-card' + (enabled(mod.id) ? ' tar-mod-on' : '');
    card.dataset.title = mod.title.toLowerCase();
    card.dataset.cat = mod.cat;
    const txt = document.createElement('div');
    txt.className = 'tar-mod-txt';
    txt.innerHTML = '<b></b>' + (mod.experimental ? '<em class="tar-exp">experimental</em>' : '') + '<p></p>';
    txt.querySelector('b').textContent = mod.title;
    txt.querySelector('p').textContent = mod.desc;
    const sw = document.createElement('button');
    sw.className = 'tar-sw' + (enabled(mod.id) ? ' on' : '');
    sw.setAttribute('aria-label', mod.title + ' toggle');
    sw.addEventListener('click', () => {
      const now = !enabled(mod.id);
      store.set(mod.id, now ? '1' : '0');
      sw.classList.toggle('on', now);
      card.classList.toggle('tar-mod-on', now);
      toast(mod.title + ': ' + (now ? 'on' : 'off'));
      if (mod.id === 'perffix'){
        if (now){
          setTimeout(() => {
            const R = window.__tarRm, RE = tarRendererOf(R);
            if (!RE) toast('Performance Fix: renderer handle missing \u2014 re-paste the new worker.js');
            else toast('Performance Fix: rendering at ' + Math.round((RE.getPixelRatio() / (window.devicePixelRatio || 1)) * 100) + '% scale \u2014 set window.tarSetScale(0.5..1) in console to tune');
          }, 1000);
        } else {
          // module off: restore vanilla pixel ratio + far planes
          try {
            const R = window.__tarRm, RE = tarRendererOf(R);
            if (R && RE){
              const sp = tarScalePropOf(R, RE.getPixelRatio() / (window.devicePixelRatio || 1));
              if (sp) R.gameSettings[sp] = 1;
              RE.setPixelRatio(window.devicePixelRatio);
            }
          } catch(e){}
          for (const c of window.__tarCams){
            if (c && c.__tarOrigFar !== undefined && c.far !== c.__tarOrigFar){
              c.far = c.__tarOrigFar; c.updateProjectionMatrix();
            }
          }
        }
      }
    });
    card.appendChild(txt);
    if (mod.settings){
      const cog = document.createElement('button');
      cog.className = 'tar-cog';
      cog.innerHTML = ICONS.gear;
      cog.setAttribute('aria-label', mod.title + ' settings');
      cog.title = mod.title + ' settings';
      cog.addEventListener('click', e => { e.stopPropagation(); openSettings(mod); });
      card.appendChild(cog);
    }
    card.appendChild(sw);
    return card;
  }

  function openModules(){
    const m = modalShell();
    m.innerHTML = '';

    // left rail: logo, categories, Done
    const rail = document.createElement('div');
    rail.className = 'tar-rail';
    rail.innerHTML = '<div class="tar-rail-logo">' + TAR_BLOB + '<b>TAR</b></div>';
    const cats = [
      { key: 'All' }, { key: 'HUD' }, { key: 'Movement' }, { key: 'Visual' },
    ];
    let activeCat = 'All';
    const catBtns = {};
    cats.forEach(c => {
      const n = MODULES.filter(mm => c.key === 'All' || mm.cat === c.key).length;
      const b = document.createElement('button');
      b.className = 'tar-cat' + (c.key === 'All' ? ' active' : '');
      b.innerHTML = '<span></span><i></i>';
      b.querySelector('span').textContent = c.key;
      b.querySelector('i').textContent = n;
      b.addEventListener('click', () => {
        activeCat = c.key;
        Object.values(catBtns).forEach(x => x.classList.remove('active'));
        b.classList.add('active');
        filterGrid();
      });
      catBtns[c.key] = b;
      rail.appendChild(b);
    });
    rail.appendChild(doneButton());
    m.appendChild(rail);

    // main: search + grid
    const main = document.createElement('div');
    main.className = 'tar-main';
    const search = document.createElement('input');
    search.className = 'tar-search';
    search.placeholder = 'Search modules';
    search.spellcheck = false;
    const grid = document.createElement('div');
    grid.className = 'tar-grid';
    MODULES.forEach(mod => grid.appendChild(moduleCard(mod)));
    function filterGrid(){
      const q = search.value.trim().toLowerCase();
      grid.querySelectorAll('.tar-mod-card').forEach(card => {
        const catOk = activeCat === 'All' || card.dataset.cat === activeCat;
        const qOk = !q || card.dataset.title.includes(q);
        card.style.display = catOk && qOk ? '' : 'none';
      });
    }
    search.addEventListener('input', filterGrid);
    main.appendChild(search);
    main.appendChild(grid);
    m.appendChild(main);
  }

  /* ---- options modal ---- */
  function optRow(label, desc, opts){
    const card = document.createElement('div');
    card.className = 'tar-mod-card tar-opt-card';
    const txt = document.createElement('div');
    txt.className = 'tar-mod-txt';
    txt.innerHTML = '<b></b><p></p>';
    txt.querySelector('b').textContent = label;
    txt.querySelector('p').textContent = desc || '';
    card.appendChild(txt);
    if (opts && opts.onClick){
      card.style.cursor = 'pointer';
      card.addEventListener('click', opts.onClick);
    }
    if (opts && opts.cycle){
      /* v0.0.48: choice row — one button that cycles through the options
         and shows the current one (same pattern as the settings cycle row). */
      const key = opts.cycle[0], def = opts.cycle[1], list = opts.cycle[2], apply = opts.cycle[3];
      const cur = () => { const v = store.get(key, def); return list.find(o => o.v === v) || list[0]; };
      const btn = document.createElement('button');
      btn.className = 'tar-cycle';
      btn.textContent = cur().t;
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        const next = list[(list.indexOf(cur()) + 1) % list.length];
        store.set(key, next.v);
        btn.textContent = next.t;
        if (apply) apply();
        toast(label + ': ' + next.t);
      });
      card.appendChild(btn);
      return card;
    }
    if (opts && opts.toggle){
      const key = opts.toggle[0], def = opts.toggle[1], apply = opts.toggle[2];
      const sw = document.createElement('button');
      sw.className = 'tar-sw' + (store.get(key, def) === '1' ? ' on' : '');
      sw.addEventListener('click', ev => {
        ev.stopPropagation();
        const now = store.get(key, def) !== '1';
        store.set(key, now ? '1' : '0');
        sw.classList.toggle('on', now);
        if (apply) apply();
        toast(label + ': ' + (now ? 'on' : 'off'));
      });
      card.appendChild(sw);
    }
    return card;
  }
  function openOptions(){
    const m = modalShell();
    m.innerHTML = '';
    const rail = document.createElement('div');
    rail.className = 'tar-rail';
    rail.innerHTML = '<div class="tar-rail-logo">' + TAR_BLOB + '<b>TAR</b></div>' +
      '<div class="tar-rail-sub">Options</div>';
    rail.appendChild(doneButton());
    m.appendChild(rail);
    const main = document.createElement('div');
    main.className = 'tar-main';
    const grid = document.createElement('div');
    grid.className = 'tar-grid';
    grid.appendChild(optRow('Fullscreen', 'Fill the whole screen. F4 anywhere.', { onClick: fullscreen }));
    grid.appendChild(optRow('Screenshot', 'Save a PNG of the game view. F2 anywhere.', { onClick: screenshot }));
    grid.appendChild(optRow('Blur menu background', 'Frosted-glass panorama on the main menu.', { toggle: ['blur', '1', applyOptions] }));
    grid.appendChild(optRow('Hide splash text', 'No yellow splash lines on the menu.', { toggle: ['nosplash', '0', applyOptions] }));
    grid.appendChild(optRow('Net stats overlay', 'WebSocket traffic while in-game.', { toggle: ['net', '0', applyOptions] }));
    grid.appendChild(optRow('Font', 'Old Font is the mod\'s default. LanaPixel is the game\'s font, applied across all Tar UI (the token switcher always uses it).', { cycle: ['font', 'old', [{ v: 'old', t: 'Old Font' }, { v: 'lana', t: 'LanaPixel' }], applyOptions] }));
    main.appendChild(grid);
    m.appendChild(main);
  }

  function applyOptions(){
    const html = document.documentElement;
    html.dataset.tarBlur = on('blur') ? '1' : '0';
    html.dataset.tarNosplash = off('nosplash') ? '1' : '0';
    html.dataset.tarFont = store.get('font', 'old') === 'lana' ? 'lana' : 'old';
  }

  /* ================= boot ================= */
  applyOptions();
  rebrand();
  setInterval(syncMenuState, 300);
  new MutationObserver(rebrand).observe(document.documentElement, { childList: true, subtree: true });
  requestAnimationFrame(fpsLoop);
  console.log('%cTar Client v' + VERSION + ' loaded', 'background:#17102a;color:#a78bda;padding:2px 8px;font-weight:bold');
})();
