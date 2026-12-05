/*
 * RideCom music: a Spotify player inside the app (Spotify Premium required).
 *
 * Kept in its own file so that a Spotify problem can never break the intercom.
 * Everything here stays hidden until `spotifyClientId` is set in config.js.
 *
 * Login uses Spotify's "Authorization Code with PKCE" flow, which is made for
 * apps without a server: no secret is stored anywhere. Login leaves the page and
 * comes back, so it's done on the start screen before joining a ride.
 */
(() => {
  'use strict';

  const CFG = window.RIDECOM_CONFIG || {};
  const CLIENT_ID = String(CFG.spotifyClientId || '').trim();
  const RC = window.RideCom || { log: (m) => console.log(m), isActive: () => false, friendPeerConnection: () => null };
  const log = (m) => RC.log(`Music: ${m}`);
  const $ = (id) => document.getElementById(id);

  const SDK_URL = 'https://sdk.scdn.co/spotify-player.js';
  const AUTH_URL = 'https://accounts.spotify.com/authorize';
  const TOKEN_URL = 'https://accounts.spotify.com/api/token';
  const API = 'https://api.spotify.com/v1';
  const SCOPES = [
    'streaming', 'user-read-email', 'user-read-private',
    'user-read-playback-state', 'user-modify-playback-state',
    'playlist-read-private', 'playlist-read-collaborative',
  ].join(' ');
  // Must match a Redirect URI in the Spotify dashboard exactly.
  const REDIRECT_URI = location.origin + location.pathname.replace(/index\.html$/, '');

  const DUCK_LEVEL = 0.25;          // music volume while your friend talks (25 % of normal)
  const TALK_THRESHOLD = 0.02;      // friend's voice level that counts as talking
  const TALK_HOLD_MS = 1500;        // keep music low this long after they stop
  const DUCK_CHECK_MS = 300;

  const K = {
    token: 'ridecom.sp.token',
    verifier: 'ridecom.sp.verifier',
    state: 'ridecom.sp.state',
    user: 'ridecom.sp.user',
    volume: 'ridecom.sp.volume',
    duck: 'ridecom.sp.duck',
  };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } },
  };

  const M = {
    token: null,          // { access, refresh, expiresAt }
    sdkPromise: null,
    player: null,
    deviceId: null,
    ready: false,
    starting: false,
    state: null,          // last player_state_changed
    error: '',
    volume: Math.min(1, Math.max(0, Number(store.get(K.volume) || 0.6))),
    duckOn: store.get(K.duck) !== 'off',
    ducked: false,
    duckUntil: 0,
    lastTalkAt: 0,
    duckBusy: false,
    duckTimer: null,
    energy: null,
  };

  const ui = {};
  [
    'spotifyJoinCard', 'spJoinText', 'spConnectBtn', 'spDisconnectBtn', 'spRedirectWrap', 'spRedirect',
    'musicCard', 'musicStatus', 'musicConnect', 'musicConnectBtn', 'musicStart', 'musicStartBtn',
    'musicPlayer', 'npArt', 'npTitle', 'npArtist', 'mPrev', 'mPlay', 'mNext', 'mShuffle',
    'mSource', 'mGo', 'mVol', 'mDuck', 'musicError',
  ].forEach((id) => { ui[id] = $(id); });

  // ---- Tokens ---------------------------------------------------------------
  function loadToken() {
    try { M.token = JSON.parse(store.get(K.token) || 'null'); } catch (_) { M.token = null; }
  }
  function saveToken(t) {
    M.token = t;
    store.set(K.token, JSON.stringify(t));
  }
  function clearLogin() {
    M.token = null;
    [K.token, K.user, K.verifier, K.state].forEach(store.del);
  }
  const loggedIn = () => !!(M.token && M.token.refresh);

  function b64url(bytes) {
    let s = '';
    bytes.forEach((b) => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function randomString(len) {
    const bytes = new Uint8Array(len);
    crypto.getRandomValues(bytes);
    return b64url(bytes).slice(0, len);
  }

  async function tokenRequest(params) {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error_description || data.error || `HTTP ${res.status}`);
      err.code = data.error;
      throw err;
    }
    return {
      access: data.access_token,
      refresh: data.refresh_token || (M.token && M.token.refresh),
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    };
  }

  let refreshing = null;
  async function getToken(force) {
    if (!loggedIn()) throw new Error('Not connected to Spotify');
    if (!force && Date.now() < M.token.expiresAt - 60000) return M.token.access;
    if (!refreshing) {
      refreshing = tokenRequest({ grant_type: 'refresh_token', refresh_token: M.token.refresh, client_id: CLIENT_ID })
        .then((t) => { saveToken(t); return t.access; })
        .catch((err) => {
          if (err.code === 'invalid_grant') {
            clearLogin();
            setError('Spotify login expired. Connect Spotify again from the start screen.');
            renderAll();
          }
          throw err;
        })
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  async function api(method, path, body, retried) {
    const token = await getToken(false);
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried) {
      await getToken(true);
      return api(method, path, body, true);
    }
    if (res.status === 204 || res.status === 202) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (data && data.error && (data.error.message || data.error)) || `HTTP ${res.status}`;
      const err = new Error(String(msg));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function friendlyApiError(err) {
    const m = String(err && err.message || err);
    if (/not registered|developer dashboard/i.test(m)) {
      return 'This Spotify account isn’t on the app’s user list. Add it in the Spotify dashboard (User Management).';
    }
    if (err && err.status === 403 && /premium/i.test(m)) return 'Spotify Premium is required.';
    if (err && err.status === 404) return 'Spotify lost the player. Tap “Start Spotify player” again.';
    return `Spotify: ${m}`;
  }

  // ---- Login (PKCE) -----------------------------------------------------------
  async function startLogin() {
    if (!window.crypto || !crypto.subtle) {
      setError('Spotify login needs the https:// version of the app.');
      return;
    }
    const verifier = randomString(64);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const state = randomString(16);
    store.set(K.verifier, verifier);
    store.set(K.state, state);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      scope: SCOPES,
      code_challenge_method: 'S256',
      code_challenge: b64url(new Uint8Array(digest)),
      redirect_uri: REDIRECT_URI,
      state,
    });
    location.assign(`${AUTH_URL}?${params}`);
  }

  // Back from Spotify's login page with ?code=… (or ?error=…).
  async function handleLoginRedirect() {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return;
    history.replaceState(null, '', location.pathname + location.hash);
    const expected = store.get(K.state);
    const verifier = store.get(K.verifier);
    store.del(K.state);
    store.del(K.verifier);
    if (q.get('error')) {
      setJoinNote(q.get('error') === 'access_denied' ? 'Spotify login was cancelled.' : `Spotify login failed: ${q.get('error')}`, true);
      return;
    }
    if (!expected || !verifier || q.get('state') !== expected) {
      setJoinNote('Spotify login couldn’t finish here. Tap “Connect Spotify” again, in the same browser you use for RideCom.', true);
      return;
    }
    try {
      saveToken(await tokenRequest({
        grant_type: 'authorization_code',
        code: q.get('code'),
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        code_verifier: verifier,
      }));
      let note = 'Spotify connected';
      try {
        const me = await api('GET', '/me');
        const name = (me && (me.display_name || me.id)) || '';
        if (name) store.set(K.user, name);
        note = `Spotify connected${name ? ` as ${name}` : ''}`;
        if (me && me.product && me.product !== 'premium') note += '. ⚠️ This account isn’t Premium, so the player won’t work.';
      } catch (err) {
        note = friendlyApiError(err);
      }
      setJoinNote(note, /isn’t|not/.test(note));
    } catch (err) {
      setJoinNote(`Spotify login failed: ${err.message}`, true);
    }
    renderAll();
  }

  function disconnect() {
    stopPlayer();
    clearLogin();
    setJoinNote('Spotify disconnected on this phone.', false);
    renderAll();
  }

  // ---- Spotify player (Web Playback SDK) ---------------------------------------
  function loadSdk() {
    if (M.sdkPromise) return M.sdkPromise;
    M.sdkPromise = new Promise((resolve, reject) => {
      if (window.Spotify && window.Spotify.Player) { resolve(); return; }
      window.onSpotifyWebPlaybackSDKReady = () => resolve();
      const s = document.createElement('script');
      s.src = SDK_URL;
      s.async = true;
      s.onerror = () => {
        M.sdkPromise = null;
        reject(new Error('Could not load the Spotify player. Check your internet.'));
      };
      document.head.appendChild(s);
    });
    return M.sdkPromise;
  }

  // Must run inside a tap: phones only allow sound to start from a user action.
  function startPlayer() {
    setError('');
    if (!(window.Spotify && window.Spotify.Player)) {
      setError('The Spotify player is still loading. Try again in a few seconds.');
      loadSdk().catch((err) => setError(err.message));
      return;
    }
    if (M.player) return;
    const player = new window.Spotify.Player({
      name: 'RideCom',
      getOAuthToken: (cb) => { getToken(false).then(cb).catch((err) => log(`token problem: ${err.message}`)); },
      volume: M.volume,
    });
    M.player = player;
    M.starting = true;

    player.addListener('ready', ({ device_id: id }) => {
      if (M.player !== player) return;
      M.deviceId = id;
      M.ready = true;
      M.starting = false;
      log('Spotify player ready');
      renderAll();
      // Make RideCom the active Spotify device (paused until you pick something).
      api('PUT', '/me/player', { device_ids: [id], play: false }).catch((err) => log(`transfer: ${err.message}`));
      loadPlaylists();
    });
    player.addListener('not_ready', () => {
      if (M.player !== player) return;
      M.ready = false;
      log('Spotify player went offline (will come back when the connection does)');
      renderAll();
    });
    player.addListener('initialization_error', ({ message }) => fail(`This browser can’t run the Spotify player (${message}).`));
    player.addListener('authentication_error', ({ message }) => fail(`Spotify login problem (${message}). Disconnect and connect Spotify again.`));
    player.addListener('account_error', ({ message }) => fail(`Spotify says: ${message}. A Premium account is needed.`));
    player.addListener('playback_error', ({ message }) => log(`playback error: ${message}`));
    player.addListener('autoplay_failed', () => setError('The phone blocked the music from starting. Tap ▶.'));
    player.addListener('player_state_changed', (st) => {
      if (M.player !== player) return;
      M.state = st;
      renderNowPlaying();
    });

    if (typeof player.activateElement === 'function') player.activateElement().catch(() => {});
    player.connect().then((ok) => { if (!ok) fail('Could not start the Spotify player.'); });
    startDuckLoop();
    renderAll();
  }

  function fail(msg) {
    log(msg);
    setError(msg);
    stopPlayer();
    renderAll();
  }

  function stopPlayer() {
    if (M.player) { try { M.player.disconnect(); } catch (_) { /* ignore */ } }
    M.player = null;
    M.ready = false;
    M.starting = false;
    M.deviceId = null;
    M.state = null;
    M.ducked = false;
    clearInterval(M.duckTimer);
    M.duckTimer = null;
  }

  async function loadPlaylists() {
    try {
      const data = await api('GET', '/me/playlists?limit=50');
      const items = (data && data.items) || [];
      const sel = ui.mSource;
      while (sel.options.length > 1) sel.remove(1);
      items.filter((p) => p && p.uri).forEach((p) => {
        const o = document.createElement('option');
        o.value = p.uri;
        o.textContent = p.name || 'Playlist';
        sel.appendChild(o);
      });
      log(`${items.length} playlists loaded`);
    } catch (err) {
      log(`could not load playlists: ${err.message}`);
    }
  }

  async function playChosen() {
    if (!M.ready) return;
    setError('');
    if (M.player.activateElement) M.player.activateElement().catch(() => {});
    const uri = ui.mSource.value;
    try {
      if (uri) {
        await api('PUT', `/me/player/play?device_id=${encodeURIComponent(M.deviceId)}`, { context_uri: uri });
        log(`playing ${ui.mSource.options[ui.mSource.selectedIndex].textContent}`);
      } else {
        await api('PUT', '/me/player', { device_ids: [M.deviceId], play: true });
        log('continuing your Spotify');
        setTimeout(() => {
          if (M.ready && (!M.state || !M.state.track_window || !M.state.track_window.current_track)) {
            setError('Nothing to continue. Pick a playlist instead.');
          }
        }, 4000);
      }
    } catch (err) {
      setError(friendlyApiError(err));
    }
  }

  function togglePlay() {
    if (!M.player || !M.ready) return;
    if (M.player.activateElement) M.player.activateElement().catch(() => {});
    if (!M.state) { playChosen(); return; }
    M.player.togglePlay().catch(() => {});
  }

  async function toggleShuffle() {
    if (!M.ready) return;
    const next = !(M.state && M.state.shuffle);
    try {
      await api('PUT', `/me/player/shuffle?state=${next}&device_id=${encodeURIComponent(M.deviceId)}`);
      log(`shuffle ${next ? 'on' : 'off'}`);
    } catch (err) {
      setError(friendlyApiError(err));
    }
  }

  // ---- Lower the music while your friend talks --------------------------------
  function applyVolume() {
    if (!M.player) return;
    const v = M.ducked ? M.volume * DUCK_LEVEL : M.volume;
    M.player.setVolume(Math.max(0, Math.min(1, v))).catch(() => {});
  }

  function setDucked(on) {
    if (on === M.ducked) return;
    M.ducked = on;
    applyVolume();
    renderNowPlaying();
  }

  async function friendLevel(pc) {
    const report = await pc.getStats();
    let inbound = null;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && (s.kind === 'audio' || s.mediaType === 'audio')) inbound = s;
    });
    if (!inbound) return 0;
    if (typeof inbound.audioLevel === 'number') return inbound.audioLevel;
    if (typeof inbound.totalAudioEnergy === 'number' && typeof inbound.totalSamplesDuration === 'number') {
      const prev = M.energy;
      M.energy = { e: inbound.totalAudioEnergy, d: inbound.totalSamplesDuration };
      if (prev && M.energy.d > prev.d) return Math.sqrt((M.energy.e - prev.e) / (M.energy.d - prev.d));
    }
    return 0;
  }

  async function duckTick() {
    const playing = M.ready && M.state && !M.state.paused;
    if (!playing || M.duckBusy) {
      if (!playing) setDucked(false);
      return;
    }
    const now = Date.now();
    if (M.duckOn) {
      const pc = RC.friendPeerConnection();
      if (pc) {
        M.duckBusy = true;
        try {
          if ((await friendLevel(pc)) > TALK_THRESHOLD) M.lastTalkAt = Date.now();
        } catch (_) { /* stats are best effort */ } finally {
          M.duckBusy = false;
        }
      }
    }
    const talking = M.duckOn && now - M.lastTalkAt < TALK_HOLD_MS;
    setDucked(talking || now < M.duckUntil);
  }

  function startDuckLoop() {
    clearInterval(M.duckTimer);
    M.duckTimer = setInterval(duckTick, DUCK_CHECK_MS);
  }

  // ---- Display --------------------------------------------------------------
  function setError(msg) {
    M.error = msg || '';
    if (!ui.musicError) return;
    ui.musicError.textContent = M.error;
    ui.musicError.hidden = !M.error;
  }

  function setJoinNote(msg, isWarning) {
    ui.spJoinText.textContent = msg;
    ui.spJoinText.classList.toggle('warn', !!isWarning);
    ui.spJoinText.dataset.note = '1';
  }

  function renderJoin() {
    if (!CLIENT_ID) { ui.spotifyJoinCard.hidden = true; return; }
    ui.spotifyJoinCard.hidden = false;
    const user = store.get(K.user);
    if (!ui.spJoinText.dataset.note) {
      ui.spJoinText.textContent = loggedIn()
        ? `Connected${user ? ` as ${user}` : ''}. Start the player after joining the ride.`
        : 'Connect your Spotify Premium account to play music inside RideCom.';
    }
    ui.spConnectBtn.hidden = loggedIn();
    ui.spDisconnectBtn.hidden = !loggedIn();
    ui.spRedirectWrap.hidden = loggedIn();
    ui.spRedirect.textContent = REDIRECT_URI;
  }

  function renderNowPlaying() {
    const st = M.state;
    const track = st && st.track_window && st.track_window.current_track;
    if (track) {
      ui.npTitle.textContent = track.name || 'Unknown song';
      ui.npArtist.textContent = (track.artists || []).map((a) => a.name).join(', ');
      const img = track.album && track.album.images && track.album.images[0];
      if (img && img.url) { ui.npArt.src = img.url; ui.npArt.hidden = false; } else { ui.npArt.hidden = true; }
    } else {
      ui.npTitle.textContent = 'Nothing playing';
      ui.npArtist.textContent = 'Pick a playlist below and tap Play';
      ui.npArt.hidden = true;
    }
    const playing = !!(st && !st.paused);
    ui.mPlay.textContent = playing ? '⏸' : '▶';
    ui.mPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    ui.mShuffle.classList.toggle('on', !!(st && st.shuffle));
    ui.musicStatus.textContent = playing ? (M.ducked ? 'Lowered while friend talks' : 'Playing') : (M.ready ? 'Paused' : '');
  }

  function renderCall() {
    const show = !!CLIENT_ID && RC.isActive();
    ui.musicCard.hidden = !show;
    if (!show) return;
    ui.musicConnect.hidden = loggedIn();
    ui.musicStart.hidden = !loggedIn() || !!M.player;
    ui.musicPlayer.hidden = !M.player;
    ui.musicStartBtn.disabled = false;
    if (M.starting) ui.musicStatus.textContent = 'Starting…';
    else if (!M.player) ui.musicStatus.textContent = '';
    renderNowPlaying();
    [ui.mPrev, ui.mPlay, ui.mNext, ui.mShuffle, ui.mGo].forEach((b) => { b.disabled = !M.ready; });
  }

  function renderAll() {
    renderJoin();
    renderCall();
  }

  // ---- Wiring ---------------------------------------------------------------
  function wire() {
    ui.spConnectBtn.addEventListener('click', startLogin);
    ui.spDisconnectBtn.addEventListener('click', () => {
      if (window.confirm('Disconnect Spotify on this phone?')) disconnect();
    });
    ui.musicConnectBtn.addEventListener('click', () => {
      if (window.confirm('Connecting Spotify opens Spotify’s login page and leaves the ride. Tap “Join ride” again when you’re back. Continue?')) startLogin();
    });
    ui.musicStartBtn.addEventListener('click', startPlayer);
    ui.mPlay.addEventListener('click', togglePlay);
    ui.mNext.addEventListener('click', () => { if (M.ready) M.player.nextTrack().catch(() => {}); });
    ui.mPrev.addEventListener('click', () => { if (M.ready) M.player.previousTrack().catch(() => {}); });
    ui.mShuffle.addEventListener('click', toggleShuffle);
    ui.mGo.addEventListener('click', playChosen);
    ui.mVol.value = String(Math.round(M.volume * 100));
    ui.mVol.addEventListener('input', () => {
      M.volume = Number(ui.mVol.value) / 100;
      store.set(K.volume, String(M.volume));
      applyVolume();
    });
    ui.mDuck.checked = M.duckOn;
    ui.mDuck.addEventListener('change', () => {
      M.duckOn = ui.mDuck.checked;
      store.set(K.duck, M.duckOn ? 'on' : 'off');
      if (!M.duckOn) M.lastTalkAt = 0;
    });
  }

  // ---- Hooks used by app.js -------------------------------------------------
  window.RideMusic = {
    onJoin() {
      setError('');
      renderAll();
      if (CLIENT_ID && loggedIn()) loadSdk().catch((err) => setError(err.message));
    },
    onLeave() {
      stopPlayer();
      renderAll();
    },
    // Lower the music for a while (e.g. while an alert is read aloud).
    duck(ms) {
      if (!M.player) return;
      M.duckUntil = Math.max(M.duckUntil, Date.now() + ms);
      setDucked(true);
    },
  };

  if (!ui.spotifyJoinCard || !ui.musicCard) return; // page without music UI
  loadToken();
  wire();
  renderAll();
  if (CLIENT_ID) handleLoginRedirect();
})();
