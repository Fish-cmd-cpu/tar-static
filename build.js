#!/usr/bin/env node
/* Tar Client build pipeline — v0.0.142o.
 *
 * Downloads the live game client from https://jazzrealm.duckdns.org, applies
 * EVERY Tar Client bundle patch at build time (the exact same patch pipeline
 * the v0.0.141 worker applied at serve time, ported verbatim), and writes the
 * patched files into ./public with upstream paths preserved. The Cloudflare
 * Worker then serves them from the Static Assets binding — 0 Worker CPU for
 * all patched content.
 *
 * Patch routing is marker-based, exactly like the deployed worker:
 *   a bundle carrying 'Failed to join server'  -> patchMain      (game logic)
 *   a bundle carrying '[boot]' + 'sha384-'     -> patchBoot      (digest table)
 *   a bundle carrying 'The game was updated'   -> patchWd        (engine)
 *   a bundle shaped like the net worker        -> patchNetWorker (beacons)
 *   everything else                            -> served verbatim
 *
 * Fail-fast: every REQUIRED anchor is checked; a single miss aborts the build
 * with a report naming the bundle + anchor, so a broken build never deploys.
 * Set TAR_SOFT=1 to downgrade the report to warnings (escape hatch while
 * re-anchoring after a rotation; the game still boots unpatched via the
 * worker's live-origin fallback).
 *
 * Usage:
 *   node build.js            full build into ./public
 *   node build.js --check    exit 0 = bundle set unchanged (safe skip),
 *                            exit 10 = changed (run a full build)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = '0.0.142o';
const UPSTREAM_HOST = 'jazzrealm.duckdns.org';
const UPSTREAM = 'https://' + UPSTREAM_HOST;
const UA = 'TarClient-Build/' + VERSION;
const OUT = path.resolve(__dirname, 'public');
const LAST_FILE = path.resolve(__dirname, 'last-bundle.txt');
const SOFT = process.env.TAR_SOFT === '1';
const CHECK_ONLY = process.argv.includes('--check');

/* ================= upstream fetch with retry ================= */
async function fetchRaw(url, tries = 4) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      lastErr = e;
      await new Promise(res => setTimeout(res, 800 * (i + 1)));
    }
  }
  throw new Error('fetch failed after ' + tries + ' tries: ' + url + ' (' + (lastErr && lastErr.message || lastErr) + ')');
}

/* ================= digests (must match the browser's WebCrypto) ================= */
const sha384b64 = t => crypto.createHash('sha384').update(t, 'utf8').digest('base64');
const sha256b64 = t => crypto.createHash('sha256').update(t, 'utf8').digest('base64');

/* v0.0.142f: LIVE ORIGIN ENDPOINT for the RTC re-point. The engine bundle
 * fabricates the room link's ice-lite SDP answer from BUILD-TIME constants
 * baked into the bundle:  wo={at:[{ip:"<server-ip>",port:443}],hash:"<sha256
 * of the server cert>"}  — the candidate IP the data channel dials and the
 * DTLS fingerprint it pins. The 12-29 server migration moved
 * jazzrealm.duckdns.org to 5.230.106.74 (the baked 5.231.116.20 is DEAD:
 * TCP connect times out) and re-issued its certificate, so every hidden
 * link died in ~3s and every join fell through to the relayed WebSocket —
 * which the new origin now kills for Cloudflare egress (probed live:
 * upgrade accepted, then zero frames, socket lost; the SAME token JOINS
 * fully direct from a reachable vantage — world state + chat in <1s).
 * The pipeline therefore resolves the CURRENT A record + the CURRENT cert
 * sha-256 (real TLS handshake, SNI = the hostname, connect = the resolved
 * IP) once per build and re-points both values (see patchWd). Never
 * hard-fails: a failed resolution keeps the upstream values, and the net
 * worker's /play/ tunnel relay (v0.0.142h) still carries joins. */
async function resolveOriginEndpoint() {
  const out = { ip: null, port: 443, fp: null, err: '' };
  const dns = require('dns').promises;
  const tls = require('tls');
  try {
    const a = await dns.resolve4(UPSTREAM_HOST);
    if (a && a.length) out.ip = a[0]; else out.err += 'dns: no A record';
  } catch (e) { out.err += 'dns: ' + ((e && e.message) || e); }
  await new Promise(res => {
    let done = false;
    const fin = () => { if (!done) { done = true; try { s.destroy(); } catch (e) {} res(); } };
    let s;
    try {
      s = tls.connect({ host: out.ip || UPSTREAM_HOST, port: 443, servername: UPSTREAM_HOST, timeout: 8000 }, () => {
        try { const c = s.getPeerCertificate(true); out.fp = (c && c.fingerprint256) || null; } catch (e) {}
        if (!out.fp) out.err += ' tls: no cert';
        fin();
      });
      s.on('error', e => { out.err += ' tls: ' + ((e && e.message) || e); fin(); });
      s.on('timeout', () => { out.err += ' tls: timeout'; fin(); });
    } catch (e) { out.err += ' tls: ' + ((e && e.message) || e); fin(); }
  });
  return out;
}

/* ================= patch pipeline (ported verbatim from v0.0.141) =================
 * The comments below are condensed; the anchors and replacements are
 * byte-identical to the worker's serve-time pipeline. */

// -- patchMain: game-logic bundle --
// [\w$]+ — minified class/property names can start with $ (camera was $J in
// gen 117; the renderer class will be eventually too)
const CAM_RE = /new ([\w$]+)\((?=[^(),]+,window\.innerWidth\/window\.innerHeight,[\d.]+,1e3\))/g;
// v0.0.142c: powerPreference moved into the string table (O(248)) on 454 —
// accept both the literal and the lookup form.
const RM_RE = /new ([\w$]+)\(\{canvas:this\.[\w$]+,antialias:!1,powerPreference:(?:"high-performance"|[\w$]+\(\d+\))\}\)/;
const FB_HOOK = ',window.__tarRm=this';
// join-failure capture — shape regex, captured identifiers substituted below.
const JOINERR_RX = /catch\(([\w$]+)\)\{console\.error\(\1\);let ([\w$]+)="Failed to join server",([\w$]+)="Please try again";(?!window\.__tarJoinErr)/;
// F3 debug overlay: two generations listed; the FIRST anchor present wins.
const F3_PAIRS = [
  [/chunks:String\(this\.chunksLoaded\)(?!\+" \| Tar meshed)/,
   'chunks:String(this.chunksLoaded)+" | Tar meshed: "+(window.__tarMeshCount||0)+" dropped: "+(window.__tarFarMap?window.__tarFarMap.size:0)'],
  ['Total Chunks Loaded: `+this.chunksLoaded',
   'Total Chunks Loaded: `+this.chunksLoaded+" | Tar meshed: "+(window.__tarMeshCount||0)+" dropped: "+(window.__tarFarMap?window.__tarFarMap.size:0)'],
];
// Frame-segment instrumentation (v0.0.14 era). Kept data-driven: all finds
// target code retired by the gen-22 restructure — segs=0 is EXPECTED and
// fail-open on modern builds (never a failure).
const SEG_PAIRS = [["for(let U=0,Q=Object.values(this.QD);U<Q.length;U++)Q[U].onFrame(d,l);}", "window.__tarSeg('entities.frame',()=>{for(let U=0,Q=Object.values(this.QD);U<Q.length;U++){var TarE=Q[U];if(!window.__tarEntGate||window.__tarEntGate(TarE))TarE.onFrame(d,l);}})}"], ["this.renderer.onFrame(s,this.tickBacklog),this.worldScene.onFrame(s,this.tickBacklog),this.debugStats.tickDelta=this.tickLength,this.debugStats.onTick();", "window.__tarSeg('renderer.frame',()=>this.renderer.onFrame(s,this.tickBacklog)),window.__tarSeg('worldScene.frame',()=>this.worldScene.onFrame(s,this.tickBacklog)),this.debugStats.tickDelta=this.tickLength,this.debugStats.onTick();"], ["this.zf.render(this.dV,this.O4),s.end();const n=this.zf.info.render.calls;this.zf.clearDepth(),s.begin(\"hand\"),this.zf.render(this.hf,this.nP),s.end();const t=this.zf.info.render.calls;if(this.zf.clearDepth(),s.begin(\"overlay\"),this.zf.render(this.Mt,this.QZ)", "window.__tarRenderCam=this.O4,window.__tarSeg('render.world',()=>this.zf.render(this.dV,this.O4)),s.end();const n=this.zf.info.render.calls;this.zf.clearDepth(),s.begin(\"hand\"),window.__tarSeg('render.fx',()=>this.zf.render(this.hf,this.nP)),s.end();const t=this.zf.info.render.calls;if(this.zf.clearDepth(),s.begin(\"overlay\"),window.__tarSeg('render.ui',()=>this.zf.render(this.Mt,this.QZ))"], ["FFow.tickBacklog-=FFow.tickLength,FFow.XQs(a_nV.A.XwH);FFow.XeB.onFrame(uBzb,FFow.tickBacklog),FFow.XtX.onFrame(uBzb,FFow.tickBacklog),FFow.XZS.Xpn=FFow.tickLength,FFow.XZS.XQs()", "FFow.tickBacklog-=FFow.tickLength,window.__tarSeg('tick',function(){FFow.XQs(a_nV.A.XwH)});window.__tarSeg('XeB',function(){FFow.XeB.onFrame(uBzb,FFow.tickBacklog)}),window.__tarSeg('XtX',function(){FFow.XtX.onFrame(uBzb,FFow.tickBacklog)}),FFow.XZS.Xpn=FFow.tickLength,FFow.XZS.XQs()"], ["this.XNj(fAER,FFow),this.playerControl.onFrame(fAER,FFow),this.XNX.onFrame(fAER,FFow),this.XNL.onFrame(fAER,FFow),this.XNJ.onFrame(fAER,FFow),this.XNy(fAER),this.XNs(fAER),this.XNv(fAER),this.XND(fAER),(uBzb=this.XNk)==null||uBzb.update(fAER),(vZgh=this.fpArmMixer)==null||vZgh.update(fAER),(kEle=this.XNe)==null||kEle.update(fAER),h_yk(1000008).frame(fAER),this.XNI(fAER)", "window.__tarSeg('XNj',()=>this.XNj(fAER,FFow)),window.__tarSeg('playerControl',()=>this.playerControl.onFrame(fAER,FFow)),window.__tarSeg('XNX',()=>this.XNX.onFrame(fAER,FFow)),window.__tarSeg('XNL',()=>this.XNL.onFrame(fAER,FFow)),window.__tarSeg('XNJ',()=>this.XNJ.onFrame(fAER,FFow)),window.__tarSeg('XNy',()=>this.XNy(fAER)),window.__tarSeg('XNs',()=>this.XNs(fAER)),window.__tarSeg('XNv',()=>this.XNv(fAER)),window.__tarSeg('XND',()=>this.XND(fAER)),window.__tarSeg('mixer1',()=>{var c=this.XNk;c==null||c.update(fAER)}),window.__tarSeg('fpArm',()=>{var v=this.fpArmMixer;v==null||v.update(fAER)}),window.__tarSeg('mixer2',()=>{var y=this.XNe;y==null||y.update(fAER)}),window.__tarSeg('hud',()=>h_yk(1000008).frame(fAER)),window.__tarSeg('XNI',()=>this.XNI(fAER))"], ["this.Xtb.info.reset(),this.Xtb.clear(),this.Xtb.render(this.Xbv,this.XbO),this.Xtb.clearDepth(),this.Xtb.render(this.Xpa,this.XpC),this.Xtb.clearDepth(),this.Xtb.render(this.Xpf,this.XpT)", "this.Xtb.info.reset(),this.Xtb.clear(),window.__tarSeg('render.world',()=>{window.__tarRenderCam=this.XbO;this.Xtb.render(this.Xbv,this.XbO)}),this.Xtb.clearDepth(),window.__tarSeg('render.overlay',()=>this.Xtb.render(this.Xpa,this.XpC)),this.Xtb.clearDepth(),window.__tarSeg('render.third',()=>this.Xtb.render(this.Xpf,this.XpT))"], ["for(var mIkE=(vZgh=this.snapshots[1]).snapshotTime-kEle,ACXP=vZgh.snapshotTime-uBzb.snapshotTime,elut=vZgh.snapshotTime<=kEle?0:mIkE/ACXP,pstL=0,YSQP=Object.values(this.entityById);pstL<YSQP.length;pstL++){var V$Ga=YSQP[pstL],LejN=uBzb.XtW.get(V$Ga.faceBlock),sThL=vZgh.XtW.get(V$Ga.faceBlock);V$Ga.XEh(LejN,sThL,elut);}", "window.__tarSeg('entities.interp',()=>{for(var mIkE=(vZgh=this.snapshots[1]).snapshotTime-kEle,ACXP=vZgh.snapshotTime-uBzb.snapshotTime,elut=vZgh.snapshotTime<=kEle?0:mIkE/ACXP,pstL=0,YSQP=Object.values(this.entityById);pstL<YSQP.length;pstL++){var V$Ga=YSQP[pstL],LejN=uBzb.XtW.get(V$Ga.faceBlock),sThL=vZgh.XtW.get(V$Ga.faceBlock);V$Ga.XEh(LejN,sThL,elut);}});"], ["for(var bSvf=0,DeEP=Object.values(this.entityById);bSvf<DeEP.length;bSvf++)DeEP[bSvf].onFrame(fAER,FFow);", "window.__tarSeg('entities.frame',()=>{for(let l=0,M=Object.values(this.SP);l<M.length;l++){var TarE=M[l];if(!window.__tarEntGate||window.__tarEntGate(TarE))TarE.onFrame(C,L);}})}"], ["mIkE.Xdo.onFrame(ACXP,elut);var pstL=elut/a_nV.A.XwH", "window.__tarSeg('player.ctrl',()=>mIkE.Xdo.onFrame(ACXP,elut));var pstL=elut/a_nV.A.XwH"], ["mIkE.ownModel.moveTo(sThL),YSQP=h_yk(1000004).sleepEye(YSQP,sThL,mIkE.ownModel),mIkE.ownModel.turnTo(mIkE.XzL()),mIkE.ownModel.onFrame(ACXP,elut)", "mIkE.ownModel.moveTo(sThL),YSQP=h_yk(1000004).sleepEye(YSQP,sThL,mIkE.ownModel),mIkE.ownModel.turnTo(mIkE.XzL()),window.__tarSeg('ownModel',()=>mIkE.ownModel.onFrame(ACXP,elut))"], ["kEle.XPp.onFrame(mIkE,ACXP),kEle._gameView.onFrame(mIkE,ACXP),kEle.XiO.onFrame(mIkE,ACXP),kEle.XNr.onFrame(mIkE,ACXP),h_yk(1000012).frame(kEle.XeB),kEle.followLight();", "window.__tarSeg('world.chunks',function(){kEle.XPp.onFrame(mIkE,ACXP)}),window.__tarSeg('world.gameView',function(){kEle._gameView.onFrame(mIkE,ACXP)}),window.__tarSeg('world.entities',function(){kEle.XiO.onFrame(mIkE,ACXP)}),window.__tarSeg('world.dmgSprites',function(){kEle.XNr.onFrame(mIkE,ACXP)}),window.__tarSeg('world.clock',function(){h_yk(1000012).frame(kEle.XeB)}),window.__tarSeg('followLight',function(){kEle.followLight()});"], ["YSQP.intensity=YSQP.userData.strength*kEle.lightNow);}for(var V$Ga=kEle.XeB.XtP,LejN=V$Ga.children,", "YSQP.intensity=YSQP.userData.strength*kEle.lightNow)}if((window.__tarLightGate||function(){return!0})(kEle.lightNow)){for(var V$Ga=kEle.XeB.XtP,LejN=V$Ga.children,"], ["sThL=kEle.XPp.rootObject,bSvf=kEle.XPp.XFJ.rootObject,DeEP=new Map(),mJnx=function(AKh_){for(var _kZA=AKh_;_kZA.parent&&_kZA.parent!==V$Ga&&_kZA.parent.parent!==V$Ga;)_kZA=_kZA.parent;var sTfZ=DeEP.get(_kZA);if(sTfZ===void 0){var v$MG=_kZA.matrixWorld.elements,xT_q=v$MG[12]-mIkE.vecX,RcWS=v$MG[13]-mIkE.vecY,kMwK=v$MG[14]-mIkE.vecZ;sTfZ=Math.max(kEle.lightAt(xT_q,RcWS+.3,kMwK),kEle.lightAt(xT_q,RcWS+1.3,kMwK),h_yk(1000012).handLightAt(v$MG[12],v$MG[13]+.8,v$MG[14])),DeEP.set(_kZA,sTfZ);}return sTfZ;},ezGu=0;ezGu<LejN.length;ezGu++)LejN[ezGu]!==sThL&&LejN[ezGu]!==bSvf&&LejN[ezGu].traverseVisible(function(AKh_){AKh_.isMesh&&!AKh_.isInstancedMesh&&kEle.shadeMesh(AKh_,mJnx(AKh_),!0);});kEle.XeB.XpE.traverseVisible(function(AKh_){AKh_.isMesh&&kEle.shadeMesh(AKh_,kEle.lightNow,!1);});var xJxA=++kEle.lightFrames%10===0;kEle.XPp.XFJ.XZh.forEach(function(AKh_){(xJxA||AKh_.shadeDirty)&&AKh_.shadeInstances();});}}", "sThL=kEle.XPp.rootObject,bSvf=kEle.XPp.XFJ.rootObject,DeEP=new Map(),mJnx=function(AKh_){for(var _kZA=AKh_;_kZA.parent&&_kZA.parent!==V$Ga&&_kZA.parent.parent!==V$Ga;)_kZA=_kZA.parent;var sTfZ=DeEP.get(_kZA);if(sTfZ===void 0){var v$MG=_kZA.matrixWorld.elements,xT_q=v$MG[12]-mIkE.vecX,RcWS=v$MG[13]-mIkE.vecY,kMwK=v$MG[14]-mIkE.vecZ;sTfZ=Math.max(kEle.lightAt(xT_q,RcWS+.3,kMwK),kEle.lightAt(xT_q,RcWS+1.3,kMwK),h_yk(1000012).handLightAt(v$MG[12],v$MG[13]+.8,v$MG[14])),DeEP.set(_kZA,sTfZ);}return sTfZ;},ezGu=0;ezGu<LejN.length;ezGu++)LejN[ezGu]!==sThL&&LejN[ezGu]!==bSvf&&LejN[ezGu].traverseVisible(function(AKh_){AKh_.isMesh&&!AKh_.isInstancedMesh&&kEle.shadeMesh(AKh_,mJnx(AKh_),!0);});kEle.XeB.XpE.traverseVisible(function(AKh_){AKh_.isMesh&&kEle.shadeMesh(AKh_,kEle.lightNow,!1);});var xJxA=++kEle.lightFrames%10===0;kEle.XPp.XFJ.XZh.forEach(function(AKh_){(xJxA||AKh_.shadeDirty)&&AKh_.shadeInstances();});}}}"], ["setScene(this.sceneGroup),this.snapshots=[],this.entityById={},this.XtL=new Map(),this.Xtw();}", "setScene(this.sceneGroup),this.snapshots=[],this.entityById={},this.XtL=new Map(),this.Xtw(),window.__tarEnts=this;}"]];
// followLight traverse gate (Performance Fix). TWO anchors must BOTH match
// (open before close) or the gate is skipped — never a half-applied brace.
// One entry per generation; the first pair whose open+close both hit wins.
// Scope-safety for each generation was checked against the live bytes: no
// name const-bound between open and close is referenced after the close.
const LIGHT_PAIRS = [
  // gen 2026.12.15-411 (ca60-era bytes; kept for archive parity)
  ['R.intensity=R.userData.strength*this.vF);}const g=this.renderer.MN,D=g.children,',
   'R.intensity=R.userData.strength*this.vF);}if((window.__tarLightGate||function(){return!0})(this.vF)){const g=this.renderer.MN,D=g.children,',
   'this.PH++;const e',
   'this.PH++;}const e'],
  // gen 2026.12.16-421 (c772bfc415f5)
  ['K.intensity=K.userData.strength*this.dT);}const L=this.renderer.m$,T=L.children,',
   'K.intensity=K.userData.strength*this.dT);}if((window.__tarLightGate||function(){return!0})(this.dT)){const L=this.renderer.m$,T=L.children,',
   'this.My++;const i=qA.value>0,',
   'this.My++;}const i=qA.value>0,'],
  // gen 2026.12.17-428 (241e1471634c; rotation: K->m, dT->o6, L->p,
  // renderer.m$->renderer.CG, My->jy, qA->Fi). Scope-safety re-checked on
  // the 428 bytes: Db/I/R/a/g/s (+ the p/i/P/o const decls) are bound INSIDE
  // the gate; the tail after this.jy++ reads only Fi/u1/nD/this.chunkView/
  // this.iY/this.pv plus fresh consts (A/W/$) and its own arrow params.
  ['m.intensity=m.userData.strength*this.o6);}const p=this.renderer.CG,i=p.children,',
   'm.intensity=m.userData.strength*this.o6);}if((window.__tarLightGate||function(){return!0})(this.o6)){const p=this.renderer.CG,i=p.children,',
   'this.jy++;const A=Fi.value>0,',
   'this.jy++;}const A=Fi.value>0,'],
];
const NETRELAY_RX = /net\.socket\(([\w$]+),new URL\(([\w$]+),location\.href\),([\w$]+)\)/;
const JOIN_TOKEN_RX = /new ([\w$]+)\(([\w$]+),\{token:([\w$]+)\.getState\(\)\.token\|\|\"\"}\)\.joined/;
// v0.0.142c: capture the refused() error expression — 454 passes a string-
// table lookup (O(198)) instead of the literal "Please try again"; the
// replacement preserves whichever expression the bundle uses.
const NETLOST_RX = /([\w$]+)\.onclose=\(\{code:([\w$]+)\}\)=>\{this\.refused\(new Error\(("Please try again"|[\w$]+\(\d+\))\)\);(?!try\{\(self\.__tarNetLost)/;
// v0.0.142c: the 454 string-table rotation swapped the literal
// "application/json" header and the "No servers found" error for O(n)
// lookups; the captured group ORDER is identical (fetch var, url obj,
// mode obj, room obj, version obj+prop, json var, emit receiver, emit
// event, gameMode obj, room obj) so the replacement below is unchanged.
const SRV_RX = /const ([\w$]+)=await fetch\(([\w$]+)\.url,\{method:"POST",headers:\{"Content-Type":(?:"application\/json"|[\w$]+\(\d+\))\},body:JSON\.stringify\(\{mode:([\w$]+)\.gameMode,room:([\w$]+)\.roomId,version:([\w$]+)\.([\w$]+)\.toString\(\)\}\)\}\);if\(!\1\.ok\)throw new Error\(`[^`]*`\);const ([\w$]+)=await \1\.json\(\);if\(!\("hostname"in \7\)\)throw new Error\((?:"No servers found"|[\w$]+\(\d+\))\);([\w$]+)\.emit\(([\w$.]+),\7\.hostname,\7\.port,\7\.isSecure,([\w$]+)\.gameMode,([\w$]+)\.room\);/;

function patchMain(js) {
  let cams = 0;
  let out = js.replace(CAM_RE, (m, id) => {
    cams++;
    return 'new (class extends ' + id +
      ' { constructor(...a){ super(...a); if (window.__tarCams) window.__tarCams.push(this); } })(';
  });
  let rm = false;
  out = out.replace(RM_RE, (m) => { rm = true; return m + FB_HOOK; });
  let f3 = false;
  for (const [sf, sp] of F3_PAIRS) {
    if (typeof sf === 'string' ? out.includes(sf) : sf.test(out)) {
      out = out.replace(sf, function(){ return sp; });
      f3 = true;
      break;
    }
  }
  let segs = 0;
  for (const [sf, sp] of SEG_PAIRS)
    if (out.includes(sf)){ out = out.replace(sf, function(){ return sp; }); segs++; }
  // self-defending instrumentation (v0.0.66): a patched bundle that runs
  // where mod.js did not must degrade timings, never crash the game loop.
  if (segs) out = out.split('window.__tarSeg(').join('(window.__tarSeg||function(){})(');
  let light = false;
  for (const [lo, lop, lc, lcp] of LIGHT_PAIRS) {
    if (out.includes(lo) && out.includes(lc) && out.indexOf(lo) < out.indexOf(lc)) {
      out = out.replace(lo, function(){ return lop; });
      out = out.replace(lc, function(){ return lcp; });
      light = true;
      break;
    }
  }
  if (!light) {
    // v0.0.142a: rotation-proof SHAPE fallback for the followLight gate —
    // anchors on the lighting formula itself (the only place in the bundle
    // with `X.intensity=X.userData.strength*this.Y);}`), capturing whatever
    // the minifier renamed this rotation. The close anchor is searched ONLY
    // within 4000 bytes after the open (the traverse block's size), so an
    // unrelated `this.X++;const Y=Z.value>0,` elsewhere can never pair.
    const lightOpenRx = /([\w$]+)\.intensity=\1\.userData\.strength\*this\.([\w$]+);\}const ([\w$]+)=this\.renderer\.([\w$]+),\3=([\w$]+)\.children,/;
    const lightCloseRx = /this\.([\w$]+)\+\+;const ([\w$]+)=([\w$]+)\.value>0,/;
    const lom = out.match(lightOpenRx);
    if (lom) {
      const io = out.indexOf(lom[0]);
      const searchFrom = io + lom[0].length;
      const lcm = lightCloseRx.exec(out.slice(searchFrom, searchFrom + 4000));
      if (lcm) {
        const icRel = searchFrom + lcm.index, icEnd = icRel + lcm[0].length;
        const openRep = lom[1] + '.intensity=' + lom[1] + '.userData.strength*this.' + lom[2] + ');}' +
          'if((window.__tarLightGate||function(){return!0})(this.' + lom[2] + ')){const ' + lom[3] + '=this.renderer.' + lom[4] + ',' + lom[5] + '=' + lom[3] + '.children,';
        const closeRep = 'this.' + lcm[1] + '++;}const ' + lcm[2] + '=' + lcm[3] + '.value>0,';
        out = out.slice(0, io) + openRep + out.slice(io + lom[0].length, icRel) + closeRep + out.slice(icEnd);
        light = true;
      }
    }
  }
  let joinerr = false;
  { const m = out.match(JOINERR_RX);
    if (m) { joinerr = true;
      out = out.replace(JOINERR_RX, function(){ return 'catch(' + m[1] + '){console.error(' + m[1] + ');let ' + m[2] + '="Failed to join server",' + m[3] + '="Please try again";window.__tarJoinErr=' + m[1] + ';'; }); } }
  // v0.0.142c: build 454 moved every user-facing string into a string table
  // (O(198)-style lookups) and reshaped the join-failure catch from
  // `let Y="Failed to join server",Z="Please try again";` into
  // `catch(X){console.error(X),UI(Xa.f_),V({messageTitle:O(216),messageText:O(109)})}`.
  // Same purpose, new shape: stash the raw caught value for the mod's join
  // toast, right after console.error (verified UNIQUE in the 454 game bundle).
  if (!joinerr) {
    const JOINERR_RX2 = /catch\(([\w$]+)\)\{console\.error\(\1\),(?!window\.__tarJoinErr)([\w$]+\([\w$]+\.[\w$]+\),[\w$]+\(\{messageTitle:[\w$]+\(\d+\),messageText:[\w$]+\(\d+\)\}\))/;
    const m2 = out.match(JOINERR_RX2);
    if (m2) { joinerr = true;
      out = out.replace(JOINERR_RX2, function(){ return 'catch(' + m2[1] + '){console.error(' + m2[1] + '),window.__tarJoinErr=' + m2[1] + ',' + m2[2]; }); }
  }
  /* v0.0.142i: THE REAL JOIN-FAILURE DIALOG CATCH. Since the build-454
     string-table rotation, the dialog the player actually sees on a failed
     join — title L(88) "Failed to join server" / subtitle L(283) "Please try
     again" — is rendered by the ROOM-join catch (GR.join): it catches ANY
     rejected .joined promise (socket closed, connect deadline, in-protocol
     refusal re-wrapped as Error(L(283))), never stores window.__tarJoinErr,
     and therefore never reached the mod's verdict/toast stack. The old
     JOINERR_RX capture anchors the SYNC matchmake catch (a DIFFERENT dialog:
     "Failed to find server") — which is why every room-socket join failure
     since 142c died with no toast at all. Stash the caught value here, right
     after console.error, so the existing joinerr poller + TarNetLostTail
     verdicts + route auto-flip revive for the path that actually fails.
     Shape-anchored on the double string-table default assignment followed by
     instanceof Error + .message.split (the " - " title/subtitle convention);
     identifiers and table indices are captured, not assumed. */
  let grjoin = false;
  {
    const grRx = /catch\(([\w$]+)\)\{console\.error\(\1\);let ([\w$]+)=([\w$]+)\((\d+)\),([\w$]+)=\3\((\d+)\);if\(\1 instanceof Error\)\{const ([\w$]+)=\1\.message\.split\(/;
    const m = out.match(grRx);
    if (m) { grjoin = true;
      out = out.replace(grRx, function(){ return 'catch(' + m[1] + '){console.error(' + m[1] + ');window.__tarJoinErr=' + m[1] + ';let ' + m[2] + '=' + m[3] + '(' + m[4] + '),' + m[5] + '=' + m[3] + '(' + m[6] + ');if(' + m[1] + ' instanceof Error){const ' + m[7] + '=' + m[1] + '.message.split('; });
    }
  }
  let srv = false;
  { const m = out.match(SRV_RX);
    if (m) { srv = true;
      // route-aware join (v0.0.137, default flipped in v0.0.142b): both legs
      // read window.__tarDirectJoin at JOIN TIME. Relay rides the deployment
      // proxy (same-origin matchmake + page-host room socket: first-party
      // cookies, CSP-legal); direct goes to the origin from the browser's
      // real IP. v0.0.142b: DIRECT IS NO LONGER THE DEFAULT — build 428
      // ships a CSP meta whose connect-src ('self' data: blob: ws: wss:) has
      // NO cross-origin https: entry, so with the mod absent/undefined the
      // old direct fallback threw TypeError "Failed to fetch" at the
      // matchmake leg and Quick Play modes (survival/peaceful) died silently
      // before dialing any server (verified live in a headless browser:
      // CSP-refused fetch, zero network entries; with __tarDirectJoin=false
      // the same click POSTs /v1/matchmake/ 200 same-origin and dials the
      // page-host room socket). Relay is now the default for EVERY state
      // except an EXPLICIT window.__tarDirectJoin===true opt-in (the mod's
      // Direct route).
      // v0.0.142m: the relay-mode emit hostname is THE PAGE HOST
      // (location.host). The 142k hardcode (jazzrealm.imsotuffbro.workers.dev)
      // stranded the dial on a host the user's browser cannot even complete a
      // TLS handshake to (142l trace: 88ms/219ms rs=0 kills on the room dial
      // while every page-host leg worked the same minute), and the 142k 'CDN
      // edge kills WS' fear is disproven live (guest join through
      // core12.b-cdn.net answered 0x0a + streamed 269KB of room data,
      // probe142m_clean.py 2026-12-30 — the old 2-12ms kills were the
      // pre-142l reversed-pair bug).
      out = out.replace(SRV_RX, function(){ return 'window.__tarMatchmade=(window.__tarMatchmade||[]).concat(Date.now());await fetch((window.__tarDirectJoin===!0?"https://jazzrealm.duckdns.org":"")+"/v1/matchmake/",{method:"POST",mode:"no-cors",credentials:"include",headers:{"content-type":"text/plain"},body:JSON.stringify({mode:' + m[3] + '.gameMode,room:' + m[4] + '.roomId,version:' + m[5] + '.' + m[6] + '.toString()})});' + m[8] + '.emit(' + m[9] + ',(window.__tarDirectJoin===!0?"jazzrealm.duckdns.org":location.host),443,!0,' + m[10] + '.gameMode,"jazzrealm");'; }); } }
  let jt = false;
  { const m = out.match(JOIN_TOKEN_RX);
    if (m) { jt = true;
      out = out.replace(JOIN_TOKEN_RX, function(){ return 'new ' + m[1] + '(' + m[2] + ',{token:((window.__tarSessionToken&&window.__tarSessionHealedAt>Date.now()-18e5)?window.__tarSessionToken:' + m[3] + '.getState().token)||""}).joined'; }); } }
  let netlost = false;
  { const m = out.match(NETLOST_RX);
    if (m) { netlost = true;
      out = out.replace(NETLOST_RX, function(){ return m[1] + '.onclose=({code:' + m[2] + '})=>{try{(self.__tarNetLost=self.__tarNetLost||[]).push("PE.onclose code="+' + m[2] + '+" ws="+Date.now())}catch(e){}this.refused(new Error(' + m[3] + '));'; }); } }
  let netrelay = false;
  { const m = out.match(NETRELAY_RX);
    if (m) { netrelay = true;
      // route-aware (v0.0.137, default flipped in v0.0.142b): relay mode
      // (EVERY state except an explicit __tarDirectJoin===true) swaps a
      // non-page-host room socket to this deployment's host; explicit direct
      // leaves the vanilla response-named host alone (which IS the origin).
      // v0.0.142g: also stash the ROUTE the socket was built with — the mod's
      // join verdicts read window.__tarJoinRoute (v0.0.128) but nothing ever
      // wrote it, so every verdict mislabelled itself "route=relay". Read at
      // construction time, i.e. the route THIS dial actually uses.
      // v0.0.142m: relay mode re-points ANY non-page-host room socket at the
      // PAGE HOST (location.host — reachable by construction; see the srv
      // note above). Direct mode stays vanilla.
      out = out.replace(NETRELAY_RX, function(){ return 'net.socket((function(u){try{if(window.__tarDirectJoin!==!0){const U=new URL(u,location.href);if((U.protocol==="ws:"||U.protocol==="wss:")&&U.pathname.indexOf("/play/")===0&&U.hostname!==location.host){U.protocol="wss:";U.port="";U.hostname=location.host;u=U.toString();}}}catch(e){}window.__tarJoinAt=Date.now();window.__tarJoinRoute=window.__tarDirectJoin===!0?"direct":"relay";return u})(' + m[1] + '),new URL(' + m[2] + ',location.href),' + m[3] + ')'; }); } }
  // update watchdog: poll every 5 min instead of every 30s (anchored on the
  // stable banner text with a windowed regex — rotation-proof).
  let wd = false;
  {
    const bi = out.indexOf('The game was updated');
    if (bi >= 0){
      const ps = Math.max(0, bi - 800);
      const pre = out.slice(ps, bi + 3000);
      const pre2 = pre
        .replace(/setInterval\(\(\)=>\{([\w$]+)\(\);\},[\w$]+\)/,
          'setInterval(()=>{$1();},3e5)');
      wd = pre2 !== pre;
      if (wd) out = out.slice(0, ps) + pre2 + out.slice(ps + pre.length);
    }
  }
  return { out, cams, f3, rm, joinerr, grjoin, srv, jt, netlost, netrelay, segs, light, wd };
}

// -- patchWd: engine bundle (watchdog + net observability + rtc decompressor
//    + v0.0.142h ws-link force + live endpoint re-point + beacon tap) --
function patchWd(js, live) {
  let wd = false, nl = false, nlhl = false, out = js;

  /* v0.0.142f: RTC ENDPOINT RE-POINT. Value-anchored, rotation-proof:
     at:[{ip:"...",port:N}] and hash:"<32-byte colon hex>" each occur exactly
     once in the pristine engine bundle (verified on 528). The IP is the
     candidate the fabricated SDP answer dials; the hash is the DTLS cert
     pin. Either going stale kills the hidden link for EVERYONE on the
     mirror (the relay fallback cannot save it — see resolveOriginEndpoint). */
  let repoint = 0;
  {
    if (live && live.ip) {
      const ipRx = /(at:\[\{ip:")([0-9a-fA-F:.]+)(",port:)(\d+)(\}\])/;
      if (ipRx.test(out)) { out = out.replace(ipRx, '$1' + live.ip + '$3' + String(live.port || 443) + '$5'); repoint++; }
    }
    if (live && live.fp) {
      const fpRx = /(hash:")([0-9A-F]{2}(?::[0-9A-F]{2}){31})(")/;
      if (fpRx.test(out)) { out = out.replace(fpRx, '$1' + live.fp + '$3'); repoint++; }
    }
  }

  /* v0.0.142f: NET-WORKER BEACON TAP. The net worker's {t:"tar",ev:"nw-*"}
     beacons (patchNetWorker) arrive at the MAIN thread through the SjN
     worker relay `Y.onmessage=Z=>this.take(Z.data)` and are then swallowed
     by the game's take() — invisible to the mod (the dial happens inside a
     Worker thread, where window.WebSocket hooks cannot see anything; this
     is why the 12-29 join failures produced NO toast at all). Tap them into
     a page-visible ring BEFORE take() swallows them. Shape-anchored; the
     receiver name separates the two take() feeds (dc = the rtc datachannel
     feed stays untouched — its messages ARE protocol frames). */
  let nwtap = false;
  {
    const tmr = /([\w$]+)\.onmessage=([\w$]+)=>this\.take\(\2\.data\)/g;
    out = out.replace(tmr, (mm, recv, v) => {
      if (recv === 'dc') return mm;
      nwtap = true;
      return recv + '.onmessage=' + v + '=>{try{if(' + v + '&&' + v + '.data&&' + v + '.data.t==="tar"){(self.__tarNwEv=self.__tarNwEv||[]).push(Object.assign({ws:Date.now()},' + v + '.data||{}));if(self.__tarNwEv.length>40)self.__tarNwEv.shift();}}catch(e){}this.take(' + v + '.data)}';
    });
  }
  // v0.0.142h: FORCE THE WS LINK (was: vanilla gate kept + transport tag).
  // The rtc hidden link (nX1) dials the bundle-baked ice-lite candidate
  // at:[{ip,port}] over UDP DTLS. Live 12-30 probes: the endpoint answers
  // NO STUN on the new origin (the UDP room is dead post-migration) and
  // upstream STILL bakes the dead pre-migration ip (5.231.116.20, verified
  // against the pristine 529 bundle) — so every rtc link dies for everyone,
  // and upstream players ride the ws path. Forcing the gate to !1 makes the
  // ws link the carrier on every build; the dial target then comes from the
  // matchmake rsp hostname, which the mod controls per route (relay -> this
  // deployment's /play/ tunnel, direct -> the origin). The transport tag is
  // kept (it now always reports 'ws') so the beacon shape stays stable.
  {
    const hlr = /const ([\w$]+)=this\.link=!([\w$]+)&&([\w$]+)\(this\.url\)\?new ([\w$]+)\(this\.url\):null;(?!try\{self\.__tarNetPath)/;
    { const m = out.match(hlr);
      if (m) {
        out = out.replace(hlr, function(){ return 'const ' + m[1] + '=this.link=!1&&' + m[3] + '(this.url)?new ' + m[4] + '(this.url):null;try{self.__tarNetPath=' + m[1] + '?"rtc":"ws"}catch(e){}'; });
        nlhl = true;
      }
    }
  }
  // rtc datachannel decompression OFF the main thread (60fps survival).
  // v0.0.142b: HANG-PROOF. A dzworker script that loads but errors, or any
  // single message the worker never answers, used to leave the dzc()
  // promise pending FOREVER — survival's world data never decompressed and
  // the join sat there silently with no error at all. The chain now
  // self-heals: a worker error event, a postMessage throw, or a 4s
  // per-message timeout permanently flips this.dzdead and the chain falls
  // back to the EXACT vanilla inline DecompressionStream (this.dzci).
  // Survival can degrade to vanilla performance — it can never strand.
  let dz = false;
  {
    let dcr = false, dtr = false, der = false, ddr = false;
    const cfr = /constructor\(([\w$]+)\)\{this\.dc=this\.pc\.createDataChannel\(new URL\(\1\)\.pathname,\{protocol:navigator\.userAgent\.slice\(0,300\)\}\),this\.dc\.binaryType="arraybuffer",(?!try\{this\.dzq)/;
    { const m = out.match(cfr);
      if (m) { dcr = true;
        /* v0.0.142d: PARALLEL dz chain. The 142c worker serialized replies
           (strict FIFO) which made snapshot N+1's decompression WAIT for N's
           round-trip — per-message added latency on the rtc path read as
           "slight visual choppiness of players and mobs". The worker now
           decompresses CONCURRENTLY (like the vanilla inline path) and tags
           each reply with its request index; the main thread resolves the
           matching waiter directly. ORDER SAFETY: the engine's own p3A.queue
           chain (vanilla code) still delivers through
           queue=queue.then(()=>n) — link k completes before link k+1 runs —
           so out-of-order replies can never reorder DELIVERY. Failure
           semantics: reply {i,r} success; reply {i} (no r) = that one
           message failed -> inline fallback for it, worker KEPT; 4s silence
           = hung worker -> dzdead kill + inline (the 142b self-heal). */
        out = out.replace(cfr, function(){ return 'constructor(' + m[1] + '){try{this.dzq=Object.create(null),this.dzqi=0,this.dzw=new Worker("/__jr/dzworker.js"),this.dzw.onerror=()=>{try{this.dzdead=1,this.dzw=null}catch(e){}},this.dzw.onmessage=z=>{try{const TarZ=z.data,TarF=TarZ&&this.dzq[TarZ.i];delete this.dzq[TarZ.i];TarF&&TarF(TarZ.r);}catch(e){}};}catch(e){this.dzw=null;}this.dzci=z=>new Response(new Blob([z]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();this.dzc=z=>{if(this.dzdead||!this.dzw)return this.dzci(z);const p=new Promise(f=>{try{const c=z.slice(0),TarI=++this.dzqi;this.dzq[TarI]=f,this.dzw.postMessage({c:c,i:TarI},[c.buffer])}catch(e){f(void 0)}}),t=new Promise(f=>setTimeout(()=>f(null),4000));return Promise.race([p,t]).then(r=>r&&r.byteLength>=0?r:(r===null&&(this.dzdead=1,this.dzw&&this.dzw.terminate&&this.dzw.terminate(),this.dzw=null),this.dzci(z)))};this.dc=this.pc.createDataChannel(new URL(' + m[1] + ').pathname,{protocol:navigator.userAgent.slice(0,300)}),this.dc.binaryType="arraybuffer",'; }); } }
    /* v0.0.142d: the injected stats object is named TarD, not S — the 490
       engine's message var IS S, and the old injection shadowed it, so the
       byte counter added the stats object's own length (NaN). Also fixed the
       idempotency lookahead to match the new name. */
    const tfr = /const ([\w$]+)=([\w$]+)\?\.\[0\]===([\w$]+)\?new Response\(new Blob\(\[\2\.subarray\(1\)\]\)\.stream\(\)\.pipeThrough\(new DecompressionStream\("deflate-raw"\)\)\)\.arrayBuffer\(\):([\w$]+);(?!try\{const TarD=self\.__tarDc)/;
    { const m = out.match(tfr);
      if (m) { dtr = true;
        out = out.replace(tfr, function(){ return 'try{const TarD=self.__tarDc=self.__tarDc||{m:0,b:0};TarD.m++,' + m[2] + '&&(TarD.b+=' + m[2] + '.length);}catch(e){}const ' + m[1] + '=' + m[2] + '?.[0]===' + m[3] + '?this.dzc(' + m[2] + '.slice(1)):' + m[4] + ';'; }); } }
    const efr = /ended\(([\w$]+),([\w$]+),([\w$]+)=!1\)\{this\.readyState!==3&&\(clearTimeout\(this\.timer\),this\.readyState=3,(?!this\.dzw&&)/;
    { const m = out.match(efr);
      if (m) { der = true;
        out = out.replace(efr, function(){ return 'ended(' + m[1] + ',' + m[2] + ',' + m[3] + '=!1){this.readyState!==3&&(clearTimeout(this.timer),this.readyState=3,this.dzw&&(this.dzw.terminate(),this.dzw=null),'; }); } }
    const df = 'drop(){this.onopen=this.onmessage=this.onclose=null,this.readyState=3,clearTimeout(this.timer),this.pc.close();}';
    if (out.includes(df)) { ddr = true;
      out = out.replace(df, function(){ return ('drop(){this.onopen=this.onmessage=this.onclose=null,this.readyState=3,clearTimeout(this.timer),this.dzw&&(this.dzw.terminate(),this.dzw=null),this.pc.close();}'); });
    }
    dz = dcr && dtr && der && ddr;
  }
  // q5O.lost — stash the REAL close code/reason/via before retry logic.
  {
    const nlr = /([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)\)\{if\(this\.resuming\)return this\.retry\(\);if\(this\.readyState===1&&!([\w$]+)\.told/;
    { const m = out.match(nlr);
      if (m) {
        out = out.replace(nlr, function(){ return m[1] + '(' + m[2] + ',' + m[3] + ',' + m[4] + '){try{(self.__tarNetLost=self.__tarNetLost||[]).push("lost code="+' + m[2] + '+" reason="+String(' + m[3] + '||"")+" "+(' + m[4] + '?"clean":"unclean")+" via="+(this.plain?"plain":(this.worker?"worker":"?"))+" rs="+this.readyState+" pid="+this.playerId+" ws="+Date.now())}catch(e){}if(this.resuming)return this.retry();if(this.readyState===1&&!' + m[5] + '.told'; });
        nl = true;
      }
    }
  }
  // per-second main-thread parse accounting in q5O.take.
  let n2 = false;
  {
    const n2r = /,([\w$]+)>([\w$]+)\.worst&&\(\2\.worst=\1\);\}\}else /;
    { const m = out.match(n2r);
      if (m) {
        out = out.replace(n2r, function(){ return (',' + m[1] + '>' + m[2] + '.worst&&(' + m[2] + '.worst=' + m[1] + ');try{const S=self.__tarNet2=self.__tarNet2||{m:0,ms:0,at:0};S.m=' + m[2] + '.messages,S.ms=' + m[2] + '.ms,S.at=Date.now();}catch(e){}}}else '); });
        n2 = true;
      }
    }
  }
  // update watchdog: poll every 5 min instead of every 30s. Two locators:
  //   (a) v0.0.142c — the 454+ checker (the banner string is GONE from the
  //       bundles): `async function X(){if(A||document.hidden)return;const B=await
  //       fetch("/",{cache:"no-store"})...` — capture the checker fn name and
  //       rewrite ITS setInterval (verified unique in the 454 engine).
  //   (b) legacy banner window (411-445): the old ±800/3000 slice around
  //       'The game was updated'.
  //   v0.0.142e: hourly (3e5) left players stranded on a STALE deployed
  //   build for up to an hour after each rotation + CI deploy — a stale
  //   client meeting the rotated server fails the join in-protocol and
  //   reads as "Failed to join server" (the 12-29 report: deployed 526 vs
  //   server 528 after the IP migration). 5 min bounds that window at 12
  //   cheap no-store fetches per hour.
  {
    const cm = out.match(/async function ([\w$]+)\(\)\{if\([\w$]+\|\|document\.hidden\)return;const [\w$]+=await fetch\("\/",\{cache:"no-store"\}\)/);
    if (cm) {
      const ivm = out.match(new RegExp('setInterval\\(\\(\\)=>\\{' + cm[1] + '\\(\\);\\},([\\w$]+)\\)'));
      if (ivm) {
        out = out.split(ivm[0]).join('setInterval(()=>{' + cm[1] + '();},3e5)');
        wd = true;
      }
    }
  }
  if (!wd) {
    const bi = out.indexOf('The game was updated');
    if (bi >= 0) {
      const ps = Math.max(0, bi - 800);
      const pre = out.slice(ps, bi + 3000);
      const pre2 = pre.replace(/setInterval\(\(\)=>\{([\w$]+)\(\);\},[\w$]+\)/,
        'setInterval(()=>{$1();},3e5)');
      wd = pre2 !== pre;
      if (wd) out = out.slice(0, ps) + pre2 + out.slice(ps + pre.length);
    }
  }
  return { out, wd, nl, nlhl, dz, n2, repoint, nwtap };
}

/* -- patchNetWorker: page-visible beacons for the room-dial worker.
   v0.0.142: ROTATION-PROOF SHAPE REGEXES replace the per-generation exact
   string reps. The net worker's message CONTRACT is stable across every
   rotation (411: S/f/o/$/K, 421: n/F/r/c/C, 428: p/D/C/_/V) — these regexes
   anchor on the contract, capture the identifiers and substitute them:
     onopen=()=>{X.send(Y.join),Z({t:"open"});}          (411/421/428 identical shape)
     onerror=()=>{console.warn("[net worker] the socket failed"),Z({t:"error"});}
     onclose=A=>B.push({close:!0,code:C.code,...});      (identical shape)
     .onmessage=A=>{const B=A.data; ... :B.t==="close"&&S&&S.close(B.code,B.reason);};
   Beacons post {t:"tar",ev:"nw-*"} via self.postMessage DIRECTLY (not the
   worker's own postMessage alias — the alias rotates, self.postMessage
   cannot). Fail-open on the game's {t:"tar"} messages is guaranteed by the
   game's ic0.take() ignoring unknown message types. */
function patchNetWorker(js) {
  let nw = 0;
  let out = js;
  const repRx = (rx, fn) => {
    if (rx.test(out)) { out = out.replace(rx, fn); nw++; return true; }
    return false;
  };
  const repStr = (oldS, newS) => {
    if (out.includes(oldS)) { out = out.split(oldS).join(newS); nw++; return true; }
    return false;
  };
  // nw-boot: right after the leading classic-worker IIFE opener.
  // v0.0.142h: TarDial is now an IDENTITY stub. The 142f rewrite re-pointed
  // every page-host /play/ dial to the origin INSIDE the net worker — a
  // bundle-level dial swap the mod can neither see nor undo, which silently
  // amputated the relay route (the 142e/142g "joined nothing" reports) —
  // and live probes 12-30 proved the direct origin dial is exactly the dead
  // path for the mirror's user (their network cannot reach the origin at
  // all: v0.0.94 verdict, re-confirmed by 142g's two 140-181ms dial
  // failures). The dial target now comes from the matchmake rsp hostname
  // alone: relay route -> this deployment's /play/ tunnel, direct route ->
  // the origin. The nw-dial beacon names the URL actually dialled.
  repStr('(function(){', '(function(){try{self.TarDial=function(u){return u;};self.postMessage({t:"tar",ev:"nw-boot"})}catch(e){};');
  // nw-dial: the ternary-else WebSocket dial (generations differ only in the
  // identifier). Direct postMessage keeps it rotation-proof. v0.0.142h: the
  // dial is the rsp-named URL, verbatim (TarDial stays as an identity stub
  // so any surviving reference stays harmless).
  repRx(/(\}|:)\s*new WebSocket\(([\w$]+)\.url\)/g, (m, br, u) =>
    br + '(self.postMessage({t:"tar",ev:"nw-dial",url:String(' + u + '.url).slice(0,90)}),self.__tarDialAt=Date.now(),new WebSocket(' + u + '.url))');
  // nw-open / nw-error: the handler shapes are identical in every generation.
  repRx(/\bonopen=\(\)=>\{([\w$]+)\.send\(([\w$]+)\.join\),[\w$]+\(\{t:"open"\}\);\}/g, (m, s, j) =>
    'onopen=()=>{' + s + '.send(' + j + '.join),self.postMessage({t:"open"}),self.postMessage({t:"tar",ev:"nw-open",ms:Date.now()-(self.__tarDialAt||Date.now())});}');
  repRx(/\bonerror=\(\)=>\{console\.warn\("\[net worker\] the socket failed"\),[\w$]+\(\{t:"error"\}\);\}/g, (m) =>
    'onerror=()=>{console.warn("[net worker] the socket failed"),self.postMessage({t:"error"}),self.postMessage({t:"tar",ev:"nw-error",ms:Date.now()-(self.__tarDialAt||Date.now())});}');
  // nw-close: append the beacon after the queue push. v0.0.142d: a BLOCK
  // body — the old comma-form left the beacon OUTSIDE the arrow, so it ran
  // at open time with `o` out of scope (live-verified: nw-caught
  // 'o is not defined' on every socket open) and the close beacon never
  // fired. Inside the block, o is the close event — both work now.
  repRx(/\bonclose=([\w$]+)=>([\w$]+)\.push\(\{close:!0,code:([\w$]+)\.code,reason:([\w$]+)\.reason,wasClean:([\w$]+)\.wasClean\}\);/g, (m, c, q, k, r) =>
    'onclose=' + c + '=>{' + q + '.push({close:!0,code:' + k + '.code,reason:' + r + '.reason,wasClean:' + k + '.wasClean});self.postMessage({t:"tar",ev:"nw-close",code:' + k + '.code,reason:String(' + k + '.reason||"").slice(0,80)});};');
  // nw-caught: wrap the game's dispatch so an uncaught throw cannot strand
  // the join silently (v0.0.138). PAIRED: both or neither.
  const omRx = /\.onmessage=([\w$]+)=>\{const ([\w$]+)=\1\.data;/;
  const tailRx = /:([\w$]+)\.t==="close"&&([\w$]+)&&([\w$]+)\.close\(\1\.code,\1\.reason\);\};/;
  const omM = out.match(omRx), tailM = out.match(tailRx);
  if (omM && tailM && tailM[1] === omM[2]) {
    out = out.replace(omRx, (m, p, d) => '.onmessage=' + p + '=>{try{const ' + d + '=' + p + '.data;');
    out = out.replace(tailRx, (m, d, s) =>
      ':' + d + '.t==="close"&&' + s + '&&' + s + '.close(' + d + '.code,' + d + '.reason);}catch(TarE){try{self.postMessage({t:"tar",ev:"nw-caught",err:String(TarE&&TarE.message||TarE).slice(0,90)})}catch(e2){}}};');
    nw += 2;
  }
  return { out, nw };
}

/* -- HTML: mod injection + integrity strip (ported verbatim) -- */
function injectInto(html) {
  // inject BEFORE the first game script so the mod's WebSocket hook is
  // installed before the bundles capture window.WebSocket.
  const tags = '<script defer src="/__jr/mod.js"></script>' +
               '<link rel="stylesheet" href="/__jr/mod.css">';
  const i = html.toLowerCase().indexOf('<script');
  let out = i === -1 ? html + tags : html.slice(0, i) + tags + html.slice(i);
  // SRI on the script/link tags would reject our patched bundles.
  out = out.replace(/ integrity="[^"]*"/g, '');
  // no cache-busting of bundle references: the game's update watchdog reads
  // the build reference from '/' and any query string reads as a mismatch.
  return out;
}
/* -- importmap integrity + CSP re-sign -- */
function patchImportmap(html, digests) {
  const m = html.match(/(<script type="importmap">)([\s\S]*?)(<\/script>)/);
  if (!m) return { html, entries: 0 };
  let j;
  try { j = JSON.parse(m[2]); } catch (e) { return { html, entries: 0 }; }
  if (!j.integrity || typeof j.integrity !== 'object') return { html, entries: 0 };
  const oldBody = m[2];
  let changed = 0;
  for (const u of Object.keys(j.integrity)) {
    const name = (u.match(/([0-9a-f]{12})\.js$/) || [])[1];
    if (!name) continue;
    const dig = digests.get(name + '.js');
    if (dig && dig !== j.integrity[u]) { j.integrity[u] = 'sha384-' + dig; changed++; }
  }
  if (!changed) return { html, entries: 0 };
  const newBody = JSON.stringify(j);
  const oldB64 = sha256b64(oldBody), newB64 = sha256b64(newBody);
  let out = html.replace(m[0], m[1] + newBody + m[3]);
  if (!out.includes("'sha256-" + oldB64 + "'"))
    throw new Error('CSP sha256 of the importmap not found — cannot re-sign');
  out = out.replace("'sha256-" + oldB64 + "'", "'sha256-" + newB64 + "'");
  return { html: out, entries: changed };
}

/* -- boot table digest re-sign -- */
function patchBoot(js, digests) {
  const entries = js.match(/\{name:"[0-9a-f]{12}\.js",integrity:"sha384-[^"]*"\}/g);
  if (!entries) return { out: js, boot: 0 };
  let out = js, n = 0;
  for (const ent of entries) {
    const name = ent.match(/"([0-9a-f]{12}\.js)"/)[1];
    const dig = digests.get(name);
    // patched file -> OUR digest; unpatched file -> the upstream digest stays
    // (the bytes we serve are identical to what it describes).
    if (dig) out = out.split(ent).join(ent.replace(/integrity:"sha384-[^"]*"/, 'integrity:"sha384-' + dig + '"'));
    n++;
  }
  return { out, boot: n };
}

/* ================= role routing (same markers as the worker) =================
   v0.0.142c: build 454 rotated the role markers — "Failed to join server"
   and "The game was updated" moved into the string table (O(n) lookups, the
   literals are GONE from the bundles). New shape anchors, verified against
   the live 454 set (and safe for 411-445):
     game   = carries the matchmake flow (matchmake + roomId literals)
     engine = carries the transports (createDataChannel + DecompressionStream)
   Order matters: game is checked before engine (the 454 engine also has
   gameMode/hostname literals), boot before engine, networker LAST. */
function roleOf(name, text) {
  if (text.includes('Failed to join server') || (text.includes('matchmake') && text.includes('roomId'))) return 'game';
  if (text.includes('[boot]') && text.includes('sha384-')) return 'boot';
  if (text.includes('The game was updated') || (text.includes('createDataChannel') && text.includes('DecompressionStream'))) return 'engine';
  if (/[\w$]+\.t==="open"/.test(text) && /new WebSocket\([\w$]+\.url\)/.test(text)) return 'networker';
  return 'plain';
}

/* ================= build ================= */
async function discover() {
  const idxBuf = await fetchRaw(UPSTREAM + '/');
  const indexHtml = idxBuf.toString('utf8');
  const jrBuild = (indexHtml.match(/<meta name="jr-build" content="([^"]*)"/) || ['', ''])[1];
  const refs = new Set(indexHtml.match(/\/client\/[0-9a-f]{12}\.js/g) || []);
  const cssRefs = new Set(indexHtml.match(/\/client\/[0-9a-f]{12}\.css/g) || []);
  // importmap integrity keys cover the whole module graph
  const im = indexHtml.match(/<script type="importmap">([\s\S]*?)<\/script>/);
  if (im) {
    try {
      const j = JSON.parse(im[1]);
      for (const k of Object.keys(j.integrity || {})) if (/\.js$/.test(k)) refs.add(k);
    } catch (e) {}
  }
  const favicons = Array.from(new Set(
    (indexHtml.match(/href="\/(?:favicon[^"]*|apple-touch-icon\.png)"/g) || [])
      .map(s => s.slice(6, -1))));
  return { indexHtml, jrBuild, refs, cssRefs, favicons };
}

async function main() {
  const t0 = Date.now();
  console.log('[tar-build] v' + VERSION + (CHECK_ONLY ? ' (--check)' : '') + (SOFT ? ' (TAR_SOFT=1)' : ''));
  const { indexHtml, jrBuild, refs, cssRefs, favicons } = await discover();
  console.log('[tar-build] jr-build ' + jrBuild + ' | index refs: ' + refs.size + ' js, ' + cssRefs.size + ' css');
  const live = await resolveOriginEndpoint();
  console.log('[tar-build] origin endpoint: ' + (live.ip || '<dns failed>') + ' port ' + live.port + (live.fp ? ' | cert sha256 ' + live.fp : ' | cert fp UNRESOLVED') + (live.err ? ' | ' + live.err.trim() : ''));

  const bundleList = Array.from(refs).sort();
  const trackText = 'jrBuild=' + jrBuild + '\n' + bundleList.join('\n') + '\n';
  if (CHECK_ONLY) {
    const prev = fs.existsSync(LAST_FILE) ? fs.readFileSync(LAST_FILE, 'utf8') : '';
    if (prev === trackText) {
      console.log('[tar-build] unchanged since last deploy (' + jrBuild + ') — safe to skip');
      process.exit(0);
    }
    console.log('[tar-build] CHANGED (previous: ' + (prev.match(/jrBuild=(.*)/) || ['', 'empty'])[1].trim() + ')');
    process.exit(10);
  }

  /* ---- download every discovered bundle ---- */
  const files = new Map(); // '/client/<name>' -> text
  for (const ref of bundleList) {
    const buf = await fetchRaw(UPSTREAM + ref);
    const text = buf.toString('utf8');
    if (/^\s*</.test(text.slice(0, 60)) && /<\s*(!doctype|html)/i.test(text.slice(0, 200)))
      throw new Error('bundle ' + ref + ': upstream served HTML (challenge/error page?)');
    files.set(ref, text);
    console.log('[tar-build]   ' + ref.split('/').pop() + '  ' + buf.length + 'B  role=' + roleOf(ref, text));
  }
  // boot table may name files the index does not — union them in
  for (const [, text] of files) {
    for (const m of (text.match(/\{name:"([0-9a-f]{12}\.js)"/g) || [])) {
      const nm = m.match(/"([0-9a-f]{12}\.js)"/)[1];
      const ref = '/client/' + nm;
      if (!files.has(ref)) {
        const buf = await fetchRaw(UPSTREAM + ref);
        files.set(ref, buf.toString('utf8'));
        console.log('[tar-build]   +' + nm + '  ' + buf.length + 'B (from boot table)  role=' + roleOf(ref, files.get(ref)));
      }
    }
  }

  /* ---- classify + patch ---- */
  const patched = new Map(); // name.js -> patched text
  const digests = new Map(); // name.js -> sha384 of the bytes we serve (only when PATCHED)
  const failures = [];
  const requireIt = (ok, bundle, label, detail) => {
    if (ok) return;
    (SOFT ? failures : failures).push({ bundle, label, detail, hard: !SOFT });
  };
  // v0.0.142a: COSMETIC anchors (camera wrappers, renderer hook, F3 overlay,
  // followLight gate, frame segments) must NEVER block a deploy. The mod
  // resolves the manager/renderer BY SHAPE itself and guards every hook, so
  // a missed cosmetic patch degrades gracefully (perf fix self-disables) —
  // while a missed JOIN-critical patch would strand every join. Classifying
  // cosmetics as hard would re-introduce the exact manual re-anchoring this
  // pipeline exists to eliminate: one minifier rotation would abort the
  // build forever.
  const preferIt = (ok, bundle, label, detail) => {
    if (ok) return;
    failures.push({ bundle, label, detail, hard: false });
  };
  const results = [];
  for (const [ref, text] of files) {
    const name = ref.split('/').pop();
    const role = roleOf(ref, text);
    if (role === 'game') {
      const p = patchMain(text);
      preferIt(p.cams >= 1, name, 'patchMain.cams', 'hits=' + p.cams + ' (expected 3)');
      preferIt(p.rm, name, 'patchMain.rm', 'renderer hook');
      preferIt(p.f3, name, 'patchMain.f3', 'debug overlay');
      requireIt(p.joinerr, name, 'patchMain.joinerr', 'join error capture');
      /* v0.0.142i: REQUIRED — without this the dialog path stays dark (the
         142c-142h "no toast" regression). */
      requireIt(p.grjoin, name, 'patchMain.grjoin', 'room-join dialog capture (the L(88) catch)');
      requireIt(p.srv, name, 'patchMain.srv', 'matchmake route-aware rewrite');
      requireIt(p.jt, name, 'patchMain.jt', 'join token self-heal hook');
      requireIt(p.netlost, name, 'patchMain.netlost', 'PE.onclose stash');
      requireIt(p.netrelay, name, 'patchMain.netrelay', 'net.socket route hook');
      preferIt(p.light, name, 'patchMain.light', 'followLight gate (cosmetic — perf fix self-disables)');
      requireIt(p.wd || !text.includes('The game was updated'), name, 'patchMain.wd', 'watchdog interval');
      patched.set(name, p.out);
      results.push({ name, role, stats: 'cams=' + p.cams + ' f3=' + p.f3 + ' rm=' + p.rm + ' joinerr=' + p.joinerr + ' grjoin=' + p.grjoin + ' srv=' + p.srv + ' jt=' + p.jt + ' netlost=' + p.netlost + ' netrelay=' + p.netrelay + ' light=' + p.light + ' segs=' + p.segs + ' wd=' + p.wd });
    } else if (role === 'engine') {
      const p = patchWd(text, live);
      requireIt(p.wd, name, 'patchWd.wd', 'watchdog interval');
      requireIt(p.nl, name, 'patchWd.nl', 'q5O.lost stash');
      requireIt(p.nlhl, name, 'patchWd.nlhl', 'ws-link force (+transport tag)');
      requireIt(p.dz, name, 'patchWd.dz', 'rtc decompressor chain');
      requireIt(p.n2, name, 'patchWd.n2', 'take() parse stash');
      /* v0.0.142f: SOFT — a missed re-point (live DNS/TLS failure or an
         upstream literal reshape) keeps the upstream values; v0.0.142h: the
         rtc path is force-disabled anyway (the ws link is the carrier), so
         this is a diagnostic only. */
      preferIt(p.repoint >= 1, name, 'patchWd.repoint', 'hits=' + p.repoint + ' (live ip/cert re-point' + (live && live.err ? '; resolution: ' + live.err.trim() : '') + ')');
      preferIt(p.nwtap, name, 'patchWd.nwtap', 'net-worker beacon tap');
      patched.set(name, p.out);
      results.push({ name, role, stats: 'wd=' + p.wd + ' nl=' + p.nl + ' nlhl=' + p.nlhl + ' dz=' + p.dz + ' n2=' + p.n2 + ' repoint=' + p.repoint + ' nwtap=' + p.nwtap });
    } else if (role === 'networker') {
      const p = patchNetWorker(text);
      requireIt(p.nw >= 5, name, 'patchNetWorker', 'beacons=' + p.nw + ' (boot+dial+open+error+close required)');
      patched.set(name, p.out);
      results.push({ name, role, stats: 'nw=' + p.nw });
    } else if (role === 'boot') {
      results.push({ name, role, stats: '(digest table re-signed after patching)' });
      patched.set(name, text); // placeholder; re-signed below
    } else {
      patched.set(name, text);
      results.push({ name, role, stats: 'verbatim' });
    }
  }
  // digests for every PATCHED bundle
  for (const [ref, text] of files) {
    const name = ref.split('/').pop();
    if (patched.get(name) !== text) digests.set(name, sha384b64(patched.get(name)));
  }
  // patchBoot: re-sign the digest table now that every digest is known
  for (const [ref, text] of files) {
    const name = ref.split('/').pop();
    if (roleOf(ref, text) === 'boot') {
      const p = patchBoot(patched.get(name), digests);
      // v0.0.142a: a missing table is only FATAL when we actually patched
      // bundles (their digests would then be un-verifiable). No patches ->
      // nothing to re-sign; never let that abort the deploy.
      if (p.boot === 0 && digests.size > 0)
        requireIt(false, name, 'patchBoot.table', 'patched bundles present but no {name,integrity} entries to re-sign');
      else if (p.boot === 0)
        preferIt(false, name, 'patchBoot.table', 'no {name,integrity} entries (nothing patched — OK)');
      patched.set(name, p.out);
      results.find(r => r.name === name).stats = 'boot=' + p.boot + ' entries re-signed';
    }
  }

  /* ---- HTML: inject + strip + re-sign importmap/CSP ---- */
  let outHtml = injectInto(indexHtml);
  const im2 = patchImportmap(outHtml, digests);
  outHtml = im2.html;
  /* v0.0.142d: STRIP the origin's CSP meta (AFTER the importmap re-sign,
     which still validates + rewrites the CSP sha as a consistency check).
     WHY: connect-src 'self' ws: wss: has NO cross-origin https: entry, so
     with the CSP intact the Direct route's registration POST to the origin
     (no-cors text/plain, response ignored — origin verified to accept it,
     v0.0.132) is blocked before it leaves the page and that opt-in route
     dies as a bare "Failed to fetch" at the matchmake leg (the exact
     v0.0.142b signature). The relay route never needed it — its
     registration is same-origin — and crafting needs no workaround at all
     since upstream build 490 fixed the vantage mismatch on its side. The
     patched deployment is our own page (our patches + our mod are the only
     code on it); the origin's CSP protects nothing here. */
  outHtml = outHtml.replace(/<meta[^>]*http-equiv=["']?Content-Security-Policy["']?[^>]*>/i, '');
  if (!/\/client\/[0-9a-f]{12}\.js/.test(indexHtml))
    throw new Error('index.html does not reference any game bundle — aborting (challenge page?)');
  // v0.0.142a: if we patched bundles but could not re-sign the importmap
  // (or there is no importmap to re-sign), importmap-integrity browsers
  // would reject the patched module graph — that is a broken build.
  if (digests.size > 0 && im2.entries === 0)
    requireIt(false, 'index.html', 'patchImportmap', 'patched bundles present but importmap re-sign matched 0 entries');

  /* ---- report ---- */
  console.log('[tar-build] patch results:');
  for (const r of results) console.log('  ' + r.name.padEnd(16) + r.role.padEnd(10) + r.stats);
  const hard = failures.filter(f => f.hard);
  if (hard.length) {
    console.error('\n[tar-build] ANCHOR FAILURES — build aborted (broken builds never deploy):');
    for (const f of hard) console.error('  ' + f.bundle + ' :: ' + f.label + ' :: ' + f.detail);
    process.exit(2);
  }
  if (failures.length && SOFT) {
    console.warn('[tar-build] TAR_SOFT=1 — continuing with anchor misses (served via fallback instead):');
    for (const f of failures) console.warn('  ' + f.bundle + ' :: ' + f.label + ' :: ' + f.detail);
  }

  /* ---- syntax-sanity: every patched JS must parse ---- */
  const { execFileSync } = require('child_process');
  for (const [name, text] of patched) {
    const tmp = path.join(require('os').tmpdir(), 'tar-syntax-' + name);
    fs.writeFileSync(tmp, text);
    try { execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
    catch (e) { throw new Error('PATCHED BUNDLE ' + name + ' FAILED SYNTAX CHECK: ' + e.stderr); }
    finally { fs.unlinkSync(tmp); }
  }
  console.log('[tar-build] syntax check: all patched bundles parse (node --check)');

  /* ---- v0.0.142b: THE MOD MUST PARSE — a broken mod.js deploys a DEAD Tar
     Client with zero error signals: the browser throws SyntaxError on the
     deferred <script> and every toast/HUD/menu/button silently never
     mounts (this exact failure shipped as 0.0.142a when a truncated
     src/mod.js was committed — the live /__jr/mod.js ended mid-IIFE with
     'Unexpected end of input'). The build refuses to deploy a mod that
     cannot run; same guard for the stylesheet and the dz decompressor. */
  const modText = fs.readFileSync(path.join(__dirname, 'src/mod.js'), 'utf8');
  if (modText.length < 20000)
    throw new Error('src/mod.js is suspiciously small (' + modText.length + 'B) — truncated? Restore the full Tar Client mod (~135 KB).');
  if (modText.indexOf('window.__TAR_MOD') === -1)
    throw new Error('src/mod.js is not the Tar Client mod (missing the window.__TAR_MOD boot guard)');
  if (!/\}\s*\)\s*\(\s*\)\s*;?\s*$/.test(modText))
    throw new Error('src/mod.js does not end with its closing IIFE })(); — truncated file (a broken mod deploys a DEAD Tar Client)');
  const modTmp = path.join(require('os').tmpdir(), 'tar-syntax-mod.js');
  fs.writeFileSync(modTmp, modText);
  try { execFileSync(process.execPath, ['--check', modTmp], { stdio: 'pipe' }); }
  catch (e) { throw new Error('src/mod.js FAILED node --check — a broken mod deploys a DEAD Tar Client (no HUD, no toasts, no buttons). Restore the full mod: ' + e.stderr); }
  finally { fs.unlinkSync(modTmp); }
  const cssText = fs.readFileSync(path.join(__dirname, 'src/mod.css'), 'utf8');
  if (cssText.length < 200)
    throw new Error('src/mod.css is truncated (' + cssText.length + 'B)');
  /* v0.0.142d: PARALLEL dz worker with tagged replies. History: the 142b
     shim ran every decompression CONCURRENTLY but paired replies FIFO
     (this.dzq.shift()) — overlapping decompressions replied out of order,
     snapshot N's bytes reached snapshot N+1's decoder, and the delivery
     chain died with the vanilla `()=>this.ended(1006)` (silent disconnect).
     142c fixed the corruption by CHAIN-SERIALIZING the worker — correct,
     but every message then waited for the previous round-trip (added
     per-message latency = the "slight visual choppiness" on the rtc path).
     142d gets BOTH: full concurrency AND strict ordering. Each request
     carries an index; the worker answers {i, r} (r = the decompressed
     ArrayBuffer) — or bare {i} when THAT message failed. The engine's
     resolver map (dzq[i]) hands each reply to its own waiter, and the
     engine's vanilla queue chain still delivers to the game in request
     order. A failed message never kills the worker; only 4s of silence
     (a genuinely hung worker) flips dzdead and self-heals to the inline
     path (the 142b hang-proof contract, unchanged). */
  const DZ_SRC = 'self.onmessage=q=>{try{const c=q.data.c,i=q.data.i;new Response(new Blob([c]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer().then(r=>postMessage({i:i,r:r},[r])).catch(()=>{try{postMessage({i:i})}catch(e){}});}catch(e){try{postMessage({i:i})}catch(e2){}}};';
  const dzTmp = path.join(require('os').tmpdir(), 'tar-syntax-dz.js');
  fs.writeFileSync(dzTmp, DZ_SRC);
  try { execFileSync(process.execPath, ['--check', dzTmp], { stdio: 'pipe' }); }
  catch (e) { throw new Error('dz decompressor source failed node --check: ' + e.stderr); }
  finally { fs.unlinkSync(dzTmp); }
  console.log('[tar-build] mod sanity: src/mod.js ' + modText.length + 'B parses, src/mod.css ' + cssText.length + 'B ok, dz worker parses');

  /* ---- write ./public (wipe first, upstream paths preserved) ---- */
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'client'), { recursive: true });
  fs.mkdirSync(path.join(OUT, '__jr'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'index.html'), outHtml);
  for (const [ref, text] of files) fs.writeFileSync(path.join(OUT, ref.slice(1)), patched.get(ref.split('/').pop()));
  for (const ref of cssRefs) fs.writeFileSync(path.join(OUT, ref.slice(1)), (await fetchRaw(UPSTREAM + ref)).toString('utf8'));
  // mod assets (verbatim, from ./src)
  fs.writeFileSync(path.join(OUT, '__jr/mod.js'), fs.readFileSync(path.join(__dirname, 'src/mod.js')));
  fs.writeFileSync(path.join(OUT, '__jr/mod.css'), fs.readFileSync(path.join(__dirname, 'src/mod.css')));
  // decompressor worker for the rtc datachannel path (v0.1.0)
  fs.writeFileSync(path.join(OUT, '__jr/dzworker.js'), DZ_SRC);

  /* ---- mirror the game's runtime assets (discovered from the bundles) ----
     Literal /client/assets/* references are content-static (models, sounds,
     textures); mirroring them keeps heavy bytes on the free edge cache.
     Dynamic template paths (/client/assets/notes/${P}/${g}.mp3 and friends)
     stay on the worker's live-origin fallback. */
  const assetRefs = new Set();
  for (const [, text] of files)
    for (const m of (text.match(/\/client\/assets\/[\w.\-]+\.(?:glb|png|jpg|jpeg|webp|mp3|ogg|wav|woff2?|json)/g) || []))
      assetRefs.add(m);
  let mirrored = 0, mirrorBytes = 0, mirrorMiss = 0;
  for (const p of Array.from(assetRefs).sort()) {
    try {
      const buf = await fetchRaw(UPSTREAM + p);
      fs.mkdirSync(path.join(OUT, p.slice(1).split('/').slice(0, -1).join('/')), { recursive: true });
      fs.writeFileSync(path.join(OUT, p.slice(1)), buf);
      mirrored++; mirrorBytes += buf.length;
    } catch (e) { mirrorMiss++; }
  }
  for (const f of favicons) {
    try {
      const buf = await fetchRaw(UPSTREAM + f);
      fs.writeFileSync(path.join(OUT, f.slice(1)), buf);
      mirrored++; mirrorBytes += buf.length;
    } catch (e) { /* favicon 404 is fine */ }
  }
  console.log('[tar-build] mirrored ' + mirrored + ' runtime assets (' + Math.round(mirrorBytes / 1024) + ' KiB, ' + mirrorMiss + ' dead refs skipped)');

  /* ---- cache headers for the assets ---- */
  fs.writeFileSync(path.join(OUT, '_headers'), [
    '# Tar Client asset cache policy (Workers Static Assets _headers)',
    '/',
    '  Cache-Control: no-store',
    '/index.html',
    '  Cache-Control: no-store',
    '/client/*',
    '  Cache-Control: public, max-age=60',
    '/__jr/mod.js',
    '  Cache-Control: no-cache',
    '/__jr/mod.css',
    '  Cache-Control: no-cache',
    '/__jr/dzworker.js',
    '  Cache-Control: no-cache',
  ].join('\n') + '\n');

  fs.writeFileSync(LAST_FILE, trackText);
  const outSize = (() => { let s = 0; const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else s += fs.statSync(p).size; } }; walk(OUT); return s; })();
  console.log('[tar-build] wrote ./public (' + Math.round(outSize / 1024) + ' KiB) + last-bundle.txt in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log('[tar-build] OK — deploy with: npx wrangler deploy');
}

main().catch(e => { console.error('[tar-build] FATAL:', e.message); process.exit(1); });
