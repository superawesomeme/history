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
  ICE_SERVERS: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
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

// Countdown sync
let localTimerInterval = null;
let localTimerEndsAt = null;
let localTimerPhase = null;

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

function teardownConnection() {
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

function connectToHost() {
  if (typeof window.Peer !== 'function') {
    setConnectionUI('offline', 'Offline', true, 'PeerJS failed to load. Check your internet connection.');
    showJoinError('Multiplayer library failed to load. Refresh the page and try again.');
    $('btn-join').disabled = false;
    $('btn-join').textContent = 'Join Game →';
    return;
  }

  teardownConnection();
  showJoinError('');
  setConnectionUI('reconnecting', 'Linking…', isJoined, isJoined ? 'Reconnecting to the TV host…' : '');

  try {
    peer = new window.Peer(undefined, {
      config: { iceServers: CONFIG.ICE_SERVERS },
    });
  } catch (err) {
    setConnectionUI('offline', 'Error');
    showJoinError(`Could not start connection: ${err.message}`);
    $('btn-join').disabled = false;
    $('btn-join').textContent = 'Join Game →';
    return;
  }

  peer.on('open', () => {
    if (!peer || peer.destroyed) return;
    const hostPeerId = `${CONFIG.PEER_PREFIX}${activeRoomCode}`;
    const c = peer.connect(hostPeerId, { reliable: true });
    conn = c;

    c.on('open', () => {
      if (conn !== c) return;
      reconnectDelayMs = CONFIG.RECONNECT_BASE_MS;
      setConnectionUI('live', 'Live', false);
      startHeartbeat();
      sendMessage({
        type: 'JOIN',
        playerId,
        nickname: activeNickname,
      });
    });

    c.on('data', (msg) => {
      if (conn !== c || !msg || typeof msg !== 'object') return;
      handleHostMessage(msg);
    });

    c.on('close', () => {
      if (conn !== c) return;
      stopHeartbeat();
      if (shouldAutoReconnect) {
        scheduleReconnect('Lost connection to the TV — retrying…');
      } else {
        setConnectionUI('offline', 'Idle', false);
      }
    });

    c.on('error', (err) => {
      if (conn !== c) return;
      console.warn('Player connection error:', err);
      if (shouldAutoReconnect) {
        scheduleReconnect('Connection hiccup — retrying…');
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
      setConnectionUI('offline', 'Error', false);
      showJoinError('Could not connect to the multiplayer relay. Please try again.');
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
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
      isJoined = true;
      shouldAutoReconnect = true;
      activeRoomCode = msg.roomCode || activeRoomCode;
      activeNickname = msg.nickname || activeNickname;
      saveSession({
        roomCode: activeRoomCode,
        nickname: activeNickname,
        joined: true,
      });
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
      $('phone-score-badge').hidden = false;
      setConnectionUI('live', 'Live', false);
      break;

    case 'JOIN_ERROR':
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
      const alertBox = $('bluff-alert');
      alertBox.textContent = msg.message || 'Please try another bluff.';
      alertBox.className = msg.reason === 'EXACT_MATCH' ? 'phone-alert anim-pop' : 'phone-alert phone-alert--error anim-pop';
      alertBox.hidden = false;
      $('form-bluff').hidden = false;
      $('phone-submit-done').hidden = true;
      const input = $('input-bluff');
      input.disabled = false;
      if (msg.reason === 'EXACT_MATCH') {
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

    case 'ROOM_CLOSED':
      shouldAutoReconnect = false;
      isJoined = false;
      lastSyncState = null;
      clearSessionJoined();
      stopLocalTimer();
      teardownConnection();
      $('phone-score-badge').hidden = true;
      setConnectionUI('offline', 'Idle', false);
      showPhoneView('phone-join');
      showJoinError('The host closed that room. Enter a new code to join again.');
      $('btn-join').disabled = false;
      $('btn-join').textContent = 'Join Game →';
      break;

    default:
      break;
  }
}

function applyStateSync(sync) {
  if (sync.player) {
    $('phone-score-badge').hidden = false;
    $('phone-score-badge').textContent = `${sync.player.score.toLocaleString('en-GB')} pts`;
    activeNickname = sync.player.nickname || activeNickname;
  }

  switch (sync.phase) {
    case 'LOBBY':
      stopLocalTimer();
      $('lobby-player-name').textContent = activeNickname;
      $('lobby-room-code').textContent = sync.roomCode || activeRoomCode;
      showPhoneView('phone-lobby');
      break;

    case 'SUBMIT':
      $('phone-submit-round').textContent = `Round ${sync.currentRound} of ${sync.totalRounds}`;
      $('phone-submit-pack').textContent = sync.packTitle || 'History';
      renderHeadlineWithBlank($('phone-submit-headline'), sync.headline || '');
      startLocalTimer('SUBMIT', sync.remainingSec);

      if (sync.hasSubmitted) {
        renderSubmitLocked(sync.submittedText || '');
      } else {
        $('form-bluff').hidden = false;
        $('phone-submit-done').hidden = true;
        $('bluff-alert').hidden = true;
        $('input-bluff').disabled = false;
        $('input-bluff').value = '';
        updateCharCount();
        $('btn-submit-bluff').disabled = false;
        $('btn-submit-bluff').textContent = 'Submit Bluff';
      }
      showPhoneView('phone-submit');
      break;

    case 'VOTE':
      $('phone-vote-round').textContent = `Round ${sync.currentRound} of ${sync.totalRounds}`;
      renderHeadlineWithBlank($('phone-vote-headline'), sync.headline || '');
      $('phone-vote-alert').hidden = true;
      startLocalTimer('VOTE', sync.remainingSec);
      renderVoteOptions(Array.isArray(sync.options) ? sync.options : [], sync.votedOptionId || null);
      showPhoneView('phone-vote');
      break;

    case 'RESULTS':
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
      showPhoneView('phone-results');
      break;

    case 'GAMEOVER':
      stopLocalTimer();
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
  renderVoteOptions(lastSyncState.options, optionId);
}

function updateCharCount() {
  const input = $('input-bluff');
  $('bluff-char-count').textContent = `${input.value.length} / ${CONFIG.MAX_BLUFF_LENGTH}`;
}

// --------------------------------------------------------------------------
// 7. Events & Initialisation
// --------------------------------------------------------------------------
function bindEvents() {
  $('input-room-code').addEventListener('input', (evt) => {
    evt.target.value = sanitizeRoomCode(evt.target.value);
  });

  $('form-join').addEventListener('submit', (evt) => {
    evt.preventDefault();
    const code = sanitizeRoomCode($('input-room-code').value);
    const nick = sanitizeNickname($('input-nickname').value);

    if (code.length !== 4) {
      showJoinError('Enter the 4-letter room code shown on the TV.');
      $('input-room-code').focus();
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
    $('btn-join').disabled = true;
    $('btn-join').textContent = 'Connecting…';
    connectToHost();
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

  $('btn-leave-room').addEventListener('click', () => {
    shouldAutoReconnect = false;
    isJoined = false;
    lastSyncState = null;
    clearSessionJoined();
    stopLocalTimer();
    teardownConnection();
    $('phone-score-badge').hidden = true;
    setConnectionUI('offline', 'Idle', false);
    showPhoneView('phone-join');
  });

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

function init() {
  bindEvents();

  const params = new URLSearchParams(window.location.search);
  const urlCode = sanitizeRoomCode(params.get('code') || '');
  const saved = loadSession();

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
    showPhoneView('phone-lobby');
    connectToHost();
  } else {
    showPhoneView('phone-join');
  }
}

init();
