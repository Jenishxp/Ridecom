/*
 * RideCom — two-person voice intercom over WebRTC (via PeerJS).
 *
 * How two phones find each other without accounts:
 *   A room code maps to two fixed IDs on the signalling server:
 *     <prefix>-<room>-a   (the "answerer")
 *     <prefix>-<room>-b   (the "dialer")
 *   Each phone grabs whichever ID is free. The dialer (b) keeps calling the
 *   answerer (a) until it picks up, and calls again whenever the line drops.
 *   Only one side ever dials, so the two phones never call each other at the
 *   same time.
 *
 * Reliability:
 *   A supervisor runs every second. It checks the server connection and the
 *   call, and repairs whatever is broken. Events only update state; the
 *   supervisor decides what to do. That keeps the reconnect logic in one place.
 */
(() => {
  'use strict';

  const CFG = window.RIDECOM_CONFIG || {};
  const PREFIX = String(CFG.idPrefix || 'ridecom-v1').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'ridecom';

  // ---- Timings (ms) ---------------------------------------------------------
  const TICK_MS = 1000;
  const METER_MS = 200;
  const DIAL_RETRY_MS = 3000;            // dialer retries this often while friend is away
  const CALL_SETUP_TIMEOUT_MS = 15000;   // give up on a call that never produces audio
  const ICE_GRACE_MS = 6000;             // tolerate a weak signal this long before redialling
  const SIGNAL_STUCK_MS = 20000;         // restart a server connection that never opens
  const ROOM_BUSY_RETRY_MS = 5000;
  const SIGNAL_BACKOFF_MAX_MS = 8000;

  // ---- DOM ------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const ui = {};
  [
    'joinScreen', 'callScreen', 'joinForm', 'roomInput', 'joinBtn', 'joinError',
    'roomLabel', 'netBadge', 'statusCard', 'statusText', 'statusSub',
    'remoteMeter', 'localMeter', 'enableSoundBtn', 'muteBtn', 'muteIcon', 'muteText',
    'wakeBadge', 'leaveBtn', 'details', 'statRole', 'statRoute', 'statRtt', 'statData',
    'statReconnects', 'copyLogBtn', 'logBox', 'remoteAudio',
    'alertBanner', 'bannerIcon', 'bannerText', 'bannerSub', 'alertGrid', 'alertNote',
    'shareLoc', 'locMain', 'locSub', 'mapBtn', 'navBtn', 'statGps',
    'mapSheet', 'mapClose', 'mapInfo', 'mapFit', 'map',
  ].forEach((id) => { ui[id] = $(id); });

  // ---- Storage (may be unavailable in private mode) -------------------------
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignore */ } },
  };

  // ---- State ----------------------------------------------------------------
  const S = {
    active: false,
    fatal: '',
    room: '',
    slot: 'a',
    preferredSlot: 'a',
    slotAttempt: 0,
    roomBusy: false,
    peer: null,
    peerOpen: false,
    signalAttemptAt: 0,
    signalBackoff: 1000,
    nextPeerActionAt: 0,
    call: null,
    callConnected: false,
    callStartedAt: 0,
    iceBadSince: 0,
    lastDialAt: 0,
    dialCount: 0,
    connectedSince: 0,
    everConnected: false,
    reconnects: 0,
    setupFailures: 0,
    localStream: null,
    muted: false,
    iceServers: [],
    hasTurn: false,
    wakeLock: null,
    audioCtx: null,
    localSource: null,
    localAnalyser: null,
    meterBuf: null,
    statsBusy: false,
    energy: null,
    tickTimer: null,
    meterTimer: null,
    link: null,           // data channel for alerts + location
    linkWarned: false,
    lastSpoken: '',
  };
  window.__ridecom = S; // handy for debugging from the browser console

  // Small bridge for music.js (kept separate so music problems can't break the intercom).
  window.RideCom = {
    log: (msg) => log(msg),
    isActive: () => S.active,
    friendPeerConnection: () => (S.callConnected && S.call ? S.call.peerConnection : null),
  };

  // ---- Logging --------------------------------------------------------------
  const logLines = [];
  function log(msg) {
    const line = `${new Date().toTimeString().slice(0, 8)}  ${msg}`;
    logLines.push(line);
    if (logLines.length > 300) logLines.shift();
    ui.logBox.textContent = logLines.slice().reverse().join('\n');
    console.log('[RideCom]', msg);
  }

  // ---- Helpers --------------------------------------------------------------
  const normalizeRoom = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
  const otherSlot = (slot) => (slot === 'a' ? 'b' : 'a');
  const peerId = (slot) => `${PREFIX}-${S.room.toLowerCase()}-${slot}`;
  const slotKey = () => `ridecom.slot.${S.room}`;

  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (_) { /* ignore */ }
  }

  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const mm = String(m).padStart(h ? 2 : 1, '0');
    return h ? `${h}:${mm}:${String(sec).padStart(2, '0')}` : `${mm}:${String(sec).padStart(2, '0')}`;
  }

  function fmtBytes(n) {
    if (!n) return '0 MB';
    return n < 1e6 ? `${(n / 1e3).toFixed(0)} KB` : `${(n / 1e6).toFixed(1)} MB`;
  }

  // Linear level (0..1) to meter width: -50 dBFS = empty, 0 dBFS = full.
  function levelToPct(level) {
    if (!level || level <= 0.0001) return 0;
    const db = 20 * Math.log10(level);
    return Math.max(0, Math.min(100, ((db + 50) / 50) * 100));
  }

  function setMeter(el, pct) { el.style.width = `${pct.toFixed(0)}%`; }

  // ---- Sound cues (heard in the earphones, so you needn't look at the phone) -
  function primeAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      if (!S.audioCtx || S.audioCtx.state === 'closed') S.audioCtx = new Ctx();
      S.audioCtx.resume().catch(() => {});
    } catch (_) {
      S.audioCtx = null;
    }
  }

  function chime(freqs) {
    const ctx = S.audioCtx;
    if (!ctx || ctx.state !== 'running') return;
    try {
      let t = ctx.currentTime + 0.02;
      freqs.forEach((f) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = f;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.2);
        t += 0.2;
      });
    } catch (_) { /* cues are best effort */ }
  }
  const chimeConnected = () => chime([660, 880]);
  const chimeLost = () => chime([600, 400]);

  // ---- Microphone -----------------------------------------------------------
  function getMic() {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
  }

  function watchLocalTrack(stream) {
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    track.addEventListener('mute', () => log('Mic paused by the phone (app in background or another app took the mic)'));
    track.addEventListener('unmute', () => log('Mic active again'));
    track.addEventListener('ended', () => {
      log('Mic stopped by the phone');
      if (S.active && document.visibilityState === 'visible') reacquireMic();
    });
  }

  function micErrorMessage(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return 'Microphone access was blocked. iPhone: Settings → Safari → Microphone → Allow. '
        + 'Android: tap the lock icon next to the address → Permissions → Microphone.';
    }
    if (name === 'NotFoundError') return 'No microphone found. Connect your earphones and try again.';
    if (name === 'NotReadableError') return 'The microphone is busy (maybe a phone call?). Close other apps using it and try again.';
    return `Could not start the microphone (${name || err}).`;
  }

  async function reacquireMic() {
    try {
      const fresh = await getMic();
      const track = fresh.getAudioTracks()[0];
      if (S.localStream) S.localStream.getTracks().forEach((t) => t.stop());
      S.localStream = fresh;
      watchLocalTrack(fresh);
      applyMute();
      setupLocalMeter();
      const pc = S.call && S.call.peerConnection;
      if (pc) {
        const sender = pc.getSenders().find((s) => !s.track || s.track.kind === 'audio');
        if (sender) await sender.replaceTrack(track);
      }
      log('Microphone restarted');
    } catch (err) {
      log(`Could not restart microphone: ${err.message || err}`);
    }
  }

  function checkMicAlive() {
    const track = S.localStream && S.localStream.getAudioTracks()[0];
    if (!track || track.readyState === 'ended') reacquireMic();
  }

  function setupLocalMeter() {
    if (!S.audioCtx || !S.localStream) return;
    try {
      if (S.localSource) S.localSource.disconnect();
      S.localSource = S.audioCtx.createMediaStreamSource(S.localStream);
      S.localAnalyser = S.audioCtx.createAnalyser();
      S.localAnalyser.fftSize = 512;
      S.meterBuf = new Uint8Array(S.localAnalyser.fftSize);
      S.localSource.connect(S.localAnalyser);
    } catch (err) {
      S.localAnalyser = null;
      log(`Mic meter unavailable: ${err.message || err}`);
    }
  }

  // ---- Mute -----------------------------------------------------------------
  function applyMute() {
    if (!S.localStream) return;
    S.localStream.getAudioTracks().forEach((t) => { t.enabled = !S.muted; });
  }

  function setMuted(muted) {
    S.muted = !!muted;
    applyMute();
    ui.muteBtn.setAttribute('aria-pressed', String(S.muted));
    ui.muteIcon.textContent = S.muted ? '🔇' : '🎙️';
    ui.muteText.textContent = S.muted ? 'Mic MUTED — tap to talk' : 'Mic ON — tap to mute';
    renderStatus(Date.now());
  }

  // ---- ICE (STUN/TURN) servers ----------------------------------------------
  async function loadIceServers() {
    const servers = [...(CFG.stunServers || []), ...(CFG.extraIceServers || [])];
    if (CFG.turnCredentialsUrl) {
      let turn = null;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6000);
        const res = await fetch(CFG.turnCredentialsUrl, { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        turn = Array.isArray(data) ? data : data && data.iceServers;
        if (!Array.isArray(turn)) throw new Error('unexpected response');
        store.set('ridecom.turnCache', JSON.stringify(turn));
        log(`Relay (TURN) servers loaded: ${turn.length}`);
      } catch (err) {
        try { turn = JSON.parse(store.get('ridecom.turnCache') || 'null'); } catch (_) { turn = null; }
        log(turn
          ? `Could not refresh relay servers (${err.message}); using saved copy`
          : `Could not load relay servers (${err.message}); continuing without`);
      }
      if (Array.isArray(turn)) servers.push(...turn);
    }
    S.hasTurn = servers.some((s) => [].concat(s.urls || s.url || []).some((u) => /^turns?:/i.test(u)));
    if (!S.hasTurn) log('No relay (TURN) server set — may fail on mobile data. See README.');
    return servers;
  }

  // ---- Signalling (PeerJS server) -------------------------------------------
  function bumpSignalBackoff() {
    S.nextPeerActionAt = Date.now() + S.signalBackoff;
    S.signalBackoff = Math.min(S.signalBackoff * 2, SIGNAL_BACKOFF_MAX_MS);
  }

  function destroyPeer() {
    const p = S.peer;
    S.peer = null;
    S.peerOpen = false;
    if (p) { try { p.destroy(); } catch (_) { /* ignore */ } }
  }

  function createPeer() {
    const slot = S.slot;
    const opts = { debug: 1, config: { iceServers: S.iceServers } };
    if (CFG.peerServer) Object.assign(opts, CFG.peerServer);
    log(`Connecting to server as rider ${slot.toUpperCase()}…`);
    const p = new Peer(peerId(slot), opts);
    S.peer = p;
    S.peerOpen = false;
    S.signalAttemptAt = Date.now();
    ui.statRole.textContent = slot === 'a' ? 'Rider A (answers)' : 'Rider B (calls)';

    p.on('open', () => {
      if (p !== S.peer) return;
      S.peerOpen = true;
      S.slotAttempt = 0;
      S.roomBusy = false;
      S.signalBackoff = 1000;
      S.preferredSlot = slot;
      store.set(slotKey(), slot);
      log('Server connected');
      S.lastDialAt = 0; // dial straight away if we're the dialer
      tick();
    });
    p.on('call', (c) => onIncomingCall(p, c));
    p.on('disconnected', () => {
      if (p !== S.peer) return;
      if (S.peerOpen) log('Lost connection to server (voice may continue)');
      S.peerOpen = false;
    });
    p.on('close', () => { if (p === S.peer) S.peerOpen = false; });
    p.on('error', (err) => onPeerError(p, err));
  }

  function onPeerError(p, err) {
    if (p !== S.peer) return;
    const type = err && err.type;
    switch (type) {
      case 'peer-unavailable':
        // Friend isn't connected yet. Normal while waiting; the dialer retries.
        if (S.call && !S.callConnected) dropCall(null);
        return;
      case 'unavailable-id':
        destroyPeer();
        S.slotAttempt += 1;
        if (S.slotAttempt === 1) {
          S.slot = otherSlot(S.slot);
          S.nextPeerActionAt = 0;
          log('That place in the room is taken, trying the other one');
        } else {
          // Both IDs taken: a third phone, or an old session of ours the server
          // hasn't timed out yet (takes up to ~1 min). Wait and try again.
          S.slotAttempt = 0;
          S.roomBusy = true;
          S.slot = S.preferredSlot;
          S.nextPeerActionAt = Date.now() + ROOM_BUSY_RETRY_MS;
          log('Both places in this room are taken — retrying in 5 s');
        }
        setTimeout(tick, 0);
        return;
      case 'browser-incompatible':
        S.fatal = 'This browser cannot make voice calls. Use Safari (iPhone) or Chrome (Android).';
        break;
      case 'invalid-id':
      case 'invalid-key':
      case 'ssl-unavailable':
        S.fatal = `Server setup problem (${type}). Check config.js.`;
        break;
      default:
        // network / server-error / socket-error / socket-closed / webrtc:
        // PeerJS either destroys or disconnects the peer; the supervisor repairs it.
        bumpSignalBackoff();
    }
    log(`Server error: ${type || 'unknown'} — ${(err && err.message) || err}`);
    renderStatus(Date.now());
  }

  function superviseSignal(now) {
    if (S.fatal || now < S.nextPeerActionAt) return;
    const p = S.peer;
    if (!p || p.destroyed) { createPeer(); return; }
    if (S.peerOpen) return;
    if (p.disconnected) {
      // Keep the same ID so the friend can still reach us.
      log('Reconnecting to server…');
      S.signalAttemptAt = now;
      bumpSignalBackoff();
      try { p.reconnect(); } catch (_) { destroyPeer(); }
      return;
    }
    if (now - S.signalAttemptAt > SIGNAL_STUCK_MS) {
      log('Server connection is taking too long — starting over');
      destroyPeer();
      bumpSignalBackoff();
    }
  }

  // ---- Calls ----------------------------------------------------------------
  function dial(now) {
    S.lastDialAt = now;
    S.dialCount += 1;
    if (S.dialCount === 1 || S.dialCount % 20 === 0) log('Calling friend…');
    const c = S.peer.call(peerId('a'), S.localStream);
    if (c) attachCall(c);
  }

  function onIncomingCall(p, c) {
    if (p !== S.peer || !S.active) { try { c.close(); } catch (_) { /* ignore */ } return; }
    if (c.peer !== peerId(otherSlot(S.slot))) {
      log('Ignored a call from an unknown device');
      try { c.close(); } catch (_) { /* ignore */ }
      return;
    }
    if (S.call) dropCall(null); // friend is reconnecting; the new call replaces the old one
    log('Friend is calling — answering');
    c.answer(S.localStream);
    attachCall(c);
  }

  function attachCall(c) {
    S.call = c;
    S.callConnected = false;
    S.callStartedAt = Date.now();
    S.iceBadSince = 0;
    S.energy = null;
    closeLink();
    openLink(c);

    c.on('stream', (remote) => {
      if (c !== S.call) return;
      playRemote(remote);
      if (S.callConnected) return; // 'stream' can fire more than once
      S.callConnected = true;
      S.connectedSince = Date.now();
      S.setupFailures = 0;
      S.dialCount = 0;
      if (S.everConnected) S.reconnects += 1;
      S.everConnected = true;
      ui.statReconnects.textContent = String(S.reconnects);
      log('Connected to friend');
      chimeConnected();
      vibrate([80, 60, 80]);
      tick();
    });
    c.on('close', () => {
      if (c !== S.call) return;
      const ice = c.peerConnection && c.peerConnection.iceConnectionState;
      if (!S.callConnected && ice === 'failed') S.setupFailures += 1;
      log(S.callConnected ? 'Call dropped — reconnecting…' : 'Call attempt ended');
      clearCall();
      tick();
    });
    c.on('error', (err) => {
      if (c !== S.call) return;
      log(`Call error: ${(err && err.type) || ''} ${(err && err.message) || err}`);
    });
  }

  function clearCall() {
    const wasConnected = S.callConnected;
    S.call = null;
    S.callConnected = false;
    S.iceBadSince = 0;
    closeLink();
    setMeter(ui.remoteMeter, 0);
    if (wasConnected) {
      // Redial almost immediately after losing a live call.
      S.lastDialAt = Date.now() - DIAL_RETRY_MS + 500;
      chimeLost();
      vibrate(300);
    }
  }

  function dropCall(reason) {
    const c = S.call;
    if (!c) return;
    if (reason) log(reason);
    clearCall();
    try { c.close(); } catch (_) { /* ignore */ }
  }

  function superviseCall(now) {
    const c = S.call;
    if (c) {
      const pc = c.peerConnection;
      const ice = pc ? pc.iceConnectionState : 'new';
      if (S.callConnected) {
        if (ice === 'failed' || ice === 'closed') {
          dropCall('Connection to friend failed — reconnecting…');
        } else if (ice === 'disconnected') {
          if (!S.iceBadSince) {
            S.iceBadSince = now;
            log('Weak signal — holding the line…');
          } else if (now - S.iceBadSince > ICE_GRACE_MS) {
            dropCall('Signal lost — reconnecting…');
          }
        } else if (S.iceBadSince) {
          S.iceBadSince = 0;
          log('Signal recovered');
        }
      } else if (now - S.callStartedAt > CALL_SETUP_TIMEOUT_MS) {
        S.setupFailures += 1;
        dropCall('Call could not connect in time — retrying');
      }
      return;
    }
    // No call: only the dialer (rider B) places calls.
    if (S.peerOpen && S.slot === 'b' && now - S.lastDialAt >= DIAL_RETRY_MS) dial(now);
  }

  function playRemote(stream) {
    const a = ui.remoteAudio;
    if (stream && a.srcObject !== stream) a.srcObject = stream;
    if (!a.srcObject) return;
    const p = a.play();
    if (p && typeof p.then === 'function') {
      p.then(() => { ui.enableSoundBtn.hidden = true; })
        .catch(() => {
          log('Phone blocked sound — tap the yellow button');
          ui.enableSoundBtn.hidden = false;
        });
    }
  }

  // ---- Status display -------------------------------------------------------
  let lastStatus = '';
  function setStatus(kind, text, sub) {
    const key = `${kind}|${text}|${sub}`;
    if (key === lastStatus) return;
    lastStatus = key;
    ui.statusCard.className = `status status-${kind}`;
    ui.statusText.textContent = text;
    ui.statusSub.textContent = sub;
  }

  function renderStatus(now) {
    const online = navigator.onLine !== false;
    ui.netBadge.textContent = online ? 'Online' : 'Offline';
    ui.netBadge.classList.toggle('offline', !online);
    if (!S.active) return;

    const again = S.everConnected;
    if (S.fatal) {
      setStatus('bad', 'Problem', S.fatal);
    } else if (S.callConnected && S.iceBadSince) {
      setStatus('wait', 'Weak signal', 'Holding the line…');
    } else if (S.callConnected) {
      setStatus('ok', 'Connected', `${S.muted ? 'Your mic is MUTED · ' : ''}${fmtDuration(now - S.connectedSince)}`);
    } else if (!online) {
      setStatus('bad', 'No internet', 'Reconnects automatically when signal returns');
    } else if (S.roomBusy) {
      setStatus('bad', 'Room is full', 'Two other phones are using this code. Retrying…');
    } else {
      let sub;
      if (!S.peerOpen) sub = 'Reaching the server…';
      else if (S.call) sub = 'Found your friend, starting audio…';
      else sub = again ? 'Waiting for your friend’s signal' : `Ask your friend to join room ${S.room}`;
      if (S.setupFailures >= 2 && !S.hasTurn) {
        sub = 'Can’t connect directly on this network. Add a TURN relay server (see README).';
      }
      const title = again ? 'Reconnecting…' : (S.peerOpen && !S.call ? 'Waiting for friend' : 'Connecting…');
      setStatus('wait', title, sub);
    }
  }

  // ---- Meters & stats -------------------------------------------------------
  async function updateMeters() {
    if (!S.active || document.hidden) return;

    let localPct = 0;
    if (S.localAnalyser && !S.muted) {
      S.localAnalyser.getByteTimeDomainData(S.meterBuf);
      let sum = 0;
      for (let i = 0; i < S.meterBuf.length; i += 1) {
        const v = (S.meterBuf[i] - 128) / 128;
        sum += v * v;
      }
      localPct = levelToPct(Math.sqrt(sum / S.meterBuf.length));
    }
    setMeter(ui.localMeter, localPct);

    const pc = S.callConnected && S.call && S.call.peerConnection;
    if (!pc) { setMeter(ui.remoteMeter, 0); return; }
    if (S.statsBusy) return;
    S.statsBusy = true;
    try {
      handleStats(await pc.getStats());
    } catch (_) { /* stats are best effort */ } finally {
      S.statsBusy = false;
    }
  }

  function handleStats(report) {
    const byId = new Map();
    let inbound = null;
    let outbound = null;
    let transport = null;
    report.forEach((s) => {
      byId.set(s.id, s);
      const audio = s.kind === 'audio' || s.mediaType === 'audio';
      if (s.type === 'inbound-rtp' && audio) inbound = s;
      else if (s.type === 'outbound-rtp' && audio) outbound = s;
      else if (s.type === 'transport') transport = s;
    });

    // Friend's voice level
    let level = 0;
    if (inbound) {
      if (typeof inbound.audioLevel === 'number') {
        level = inbound.audioLevel;
      } else if (typeof inbound.totalAudioEnergy === 'number' && typeof inbound.totalSamplesDuration === 'number') {
        const prev = S.energy;
        S.energy = { e: inbound.totalAudioEnergy, d: inbound.totalSamplesDuration };
        if (prev && S.energy.d > prev.d) level = Math.sqrt((S.energy.e - prev.e) / (S.energy.d - prev.d));
      }
    }
    setMeter(ui.remoteMeter, levelToPct(level));

    if (!ui.details.open) return;
    let pair = transport && transport.selectedCandidatePairId ? byId.get(transport.selectedCandidatePairId) : null;
    if (!pair) {
      report.forEach((s) => {
        if (!pair && s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair = s;
      });
    }
    if (pair) {
      const local = byId.get(pair.localCandidateId);
      const remote = byId.get(pair.remoteCandidateId);
      const relayed = (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay');
      ui.statRoute.textContent = relayed ? 'Via relay (TURN)' : 'Direct phone-to-phone';
      ui.statRtt.textContent = typeof pair.currentRoundTripTime === 'number'
        ? `${Math.round(pair.currentRoundTripTime * 1000)} ms` : '–';
    }
    ui.statData.textContent = `${fmtBytes(inbound && inbound.bytesReceived)} / ${fmtBytes(outbound && outbound.bytesSent)}`;
  }

  // ---- Screen wake lock -----------------------------------------------------
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      ui.wakeBadge.textContent = 'Tip: set screen Auto-Lock to Never';
      return;
    }
    if (S.wakeLock && !S.wakeLock.released) return;
    try {
      S.wakeLock = await navigator.wakeLock.request('screen');
      ui.wakeBadge.textContent = '☀️ Screen stays on';
      S.wakeLock.addEventListener('release', () => {
        if (S.active) ui.wakeBadge.textContent = 'Screen may turn off';
      });
    } catch (err) {
      ui.wakeBadge.textContent = 'Screen may turn off';
      log(`Could not keep screen on: ${err.message || err}`);
    }
  }

  function releaseWakeLock() {
    if (S.wakeLock) { S.wakeLock.release().catch(() => {}); S.wakeLock = null; }
    ui.wakeBadge.textContent = '';
  }

  // ---- Earphone buttons (experimental) --------------------------------------
  // Pressing pause/play on earphones (or taking an AirPod out) mutes/unmutes.
  function setupMediaSession(enable) {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch (_) { /* unsupported */ } };
    if (!enable) { set('play', null); set('pause', null); return; }
    try { ms.metadata = new MediaMetadata({ title: 'RideCom intercom', artist: `Room ${S.room}` }); } catch (_) { /* ignore */ }
    set('pause', () => { log('Earphone button → mute'); setMuted(true); });
    set('play', () => { log('Earphone button → unmute'); setMuted(false); playRemote(null); });
  }

  // ---- Message link (alerts + location) -------------------------------------
  // A small data channel inside the same connection as the voice call, so it
  // drops and reconnects together with the voice. Both phones create it with
  // the same fixed id ("negotiated"), so no extra setup messages are needed.
  const LINK_CHANNEL_ID = 101;
  const OUTBOX_MAX_AGE_MS = 2 * 60 * 1000; // undelivered alerts expire after 2 min
  const ACK_TIMEOUT_MS = 10000;
  const outbox = [];                // alerts waiting for the connection to come back
  const pendingAlerts = new Map();  // id -> { btn, label, sentAt }
  const seenAlertIds = new Set();

  const linkOpen = () => !!(S.link && S.link.readyState === 'open');

  function openLink(c) {
    const pc = c.peerConnection;
    if (!pc) return;
    let dc;
    try {
      dc = pc.createDataChannel('ridecom', { negotiated: true, id: LINK_CHANNEL_ID, ordered: true });
    } catch (err) {
      log(`Message link unavailable: ${err.message || err}`);
      return;
    }
    S.link = dc;
    S.linkWarned = false;
    dc.onopen = () => {
      if (S.link !== dc) return;
      log('Message link ready (alerts + location)');
      if (ui.alertNote.textContent.startsWith('Alerts unavailable')) setAlertNote('');
      flushOutbox();
      if (LOC.sharing) maybeSendLocation(true);
      else sendLink({ t: 'loc-off' });
    };
    dc.onclose = () => { if (S.link === dc) S.link = null; };
    dc.onerror = () => { /* closes on its own; the call supervisor handles reconnects */ };
    dc.onmessage = (e) => onLinkMessage(e.data);
  }

  function closeLink() {
    const dc = S.link;
    S.link = null;
    if (dc) { try { dc.close(); } catch (_) { /* ignore */ } }
  }

  function sendLink(msg) {
    if (!linkOpen()) return false;
    try {
      S.link.send(JSON.stringify(msg));
      return true;
    } catch (_) {
      return false;
    }
  }

  function onLinkMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'loc': onFriendLocation(msg); break;
      case 'loc-off': onFriendStoppedSharing(); break;
      case 'alert': onAlertReceived(msg); break;
      case 'ack': onAlertAck(msg.id); break;
      default: break; // message from a newer app version: ignore
    }
  }

  function checkLink(now) {
    // Voice works but messages don't: almost always an old app version on the other phone.
    if (S.callConnected && !linkOpen() && !S.linkWarned && now - S.connectedSince > 12000) {
      S.linkWarned = true;
      log('Alerts/location are not reaching your friend. Make sure both phones run the latest app (close and reopen it).');
      setAlertNote('Alerts unavailable: reopen the app on both phones to update it');
    }
  }

  // ---- Location -------------------------------------------------------------
  const LOC_MIN_INTERVAL_MS = 3000;   // never send more often than this
  const LOC_KEEPALIVE_MS = 20000;     // resend at least this often, even when standing still
  const LOC_MIN_MOVE_M = 15;
  const LOC_STALE_MS = 2 * 60 * 1000;

  const LOC = {
    watchId: null,
    mine: null,          // { lat, lon, acc, spd, hdg, ts }
    friend: null,        // { lat, lon, acc, spd, hdg, at }
    friendOff: false,
    sharing: store.get('ridecom.shareLoc') !== 'off',
    lastSentAt: 0,
    lastSentPos: null,
    error: '',
    blocked: false,
  };
  const friendLocKey = () => `ridecom.friendLoc.${S.room}`;

  const toRad = (d) => (d * Math.PI) / 180;
  function distanceM(a, b) {
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2
      + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearingDeg(a, b) {
    const y = Math.sin(toRad(b.lon - a.lon)) * Math.cos(toRad(b.lat));
    const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat))
      - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lon - a.lon));
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }
  const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const compass = (deg) => COMPASS[Math.round(deg / 45) % 8];

  function fmtDistance(m) {
    if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
    return `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
  }
  function fmtAge(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return `${s} s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    return `${Math.floor(m / 60)} h ${m % 60} min ago`;
  }

  // "1.2 km behind you" while riding; "1.2 km north-east of you" when stopped.
  function describeFriend(me, friend) {
    const dist = fmtDistance(distanceM(me, friend));
    const brg = bearingDeg(me, friend);
    if (typeof me.hdg === 'number' && (me.spd || 0) > 3) {
      const diff = ((brg - me.hdg + 540) % 360) - 180;
      const a = Math.abs(diff);
      if (a <= 45) return `${dist} ahead of you`;
      if (a >= 135) return `${dist} behind you`;
      return `${dist} to your ${diff > 0 ? 'right' : 'left'}`;
    }
    return `${dist} ${compass(brg)} of you`;
  }

  function startLocation() {
    if (LOC.watchId !== null) return;
    if (!('geolocation' in navigator)) {
      LOC.error = 'Location is not available on this phone';
      return;
    }
    LOC.watchId = navigator.geolocation.watchPosition(onMyPosition, onLocationError, {
      enableHighAccuracy: true,
      maximumAge: 5000,
      timeout: 30000,
    });
  }

  function stopLocation() {
    if (LOC.watchId !== null) navigator.geolocation.clearWatch(LOC.watchId);
    LOC.watchId = null;
  }

  function onMyPosition(pos) {
    const c = pos.coords;
    const first = !LOC.mine;
    LOC.mine = {
      lat: c.latitude,
      lon: c.longitude,
      acc: Math.round(c.accuracy || 0),
      spd: typeof c.speed === 'number' && c.speed >= 0 ? c.speed : null,
      hdg: typeof c.heading === 'number' && !Number.isNaN(c.heading) ? c.heading : null,
      ts: Date.now(),
    };
    LOC.error = '';
    LOC.blocked = false;
    if (first) log(`Location found (±${LOC.mine.acc} m)`);
    maybeSendLocation(false);
    renderLocation();
    updateMap();
  }

  function onLocationError(err) {
    LOC.blocked = err.code === 1;
    const msg = LOC.blocked ? 'Your location is blocked. Allow it in phone settings so your friend can see you.'
      : err.code === 3 ? 'Waiting for GPS…' : 'Your location is unavailable right now';
    if (msg !== LOC.error) log(`Location: ${err.message || msg}`);
    LOC.error = msg;
    renderLocation();
  }

  function maybeSendLocation(force) {
    if (!LOC.sharing || !LOC.mine || !linkOpen()) return;
    const now = Date.now();
    const since = now - LOC.lastSentAt;
    if (!force) {
      if (since < LOC_MIN_INTERVAL_MS) return;
      const moved = LOC.lastSentPos ? distanceM(LOC.lastSentPos, LOC.mine) : Infinity;
      if (moved < LOC_MIN_MOVE_M && since < LOC_KEEPALIVE_MS) return;
    }
    const m = LOC.mine;
    const sent = sendLink({
      t: 'loc',
      lat: Number(m.lat.toFixed(6)),
      lon: Number(m.lon.toFixed(6)),
      acc: m.acc,
      spd: m.spd,
      hdg: m.hdg,
      age: now - m.ts, // how old the GPS fix is (phones' clocks may differ, so no timestamps)
    });
    if (sent) {
      LOC.lastSentAt = now;
      LOC.lastSentPos = m;
    }
  }

  function onFriendLocation(msg) {
    if (typeof msg.lat !== 'number' || typeof msg.lon !== 'number') return;
    if (Math.abs(msg.lat) > 90 || Math.abs(msg.lon) > 180) return;
    const firstTime = !LOC.friend;
    LOC.friend = {
      lat: msg.lat,
      lon: msg.lon,
      acc: Number(msg.acc) || 0,
      spd: typeof msg.spd === 'number' ? msg.spd : null,
      hdg: typeof msg.hdg === 'number' ? msg.hdg : null,
      at: Date.now() - Math.max(0, Number(msg.age) || 0),
    };
    LOC.friendOff = false;
    if (firstTime) log('Receiving friend’s location');
    store.set(friendLocKey(), JSON.stringify(LOC.friend));
    renderLocation();
    updateMap();
  }

  function onFriendStoppedSharing() {
    if (!LOC.friendOff) log('Friend turned off location sharing');
    LOC.friendOff = true;
    renderLocation();
    updateMap();
  }

  function restoreFriendLocation() {
    try {
      const saved = JSON.parse(store.get(friendLocKey()) || 'null');
      LOC.friend = saved && typeof saved.lat === 'number' ? saved : null;
    } catch (_) {
      LOC.friend = null;
    }
    LOC.friendOff = false;
  }

  function renderLocation() {
    const now = Date.now();
    const me = LOC.mine;
    const f = LOC.friendOff ? null : LOC.friend;
    let main;
    let sub;
    let warn = false;
    if (LOC.friendOff) {
      main = 'Not shared';
      sub = 'Your friend turned off location sharing';
    } else if (!f) {
      main = 'Waiting for location…';
      sub = S.callConnected ? 'Your friend’s phone hasn’t sent its location yet' : 'Appears once you’re connected';
    } else {
      const age = now - f.at;
      warn = age > LOC_STALE_MS;
      main = me ? describeFriend(me, f) : 'Location received';
      const parts = [`${warn ? 'Last seen' : 'Updated'} ${fmtAge(age)}`];
      if (!warn && typeof f.spd === 'number') parts.push(`${Math.round(f.spd * 3.6)} km/h`);
      if (!me) parts.push('waiting for your GPS');
      sub = parts.join(' · ');
    }
    if (LOC.blocked) { sub = LOC.error; warn = true; }
    if (!LOC.sharing && !LOC.blocked) sub += ' · you are not sharing yours';
    ui.locMain.textContent = main;
    ui.locSub.textContent = sub;
    ui.locSub.classList.toggle('stale', warn);

    ui.navBtn.setAttribute('aria-disabled', String(!f));
    ui.navBtn.href = f
      ? `https://www.google.com/maps/dir/?api=1&destination=${f.lat},${f.lon}&travelmode=driving`
      : '#';

    ui.statGps.textContent = me
      ? `±${me.acc} m, ${fmtAge(now - me.ts)}${LOC.sharing ? '' : ' (not shared)'}`
      : (LOC.error || 'waiting…');
    if (!ui.mapSheet.hidden) renderMapInfo();
  }

  // ---- Map ------------------------------------------------------------------
  const MAP = { map: null, me: null, friend: null, line: null, userMoved: false, lastKey: '' };

  function openMap() {
    if (typeof window.L === 'undefined') {
      setAlertNote('The map could not load. Check your internet and reopen the app.');
      return;
    }
    ui.mapSheet.hidden = false;
    if (!MAP.map) {
      MAP.map = L.map(ui.map, { zoomControl: true });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(MAP.map);
      MAP.map.setView([22.5, 79], 5); // India, until we have a position
      // Once the rider pans or zooms, stop auto-fitting until "Show both" is tapped.
      ['touchstart', 'mousedown', 'wheel'].forEach((ev) => {
        ui.map.addEventListener(ev, () => { MAP.userMoved = true; }, { passive: true });
      });
    }
    MAP.map.invalidateSize();
    MAP.userMoved = false;
    MAP.lastKey = '';
    updateMap();
  }

  function closeMap() { ui.mapSheet.hidden = true; }

  function placeMarker(marker, p, color, label) {
    if (!p) {
      if (marker) marker.remove();
      return null;
    }
    const ll = [p.lat, p.lon];
    if (marker) {
      marker.setLatLng(ll);
      return marker;
    }
    return L.circleMarker(ll, { radius: 11, color: '#ffffff', weight: 3, fillColor: color, fillOpacity: 1 })
      .bindTooltip(label, { permanent: true, direction: 'top', offset: [0, -12] })
      .addTo(MAP.map);
  }

  function updateMap() {
    if (!MAP.map || ui.mapSheet.hidden) return;
    const me = LOC.mine;
    const f = LOC.friendOff ? null : LOC.friend;
    MAP.me = placeMarker(MAP.me, me, '#2f81f7', 'You');
    MAP.friend = placeMarker(MAP.friend, f, '#f0883e', 'Friend');
    if (me && f) {
      const pts = [[me.lat, me.lon], [f.lat, f.lon]];
      if (MAP.line) MAP.line.setLatLngs(pts);
      else MAP.line = L.polyline(pts, { color: '#f0883e', weight: 3, dashArray: '6 8' }).addTo(MAP.map);
    } else if (MAP.line) {
      MAP.line.remove();
      MAP.line = null;
    }
    const key = [me && me.lat, me && me.lon, f && f.lat, f && f.lon].join(',');
    if (!MAP.userMoved && key !== MAP.lastKey) fitMap();
    MAP.lastKey = key;
    renderMapInfo();
  }

  function fitMap() {
    if (!MAP.map) return;
    const f = LOC.friendOff ? null : LOC.friend;
    const pts = [LOC.mine, f].filter(Boolean).map((p) => [p.lat, p.lon]);
    if (pts.length === 2) MAP.map.fitBounds(pts, { padding: [70, 70], maxZoom: 17 });
    else if (pts.length === 1) MAP.map.setView(pts[0], 15);
  }

  function renderMapInfo() {
    const me = LOC.mine;
    const f = LOC.friendOff ? null : LOC.friend;
    if (me && f) ui.mapInfo.textContent = `${fmtDistance(distanceM(me, f))} apart · friend ${fmtAge(Date.now() - f.at)}`;
    else if (f) ui.mapInfo.textContent = `Friend: ${fmtAge(Date.now() - f.at)}`;
    else ui.mapInfo.textContent = me ? 'Friend’s location not known yet' : 'Waiting for GPS…';
  }

  // ---- Quick alerts -----------------------------------------------------------
  // Edit the list here, or override it with `alerts: [...]` in config.js.
  // The text travels with each alert, so both phones don't need the same list.
  const DEFAULT_ALERTS = [
    { key: 'fuel', icon: '⛽', label: 'Fuel', say: 'Fuel stop' },
    { key: 'break', icon: '☕', label: 'Break', say: 'Break time' }, // not just "break": sounds like "brake"
    { key: 'problem', icon: '⚠️', label: 'Problem', say: 'Problem! Stop', urgent: true },
    { key: 'slow', icon: '🐢', label: 'Slow down', say: 'Slow down' },
    { key: 'wait', icon: '✋', label: 'Wait for me', say: 'Wait for me' },
    { key: 'ok', icon: '👍', label: 'All good', say: 'All good' },
  ];
  const ALERTS = (Array.isArray(CFG.alerts) && CFG.alerts.length ? CFG.alerts : DEFAULT_ALERTS).slice(0, 9);

  function setAlertNote(text) {
    ui.alertNote.textContent = text;
    clearTimeout(setAlertNote.timer);
    if (text) setAlertNote.timer = setTimeout(() => { ui.alertNote.textContent = ''; }, 6000);
  }

  function setBtnState(btn, state) {
    btn.classList.remove('sending', 'delivered');
    clearTimeout(btn.stateTimer);
    if (state) btn.classList.add(state);
    if (state === 'delivered') btn.stateTimer = setTimeout(() => btn.classList.remove('delivered'), 4000);
  }

  function renderAlertButtons() {
    ui.alertGrid.textContent = '';
    ALERTS.forEach((a) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn alert-btn${a.urgent ? ' urgent' : ''}`;
      const icon = document.createElement('span');
      icon.className = 'alert-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = a.icon || '🔔';
      const label = document.createElement('span');
      label.textContent = a.label;
      b.append(icon, label);
      b.addEventListener('click', () => sendAlert(a, b));
      ui.alertGrid.appendChild(b);
    });
  }

  function sendAlert(a, btn) {
    const now = Date.now();
    if (now - (btn.lastSentAt || 0) < 1500) return; // ignore double taps
    btn.lastSentAt = now;
    const msg = {
      t: 'alert',
      id: Math.random().toString(36).slice(2, 10),
      key: a.key,
      icon: a.icon,
      label: a.label,
      say: a.say || a.label,
      urgent: !!a.urgent,
      createdAt: now,
    };
    vibrate(40);
    setBtnState(btn, 'sending');
    if (sendLink(msg)) {
      pendingAlerts.set(msg.id, { btn, label: a.label, sentAt: now });
      setAlertNote(`Sending “${a.label}”…`);
    } else {
      pendingAlerts.set(msg.id, { btn, label: a.label, sentAt: 0 });
      outbox.push(msg);
      setAlertNote(`“${a.label}” will be sent when you reconnect`);
    }
    log(`Alert sent: ${a.label}`);
  }

  function flushOutbox() {
    const now = Date.now();
    while (outbox.length) {
      const m = outbox[0];
      const p = pendingAlerts.get(m.id);
      if (now - m.createdAt > OUTBOX_MAX_AGE_MS) {
        outbox.shift();
        log(`Alert “${m.label}” expired before it could be delivered`);
        if (p) { setBtnState(p.btn, ''); pendingAlerts.delete(m.id); }
        continue;
      }
      if (!sendLink({ ...m, age: now - m.createdAt })) break;
      outbox.shift();
      if (p) p.sentAt = now;
    }
  }

  function checkPendingAlerts(now) {
    pendingAlerts.forEach((p, id) => {
      if (p.sentAt && now - p.sentAt > ACK_TIMEOUT_MS) {
        pendingAlerts.delete(id);
        setBtnState(p.btn, '');
        setAlertNote(`No confirmation for “${p.label}”. Maybe say it out loud.`);
        log(`Alert not confirmed: ${p.label}`);
      }
    });
  }

  function onAlertAck(id) {
    const p = pendingAlerts.get(id);
    if (!p) return;
    pendingAlerts.delete(id);
    setBtnState(p.btn, 'delivered');
    setAlertNote(`✓ “${p.label}” delivered`);
    log(`Alert delivered: ${p.label}`);
  }

  function onAlertReceived(msg) {
    sendLink({ t: 'ack', id: msg.id });
    if (!msg.id || seenAlertIds.has(msg.id)) return; // duplicate after a reconnect
    seenAlertIds.add(msg.id);
    const label = String(msg.label || msg.key || 'Alert').slice(0, 40);
    const icon = String(msg.icon || '🔔').slice(0, 8);
    const say = String(msg.say || label).slice(0, 80);
    const urgent = !!msg.urgent;
    const late = (Number(msg.age) || 0) > 15000 ? `sent ${fmtAge(msg.age)}` : '';
    const where = LOC.mine && LOC.friend && !LOC.friendOff ? describeFriend(LOC.mine, LOC.friend) : '';
    log(`Alert from friend: ${label}${late ? ` (${late})` : ''}${document.hidden ? ' [app in background]' : ''}`);
    showBanner(icon, label, ['From your friend', late, where].filter(Boolean).join(' · '), urgent);
    vibrate(urgent ? [400, 150, 400, 150, 400] : [150, 80, 150]);
    announce(say, urgent);
  }

  let bannerTimer = null;
  function showBanner(icon, text, sub, urgent) {
    ui.bannerIcon.textContent = icon;
    ui.bannerText.textContent = text;
    ui.bannerSub.textContent = sub;
    ui.alertBanner.classList.toggle('urgent', urgent);
    ui.alertBanner.hidden = false;
    clearTimeout(bannerTimer);
    if (!urgent) bannerTimer = setTimeout(hideBanner, 15000); // urgent ones stay until tapped
  }
  function hideBanner() { ui.alertBanner.hidden = true; }

  // ---- Spoken alerts ----------------------------------------------------------
  const speech = { voice: null };
  const canSpeak = () => 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';

  function pickVoice() {
    if (!canSpeak()) return;
    const voices = window.speechSynthesis.getVoices() || [];
    speech.voice = voices.find((v) => /^en[-_]IN/i.test(v.lang))
      || voices.find((v) => /^en[-_](GB|US)/i.test(v.lang) && v.localService)
      || voices.find((v) => /^en/i.test(v.lang))
      || null;
  }

  // iPhones only allow speech once it has been started from a tap.
  function unlockSpeech() {
    if (!canSpeak()) return;
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      window.speechSynthesis.speak(u);
    } catch (_) { /* ignore */ }
    pickVoice();
  }

  function speak(text, times) {
    S.lastSpoken = text;
    if (!canSpeak()) {
      log('This phone cannot read alerts aloud');
      return;
    }
    try {
      const synth = window.speechSynthesis;
      if (synth.speaking || synth.pending) synth.cancel();
      if (!speech.voice) pickVoice();
      for (let i = 0; i < times; i += 1) {
        const u = new SpeechSynthesisUtterance(text);
        if (speech.voice) { u.voice = speech.voice; u.lang = speech.voice.lang; } else { u.lang = 'en-IN'; }
        u.rate = 0.95;
        if (i === 0) u.onerror = (e) => log(`Could not read alert aloud: ${e.error || 'error'}`);
        synth.speak(u);
      }
      if (synth.paused) synth.resume();
    } catch (err) {
      log(`Could not read alert aloud: ${err.message || err}`);
    }
  }

  function announce(text, urgent) {
    if (window.RideMusic) window.RideMusic.duck(urgent ? 8000 : 4500); // lower the music while it speaks
    if (S.audioCtx && S.audioCtx.state !== 'running') S.audioCtx.resume().catch(() => {});
    chime(urgent ? [880, 660, 880, 660] : [740, 990]);
    setTimeout(() => speak(text, urgent ? 2 : 1), urgent ? 900 : 500);
  }

  // ---- Main loop ------------------------------------------------------------
  function tick() {
    if (!S.active) return;
    const now = Date.now();
    try {
      superviseSignal(now);
      superviseCall(now);
      maybeSendLocation(false);
      checkLink(now);
      checkPendingAlerts(now);
      renderLocation();
    } catch (err) {
      log(`Unexpected error: ${err.message || err}`);
    }
    renderStatus(now);
  }

  // ---- Join / leave ---------------------------------------------------------
  function showJoinError(msg) {
    ui.joinError.textContent = msg;
    ui.joinError.hidden = !msg;
  }

  async function join(ev) {
    ev.preventDefault();
    const room = normalizeRoom(ui.roomInput.value);
    ui.roomInput.value = room;
    if (room.length < 4) { showJoinError('The room code needs at least 4 letters or numbers.'); return; }
    if (typeof window.Peer === 'undefined') { showJoinError('The app did not load completely. Check your internet and reload.'); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.RTCPeerConnection) {
      showJoinError(window.isSecureContext === false
        ? 'Voice needs a secure (https://) link. Open the app from its https:// address.'
        : 'This browser cannot make voice calls. Use Safari on iPhone or Chrome on Android.');
      return;
    }
    showJoinError('');
    ui.joinBtn.disabled = true;
    ui.joinBtn.textContent = 'Starting…';

    // Must happen during the tap, before any await.
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch (_) { /* Safari only */ }
    primeAudio();
    unlockSpeech();

    try {
      S.localStream = await getMic();
    } catch (err) {
      showJoinError(micErrorMessage(err));
      ui.joinBtn.disabled = false;
      ui.joinBtn.textContent = 'Join ride';
      return;
    }
    if (S.audioCtx && S.audioCtx.state !== 'running') S.audioCtx.resume().catch(() => {});
    watchLocalTrack(S.localStream);

    Object.assign(S, {
      room, fatal: '', slotAttempt: 0, roomBusy: false, peer: null, peerOpen: false,
      signalBackoff: 1000, nextPeerActionAt: 0, call: null, callConnected: false,
      lastDialAt: 0, dialCount: 0, everConnected: false, reconnects: 0, setupFailures: 0,
    });
    store.set('ridecom.room', room);
    const saved = store.get(slotKey());
    S.slot = saved === 'b' ? 'b' : 'a';
    S.preferredSlot = S.slot;

    ui.roomLabel.textContent = room;
    ui.statReconnects.textContent = '0';
    ui.joinScreen.hidden = true;
    ui.callScreen.hidden = false;
    setStatus('wait', 'Connecting…', 'Getting ready');
    log(`Joining room ${room}`);

    restoreFriendLocation();
    startLocation();
    renderLocation();

    S.iceServers = await loadIceServers();
    setupLocalMeter();
    setMuted(false);
    setupMediaSession(true);
    requestWakeLock();

    S.active = true;
    S.tickTimer = setInterval(tick, TICK_MS);
    S.meterTimer = setInterval(updateMeters, METER_MS);
    tick();
    if (window.RideMusic) window.RideMusic.onJoin();

    ui.joinBtn.disabled = false;
    ui.joinBtn.textContent = 'Join ride';
  }

  function stopAll() {
    S.active = false;
    clearInterval(S.tickTimer);
    clearInterval(S.meterTimer);
    const c = S.call;
    S.call = null;
    S.callConnected = false;
    if (c) { try { c.close(); } catch (_) { /* ignore */ } }
    closeLink();
    destroyPeer();
    stopLocation();
    closeMap();
    hideBanner();
    outbox.length = 0;
    pendingAlerts.forEach((p) => setBtnState(p.btn, ''));
    pendingAlerts.clear();
    if (window.RideMusic) window.RideMusic.onLeave();
    if (S.localStream) S.localStream.getTracks().forEach((t) => t.stop());
    S.localStream = null;
    if (S.localSource) { try { S.localSource.disconnect(); } catch (_) { /* ignore */ } }
    S.localSource = null;
    S.localAnalyser = null;
    ui.remoteAudio.srcObject = null;
    setupMediaSession(false);
    releaseWakeLock();
  }

  function leave() {
    if (!window.confirm('Leave the intercom?')) return;
    log('Left the room');
    stopAll();
    lastStatus = '';
    ui.callScreen.hidden = true;
    ui.joinScreen.hidden = false;
    ui.enableSoundBtn.hidden = true;
  }

  // ---- Wiring ---------------------------------------------------------------
  ui.joinForm.addEventListener('submit', join);
  ui.leaveBtn.addEventListener('click', leave);
  ui.muteBtn.addEventListener('click', () => { setMuted(!S.muted); vibrate(40); });
  ui.enableSoundBtn.addEventListener('click', () => {
    if (S.audioCtx) S.audioCtx.resume().catch(() => {});
    playRemote(null);
  });
  ui.copyLogBtn.addEventListener('click', async () => {
    const text = logLines.join('\n');
    try {
      await navigator.clipboard.writeText(text);
      ui.copyLogBtn.textContent = 'Copied!';
    } catch (_) {
      ui.copyLogBtn.textContent = 'Copy failed';
    }
    setTimeout(() => { ui.copyLogBtn.textContent = 'Copy log'; }, 1500);
  });
  ui.details.addEventListener('toggle', () => { if (ui.details.open) updateMeters(); });

  ui.alertBanner.addEventListener('click', hideBanner);
  ui.mapBtn.addEventListener('click', openMap);
  ui.mapClose.addEventListener('click', closeMap);
  ui.mapFit.addEventListener('click', () => { MAP.userMoved = false; fitMap(); });
  ui.shareLoc.checked = LOC.sharing;
  ui.shareLoc.addEventListener('change', () => {
    LOC.sharing = ui.shareLoc.checked;
    store.set('ridecom.shareLoc', LOC.sharing ? 'on' : 'off');
    log(LOC.sharing ? 'Sharing my location' : 'Stopped sharing my location');
    if (LOC.sharing) maybeSendLocation(true);
    else sendLink({ t: 'loc-off' });
    renderLocation();
  });
  if (canSpeak()) {
    try { window.speechSynthesis.onvoiceschanged = pickVoice; } catch (_) { /* ignore */ }
  }
  renderAlertButtons();

  window.addEventListener('online', () => {
    log('Internet back');
    S.signalBackoff = 1000;
    S.nextPeerActionAt = 0;
    tick();
  });
  window.addEventListener('offline', () => { log('Internet lost'); renderStatus(Date.now()); });

  document.addEventListener('visibilitychange', () => {
    if (!S.active) return;
    if (document.visibilityState === 'visible') {
      log('App back on screen');
      requestWakeLock();
      checkMicAlive();
      if (S.audioCtx && S.audioCtx.state !== 'running') S.audioCtx.resume().catch(() => {});
      if (S.callConnected) playRemote(null);
      tick();
    } else {
      log('App went to background');
    }
  });

  // Free our ID on the server right away when the page is closed, so
  // reopening the app doesn't find its own old session in the way.
  window.addEventListener('pagehide', () => { if (S.active) destroyPeer(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted && S.active) tick(); });

  // Prefill the room code: link like https://…/#RIDE42, else the last one used.
  ui.roomInput.value = normalizeRoom(decodeURIComponent(location.hash.slice(1))) || store.get('ridecom.room') || '';

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache is optional */ });
  }
})();
