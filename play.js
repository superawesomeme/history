/* ==========================================================================
   THE BEST IS HISTORY — Player / Phone Controller (play.js)
   Mobile-first PeerJS client with persistent playerId, ?code= auto-fill,
   heartbeat/backoff auto-reconnect, exact-match rejection feedback,
   and safe textContent-only rendering.
   ========================================================================== */

'use strict';

// --------------------------------------------------------------------------
// 1. Constants & Storage Keys
// --------------------------------------------------------------------------
const CONFIG = {
  PEER_PREFIX: 'bestishistory-',
  PLAYER_ID_KEY: 'bih_player_id',
  SESSION_KEY: 'bih_player_session',
  MIN_NICKNAME_LENGTH: 2,
  MAX_NICKNAME_LENGTH: 12,
  MAX_BLUFF_LENGTH: 30,
  HEARTBEAT_INTERVAL_MS: 6000,
  HEARTBEAT_TIMEOUT_MS: 12000,
  RECONNECT_BASE_MS: 1500,
  RECONNECT_MAX_MS: 6000,
  CONNECT_TIMEOUT_MS: 12000,
  JOIN_ACK_RETRY_MS: 2500,
  ICE_SERVERS: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
      urls: [
        'turn:eu-0.turn.peerjs.com:3478',
        'turn:eu-0.turn.peerjs.com:3478?transport=tcp',
        'turn:us-0.turn.peerjs.com:3478',
        'turn:us-0.turn.peerjs.com:3478?transport=tcp',
      ],
      username: 'peerjs',
      credential: 'peerjsp',
    },
  ],
};

// --------------------------------------------------------------------------
// 2. Safe DOM & Utility Helpers
// --------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function getOrCreatePlayerId() {
  try {
    const existing = localStorage.getItem(CONFIG.PLAYER_ID_KEY);
    if (existing && existing.length >= 8) return existing;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem(CONFIG.PLAYER_ID_KEY, id);
    return id;
  } catch (err) {
    return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }
}

function sanitizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
}

function sanitizeNickname(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, CONFIG.MAX_NICKNAME_LENGTH);
}

function renderHeadlineWithBlank(el, headline) {
  el.replaceChildren();
  const safe = typeof headline === 'string' ? headline : '';
  const parts = safe.split(/_{3,}/);
  parts.forEach((part, idx) => {
    if (part) el.appendChild(document.createTextNode(part));
    if (idx < parts.length - 1) {
      const blank = document.createElement('span');
      blank.className = 'headline-blank';
      blank.textContent = '\u00A0\u00A0\u00A0';
      el.appendChild(blank);
    }
  });
}

function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

function saveSession(session) {
  try {
    localStorage.setItem(CONFIG.SESSION_KEY, JSON.stringify(session));
  } catch (err) {
    // Ignore storage errors
  }
}

function loadSession() {
  try {
    const raw = localStorage.getItem(CONFIG.SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      roomCode: sanitizeRoomCode(parsed.roomCode || ''),
      nickname: sanitizeNickname(parsed.nickname || ''),
      avatarId: typeof parsed.avatarId === 'string' && window.isValidAvatarId(parsed.avatarId) ? parsed.avatarId : '',
      joined: Boolean(parsed.joined),
    };
  } catch (err) {
    return null;
  }
}

function clearSessionJoined() {
  const prev = loadSession();
  if (prev) {
    saveSession({ ...prev, joined: false });
  }
}

// --------------------------------------------------------------------------
// 3. Client State
// --------------------------------------------------------------------------
const playerId = getOrCreatePlayerId();

let activeRoomCode = '';
let activeNickname = '';
let activeAvatarId = '';
let isJoined = false;
let shouldAutoReconnect = false;
let lastSyncState = null;

// Networking
let peer = null;
let conn = null;
let reconnectTimer = null;
let reconnectDelayMs = CONFIG.RECONNECT_BASE_MS;
let heartbeatTimer = null;
let lastPongAt = 0;
let connectTimeoutTimer = null;
let joinAckRetryTimer = null;
let connectRetryCount = 0;
let connectStage = 'relay'; // 'relay' | 'ice' | 'handshake'
let phoneToastTimer = null;

// Countdown sync
let localTimerInterval = null;
let localTimerEndsAt = null;
let localTimerPhase = null;

// Mid-round input & vote preservation keys (prevents STATE_SYNC wiping typed input)
let currentSubmitKey = '';
let currentVoteKey = '';
const resetArmTimers = new Map();

// --------------------------------------------------------------------------
// 4. Connection Status & UI Helpers
// --------------------------------------------------------------------------
function setConnectionUI(mode, label, showBanner = false, bannerMsg = '') {
  const pill = $('phone-conn-pill');
  const text = $('phone-conn-text');
  const banner = $('phone-reconnect-banner');
  const bText = $('phone-reconnect-text');

  pill.className = `phone-conn-pill phone-conn-pill--${mode}`;
  text.textContent = label;
  banner.hidden = !showBanner;
  if (bannerMsg) bText.textContent = bannerMsg;
}

function showJoinError(message) {
  const box = $('join-error');
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

function showPhoneView(viewId) {
  const ids = [
    'phone-join',
    'phone-lobby',
    'phone-submit',
    'phone-vote',
    'phone-results',
    'phone-gameover',
  ];
  ids.forEach((id) => {
    $(id).hidden = id !== viewId;
  });
}

function renderSingleAvatar(containerEl, avatarId, sizeClass = 'md') {
  if (!containerEl) return;
  containerEl.replaceChildren();
  containerEl.appendChild(window.createAvatarBadge(avatarId, sizeClass));
}

function renderAvatarPicker(containerEl, nameLabelEl, selectedId, onSelect) {
  if (!containerEl) return;
  containerEl.replaceChildren();
  const safeSelected = window.isValidAvatarId(selectedId) ? selectedId : window.BIH_AVATARS[0].id;
  if (nameLabelEl) {
    nameLabelEl.textContent = window.getAvatarById(safeSelected).name;
  }

  window.BIH_AVATARS.forEach((av) => {
    const isSelected = av.id === safeSelected;
    const btn = createEl('button', 'avatar-option-btn');
    btn.type = 'button';
    btn.dataset.avatarId = av.id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(isSelected));
    btn.setAttribute('aria-label', av.name);
    btn.title = av.name;
    btn.appendChild(window.createAvatarBadge(av.id, 'picker'));
    btn.addEventListener('click', () => {
      onSelect(av.id);
    });
    containerEl.appendChild(btn);
  });
}

function stopLocalTimer() {
  clearInterval(localTimerInterval);
  localTimerInterval = null;
}

function startLocalTimer(phase, remainingSec) {
  stopLocalTimer();
  localTimerPhase = phase;
  localTimerEndsAt = Date.now() + Math.max(0, Number(remainingSec) || 0) * 1000;

  const targetId = phase === 'SUBMIT' ? 'phone-submit-timer' : 'phone-vote-timer';
  const update = () => {
    const secs = Math.max(0, Math.ceil((localTimerEndsAt - Date.now()) / 1000));
    const el = $(targetId);
    if (!el) return;
    el.textContent = String(secs);
    el.className = `timer-num${secs <= 5 && secs > 0 ? ' timer-num--urgent' : ''}`;
    if (secs <= 0) stopLocalTimer();
  };

  update();
  localTimerInterval = setInterval(update, 250);
}

// --------------------------------------------------------------------------
// 5. PeerJS Connection & Auto-Reconnect Engine
// --------------------------------------------------------------------------
function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function startHeartbeat() {
  stopHeartbeat();
  lastPongAt = Date.now();
  heartbeatTimer = setInterval(() => {
    if (!conn || !conn.open) return;
    if (Date.now() - lastPongAt > CONFIG.HEARTBEAT_TIMEOUT_MS) {
      forceReconnect('Connection timed out — reconnecting…');
      return;
    }
    sendMessage({ type: 'PING', ts: Date.now() });
  }, CONFIG.HEARTBEAT_INTERVAL_MS);
}

function clearConnectTimers() {
  clearTimeout(connectTimeoutTimer);
  connectTimeoutTimer = null;
  clearTimeout(joinAckRetryTimer);
  joinAckRetryTimer = null;
}

function teardownConnection() {
  clearConnectTimers();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  stopHeartbeat();
  if (conn) {
    try {
      conn.close();
    } catch (err) {
      // Ignore close errors
    }
    conn = null;
  }
  if (peer) {
    try {
      peer.destroy();
    } catch (err) {
      // Ignore destroy errors
    }
    peer = null;
  }
}

function handleInitialConnectFailure(stage) {
  if (isJoined && shouldAutoReconnect) {
    scheduleReconnect('Lost link to the TV — retrying…');
    return;
  }

  if (connectRetryCount < 1 && shouldAutoReconnect) {
    connectRetryCount += 1;
    $('btn-join').disabled = true;
    $('btn-join').textContent = 'Retrying link…';
    connectToHost(true);
    return;
  }

  shouldAutoReconnect = false;
  teardownConnection();
  setConnectionUI('offline', 'Offline', false);
  $('btn-join').disabled = false;
  $('btn-join').textContent = 'Join Game →';

  if (stage === 'relay') {
    showJoinError('Could not reach the PeerJS relay server. Check your Wi-Fi or mobile signal and tap Join again.');
  } else if (stage === 'handshake') {
    showJoinError('Connected to the TV, but it did not confirm joining in time. Double-check the room code and tap Join again.');
  } else {
    showJoinError(
      'Could not establish a direct link to the TV (network/ICE blocked). If VPN by Google or another VPN is turned on, pause it on this Wi-Fi and tap Join again.'
    );
  }
}

function scheduleReconnect(reason) {
  if (!shouldAutoReconnect || !activeRoomCode || !activeNickname) return;
  clearTimeout(reconnectTimer);
  setConnectionUI('reconnecting', 'Retry…', true, reason || 'Reconnecting to the TV host…');
  const wait = reconnectDelayMs;
  reconnectDelayMs = Math.min(CONFIG.RECONNECT_MAX_MS, Math.round(reconnectDelayMs * 1.4));
  reconnectTimer = setTimeout(() => {
    connectToHost();
  }, wait);
}

function forceReconnect(reason) {
  teardownConnection();
  if (shouldAutoReconnect) {
    reconnectDelayMs = CONFIG.RECONNECT_BASE_MS;
    setConnectionUI('reconnecting', 'Retry…', true, reason || 'Reconnecting to the TV host…');
    connectToHost();
  }
}

function connectToHost(isRetry = false) {
  if (typeof window.Peer !== 'function') {
    setConnectionUI('offline', 'Offline', true, 'PeerJS failed to load. Check your internet connection.');
    showJoinError('Multiplayer library failed to load. Refresh the page and try again.');
    $('btn-join').disabled = false;
    $('btn-join').textContent = 'Join Game →';
    return;
  }

  teardownConnection();
  if (!isRetry) connectRetryCount = 0;
  connectStage = 'relay';
  showJoinError('');
  setConnectionUI('reconnecting', 'Linking…', isJoined, isJoined ? 'Reconnecting to the TV host…' : '');
  if (!isJoined) {
    $('btn-join').disabled = true;
    $('btn-join').textContent = isRetry ? 'Retrying link…' : 'Reaching relay…';
  }

  connectTimeoutTimer = setTimeout(() => {
    console.warn(`Player connect timed out at stage: ${connectStage}`);
    handleInitialConnectFailure(connectStage);
  }, CONFIG.CONNECT_TIMEOUT_MS);

  try {
    peer = new window.Peer(undefined, {
      pingInterval: 5000,
      config: {
        iceServers: CONFIG.ICE_SERVERS,
        sdpSemantics: 'unified-plan',
        iceCandidatePoolSize: 4,
      },
    });
  } catch (err) {
    clearConnectTimers();
    setConnectionUI('offline', 'Error');
    showJoinError(`Could not start connection: ${err.message}`);
    $('btn-join').disabled = false;
    $('btn-join').textContent = 'Join Game →';
    return;
  }

  peer.on('open', () => {
    if (!peer || peer.destroyed) return;
    connectStage = 'ice';
    if (!isJoined) $('btn-join').textContent = 'Linking to TV…';

    const hostPeerId = `${CONFIG.PEER_PREFIX}${activeRoomCode}`;
    const c = peer.connect(hostPeerId, { reliable: true });
    conn = c;

    const watchPeerState = () => {
      if (conn !== c || !c.peerConnection) return;
      const iceState = c.peerConnection.iceConnectionState;
      const pcState = c.peerConnection.connectionState;
      if (iceState === 'failed' || pcState === 'failed') {
        console.warn('WebRTC ICE/PC state failed:', { iceState, pcState });
        handleInitialConnectFailure('ice');
      }
    };

    if (c.peerConnection && typeof c.peerConnection.addEventListener === 'function') {
      c.peerConnection.addEventListener('iceconnectionstatechange', watchPeerState);
      c.peerConnection.addEventListener('connectionstatechange', watchPeerState);
    }

    c.on('open', () => {
      if (conn !== c) return;
      connectStage = 'handshake';
      if (!isJoined) $('btn-join').textContent = 'Joining room…';
      reconnectDelayMs = CONFIG.RECONNECT_BASE_MS;
      setConnectionUI('live', 'Live', false);
      startHeartbeat();
      sendMessage({
        type: 'JOIN',
        playerId,
        nickname: activeNickname,
        avatarId: activeAvatarId,
      });

      clearTimeout(joinAckRetryTimer);
      joinAckRetryTimer = setTimeout(() => {
        if (conn === c && c.open && !isJoined) {
          sendMessage({
            type: 'JOIN',
            playerId,
            nickname: activeNickname,
            avatarId: activeAvatarId,
          });
        }
      }, CONFIG.JOIN_ACK_RETRY_MS);
    });

    c.on('data', (msg) => {
      if (conn !== c || !msg || typeof msg !== 'object') return;
      handleHostMessage(msg);
    });

    c.on('close', () => {
      if (conn !== c) return;
      stopHeartbeat();
      if (shouldAutoReconnect) {
        if (isJoined) {
          scheduleReconnect('Lost connection to the TV — retrying…');
        } else {
          handleInitialConnectFailure(connectStage);
        }
      } else {
        setConnectionUI('offline', 'Idle', false);
      }
    });

    c.on('error', (err) => {
      if (conn !== c) return;
      console.warn('Player connection error:', err);
      if (shouldAutoReconnect) {
        if (isJoined) {
          scheduleReconnect('Connection hiccup — retrying…');
        } else {
          handleInitialConnectFailure(connectStage);
        }
      }
    });
  });

  peer.on('disconnected', () => {
    if (shouldAutoReconnect && peer && !peer.destroyed) {
      setConnectionUI('reconnecting', 'Retry…', true, 'Signal dropped — reconnecting…');
      try {
        peer.reconnect();
      } catch (err) {
        scheduleReconnect('Signal dropped — reconnecting…');
      }
    }
  });

  peer.on('error', (err) => {
    console.warn('Player PeerJS error:', err);
    if (err && err.type === 'peer-unavailable') {
      clearConnectTimers();
      if (isJoined && shouldAutoReconnect) {
        scheduleReconnect(`Looking for room ${activeRoomCode}…`);
      } else {
        shouldAutoReconnect = false;
        setConnectionUI('offline', 'Offline', false);
        showJoinError(`Room "${activeRoomCode}" wasn't found. Double-check the code on the TV screen.`);
        $('btn-join').disabled = false;
        $('btn-join').textContent = 'Join Game →';
      }
      return;
    }

    if (isJoined && shouldAutoReconnect) {
      scheduleReconnect('Waiting for TV host…');
    } else {
      handleInitialConnectFailure(connectStage);
    }
  });
}

function sendMessage(payload) {
  if (conn && conn.open) {
    try {
      conn.send(payload);
      return true;
    } catch (err) {
      console.warn('Send failed:', err);
    }
  }
  return false;
}

// --------------------------------------------------------------------------
// 6. Host Message Handlers & Phase Rendering
// --------------------------------------------------------------------------
function handleHostMessage(msg) {
  switch (msg.type) {
    case 'PONG':
      lastPongAt = Date.now();
      break;

    case 'JOIN_ACK':
      clearConnectTimers();
      connectRetryCount = 0;
      isJoined = true;
      shouldAutoReconnect = true;
      activeRoomCode = msg.roomCode || activeRoomCode;
      activeNickname = msg.nickname || activeNickname;
      if (typeof msg.avatarId === 'string' && window.isValidAvatarId(msg.avatarId)) {
        activeAvatarId = msg.avatarId;
      }
      saveSession({
        roomCode: activeRoomCode,
        nickname: activeNickname,
        avatarId: activeAvatarId,
        joined: true,
      });
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
      $('phone-host-badge').hidden = !msg.isRemoteHost;
      $('phone-score-badge').hidden = false;
      setConnectionUI('live', 'Live', false);
      break;

    case 'JOIN_ERROR':
      clearConnectTimers();
      connectRetryCount = 0;
      shouldAutoReconnect = false;
      isJoined = false;
      clearSessionJoined();
      teardownConnection();
      setConnectionUI('offline', 'Idle', false);
      showPhoneView('phone-join');
      showJoinError(msg.message || 'Could not join this room.');
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
      break;

    case 'STATE_SYNC':
      lastPongAt = Date.now();
      lastSyncState = msg;
      applyStateSync(msg);
      break;

    case 'SUBMIT_ACCEPTED':
      renderSubmitLocked(msg.text || '');
      break;

    case 'SUBMIT_REJECTED': {
      const isTooClose = msg.reason === 'TOO_CLOSE' || msg.reason === 'EXACT_MATCH';
      const alertBox = $('bluff-alert');
      alertBox.textContent = msg.message || 'Please try another bluff.';
      alertBox.className = isTooClose ? 'phone-alert phone-alert--warn anim-pop' : 'phone-alert phone-alert--error anim-pop';
      alertBox.hidden = false;
      $('form-bluff').hidden = false;
      $('phone-submit-done').hidden = true;
      const input = $('input-bluff');
      input.disabled = false;
      if (typeof msg.remainingSec === 'number') {
        startLocalTimer('SUBMIT', msg.remainingSec);
      }
      if (isTooClose) {
        input.value = '';
        updateCharCount();
        if (navigator.vibrate) {
          try { navigator.vibrate([80, 40, 80]); } catch (err) { /* ignore */ }
        }
      }
      $('btn-submit-bluff').disabled = false;
      $('btn-submit-bluff').textContent = 'Submit Bluff';
      input.focus();
      break;
    }

    case 'VOTE_ACCEPTED':
      renderVoteLocked(msg.optionId);
      break;

    case 'VOTE_REJECTED': {
      const voteAlert = $('phone-vote-alert');
      voteAlert.textContent = msg.message || 'Vote rejected. Pick another card.';
      voteAlert.hidden = false;
      break;
    }

    case 'NICKNAME_ACK':
      activeNickname = msg.nickname || activeNickname;
      $('lobby-player-name').textContent = activeNickname;
      $('input-nickname').value = activeNickname;
      saveSession({
        roomCode: activeRoomCode,
        nickname: activeNickname,
        avatarId: activeAvatarId,
        joined: true,
      });
      closeLobbyNameEditor();
      showPhoneToast('Nickname updated!');
      break;

    case 'NICKNAME_ERROR':
      showLobbyNameError(msg.message || 'Could not update nickname.');
      $('btn-save-lobby-name').disabled = false;
      $('btn-save-lobby-name').textContent = 'Save';
      $('input-lobby-nickname').focus();
      break;

    case 'PLAYER_REMOVED':
      clearConnectTimers();
      connectRetryCount = 0;
      shouldAutoReconnect = false;
      isJoined = false;
      lastSyncState = null;
      currentSubmitKey = '';
      currentVoteKey = '';
      closeLobbyNameEditor();
      disarmAllResetButtons();
      clearSessionJoined();
      stopLocalTimer();
      teardownConnection();
      $('phone-host-badge').hidden = true;
      $('phone-score-badge').hidden = true;
      setConnectionUI('offline', 'Idle', false);
      $('input-nickname').value = activeNickname || '';
      renderJoinAvatarPicker();
      showPhoneView('phone-join');
      showJoinError('You were removed from the lobby. Enter the room code if you want to rejoin.');
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
      break;

    case 'ROOM_CLOSED':
      clearConnectTimers();
      connectRetryCount = 0;
      shouldAutoReconnect = false;
      isJoined = false;
      lastSyncState = null;
      currentSubmitKey = '';
      currentVoteKey = '';
      closeLobbyNameEditor();
      disarmAllResetButtons();
      clearSessionJoined();
      stopLocalTimer();
      teardownConnection();
      $('phone-host-badge').hidden = true;
      $('phone-score-badge').hidden = true;
      setConnectionUI('offline', 'Idle', false);
      $('input-nickname').value = activeNickname || '';
      renderJoinAvatarPicker();
      showPhoneView('phone-join');
      showJoinError('The host closed that room. Enter a new code to join again.');
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
      break;

    default:
      break;
  }
}

function sendHostAction(action, extra = {}) {
  return sendMessage({ type: 'HOST_ACTION', action, ...extra });
}

function disarmResetButton(btn, defaultLabel) {
  const timer = resetArmTimers.get(btn.id);
  if (timer) {
    clearTimeout(timer);
    resetArmTimers.delete(btn.id);
  }
  btn.classList.remove('btn-confirm-armed');
  btn.dataset.armed = 'false';
  btn.textContent = defaultLabel;
}

function disarmAllResetButtons() {
  const lobbyBtn = $('btn-remote-reset-lobby');
  const overBtn = $('btn-remote-reset-gameover');
  if (lobbyBtn) disarmResetButton(lobbyBtn, 'Reset Room');
  if (overBtn) disarmResetButton(overBtn, 'New Room');
}

function handleResetTap(btn, defaultLabel) {
  if (btn.dataset.armed === 'true') {
    disarmResetButton(btn, defaultLabel);
    sendHostAction('RESET_ROOM');
    return;
  }
  btn.dataset.armed = 'true';
  btn.classList.add('btn-confirm-armed');
  btn.textContent = 'Tap again to reset';
  const timer = setTimeout(() => {
    disarmResetButton(btn, defaultLabel);
  }, 4000);
  resetArmTimers.set(btn.id, timer);
}

function renderRemoteHostUI(sync) {
  const isHost = Boolean(sync.isRemoteHost);
  $('phone-host-badge').hidden = !isHost;

  const muteLabel = sync.muted ? 'TV Sound: Off' : 'TV Sound: On';
  ['btn-remote-mute-lobby', 'btn-remote-mute-submit', 'btn-remote-mute-vote'].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.textContent = muteLabel;
    btn.setAttribute('aria-pressed', String(Boolean(sync.muted)));
  });

  if (sync.phase === 'LOBBY') {
    const statusCopy = $('lobby-status-copy');
    const panel = $('phone-host-lobby-panel');
    panel.hidden = !isHost;

    if (isHost) {
      statusCopy.textContent = "you're the Remote Host — pick packs, rounds, and start the game right here.";
      const hc = sync.hostControls || {};
      const playerCount = Number(sync.playerCount) || 1;
      const connectedCount = Number(sync.connectedCount) || playerCount;
      $('phone-host-player-summary').textContent =
        connectedCount < playerCount ? `${playerCount} joined (${connectedCount} live)` : `${playerCount} joined`;

      const startBtn = $('btn-remote-start');
      startBtn.disabled = !hc.canStart;

      const packs = Array.isArray(hc.packs) ? hc.packs : [];
      const selectedPacks = packs.filter((p) => p.selected);
      const selectedFacts = selectedPacks.reduce((acc, p) => acc + (Number(p.count) || 0), 0);
      const minPlayers = Number(hc.minPlayers) || 2;

      if (!hc.packsLoaded) {
        $('phone-host-start-hint').textContent = 'Waiting for trivia packs to load on TV…';
      } else if (selectedPacks.length === 0) {
        $('phone-host-start-hint').textContent = 'Select at least 1 story pack to start.';
      } else if (playerCount < minPlayers) {
        $('phone-host-start-hint').textContent = `Need at least ${minPlayers} players (${playerCount}/${minPlayers} joined).`;
      } else {
        $('phone-host-start-hint').textContent = `Ready! ${playerCount} players · ${hc.totalRounds || sync.totalRounds} rounds.`;
      }

      const roundBtns = $('phone-host-rounds').querySelectorAll('.phone-round-pill');
      roundBtns.forEach((btn) => {
        btn.setAttribute('aria-pressed', String(Number(btn.dataset.rounds) === Number(hc.totalRounds || sync.totalRounds)));
      });

      $('phone-host-packs-summary').textContent = hc.packsLoaded
        ? `Story Packs (${selectedPacks.length}/${packs.length} · ${selectedFacts} facts)`
        : 'Story Packs (loading…)';

      const chipsEl = $('phone-host-pack-chips');
      chipsEl.replaceChildren();
      packs.forEach((pack) => {
        const chip = createEl('button', 'phone-pack-chip');
        chip.type = 'button';
        chip.dataset.packId = pack.packId;
        chip.setAttribute('aria-pressed', String(Boolean(pack.selected)));
        chip.appendChild(createEl('span', 'phone-pack-chip-title', pack.title));
        chip.appendChild(createEl('span', 'phone-pack-chip-count', pack.selected ? String(pack.count) : 'OFF'));
        chip.addEventListener('click', () => {
          sendHostAction('TOGGLE_PACK', { packId: pack.packId });
        });
        chipsEl.appendChild(chip);
      });

      const hostPlayersList = $('phone-host-players-list');
      if (hostPlayersList) {
        hostPlayersList.replaceChildren();
        const players = Array.isArray(hc.players) ? hc.players : [];
        players.forEach((p) => {
          const row = createEl('div', 'phone-host-player-row');
          const left = createEl('span', 'phone-host-player-info');
          left.appendChild(window.createAvatarBadge(p.avatarId, 'xs'));
          left.appendChild(createEl('span', 'phone-host-player-name', p.nickname));
          if (p.isHost) {
            left.appendChild(createEl('span', 'phone-host-player-tag', 'HOST'));
          } else if (!p.connected) {
            left.appendChild(createEl('span', 'phone-host-player-tag phone-host-player-tag--away', 'AWAY'));
          }
          row.appendChild(left);

          if (p.playerId && p.playerId !== playerId) {
            const kickBtn = createEl('button', 'phone-player-remove-btn', '×');
            kickBtn.type = 'button';
            kickBtn.setAttribute('aria-label', `Remove ${p.nickname}`);
            kickBtn.title = `Remove ${p.nickname}`;
            kickBtn.addEventListener('click', () => {
              sendHostAction('REMOVE_PLAYER', { targetPlayerId: p.playerId });
            });
            row.appendChild(kickBtn);
          }

          hostPlayersList.appendChild(row);
        });
      }
    } else {
      const hostName = sync.hostNickname ? sync.hostNickname : 'The host';
      statusCopy.textContent = `eyes on the TV while everyone joins. Waiting for ${hostName} to press Start.`;
    }
  } else if (sync.phase === 'SUBMIT') {
    const bar = $('phone-host-submit-bar');
    bar.hidden = !isHost;
    if (isHost && sync.submitProgress) {
      $('phone-host-submit-progress').textContent = `${sync.submitProgress.submitted} / ${sync.submitProgress.total} submitted`;
    }
  } else if (sync.phase === 'VOTE') {
    const bar = $('phone-host-vote-bar');
    bar.hidden = !isHost;
    if (isHost && sync.voteProgress) {
      $('phone-host-vote-progress').textContent = `${sync.voteProgress.voted} / ${sync.voteProgress.total} voted`;
    }
  } else if (sync.phase === 'RESULTS') {
    $('phone-host-skip-wrap').hidden = !(isHost && !sync.revealCompleted);
    $('phone-host-next-wrap').hidden = !(isHost && sync.revealCompleted);
    if (isHost && sync.revealCompleted) {
      $('btn-remote-next-round').textContent =
        sync.currentRound >= sync.totalRounds ? 'Final Standings →' : 'Next Round →';
    }
    const waitMsg = $('phone-results-wait-msg');
    waitMsg.hidden = isHost;
    if (!isHost) {
      waitMsg.textContent = `Waiting for ${sync.hostNickname || 'the host'} to start the next round…`;
    }
  } else if (sync.phase === 'GAMEOVER') {
    $('phone-host-gameover-wrap').hidden = !isHost;
    const waitMsg = $('phone-gameover-wait-msg');
    waitMsg.hidden = isHost;
    if (!isHost) {
      waitMsg.textContent = `Waiting for ${sync.hostNickname || 'the host'} to hit Play Again or open a new room…`;
    }
  }
}

function handleLobbyAvatarSelect(avatarId) {
  if (!window.isValidAvatarId(avatarId)) return;
  activeAvatarId = avatarId;
  saveSession({
    roomCode: activeRoomCode,
    nickname: activeNickname,
    avatarId: activeAvatarId,
    joined: true,
  });
  renderSingleAvatar($('lobby-player-avatar'), activeAvatarId, 'md');
  renderAvatarPicker(
    $('lobby-avatar-picker'),
    $('lobby-avatar-name'),
    activeAvatarId,
    handleLobbyAvatarSelect
  );
  sendMessage({ type: 'UPDATE_AVATAR', playerId, avatarId: activeAvatarId });
}

function showLobbyNameError(message) {
  const errEl = $('lobby-name-error');
  if (!errEl) return;
  if (!message) {
    errEl.hidden = true;
    errEl.textContent = '';
    return;
  }
  errEl.textContent = message;
  errEl.hidden = false;
}

function openLobbyNameEditor() {
  const form = $('form-lobby-nickname');
  const input = $('input-lobby-nickname');
  const btn = $('btn-lobby-edit-name');
  const saveBtn = $('btn-save-lobby-name');
  if (!form || !input || !btn || !saveBtn) return;

  input.value = activeNickname;
  showLobbyNameError('');
  saveBtn.disabled = false;
  saveBtn.textContent = 'Save';
  form.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  input.focus();
  input.select();
}

function closeLobbyNameEditor() {
  const form = $('form-lobby-nickname');
  const btn = $('btn-lobby-edit-name');
  const saveBtn = $('btn-save-lobby-name');
  if (form) form.hidden = true;
  showLobbyNameError('');
  if (saveBtn) {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  }
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function applyStateSync(sync) {
  if (sync.player) {
    $('phone-score-badge').hidden = false;
    $('phone-score-badge').textContent = `${sync.player.score.toLocaleString('en-GB')} pts`;
    let sessionDirty = false;
    if (sync.player.nickname && sync.player.nickname !== activeNickname) {
      activeNickname = sync.player.nickname;
      $('input-nickname').value = activeNickname;
      sessionDirty = true;
    }
    if (typeof sync.player.avatarId === 'string' && window.isValidAvatarId(sync.player.avatarId) && sync.player.avatarId !== activeAvatarId) {
      activeAvatarId = sync.player.avatarId;
      sessionDirty = true;
    }
    if (sessionDirty) {
      saveSession({
        roomCode: activeRoomCode,
        nickname: activeNickname,
        avatarId: activeAvatarId,
        joined: true,
      });
    }
  }

  switch (sync.phase) {
    case 'LOBBY':
      currentSubmitKey = '';
      currentVoteKey = '';
      stopLocalTimer();
      $('lobby-player-name').textContent = activeNickname;
      $('lobby-room-code').textContent = sync.roomCode || activeRoomCode;
      renderSingleAvatar($('lobby-player-avatar'), activeAvatarId, 'md');
      renderAvatarPicker(
        $('lobby-avatar-picker'),
        $('lobby-avatar-name'),
        activeAvatarId,
        handleLobbyAvatarSelect
      );
      renderRemoteHostUI(sync);
      showPhoneView('phone-lobby');
      break;

    case 'SUBMIT': {
      closeLobbyNameEditor();
      currentVoteKey = '';
      const submitKey = `${sync.currentRound}:${sync.headline || ''}`;
      const isNewSubmitRound = submitKey !== currentSubmitKey;
      currentSubmitKey = submitKey;

      $('phone-submit-round').textContent = `Round ${sync.currentRound} of ${sync.totalRounds}`;
      $('phone-submit-pack').textContent = sync.packTitle || 'History';
      if (isNewSubmitRound) {
        renderHeadlineWithBlank($('phone-submit-headline'), sync.headline || '');
      }
      startLocalTimer('SUBMIT', sync.remainingSec);

      if (sync.hasSubmitted) {
        renderSubmitLocked(sync.submittedText || '');
      } else if (isNewSubmitRound || $('phone-submit').hidden) {
        $('form-bluff').hidden = false;
        $('phone-submit-done').hidden = true;
        $('bluff-alert').hidden = true;
        $('input-bluff').disabled = false;
        $('input-bluff').value = '';
        updateCharCount();
        $('btn-submit-bluff').disabled = false;
        $('btn-submit-bluff').textContent = 'Submit Bluff';
      }
      renderRemoteHostUI(sync);
      showPhoneView('phone-submit');
      break;
    }

    case 'VOTE': {
      closeLobbyNameEditor();
      currentSubmitKey = '';
      const options = Array.isArray(sync.options) ? sync.options : [];
      const voteKey = `${sync.currentRound}:${sync.votedOptionId || ''}:${options.map((o) => o.id).join(',')}`;
      const needsVoteRender = voteKey !== currentVoteKey || $('phone-vote').hidden;
      currentVoteKey = voteKey;

      $('phone-vote-round').textContent = `Round ${sync.currentRound} of ${sync.totalRounds}`;
      if (needsVoteRender) {
        renderHeadlineWithBlank($('phone-vote-headline'), sync.headline || '');
        $('phone-vote-alert').hidden = true;
        renderVoteOptions(options, sync.votedOptionId || null);
      }
      startLocalTimer('VOTE', sync.remainingSec);
      renderRemoteHostUI(sync);
      showPhoneView('phone-vote');
      break;
    }

    case 'RESULTS':
      closeLobbyNameEditor();
      currentSubmitKey = '';
      currentVoteKey = '';
      stopLocalTimer();
      if (sync.revealCompleted && sync.roundResult) {
        $('phone-results-waiting').hidden = true;
        $('phone-results-summary').hidden = false;
        const total = Number(sync.roundResult.total) || 0;
        $('phone-round-points').textContent = `+${total.toLocaleString('en-GB')} pts`;

        const bits = [];
        if (sync.noBluffs) {
          bits.push('No bluffs were submitted this round.');
        } else {
          if (sync.roundResult.foundTruth) bits.push('You spotted the real answer!');
          else bits.push('You missed the truth this time.');
          if (sync.roundResult.fooled > 0) {
            bits.push(`Your bluff fooled ${sync.roundResult.fooled} player${sync.roundResult.fooled === 1 ? '' : 's'}!`);
          }
        }
        $('phone-round-breakdown').textContent = bits.join(' ');
        $('phone-real-answer').textContent = sync.realAnswer || '';
        $('phone-story-text').textContent = sync.explanation || '';
      } else {
        $('phone-results-waiting').hidden = false;
        $('phone-results-summary').hidden = true;
      }
      renderRemoteHostUI(sync);
      showPhoneView('phone-results');
      break;

    case 'GAMEOVER':
      closeLobbyNameEditor();
      currentSubmitKey = '';
      currentVoteKey = '';
      stopLocalTimer();
      renderSingleAvatar($('phone-final-avatar'), activeAvatarId, 'lg');
      if (sync.joinedInGameOver) {
        $('phone-final-rank').textContent = 'Next Game';
        $('phone-final-score').textContent = "You're In!";
        $('phone-final-message').textContent =
          "Waiting for the host to tap Play Again — you'll jump straight into the lobby!";
      } else {
        $('phone-final-rank').textContent = `${ordinal(sync.rank || 1)} Place`;
        $('phone-final-score').textContent = sync.player
          ? `${sync.player.score.toLocaleString('en-GB')} pts`
          : '0 pts';
        if (sync.isWinner) {
          $('phone-final-message').textContent =
            Array.isArray(sync.winners) && sync.winners.length > 1
              ? 'Dead heat! You share the front-page crown!'
              : 'Front-page champion! You won the game!';
        } else {
          const winnerNames = Array.isArray(sync.winners) ? sync.winners.join(' & ') : 'the leader';
          $('phone-final-message').textContent = `Out of ${sync.totalPlayers || 1} reporters. Winner: ${winnerNames}.`;
        }
      }
      renderRemoteHostUI(sync);
      showPhoneView('phone-gameover');
      break;

    default:
      break;
  }
}

function renderSubmitLocked(text) {
  $('form-bluff').hidden = true;
  $('bluff-alert').hidden = true;
  $('phone-submit-done').hidden = false;
  $('phone-submitted-preview').textContent = text;
}

function renderVoteOptions(options, votedOptionId) {
  const list = $('phone-vote-list');
  const doneCard = $('phone-vote-done');
  list.replaceChildren();

  if (votedOptionId) {
    list.hidden = true;
    doneCard.hidden = false;
    const chosen = options.find((o) => o.id === votedOptionId);
    $('phone-vote-done-text').textContent = chosen
      ? `You voted for #${chosen.labelNum}. Eyes on the TV!`
      : 'Eyes on the TV while the rest of the room votes.';
    return;
  }

  list.hidden = false;
  doneCard.hidden = true;

  const eligible = options.some((o) => !o.isOwnBluff);
  if (!eligible) {
    doneCard.hidden = false;
    $('phone-vote-done-text').textContent = 'Only your own bluff is on the board — sit tight for the reveal!';
    return;
  }

  options.forEach((opt) => {
    const btn = createEl('button', `phone-vote-btn${opt.isOwnBluff ? ' phone-vote-btn--own' : ''}`);
    btn.type = 'button';
    btn.dataset.optionId = opt.id;
    btn.disabled = Boolean(opt.isOwnBluff);

    btn.appendChild(createEl('span', 'phone-vote-num', String(opt.labelNum)));

    const body = createEl('span', 'phone-vote-body');
    body.appendChild(createEl('span', 'phone-vote-text', opt.text));
    if (opt.isOwnBluff) {
      body.appendChild(createEl('span', 'phone-vote-tag', "Your Bluff — can't vote"));
    }
    btn.appendChild(body);

    if (!opt.isOwnBluff) {
      btn.addEventListener('click', () => {
        submitVote(opt.id);
      });
    }

    list.appendChild(btn);
  });
}

function submitVote(optionId) {
  $('phone-vote-alert').hidden = true;
  const ok = sendMessage({ type: 'SUBMIT_VOTE', playerId, optionId });
  if (!ok) {
    const alert = $('phone-vote-alert');
    alert.textContent = 'Not connected to the TV right now — reconnecting, please try again in a second.';
    alert.hidden = false;
    return;
  }
  const btns = $('phone-vote-list').querySelectorAll('.phone-vote-btn');
  btns.forEach((btn) => {
    btn.disabled = true;
    if (btn.dataset.optionId === optionId) {
      btn.classList.add('phone-vote-btn--selected');
    }
  });
}

function renderVoteLocked(optionId) {
  if (!lastSyncState || !Array.isArray(lastSyncState.options)) {
    $('phone-vote-list').hidden = true;
    $('phone-vote-done').hidden = false;
    return;
  }
  lastSyncState.votedOptionId = optionId;
  currentVoteKey = `${lastSyncState.currentRound}:${optionId}:${lastSyncState.options.map((o) => o.id).join(',')}`;
  renderVoteOptions(lastSyncState.options, optionId);
}

function updateCharCount() {
  const input = $('input-bluff');
  $('bluff-char-count').textContent = `${input.value.length} / ${CONFIG.MAX_BLUFF_LENGTH}`;
}

// --------------------------------------------------------------------------
// 7. Events & Initialisation
// --------------------------------------------------------------------------
function showPhoneToast(message) {
  const toast = $('phone-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(phoneToastTimer);
  phoneToastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 3200);
}

function isFullscreenActive() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function updatePhoneFullscreenButton() {
  const btn = $('btn-phone-fullscreen');
  if (!btn) return;
  const active = isFullscreenActive();
  btn.setAttribute('aria-pressed', String(active));
  btn.setAttribute('aria-label', active ? 'Exit fullscreen' : 'Enter fullscreen');
  const enterIcon = btn.querySelector('.icon-fs-enter');
  const exitIcon = btn.querySelector('.icon-fs-exit');
  if (enterIcon) enterIcon.hidden = active;
  if (exitIcon) exitIcon.hidden = !active;
}

function togglePhoneFullscreen() {
  const docEl = document.documentElement;
  if (isFullscreenActive()) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) {
      Promise.resolve(exit.call(document)).catch(() => {
        showPhoneToast('Could not exit fullscreen.');
      });
    }
    return;
  }

  const req = docEl.requestFullscreen || docEl.webkitRequestFullscreen;
  if (!req) {
    window.scrollTo(0, 1);
    showPhoneToast('Tip: On iPhone Safari, tap Share → Add to Home Screen for full screen.');
    return;
  }
  Promise.resolve(req.call(docEl)).catch(() => {
    window.scrollTo(0, 1);
    showPhoneToast('Fullscreen was blocked — try Share → Add to Home Screen.');
  });
}

function bindEvents() {
  const fsBtn = $('btn-phone-fullscreen');
  if (fsBtn) {
    fsBtn.addEventListener('click', togglePhoneFullscreen);
  }
  document.addEventListener('fullscreenchange', updatePhoneFullscreenButton);
  document.addEventListener('webkitfullscreenchange', updatePhoneFullscreenButton);
  updatePhoneFullscreenButton();

  const roomCodeInput = $('input-room-code');
  const normalizeRoomCodeField = () => {
    const cleaned = sanitizeRoomCode(roomCodeInput.value);
    if (cleaned !== roomCodeInput.value) {
      roomCodeInput.value = cleaned;
    }
  };
  roomCodeInput.addEventListener('input', (evt) => {
    // Avoid fighting Gboard / Android IME composition buffers mid-keystroke
    if (evt.isComposing) return;
    normalizeRoomCodeField();
  });
  roomCodeInput.addEventListener('compositionend', normalizeRoomCodeField);
  roomCodeInput.addEventListener('blur', normalizeRoomCodeField);

  $('form-join').addEventListener('submit', (evt) => {
    evt.preventDefault();
    normalizeRoomCodeField();
    const code = sanitizeRoomCode(roomCodeInput.value);
    const nick = sanitizeNickname($('input-nickname').value);

    if (code.length !== 4) {
      showJoinError('Enter the 4-letter room code shown on the TV.');
      roomCodeInput.focus();
      return;
    }
    if (nick.length < CONFIG.MIN_NICKNAME_LENGTH || nick.length > CONFIG.MAX_NICKNAME_LENGTH) {
      showJoinError(`Nickname must be ${CONFIG.MIN_NICKNAME_LENGTH}–${CONFIG.MAX_NICKNAME_LENGTH} characters.`);
      $('input-nickname').focus();
      return;
    }

    activeRoomCode = code;
    activeNickname = nick;
    shouldAutoReconnect = true;
    isJoined = false;
    connectRetryCount = 0;
    $('btn-join').disabled = true;
    $('btn-join').textContent = 'Reaching relay…';
    connectToHost(false);
  });

  $('input-bluff').addEventListener('input', updateCharCount);

  $('form-bluff').addEventListener('submit', (evt) => {
    evt.preventDefault();
    const text = $('input-bluff').value.trim();
    const alertBox = $('bluff-alert');
    if (!text) {
      alertBox.className = 'phone-alert phone-alert--error';
      alertBox.textContent = 'Type a convincing bluff before submitting!';
      alertBox.hidden = false;
      $('input-bluff').focus();
      return;
    }

    alertBox.hidden = true;
    $('btn-submit-bluff').disabled = true;
    $('btn-submit-bluff').textContent = 'Sending…';
    const sent = sendMessage({
      type: 'SUBMIT_BLUFF',
      playerId,
      text,
    });
    if (!sent) {
      alertBox.className = 'phone-alert phone-alert--error';
      alertBox.textContent = 'Lost connection to the TV — reconnecting. Try submitting again in a moment.';
      alertBox.hidden = false;
      $('btn-submit-bluff').disabled = false;
      $('btn-submit-bluff').textContent = 'Submit Bluff';
    }
  });

  // Remote Host Lobby & Phase Controls
  $('btn-remote-start').addEventListener('click', () => {
    sendHostAction('START_GAME');
  });
  $('btn-remote-packs-all').addEventListener('click', () => {
    sendHostAction('SELECT_ALL_PACKS');
  });
  $('btn-remote-packs-none').addEventListener('click', () => {
    sendHostAction('CLEAR_PACKS');
  });
  $('phone-host-rounds').addEventListener('click', (evt) => {
    const pill = evt.target.closest('.phone-round-pill');
    if (!pill) return;
    sendHostAction('SET_ROUNDS', { rounds: Number(pill.dataset.rounds) });
  });
  ['btn-remote-mute-lobby', 'btn-remote-mute-submit', 'btn-remote-mute-vote'].forEach((id) => {
    $(id).addEventListener('click', () => {
      sendHostAction('TOGGLE_MUTE');
    });
  });
  $('btn-remote-end-submit').addEventListener('click', () => {
    sendHostAction('END_SUBMIT');
  });
  $('btn-remote-end-vote').addEventListener('click', () => {
    sendHostAction('END_VOTE');
  });
  $('btn-remote-skip-reveal').addEventListener('click', () => {
    sendHostAction('SKIP_REVEAL');
  });
  $('btn-remote-next-round').addEventListener('click', () => {
    sendHostAction('NEXT_ROUND');
  });
  $('btn-remote-play-again').addEventListener('click', () => {
    sendHostAction('PLAY_AGAIN');
  });
  $('btn-remote-reset-lobby').addEventListener('click', () => {
    handleResetTap($('btn-remote-reset-lobby'), 'Reset Room');
  });
  $('btn-remote-reset-gameover').addEventListener('click', () => {
    handleResetTap($('btn-remote-reset-gameover'), 'New Room');
  });

  const editNameBtn = $('btn-lobby-edit-name');
  if (editNameBtn) {
    editNameBtn.addEventListener('click', () => {
      if ($('form-lobby-nickname').hidden) {
        openLobbyNameEditor();
      } else {
        closeLobbyNameEditor();
      }
    });
  }

  const cancelNameBtn = $('btn-cancel-lobby-name');
  if (cancelNameBtn) {
    cancelNameBtn.addEventListener('click', closeLobbyNameEditor);
  }

  const lobbyNameForm = $('form-lobby-nickname');
  if (lobbyNameForm) {
    lobbyNameForm.addEventListener('submit', (evt) => {
      evt.preventDefault();
      const nick = sanitizeNickname($('input-lobby-nickname').value);
      if (nick.length < CONFIG.MIN_NICKNAME_LENGTH || nick.length > CONFIG.MAX_NICKNAME_LENGTH) {
        showLobbyNameError(`Nickname must be ${CONFIG.MIN_NICKNAME_LENGTH}–${CONFIG.MAX_NICKNAME_LENGTH} characters.`);
        $('input-lobby-nickname').focus();
        return;
      }
      if (nick === activeNickname) {
        closeLobbyNameEditor();
        return;
      }
      showLobbyNameError('');
      $('btn-save-lobby-name').disabled = true;
      $('btn-save-lobby-name').textContent = 'Saving…';
      const sent = sendMessage({ type: 'UPDATE_NICKNAME', playerId, nickname: nick });
      if (!sent) {
        showLobbyNameError('Not connected to the TV right now — try again in a second.');
        $('btn-save-lobby-name').disabled = false;
        $('btn-save-lobby-name').textContent = 'Save';
      }
    });
  }

  function leaveCurrentRoom() {
    const wasConnected = Boolean(conn && conn.open);
    shouldAutoReconnect = false;
    isJoined = false;
    lastSyncState = null;
    currentSubmitKey = '';
    currentVoteKey = '';
    closeLobbyNameEditor();
    disarmAllResetButtons();
    clearSessionJoined();
    stopLocalTimer();
    $('phone-host-badge').hidden = true;
    $('phone-score-badge').hidden = true;
    setConnectionUI('offline', 'Idle', false);
    $('input-nickname').value = activeNickname || '';
    renderJoinAvatarPicker();
    showPhoneView('phone-join');

    if (wasConnected) {
      sendMessage({ type: 'LEAVE', playerId });
      setTimeout(() => {
        teardownConnection();
      }, 100);
    } else {
      teardownConnection();
    }
  }

  $('btn-leave-room').addEventListener('click', leaveCurrentRoom);
  const leaveGameOverBtn = $('btn-leave-room-gameover');
  if (leaveGameOverBtn) {
    leaveGameOverBtn.addEventListener('click', leaveCurrentRoom);
  }

  $('btn-retry-connect').addEventListener('click', () => {
    forceReconnect('Reconnecting now…');
  });

  // Recover quickly when mobile browser wakes from sleep or regains signal
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && shouldAutoReconnect) {
      if (!conn || !conn.open) {
        forceReconnect('Welcome back — reconnecting to the TV…');
      } else {
        sendMessage({ type: 'PING', ts: Date.now() });
      }
    }
  });

  window.addEventListener('online', () => {
    if (shouldAutoReconnect && (!conn || !conn.open)) {
      forceReconnect('Back online — reconnecting…');
    }
  });
}

function renderJoinAvatarPicker() {
  renderAvatarPicker(
    $('join-avatar-picker'),
    $('join-avatar-name'),
    activeAvatarId,
    (avatarId) => {
      if (!window.isValidAvatarId(avatarId)) return;
      activeAvatarId = avatarId;
      const prev = loadSession();
      saveSession({
        roomCode: prev ? prev.roomCode : '',
        nickname: prev ? prev.nickname : '',
        avatarId: activeAvatarId,
        joined: false,
      });
      renderJoinAvatarPicker();
    }
  );
}

function init() {
  const params = new URLSearchParams(window.location.search);
  const urlCode = sanitizeRoomCode(params.get('code') || '');
  const saved = loadSession();

  activeAvatarId = saved && saved.avatarId && window.isValidAvatarId(saved.avatarId)
    ? saved.avatarId
    : window.getRandomAvatarId();

  bindEvents();
  renderJoinAvatarPicker();

  if (urlCode) {
    $('input-room-code').value = urlCode;
  } else if (saved && saved.roomCode) {
    $('input-room-code').value = saved.roomCode;
  }

  if (saved && saved.nickname) {
    $('input-nickname').value = saved.nickname;
  }

  // Automatically reconnect if player previously joined this room
  if (saved && saved.joined && saved.roomCode && saved.nickname && (!urlCode || urlCode === saved.roomCode)) {
    activeRoomCode = saved.roomCode;
    activeNickname = saved.nickname;
    shouldAutoReconnect = true;
    isJoined = true;
    $('lobby-player-name').textContent = activeNickname;
    $('lobby-room-code').textContent = activeRoomCode;
    renderSingleAvatar($('lobby-player-avatar'), activeAvatarId, 'md');
    renderAvatarPicker(
      $('lobby-avatar-picker'),
      $('lobby-avatar-name'),
      activeAvatarId,
      handleLobbyAvatarSelect
    );
    showPhoneView('phone-lobby');
    connectToHost();
  } else {
    showPhoneView('phone-join');
  }
}

init();
