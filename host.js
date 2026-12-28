/* ==========================================================================
   THE BEST IS HISTORY — Host / TV Authoritative Game Server (host.js)
   Manages room lifecycle, PeerJS connections, dynamic pack loading,
   game loop state machine, scoring, audio cues, and localStorage recovery.
   All user-supplied text is rendered exclusively via textContent (never innerHTML).
   ========================================================================== */

'use strict';

// --------------------------------------------------------------------------
// 1. Configurable Game Constants
// --------------------------------------------------------------------------
const CONFIG = {
  // Set SCORE_MULTIPLIER to 1 for simple 1 pt / 2 pt scoring, or 100 for 100 / 200.
  SCORE_MULTIPLIER: 100,
  POINTS_PER_FOOLED_PLAYER: 1,
  POINTS_FOR_TRUTH: 2,

  SUBMIT_DURATION_SEC: 30,
  VOTE_DURATION_SEC: 30,
  MIN_PLAYERS: 2,
  MAX_BLUFF_LENGTH: 30,
  MIN_NICKNAME_LENGTH: 2,
  MAX_NICKNAME_LENGTH: 12,
  DEFAULT_ROUNDS: 5,

  // Unambiguous uppercase letters (excludes I, L, O)
  ROOM_CODE_ALPHABET: 'ABCDEFGHJKMNPQRSTUVWXYZ',
  ROOM_CODE_LENGTH: 4,
  PEER_PREFIX: 'bestishistory-',
  STORAGE_KEY: 'bih_host_state_v1',

  PEER_RETRY_DELAYS_MS: [1500, 2500, 4000, 5000],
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

  PLAYER_COLOURS: [
    { bg: '#FFE500', fg: '#111114' }, // Highlighter Yellow
    { bg: '#00C4D4', fg: '#111114' }, // Cyan
    { bg: '#FF6B1A', fg: '#111114' }, // Orange
    { bg: '#84CC16', fg: '#111114' }, // Lime
    { bg: '#FF2E88', fg: '#FFFFFF' }, // Magenta
    { bg: '#2563EB', fg: '#FFFFFF' }, // Electric Blue
    { bg: '#FFB800', fg: '#111114' }, // Gold
    { bg: '#00B86B', fg: '#FFFFFF' }, // Emerald
  ],
};

// --------------------------------------------------------------------------
// 2. Synthesised Web Audio API Sound Effects (No external audio files)
// --------------------------------------------------------------------------
const SoundFX = (() => {
  let ctx = null;

  function ensureContext() {
    if (state.muted) return null;
    if (!ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      ctx = new AudioCtx();
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function tone(freq, duration, type = 'triangle', gainPeak = 0.14, delay = 0, endFreq = null) {
    const audio = ensureContext();
    if (!audio) return;
    const now = audio.currentTime + delay;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), now + duration);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  return {
    unlock() {
      ensureContext();
    },
    playJoin() {
      tone(523.25, 0.09, 'triangle', 0.13, 0);
      tone(659.25, 0.12, 'triangle', 0.13, 0.08);
      tone(783.99, 0.16, 'triangle', 0.12, 0.16);
    },
    playSubmit() {
      tone(440, 0.07, 'square', 0.07, 0);
      tone(660, 0.09, 'triangle', 0.1, 0.06);
    },
    playTick(secondsLeft) {
      const pitch = secondsLeft <= 2 ? 980 : 740;
      tone(pitch, 0.06, 'square', 0.07, 0);
    },
    playBuzzer() {
      tone(190, 0.28, 'sawtooth', 0.1, 0, 145);
    },
    playVote() {
      tone(587.33, 0.08, 'triangle', 0.1, 0);
    },
    playBluffReveal(fooledCount) {
      if (fooledCount > 0) {
        tone(392, 0.1, 'triangle', 0.13, 0);
        tone(523.25, 0.14, 'triangle', 0.14, 0.08);
      } else {
        tone(330, 0.12, 'sine', 0.1, 0, 260);
      }
    },
    playTruthStamp() {
      tone(140, 0.18, 'sawtooth', 0.16, 0, 55);
      tone(523.25, 0.24, 'triangle', 0.14, 0.09);
      tone(659.25, 0.28, 'triangle', 0.14, 0.16);
      tone(783.99, 0.36, 'triangle', 0.16, 0.23);
    },
    playFanfare() {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((n, idx) => tone(n, 0.28, 'triangle', 0.14, idx * 0.12));
      tone(1046.5, 0.55, 'sawtooth', 0.06, 0.48);
    },
  };
})();

// --------------------------------------------------------------------------
// 3. Safe DOM & Text Normalisation Utilities
// --------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

function generateRoomCode() {
  const chars = CONFIG.ROOM_CODE_ALPHABET;
  let code = '';
  for (let i = 0; i < CONFIG.ROOM_CODE_LENGTH; i += 1) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function sanitizeSubmission(raw) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  const noTrailing = collapsed.replace(/[.,!?;:]+$/g, '').trim();
  return noTrailing.slice(0, CONFIG.MAX_BLUFF_LENGTH);
}

function normalizeForCompare(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shuffleArray(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function formatPoints(points) {
  return `${points.toLocaleString('en-GB')} pts`;
}

function renderHeadlineWithBlank(el, headline, filledAnswer = null) {
  el.replaceChildren();
  const safeHeadline = typeof headline === 'string' ? headline : '';
  const parts = safeHeadline.split(/_{3,}/);
  parts.forEach((part, idx) => {
    if (part) el.appendChild(document.createTextNode(part));
    if (idx < parts.length - 1) {
      const blank = document.createElement('span');
      blank.className = filledAnswer ? 'headline-blank headline-blank--filled' : 'headline-blank';
      blank.textContent = filledAnswer || '\u00A0\u00A0\u00A0\u00A0';
      el.appendChild(blank);
    }
  });
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

let toastTimer = null;
function showToast(message) {
  const toast = $('host-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2600);
}

// --------------------------------------------------------------------------
// 4. Runtime State & Persistence
// --------------------------------------------------------------------------
const PHASES = {
  LOBBY: 'LOBBY',
  SUBMIT: 'SUBMIT',
  VOTE: 'VOTE',
  RESULTS: 'RESULTS',
  GAMEOVER: 'GAMEOVER',
};

let packCatalog = []; // [{ packId, title, file, description, items }]
let packsLoaded = false;
let state = createDefaultState();

// Live networking references (not persisted)
let peer = null;
let peerRetryAttempt = 0;
let peerRetryTimer = null;
const connections = new Map(); // playerId -> DataConnection
const connToPlayer = new Map(); // DataConnection -> playerId

// Timers & reveal sequencing
let phaseInterval = null;
let lastTickSecond = null;
let revealTimers = [];
let revealedOptionIds = new Set();

function createDefaultState() {
  return {
    roomCode: generateRoomCode(),
    hostPlayerId: null, // First player to join gets remote host control
    selectedPackIds: [],
    hasExplicitPackSelection: false,
    totalRounds: CONFIG.DEFAULT_ROUNDS,
    currentRound: 0,
    phase: PHASES.LOBBY,
    players: [], // [{ playerId, nickname, score, colourIndex, connected, fooledCount, truthVotes, exactMatches }]
    usedHeadlineKeys: [],
    currentItem: null, // { key, packId, packTitle, headline, answer, explanation }
    submissions: {}, // playerId -> sanitized normal-case bluff string
    exactMatchPlayers: [], // playerIds who guessed the truth during submit
    options: [], // [{ id, labelNum, text, normalized, isTruth, authorIds }]
    votes: {}, // playerId -> optionId
    phaseEndsAt: null,
    roundScored: false,
    revealCompleted: false,
    lastRoundResults: null, // { deltas, truthOptionId, fooledMap, noBluffs }
    muted: false,
  };
}

function saveState() {
  try {
    localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Could not persist host state:', err);
  }
}

function loadState() {
  try {
    const raw = localStorage.getItem(CONFIG.STORAGE_KEY);
    if (!raw) return false;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object' || !saved.roomCode) return false;

    const fresh = createDefaultState();
    const players = Array.isArray(saved.players)
      ? saved.players.map((p) => ({
          playerId: String(p.playerId),
          nickname: String(p.nickname),
          score: Number(p.score) || 0,
          colourIndex: Number(p.colourIndex) || 0,
          connected: false, // Wait for phones to reconnect after reload
          fooledCount: Number(p.fooledCount) || 0,
          truthVotes: Number(p.truthVotes) || 0,
          exactMatches: Number(p.exactMatches) || 0,
        }))
      : [];
    const savedHostId = saved.hostPlayerId ? String(saved.hostPlayerId) : null;
    const validHostId = savedHostId && players.some((p) => p.playerId === savedHostId)
      ? savedHostId
      : (players[0] ? players[0].playerId : null);

    state = {
      ...fresh,
      ...saved,
      hostPlayerId: validHostId,
      players,
      selectedPackIds: Array.isArray(saved.selectedPackIds) ? saved.selectedPackIds : [],
      usedHeadlineKeys: Array.isArray(saved.usedHeadlineKeys) ? saved.usedHeadlineKeys : [],
      exactMatchPlayers: Array.isArray(saved.exactMatchPlayers) ? saved.exactMatchPlayers : [],
      options: Array.isArray(saved.options) ? saved.options : [],
      submissions: saved.submissions && typeof saved.submissions === 'object' ? saved.submissions : {},
      votes: saved.votes && typeof saved.votes === 'object' ? saved.votes : {},
    };
    return true;
  } catch (err) {
    console.warn('Saved host state could not be restored:', err);
    return false;
  }
}

function getPlayerById(playerId) {
  return state.players.find((p) => p.playerId === playerId) || null;
}

function ensureHostPlayer() {
  if (state.players.length === 0) {
    state.hostPlayerId = null;
    return null;
  }
  const current = state.hostPlayerId ? getPlayerById(state.hostPlayerId) : null;
  if (current) return current;
  state.hostPlayerId = state.players[0].playerId;
  return state.players[0];
}

function getConnectedPlayers() {
  return state.players.filter((p) => p.connected);
}

function getRemainingSeconds() {
  if (!state.phaseEndsAt) return 0;
  return Math.max(0, Math.ceil((state.phaseEndsAt - Date.now()) / 1000));
}

// --------------------------------------------------------------------------
// 5. Dynamic Pack Loader (manifest.json + all themed pack files)
// --------------------------------------------------------------------------
async function loadPacks() {
  const errorBox = $('pack-load-error');
  const summaryEl = $('pack-selection-summary');
  errorBox.hidden = true;

  try {
    const manifestRes = await fetch('packs/manifest.json', { cache: 'no-store' });
    if (!manifestRes.ok) {
      throw new Error(`Manifest request failed (${manifestRes.status})`);
    }
    const manifest = await manifestRes.json();
    const list = Array.isArray(manifest.packs) ? manifest.packs : Array.isArray(manifest) ? manifest : [];
    if (list.length === 0) {
      throw new Error('No packs listed in packs/manifest.json');
    }

    const loaded = await Promise.all(
      list.map(async (entry) => {
        const filePath = entry.file.startsWith('packs/') ? entry.file : `packs/${entry.file}`;
        const res = await fetch(filePath, { cache: 'no-store' });
        if (!res.ok) throw new Error(`Could not load ${filePath} (${res.status})`);
        const data = await res.json();
        return {
          packId: entry.packId || data.packId,
          title: entry.title || data.title,
          file: entry.file,
          description: entry.description || '',
          items: Array.isArray(data.items) ? data.items : [],
        };
      })
    );

    packCatalog = loaded;
    packsLoaded = true;

    const validIds = new Set(packCatalog.map((p) => p.packId));
    if (!state.hasExplicitPackSelection) {
      state.selectedPackIds = packCatalog.map((p) => p.packId);
    } else {
      state.selectedPackIds = state.selectedPackIds.filter((id) => validIds.has(id));
    }

    saveState();
    renderPackChips();
    updateStartButtonState();
    broadcastStateSync();
  } catch (err) {
    console.error('Failed to load packs:', err);
    packsLoaded = false;
    summaryEl.textContent = 'Packs unavailable';
    const isFileProto = window.location.protocol === 'file:';
    errorBox.textContent = isFileProto
      ? 'Could not load packs over file://. Serve this folder via a local HTTP server (e.g. python3 -m http.server) or GitHub Pages.'
      : `Could not load trivia packs: ${err.message}`;
    errorBox.hidden = false;
    updateStartButtonState();
  }
}

function getAvailableHeadlinePool() {
  const selected = new Set(state.selectedPackIds);
  const pool = [];
  packCatalog.forEach((pack) => {
    if (!selected.has(pack.packId)) return;
    pack.items.forEach((item, index) => {
      if (item && item.headline && item.answer) {
        pool.push({
          key: `${pack.packId}#${index}`,
          packId: pack.packId,
          packTitle: pack.title,
          headline: item.headline,
          answer: item.answer,
          explanation: item.explanation || '',
        });
      }
    });
  });
  return pool;
}

function pickRandomHeadline() {
  const pool = getAvailableHeadlinePool();
  if (pool.length === 0) return null;

  const usedSet = new Set(state.usedHeadlineKeys);
  let unused = pool.filter((item) => !usedSet.has(item.key));

  // Reshuffle only when every headline in selected packs has been played
  if (unused.length === 0) {
    const selectedSet = new Set(state.selectedPackIds);
    state.usedHeadlineKeys = state.usedHeadlineKeys.filter((k) => {
      const packId = k.split('#')[0];
      return !selectedSet.has(packId);
    });
    unused = pool;
  }

  const chosen = unused[Math.floor(Math.random() * unused.length)];
  state.usedHeadlineKeys.push(chosen.key);
  return chosen;
}

// --------------------------------------------------------------------------
// 6. QR Code & Join URL
// --------------------------------------------------------------------------
function getJoinUrl() {
  const url = new URL(`play.html?code=${encodeURIComponent(state.roomCode)}`, window.location.href);
  return url.href;
}

function renderJoinQR() {
  const qrContainer = $('qr-container');
  const urlEl = $('join-url-display');
  const joinUrl = getJoinUrl();

  urlEl.textContent = joinUrl;
  qrContainer.replaceChildren();

  if (typeof window.QRCode === 'function') {
    try {
      // eslint-disable-next-line no-new
      new window.QRCode(qrContainer, {
        text: joinUrl,
        width: 138,
        height: 138,
        colorDark: '#111114',
        colorLight: '#FFFFFF',
        correctLevel: window.QRCode.CorrectLevel.M,
      });
    } catch (err) {
      console.warn('QR rendering failed:', err);
      qrContainer.appendChild(createEl('span', 'qr-fallback', `Enter code ${state.roomCode} at play.html`));
    }
  } else {
    qrContainer.appendChild(createEl('span', 'qr-fallback', `Enter code ${state.roomCode} at play.html`));
  }
}

// --------------------------------------------------------------------------
// 7. PeerJS Server Setup & Resilient Recovery
// --------------------------------------------------------------------------
function setPeerStatus(level, label, errorMsg = '') {
  const badge = $('peer-status-badge');
  const text = $('peer-status-text');
  const note = $('peer-error-note');
  const errText = $('peer-error-text');

  badge.className = `status-pill status-pill--${level}`;
  text.textContent = label;
  if (errorMsg) {
    errText.textContent = errorMsg;
    note.hidden = false;
  } else {
    note.hidden = true;
  }
}

function destroyPeer() {
  clearTimeout(peerRetryTimer);
  peerRetryTimer = null;
  if (peer) {
    try {
      peer.destroy();
    } catch (err) {
      // Ignore teardown errors
    }
    peer = null;
  }
}

function initPeer() {
  destroyPeer();
  if (typeof window.Peer !== 'function') {
    setPeerStatus('err', 'Relay library missing', 'PeerJS failed to load from CDN. Check your connection and retry.');
    return;
  }

  const peerId = `${CONFIG.PEER_PREFIX}${state.roomCode}`;
  setPeerStatus('warn', 'Connecting lobby…');

  try {
    peer = new window.Peer(peerId, {
      pingInterval: 5000,
      config: {
        iceServers: CONFIG.ICE_SERVERS,
        sdpSemantics: 'unified-plan',
        iceCandidatePoolSize: 4,
      },
    });
  } catch (err) {
    setPeerStatus('err', 'Relay error', `Could not start multiplayer lobby: ${err.message}`);
    return;
  }

  peer.on('open', () => {
    peerRetryAttempt = 0;
    setPeerStatus('ok', 'Room live');
  });

  peer.on('connection', (conn) => {
    handleIncomingConnection(conn);
  });

  peer.on('disconnected', () => {
    setPeerStatus('warn', 'Reconnecting…');
    if (peer && !peer.destroyed) {
      try {
        peer.reconnect();
      } catch (err) {
        schedulePeerRetry('Connection to multiplayer relay dropped.');
      }
    }
  });

  peer.on('error', (err) => {
    console.warn('Host PeerJS error:', err);
    if (err && err.type === 'unavailable-id') {
      if (peerRetryAttempt < CONFIG.PEER_RETRY_DELAYS_MS.length) {
        const delay = CONFIG.PEER_RETRY_DELAYS_MS[peerRetryAttempt];
        peerRetryAttempt += 1;
        setPeerStatus('warn', `Reclaiming room ${state.roomCode}… (${peerRetryAttempt})`);
        peerRetryTimer = setTimeout(() => {
          initPeer();
        }, delay);
      } else {
        setPeerStatus(
          'err',
          'Room ID still busy',
          `Room code ${state.roomCode} is still held by the previous tab. Wait a moment and click Retry, or reset to open a new room.`
        );
      }
      return;
    }

    const msg = err && err.message ? err.message : 'Unable to reach PeerJS signalling server.';
    setPeerStatus('err', 'Offline / Relay error', `${msg} Players cannot connect until the relay is reachable.`);
  });
}

function schedulePeerRetry(reason) {
  if (peerRetryAttempt >= CONFIG.PEER_RETRY_DELAYS_MS.length) {
    setPeerStatus('err', 'Offline', reason);
    return;
  }
  const delay = CONFIG.PEER_RETRY_DELAYS_MS[peerRetryAttempt];
  peerRetryAttempt += 1;
  peerRetryTimer = setTimeout(() => initPeer(), delay);
}

function handleIncomingConnection(conn) {
  const markDisconnected = () => {
    const pid = connToPlayer.get(conn);
    connToPlayer.delete(conn);
    if (pid && connections.get(pid) === conn) {
      connections.delete(pid);
      const player = getPlayerById(pid);
      if (player) {
        player.connected = false;
        saveState();
        renderCurrentView();
        broadcastStateSync();
        checkPhaseAutoAdvance();
      }
    }
  };

  if (conn.peerConnection && typeof conn.peerConnection.addEventListener === 'function') {
    conn.peerConnection.addEventListener('iceconnectionstatechange', () => {
      if (conn.peerConnection && conn.peerConnection.iceConnectionState === 'failed') {
        markDisconnected();
        try {
          conn.close();
        } catch (err) {
          // Ignore close errors
        }
      }
    });
  }

  conn.on('data', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    handlePlayerMessage(conn, msg);
  });

  conn.on('close', markDisconnected);

  conn.on('error', (err) => {
    console.warn('Player connection error:', err);
  });
}

function sendToPlayer(playerId, payload) {
  const conn = connections.get(playerId);
  if (conn && conn.open) {
    try {
      conn.send(payload);
    } catch (err) {
      console.warn('Failed to send to player', playerId, err);
    }
  }
}

function sendDirect(conn, payload) {
  if (!conn) return;
  if (conn.open) {
    try {
      conn.send(payload);
    } catch (err) {
      // Ignore send errors
    }
    return;
  }
  if (typeof conn.once === 'function') {
    conn.once('open', () => {
      try {
        conn.send(payload);
      } catch (err) {
        // Ignore queued send errors
      }
    });
  }
}

function broadcastStateSync() {
  state.players.forEach((p) => {
    sendToPlayer(p.playerId, buildPlayerSyncPayload(p.playerId));
  });
}

// Anti-cheat: never expose isTruth or authorIds during SUBMIT or VOTE (even to Remote Host)
function buildPlayerSyncPayload(playerId) {
  const player = getPlayerById(playerId);
  const hostPlayer = state.hostPlayerId ? getPlayerById(state.hostPlayerId) : null;
  const isRemoteHost = Boolean(state.hostPlayerId && state.hostPlayerId === playerId);
  const base = {
    type: 'STATE_SYNC',
    roomCode: state.roomCode,
    phase: state.phase,
    currentRound: state.currentRound,
    totalRounds: state.totalRounds,
    remainingSec: getRemainingSeconds(),
    isRemoteHost,
    hostNickname: hostPlayer ? hostPlayer.nickname : null,
    muted: Boolean(state.muted),
    playerCount: state.players.length,
    connectedCount: getConnectedPlayers().length,
    player: player
      ? {
          playerId: player.playerId,
          nickname: player.nickname,
          score: player.score,
          colourIndex: player.colourIndex,
        }
      : null,
  };

  if (state.phase === PHASES.LOBBY && isRemoteHost) {
    base.hostControls = {
      packsLoaded,
      totalRounds: state.totalRounds,
      minPlayers: CONFIG.MIN_PLAYERS,
      canStart: packsLoaded && state.selectedPackIds.length > 0 && state.players.length >= CONFIG.MIN_PLAYERS,
      packs: packCatalog.map((p) => ({
        packId: p.packId,
        title: p.title,
        count: p.items.length,
        selected: state.selectedPackIds.includes(p.packId),
      })),
      players: state.players.map((p) => ({
        nickname: p.nickname,
        connected: p.connected,
        isHost: p.playerId === state.hostPlayerId,
      })),
    };
  } else if (state.phase === PHASES.SUBMIT && state.currentItem) {
    base.packTitle = state.currentItem.packTitle;
    base.headline = state.currentItem.headline;
    base.hasSubmitted = Boolean(state.submissions[playerId]);
    base.submittedText = state.submissions[playerId] || '';
    if (isRemoteHost) {
      base.submitProgress = {
        submitted: Object.keys(state.submissions).length,
        total: state.players.length,
        connectedTotal: getConnectedPlayers().length,
      };
    }
  } else if (state.phase === PHASES.VOTE && state.currentItem) {
    base.packTitle = state.currentItem.packTitle;
    base.headline = state.currentItem.headline;
    base.options = state.options.map((opt) => ({
      id: opt.id,
      labelNum: opt.labelNum,
      text: opt.text,
      isOwnBluff: opt.authorIds.includes(playerId),
    }));
    base.votedOptionId = state.votes[playerId] || null;
    if (isRemoteHost) {
      base.voteProgress = {
        voted: Object.keys(state.votes).length,
        total: state.players.filter((p) => isPlayerEligibleToVote(p.playerId)).length,
      };
    }
  } else if (state.phase === PHASES.RESULTS && state.currentItem) {
    base.revealCompleted = state.revealCompleted;
    if (state.revealCompleted && state.lastRoundResults) {
      const myDelta = state.lastRoundResults.deltas[playerId] || {
        total: 0,
        fooled: 0,
        foundTruth: false,
      };
      base.realAnswer = state.currentItem.answer;
      base.explanation = state.currentItem.explanation;
      base.roundResult = myDelta;
      base.noBluffs = Boolean(state.lastRoundResults.noBluffs);
    }
  } else if (state.phase === PHASES.GAMEOVER) {
    const ranked = getRankedPlayers();
    const myRankIndex = ranked.findIndex((p) => p.playerId === playerId);
    const topScore = ranked.length > 0 ? ranked[0].score : 0;
    const winners = ranked.filter((p) => p.score === topScore).map((p) => p.nickname);
    base.rank = myRankIndex >= 0 ? myRankIndex + 1 : ranked.length;
    base.totalPlayers = ranked.length;
    base.isWinner = player ? player.score === topScore && ranked.length > 0 : false;
    base.winners = winners;
  }

  return base;
}

// --------------------------------------------------------------------------
// 8. Incoming Player Message Handlers
// --------------------------------------------------------------------------
function handlePlayerMessage(conn, msg) {
  switch (msg.type) {
    case 'PING':
      sendDirect(conn, { type: 'PONG', ts: msg.ts || Date.now() });
      break;
    case 'JOIN':
      handleJoin(conn, msg);
      break;
    case 'LEAVE':
      handleLeave(conn);
      break;
    case 'SUBMIT_BLUFF':
      handleSubmitBluff(conn, msg);
      break;
    case 'SUBMIT_VOTE':
      handleSubmitVote(conn, msg);
      break;
    case 'HOST_ACTION':
      handleHostAction(conn, msg);
      break;
    default:
      break;
  }
}

function handleJoin(conn, msg) {
  const playerId = typeof msg.playerId === 'string' ? msg.playerId.trim().slice(0, 64) : '';
  const rawNick = typeof msg.nickname === 'string' ? msg.nickname.trim().replace(/\s+/g, ' ') : '';

  if (!playerId) {
    sendDirect(conn, { type: 'JOIN_ERROR', message: 'Missing player identity. Please refresh and try again.' });
    return;
  }

  if (rawNick.length < CONFIG.MIN_NICKNAME_LENGTH || rawNick.length > CONFIG.MAX_NICKNAME_LENGTH) {
    sendDirect(conn, {
      type: 'JOIN_ERROR',
      message: `Nickname must be ${CONFIG.MIN_NICKNAME_LENGTH}–${CONFIG.MAX_NICKNAME_LENGTH} characters.`,
    });
    return;
  }

  const nickNorm = rawNick.toLowerCase();
  const conflict = state.players.find((p) => p.playerId !== playerId && p.nickname.toLowerCase() === nickNorm);
  if (conflict) {
    sendDirect(conn, { type: 'JOIN_ERROR', message: 'That nickname is already taken in this room.' });
    return;
  }

  let player = getPlayerById(playerId);
  const isNew = !player;
  if (player) {
    player.nickname = rawNick;
    player.connected = true;
  } else {
    player = {
      playerId,
      nickname: rawNick,
      score: 0,
      colourIndex: state.players.length % CONFIG.PLAYER_COLOURS.length,
      connected: true,
      fooledCount: 0,
      truthVotes: 0,
      exactMatches: 0,
    };
    state.players.push(player);
  }

  ensureHostPlayer();

  const prevConn = connections.get(playerId);
  if (prevConn && prevConn !== conn) {
    connToPlayer.delete(prevConn);
  }
  connections.set(playerId, conn);
  connToPlayer.set(conn, playerId);

  if (isNew) {
    SoundFX.playJoin();
  }

  saveState();
  sendDirect(conn, {
    type: 'JOIN_ACK',
    roomCode: state.roomCode,
    playerId: player.playerId,
    nickname: player.nickname,
    isRemoteHost: state.hostPlayerId === player.playerId,
  });
  renderCurrentView();
  broadcastStateSync();
}

function handleLeave(conn) {
  const playerId = connToPlayer.get(conn);
  connToPlayer.delete(conn);
  if (!playerId) return;

  if (connections.get(playerId) === conn) {
    connections.delete(playerId);
  }

  const player = getPlayerById(playerId);
  if (!player) return;

  const wasHost = state.hostPlayerId === playerId;
  if (state.phase === PHASES.LOBBY) {
    state.players = state.players.filter((p) => p.playerId !== playerId);
    if (wasHost) {
      state.hostPlayerId = null;
      const newHost = ensureHostPlayer();
      if (newHost) {
        showToast(`${newHost.nickname} is now the Remote Host.`);
      }
    }
  } else {
    player.connected = false;
  }

  saveState();
  renderCurrentView();
  broadcastStateSync();
  checkPhaseAutoAdvance();
}

function handleHostAction(conn, msg) {
  const senderId = connToPlayer.get(conn);
  if (!senderId || !state.hostPlayerId || senderId !== state.hostPlayerId) {
    return;
  }

  const action = typeof msg.action === 'string' ? msg.action : '';
  switch (action) {
    case 'TOGGLE_PACK':
      if (state.phase !== PHASES.LOBBY) return;
      if (typeof msg.packId === 'string' && packCatalog.some((p) => p.packId === msg.packId)) {
        togglePack(msg.packId);
      }
      break;
    case 'SELECT_ALL_PACKS':
      if (state.phase !== PHASES.LOBBY) return;
      state.hasExplicitPackSelection = true;
      state.selectedPackIds = packCatalog.map((p) => p.packId);
      saveState();
      renderPackChips();
      updateStartButtonState();
      broadcastStateSync();
      break;
    case 'CLEAR_PACKS':
      if (state.phase !== PHASES.LOBBY) return;
      state.hasExplicitPackSelection = true;
      state.selectedPackIds = [];
      saveState();
      renderPackChips();
      updateStartButtonState();
      broadcastStateSync();
      break;
    case 'SET_ROUNDS': {
      if (state.phase !== PHASES.LOBBY) return;
      const rounds = Number(msg.rounds);
      if ([3, 5, 7, 10].includes(rounds)) {
        state.totalRounds = rounds;
        saveState();
        renderRoundPills();
        updateStartButtonState();
        broadcastStateSync();
      }
      break;
    }
    case 'START_GAME':
      if (state.phase !== PHASES.LOBBY) return;
      startGame();
      break;
    case 'END_SUBMIT':
      if (state.phase !== PHASES.SUBMIT) return;
      stopPhaseTimer();
      startVotePhase();
      break;
    case 'END_VOTE':
      if (state.phase !== PHASES.VOTE) return;
      stopPhaseTimer();
      startResultsPhase();
      break;
    case 'SKIP_REVEAL':
      if (state.phase !== PHASES.RESULTS || state.revealCompleted) return;
      finalizeResultsReveal();
      break;
    case 'NEXT_ROUND':
      if (state.phase !== PHASES.RESULTS || !state.revealCompleted) return;
      nextRoundOrGameOver();
      break;
    case 'PLAY_AGAIN':
      if (state.phase !== PHASES.GAMEOVER) return;
      playAgain();
      break;
    case 'TOGGLE_MUTE':
      state.muted = !state.muted;
      saveState();
      $('btn-mute').textContent = state.muted ? 'Sound: Off' : 'Sound: On';
      $('btn-mute').setAttribute('aria-pressed', String(state.muted));
      if (!state.muted) SoundFX.playVote();
      broadcastStateSync();
      break;
    case 'RESET_ROOM':
      resetRoom();
      break;
    default:
      break;
  }
}

function handleSubmitBluff(conn, msg) {
  const playerId = connToPlayer.get(conn) || msg.playerId;
  if (!playerId || !getPlayerById(playerId)) return;
  if (state.phase !== PHASES.SUBMIT || !state.currentItem) return;
  if (state.submissions[playerId]) {
    sendDirect(conn, { type: 'SUBMIT_ACCEPTED', text: state.submissions[playerId] });
    return;
  }

  const cleaned = sanitizeSubmission(msg.text);
  if (!cleaned) {
    sendDirect(conn, {
      type: 'SUBMIT_REJECTED',
      reason: 'EMPTY',
      message: 'Write at least one word to bluff the other players!',
    });
    return;
  }

  // Exact-match guard against the official answer
  if (normalizeForCompare(cleaned) === normalizeForCompare(state.currentItem.answer)) {
    if (!state.exactMatchPlayers.includes(playerId)) {
      state.exactMatchPlayers.push(playerId);
      const player = getPlayerById(playerId);
      if (player) player.exactMatches += 1;
      saveState();
    }
    sendDirect(conn, {
      type: 'SUBMIT_REJECTED',
      reason: 'EXACT_MATCH',
      message: 'You nailed the real answer! Now write a decoy to fool the others.',
    });
    return;
  }

  state.submissions[playerId] = cleaned;
  SoundFX.playSubmit();
  saveState();

  sendDirect(conn, { type: 'SUBMIT_ACCEPTED', text: cleaned });
  renderSubmitStatusStrip();
  if (state.hostPlayerId) {
    sendToPlayer(state.hostPlayerId, buildPlayerSyncPayload(state.hostPlayerId));
  }
  checkPhaseAutoAdvance();
}

function handleSubmitVote(conn, msg) {
  const playerId = connToPlayer.get(conn) || msg.playerId;
  if (!playerId || !getPlayerById(playerId)) return;
  if (state.phase !== PHASES.VOTE) return;
  if (state.votes[playerId]) {
    sendDirect(conn, { type: 'VOTE_ACCEPTED', optionId: state.votes[playerId] });
    return;
  }

  const option = state.options.find((opt) => opt.id === msg.optionId);
  if (!option) {
    sendDirect(conn, { type: 'VOTE_REJECTED', message: 'Invalid choice. Please pick one of the cards.' });
    return;
  }

  // Self-vote prevention
  if (option.authorIds.includes(playerId)) {
    sendDirect(conn, {
      type: 'VOTE_REJECTED',
      message: "You can't vote for your own bluff! Pick another card.",
    });
    return;
  }

  state.votes[playerId] = option.id;
  SoundFX.playVote();
  saveState();

  sendDirect(conn, { type: 'VOTE_ACCEPTED', optionId: option.id });
  renderVoteStatusStrip();
  if (state.hostPlayerId) {
    sendToPlayer(state.hostPlayerId, buildPlayerSyncPayload(state.hostPlayerId));
  }
  checkPhaseAutoAdvance();
}

function isPlayerEligibleToVote(playerId) {
  return state.options.some((opt) => !opt.authorIds.includes(playerId));
}

function checkPhaseAutoAdvance() {
  const active = getConnectedPlayers();
  if (active.length === 0) return;

  if (state.phase === PHASES.SUBMIT) {
    const allSubmitted = active.every((p) => Boolean(state.submissions[p.playerId]));
    if (allSubmitted) {
      stopPhaseTimer();
      startVotePhase();
    }
  } else if (state.phase === PHASES.VOTE) {
    const eligible = active.filter((p) => isPlayerEligibleToVote(p.playerId));
    if (eligible.length > 0 && eligible.every((p) => Boolean(state.votes[p.playerId]))) {
      stopPhaseTimer();
      startResultsPhase();
    }
  }
}

// --------------------------------------------------------------------------
// 9. Game Loop State Machine
// --------------------------------------------------------------------------
function clearRevealTimers() {
  revealTimers.forEach((id) => clearTimeout(id));
  revealTimers = [];
}

function stopPhaseTimer() {
  clearInterval(phaseInterval);
  phaseInterval = null;
  lastTickSecond = null;
}

function startPhaseTimer(durationSec, onExpire) {
  stopPhaseTimer();
  state.phaseEndsAt = Date.now() + durationSec * 1000;
  saveState();

  const updateTick = () => {
    const remaining = getRemainingSeconds();
    renderTimerUI(durationSec, remaining);
    if (remaining <= 5 && remaining > 0 && remaining !== lastTickSecond) {
      lastTickSecond = remaining;
      SoundFX.playTick(remaining);
    }
    if (remaining <= 0) {
      stopPhaseTimer();
      SoundFX.playBuzzer();
      onExpire();
    }
  };

  updateTick();
  phaseInterval = setInterval(updateTick, 250);
}

function startGame() {
  SoundFX.unlock();
  if (!packsLoaded || state.selectedPackIds.length === 0) {
    showToast('Select at least one story pack first.');
    return;
  }
  if (getConnectedPlayers().length < CONFIG.MIN_PLAYERS && state.players.length < CONFIG.MIN_PLAYERS) {
    showToast(`Need at least ${CONFIG.MIN_PLAYERS} players to start.`);
    return;
  }

  state.currentRound = 0;
  state.players.forEach((p) => {
    p.score = 0;
    p.fooledCount = 0;
    p.truthVotes = 0;
    p.exactMatches = 0;
  });
  startSubmitPhase();
}

function startSubmitPhase() {
  clearRevealTimers();
  const nextItem = pickRandomHeadline();
  if (!nextItem) {
    showToast('No headlines found in the selected packs.');
    return;
  }

  state.currentRound += 1;
  state.phase = PHASES.SUBMIT;
  state.currentItem = nextItem;
  state.submissions = {};
  state.exactMatchPlayers = [];
  state.options = [];
  state.votes = {};
  state.roundScored = false;
  state.revealCompleted = false;
  state.lastRoundResults = null;

  renderCurrentView();
  startPhaseTimer(CONFIG.SUBMIT_DURATION_SEC, startVotePhase);
  broadcastStateSync();
}

function startVotePhase() {
  stopPhaseTimer();
  if (!state.currentItem) return;

  // Group duplicate bluffs (normalised) into a single card with combined authorIds
  const merged = new Map(); // normalizedText -> { text, normalized, authorIds: [] }
  const truthNorm = normalizeForCompare(state.currentItem.answer);

  Object.entries(state.submissions).forEach(([playerId, text]) => {
    const cleaned = sanitizeSubmission(text);
    const norm = normalizeForCompare(cleaned);
    if (!norm || norm === truthNorm) return;

    if (merged.has(norm)) {
      const entry = merged.get(norm);
      if (!entry.authorIds.includes(playerId)) {
        entry.authorIds.push(playerId);
      }
    } else {
      merged.set(norm, {
        text: cleaned,
        normalized: norm,
        authorIds: [playerId],
      });
    }
  });

  // Edge case: nobody submitted a bluff — reveal truth immediately
  if (merged.size === 0) {
    state.options = [
      {
        id: 'truth',
        labelNum: 1,
        text: state.currentItem.answer,
        normalized: truthNorm,
        isTruth: true,
        authorIds: [],
      },
    ];
    state.votes = {};
    startResultsPhase(true);
    return;
  }

  const combined = Array.from(merged.values()).map((entry, idx) => ({
    id: `bluff-${idx}`,
    labelNum: 0,
    text: entry.text,
    normalized: entry.normalized,
    isTruth: false,
    authorIds: entry.authorIds,
  }));

  combined.push({
    id: 'truth',
    labelNum: 0,
    text: state.currentItem.answer,
    normalized: truthNorm,
    isTruth: true,
    authorIds: [],
  });

  state.options = shuffleArray(combined).map((opt, idx) => ({
    ...opt,
    labelNum: idx + 1,
  }));
  state.phase = PHASES.VOTE;
  state.votes = {};

  renderCurrentView();
  startPhaseTimer(CONFIG.VOTE_DURATION_SEC, startResultsPhase);
  broadcastStateSync();
}

function calculateRoundScores(noBluffs = false) {
  if (state.roundScored) return;

  const mult = CONFIG.SCORE_MULTIPLIER;
  const truthPts = CONFIG.POINTS_FOR_TRUTH * mult;
  const bluffPts = CONFIG.POINTS_PER_FOOLED_PLAYER * mult;

  const deltas = {};
  state.players.forEach((p) => {
    deltas[p.playerId] = { total: 0, fooled: 0, foundTruth: false };
  });

  const votersByOption = {};
  state.options.forEach((opt) => {
    votersByOption[opt.id] = [];
  });

  Object.entries(state.votes).forEach(([voterId, optionId]) => {
    const option = state.options.find((o) => o.id === optionId);
    const voter = getPlayerById(voterId);
    if (!option || !voter) return;
    // Extra safety guard against self-vote scoring
    if (option.authorIds.includes(voterId)) return;

    votersByOption[option.id].push(voterId);

    if (option.isTruth) {
      voter.score += truthPts;
      voter.truthVotes += 1;
      if (!deltas[voterId]) deltas[voterId] = { total: 0, fooled: 0, foundTruth: false };
      deltas[voterId].total += truthPts;
      deltas[voterId].foundTruth = true;
    } else {
      option.authorIds.forEach((authorId) => {
        const author = getPlayerById(authorId);
        if (!author) return;
        author.score += bluffPts;
        author.fooledCount += 1;
        if (!deltas[authorId]) deltas[authorId] = { total: 0, fooled: 0, foundTruth: false };
        deltas[authorId].total += bluffPts;
        deltas[authorId].fooled += 1;
      });
    }
  });

  state.roundScored = true;
  state.lastRoundResults = {
    deltas,
    votersByOption,
    noBluffs,
    truthOptionId: (state.options.find((o) => o.isTruth) || {}).id || 'truth',
  };
}

function startResultsPhase(noBluffs = false) {
  stopPhaseTimer();
  clearRevealTimers();
  state.phaseEndsAt = null;
  state.phase = PHASES.RESULTS;

  calculateRoundScores(noBluffs);
  state.revealCompleted = false;
  revealedOptionIds = new Set();

  saveState();
  renderCurrentView();
  broadcastStateSync();
  runSequencedReveal();
}

function runSequencedReveal() {
  clearRevealTimers();
  const votersByOption = (state.lastRoundResults && state.lastRoundResults.votersByOption) || {};
  const bluffOptions = state.options.filter((o) => !o.isTruth);
  const fooledBluffs = bluffOptions.filter((o) => (votersByOption[o.id] || []).length > 0);
  const unvotedBluffs = bluffOptions.filter((o) => (votersByOption[o.id] || []).length === 0);
  const truthOption = state.options.find((o) => o.isTruth);

  const sequence = [...fooledBluffs, ...unvotedBluffs];
  const skipBtn = $('btn-skip-reveal');
  const nextBtn = $('btn-next-round');
  skipBtn.hidden = false;
  nextBtn.hidden = true;

  let elapsed = 450;

  sequence.forEach((opt) => {
    const t = setTimeout(() => {
      revealedOptionIds.add(opt.id);
      const fooledCount = (votersByOption[opt.id] || []).length;
      SoundFX.playBluffReveal(fooledCount);
      renderResultsGrid();
    }, elapsed);
    revealTimers.push(t);
    elapsed += fooledCountDelay(votersByOption[opt.id] || []);
  });

  // Dramatic beat before truth stamp
  if (sequence.length > 0) elapsed += 450;

  const truthTimer = setTimeout(() => {
    if (truthOption) revealedOptionIds.add(truthOption.id);
    SoundFX.playTruthStamp();
    finalizeResultsReveal();
  }, elapsed);
  revealTimers.push(truthTimer);
}

function fooledCountDelay(voters) {
  return voters.length > 0 ? 1150 : 650;
}

function finalizeResultsReveal() {
  clearRevealTimers();
  state.options.forEach((o) => revealedOptionIds.add(o.id));
  state.revealCompleted = true;
  saveState();

  renderHeadlineWithBlank($('results-headline'), state.currentItem.headline, state.currentItem.answer);
  $('results-kicker').textContent = 'True Story';
  $('results-kicker').className = 'label-kicker label-kicker--emerald';

  renderResultsGrid();

  const storyCard = $('story-card');
  $('story-explanation').textContent = state.currentItem.explanation;
  storyCard.hidden = false;
  storyCard.classList.remove('anim-story');
  // Trigger reflow for clean replay
  void storyCard.offsetWidth;
  storyCard.classList.add('anim-story');

  renderResultsStandings();

  $('btn-skip-reveal').hidden = true;
  const nextBtn = $('btn-next-round');
  nextBtn.textContent = state.currentRound >= state.totalRounds ? 'Final Standings →' : 'Next Round →';
  nextBtn.hidden = false;

  broadcastStateSync();
}

function nextRoundOrGameOver() {
  SoundFX.unlock();
  if (state.currentRound >= state.totalRounds) {
    state.phase = PHASES.GAMEOVER;
    saveState();
    renderCurrentView();
    SoundFX.playFanfare();
    broadcastStateSync();
  } else {
    startSubmitPhase();
  }
}

function playAgain() {
  SoundFX.unlock();
  stopPhaseTimer();
  clearRevealTimers();
  state.phase = PHASES.LOBBY;
  state.currentRound = 0;
  state.currentItem = null;
  state.submissions = {};
  state.exactMatchPlayers = [];
  state.options = [];
  state.votes = {};
  state.phaseEndsAt = null;
  state.roundScored = false;
  state.revealCompleted = false;
  state.lastRoundResults = null;
  state.players.forEach((p) => {
    p.score = 0;
    p.fooledCount = 0;
    p.truthVotes = 0;
    p.exactMatches = 0;
  });

  saveState();
  renderCurrentView();
  broadcastStateSync();
  showToast('Scores reset — same room and pack selection kept!');
}

function resetRoom() {
  stopPhaseTimer();
  clearRevealTimers();

  // Notify connected phones that the room has closed
  state.players.forEach((p) => {
    sendToPlayer(p.playerId, { type: 'ROOM_CLOSED' });
  });
  connections.forEach((conn) => {
    try {
      conn.close();
    } catch (err) {
      // Ignore close error
    }
  });
  connections.clear();
  connToPlayer.clear();
  destroyPeer();

  try {
    localStorage.removeItem(CONFIG.STORAGE_KEY);
  } catch (err) {
    // Ignore storage error
  }

  const prevMuted = state.muted;
  state = createDefaultState();
  state.muted = prevMuted;
  if (packsLoaded) {
    state.selectedPackIds = packCatalog.map((p) => p.packId);
  }
  saveState();

  $('modal-reset').hidden = true;
  renderCurrentView();
  renderJoinQR();
  peerRetryAttempt = 0;
  initPeer();
  showToast(`New room opened: ${state.roomCode}`);
}

function getRankedPlayers() {
  return state.players
    .slice()
    .sort((a, b) => b.score - a.score || b.truthVotes - a.truthVotes || b.fooledCount - a.fooledCount);
}

// --------------------------------------------------------------------------
// 10. Rendering Functions (Strictly textContent / createElement)
// --------------------------------------------------------------------------
function renderCurrentView() {
  const views = {
    [PHASES.LOBBY]: $('view-lobby'),
    [PHASES.SUBMIT]: $('view-submit'),
    [PHASES.VOTE]: $('view-vote'),
    [PHASES.RESULTS]: $('view-results'),
    [PHASES.GAMEOVER]: $('view-gameover'),
  };

  Object.entries(views).forEach(([phaseKey, el]) => {
    el.hidden = phaseKey !== state.phase;
  });

  const phaseLabels = {
    [PHASES.LOBBY]: 'Lobby Edition',
    [PHASES.SUBMIT]: `Round ${state.currentRound} · Bluff`,
    [PHASES.VOTE]: `Round ${state.currentRound} · Vote`,
    [PHASES.RESULTS]: `Round ${state.currentRound} · Reveal`,
    [PHASES.GAMEOVER]: 'Final Edition',
  };
  $('phase-badge').textContent = phaseLabels[state.phase] || 'Live';

  const headerPill = $('header-room-pill');
  headerPill.textContent = `CODE: ${state.roomCode}`;
  headerPill.hidden = state.phase === PHASES.LOBBY;

  $('room-code-display').textContent = state.roomCode;
  $('btn-mute').textContent = state.muted ? 'Sound: Off' : 'Sound: On';
  $('btn-mute').setAttribute('aria-pressed', String(state.muted));

  if (state.phase === PHASES.LOBBY) {
    renderLobbyPlayers();
    renderPackChips();
    renderRoundPills();
    updateStartButtonState();
  } else if (state.phase === PHASES.SUBMIT && state.currentItem) {
    $('submit-pack-badge').textContent = state.currentItem.packTitle;
    $('submit-round-badge').textContent = `Round ${state.currentRound} of ${state.totalRounds}`;
    renderHeadlineWithBlank($('submit-headline'), state.currentItem.headline);
    renderSubmitStatusStrip();
  } else if (state.phase === PHASES.VOTE && state.currentItem) {
    $('vote-pack-badge').textContent = state.currentItem.packTitle;
    $('vote-round-badge').textContent = `Round ${state.currentRound} of ${state.totalRounds}`;
    renderHeadlineWithBlank($('vote-headline'), state.currentItem.headline);
    renderVoteCards();
    renderVoteStatusStrip();
  } else if (state.phase === PHASES.RESULTS && state.currentItem) {
    $('results-pack-badge').textContent = state.currentItem.packTitle;
    $('results-round-badge').textContent = `Round ${state.currentRound} of ${state.totalRounds}`;
    $('results-no-bluffs').hidden = !(state.lastRoundResults && state.lastRoundResults.noBluffs);
    $('scoring-key-text').textContent = `Truth +${CONFIG.POINTS_FOR_TRUTH * CONFIG.SCORE_MULTIPLIER} · Fooled +${CONFIG.POINTS_PER_FOOLED_PLAYER * CONFIG.SCORE_MULTIPLIER} each`;

    if (state.revealCompleted) {
      revealedOptionIds = new Set(state.options.map((o) => o.id));
      renderHeadlineWithBlank($('results-headline'), state.currentItem.headline, state.currentItem.answer);
      $('results-kicker').textContent = 'True Story';
      $('results-kicker').className = 'label-kicker label-kicker--emerald';
      $('story-explanation').textContent = state.currentItem.explanation;
      $('story-card').hidden = false;
      $('btn-skip-reveal').hidden = true;
      const nextBtn = $('btn-next-round');
      nextBtn.textContent = state.currentRound >= state.totalRounds ? 'Final Standings →' : 'Next Round →';
      nextBtn.hidden = false;
    } else {
      renderHeadlineWithBlank($('results-headline'), state.currentItem.headline);
      $('results-kicker').textContent = 'The Reveal';
      $('results-kicker').className = 'label-kicker label-kicker--red';
      $('story-card').hidden = true;
    }

    renderResultsGrid();
    renderResultsStandings();
  } else if (state.phase === PHASES.GAMEOVER) {
    renderGameOver();
  }
}

function renderLobbyPlayers() {
  const list = $('lobby-players-list');
  const countPill = $('player-count-pill');
  const onlineCount = getConnectedPlayers().length;
  countPill.textContent = `${state.players.length} Joined${onlineCount < state.players.length ? ` (${onlineCount} live)` : ''}`;

  list.replaceChildren();
  if (state.players.length === 0) {
    list.appendChild(createEl('p', 'lobby-empty-msg', 'Waiting for reporters to join on their phones…'));
    return;
  }

  state.players.forEach((p) => {
    const palette = CONFIG.PLAYER_COLOURS[p.colourIndex % CONFIG.PLAYER_COLOURS.length];
    const chip = createEl('span', `player-chip anim-pop${p.connected ? '' : ' player-chip--offline'}`);
    chip.style.backgroundColor = palette.bg;
    chip.style.color = palette.fg;

    const dot = createEl('span', 'player-chip-dot');
    dot.setAttribute('aria-hidden', 'true');
    chip.appendChild(dot);
    chip.appendChild(document.createTextNode(p.nickname));
    if (p.playerId === state.hostPlayerId) {
      chip.appendChild(createEl('span', 'player-chip-role', 'HOST'));
    }
    if (!p.connected) {
      chip.appendChild(createEl('span', '', ' (away)'));
    }
    list.appendChild(chip);
  });

  updateStartButtonState();
}

function renderPackChips() {
  const container = $('pack-chips-container');
  const summary = $('pack-selection-summary');
  if (!packsLoaded) return;

  const selectedSet = new Set(state.selectedPackIds);
  container.replaceChildren();

  let selectedItems = 0;
  let totalItems = 0;

  packCatalog.forEach((pack) => {
    const isSelected = selectedSet.has(pack.packId);
    totalItems += pack.items.length;
    if (isSelected) selectedItems += pack.items.length;

    const btn = createEl('button', 'pack-chip');
    btn.type = 'button';
    btn.dataset.packId = pack.packId;
    btn.setAttribute('aria-pressed', String(isSelected));

    const info = createEl('div', 'pack-chip-info');
    info.appendChild(createEl('span', 'pack-chip-title', pack.title));
    if (pack.description) {
      btn.title = pack.description;
    }

    const badge = createEl('span', 'pack-chip-badge', isSelected ? `${pack.items.length}` : 'OFF');
    btn.appendChild(info);
    btn.appendChild(badge);

    btn.addEventListener('click', () => {
      togglePack(pack.packId);
    });

    container.appendChild(btn);
  });

  summary.textContent = `${state.selectedPackIds.length} of ${packCatalog.length} packs selected · ${selectedItems} of ${totalItems} facts`;
}

function togglePack(packId) {
  state.hasExplicitPackSelection = true;
  if (state.selectedPackIds.includes(packId)) {
    state.selectedPackIds = state.selectedPackIds.filter((id) => id !== packId);
  } else {
    state.selectedPackIds = [...state.selectedPackIds, packId];
  }
  saveState();
  renderPackChips();
  updateStartButtonState();
  broadcastStateSync();
}

function renderRoundPills() {
  const pills = $('round-selector').querySelectorAll('.round-pill');
  pills.forEach((pill) => {
    const val = Number(pill.dataset.rounds);
    pill.setAttribute('aria-pressed', String(val === state.totalRounds));
  });
}

function updateStartButtonState() {
  const btn = $('btn-start-game');
  const hint = $('start-hint');
  const hasPacks = packsLoaded && state.selectedPackIds.length > 0;
  const activeCount = state.players.length;
  const hasPlayers = activeCount >= CONFIG.MIN_PLAYERS;
  const hostPlayer = state.hostPlayerId ? getPlayerById(state.hostPlayerId) : null;

  btn.disabled = !(hasPacks && hasPlayers);

  if (!packsLoaded) {
    hint.textContent = 'Waiting for trivia packs to load…';
  } else if (!hasPacks) {
    hint.textContent = 'Select at least 1 themed pack to start.';
  } else if (!hasPlayers) {
    hint.textContent = `Need at least ${CONFIG.MIN_PLAYERS} players (${activeCount}/${CONFIG.MIN_PLAYERS} joined).`;
  } else if (hostPlayer) {
    hint.textContent = `Ready! ${activeCount} players · ${state.totalRounds} rounds — ${hostPlayer.nickname} has remote control.`;
  } else {
    hint.textContent = `Ready! ${activeCount} players · ${state.totalRounds} rounds.`;
  }
}

function renderTimerUI(totalSec, remainingSec) {
  const pct = totalSec > 0 ? Math.max(0, Math.min(100, (remainingSec / totalSec) * 100)) : 0;
  const isUrgent = remainingSec <= 5 && remainingSec > 0;
  const isWarn = remainingSec <= 10 && remainingSec > 5;

  const prefix = state.phase === PHASES.SUBMIT ? 'submit' : 'vote';
  const fillEl = $(`${prefix}-timer-fill`);
  const numEl = $(`${prefix}-timer-num`);
  if (!fillEl || !numEl) return;

  fillEl.style.width = `${pct}%`;
  fillEl.className = `timer-fill${isUrgent ? ' timer-fill--urgent' : isWarn ? ' timer-fill--warn' : ''}`;
  numEl.textContent = String(remainingSec);
  numEl.className = `timer-num${isUrgent ? ' timer-num--urgent' : ''}`;
}

function renderSubmitStatusStrip() {
  const strip = $('submit-status-strip');
  strip.replaceChildren();
  state.players.forEach((p) => {
    const done = Boolean(state.submissions[p.playerId]);
    const chip = createEl('span', `status-chip${done ? ' status-chip--done' : ''}${p.connected ? '' : ' status-chip--offline'}`);
    chip.appendChild(document.createTextNode(p.nickname));
    chip.appendChild(createEl('span', 'status-chip-state', done ? 'SUBMITTED ✓' : p.connected ? 'WRITING…' : 'AWAY'));
    strip.appendChild(chip);
  });
}

function renderVoteCards() {
  const grid = $('vote-cards-grid');
  grid.replaceChildren();
  state.options.forEach((opt) => {
    const card = createEl('div', 'vote-card anim-slam');
    card.appendChild(createEl('span', 'vote-num', String(opt.labelNum)));
    card.appendChild(createEl('span', 'vote-card-text', opt.text));
    grid.appendChild(card);
  });
}

function renderVoteStatusStrip() {
  const strip = $('vote-status-strip');
  strip.replaceChildren();
  state.players.forEach((p) => {
    const eligible = isPlayerEligibleToVote(p.playerId);
    const done = Boolean(state.votes[p.playerId]);
    const chip = createEl('span', `status-chip${done ? ' status-chip--done' : ''}${p.connected ? '' : ' status-chip--offline'}`);
    chip.appendChild(document.createTextNode(p.nickname));
    const statusText = !eligible ? 'NO VOTE' : done ? 'VOTED ✓' : p.connected ? 'PICKING…' : 'AWAY';
    chip.appendChild(createEl('span', 'status-chip-state', statusText));
    strip.appendChild(chip);
  });
}

function renderResultsGrid() {
  const grid = $('results-cards-grid');
  grid.replaceChildren();
  const votersByOption = (state.lastRoundResults && state.lastRoundResults.votersByOption) || {};
  const bluffPts = CONFIG.POINTS_PER_FOOLED_PLAYER * CONFIG.SCORE_MULTIPLIER;
  const truthPts = CONFIG.POINTS_FOR_TRUTH * CONFIG.SCORE_MULTIPLIER;

  state.options.forEach((opt) => {
    const isRevealed = revealedOptionIds.has(opt.id);
    const cardClasses = ['result-card'];
    if (!isRevealed) {
      cardClasses.push('result-card--pending');
    } else if (opt.isTruth) {
      cardClasses.push('result-card--truth', 'anim-slam');
    } else {
      cardClasses.push('anim-slam');
    }

    const card = createEl('article', cardClasses.join(' '));
    if (isRevealed && opt.isTruth) {
      card.appendChild(createEl('span', 'truth-stamp', 'TRUE STORY'));
    }

    const top = createEl('div', 'result-card-top');
    top.appendChild(createEl('span', 'result-card-text', opt.text));
    card.appendChild(top);

    if (isRevealed) {
      const voterIds = votersByOption[opt.id] || [];
      const authorsRow = createEl('div', 'result-authors');

      if (opt.isTruth) {
        authorsRow.appendChild(createEl('span', 'author-badge', 'Official Fact'));
        if (voterIds.length > 0) {
          authorsRow.appendChild(createEl('span', 'score-pop', `+${truthPts} each`));
        }
      } else {
        const names = opt.authorIds.map((id) => (getPlayerById(id) || {}).nickname || 'Unknown');
        const label = names.length > 1 ? `Shared bluff: ${names.join(' & ')}` : `Bluff by ${names[0] || 'Unknown'}`;
        authorsRow.appendChild(createEl('span', 'author-badge', label));
        if (voterIds.length > 0) {
          const earned = voterIds.length * bluffPts;
          authorsRow.appendChild(createEl('span', 'score-pop', `+${earned}${names.length > 1 ? ' each' : ''}`));
        }
      }
      card.appendChild(authorsRow);

      const voterRow = createEl('div', 'voter-row');
      if (voterIds.length === 0) {
        voterRow.appendChild(createEl('span', 'voter-label', opt.isTruth ? 'Nobody spotted it' : 'No takers'));
      } else {
        voterRow.appendChild(createEl('span', 'voter-label', opt.isTruth ? 'Spotted by:' : 'Fooled:'));
        voterIds.forEach((vid) => {
          const v = getPlayerById(vid);
          voterRow.appendChild(createEl('span', 'voter-chip', v ? v.nickname : 'Player'));
        });
      }
      card.appendChild(voterRow);
    }

    grid.appendChild(card);
  });
}

function renderResultsStandings() {
  const container = $('results-standings');
  container.replaceChildren();
  const deltas = (state.lastRoundResults && state.lastRoundResults.deltas) || {};
  const ranked = getRankedPlayers();

  ranked.forEach((p, idx) => {
    const pill = createEl('span', 'standing-pill');
    pill.appendChild(createEl('span', 'standing-rank', `#${idx + 1}`));
    pill.appendChild(document.createTextNode(p.nickname));
    pill.appendChild(createEl('span', 'standing-score', String(p.score)));
    const d = deltas[p.playerId];
    if (d && d.total > 0 && state.revealCompleted) {
      pill.appendChild(createEl('span', 'standing-delta', `+${d.total}`));
    }
    container.appendChild(pill);
  });
}

function renderGameOver() {
  const ranked = getRankedPlayers();
  const podium = $('podium-grid');
  const awardsRow = $('awards-row');
  podium.replaceChildren();
  awardsRow.replaceChildren();

  if (ranked.length === 0) return;

  const topScore = ranked[0].score;
  const winners = ranked.filter((p) => p.score === topScore);
  $('gameover-winner-sub').textContent =
    winners.length > 1
      ? `Dead heat! ${winners.map((w) => w.nickname).join(' & ')} share the crown!`
      : `${winners[0].nickname} takes the front page!`;

  ranked.forEach((p, idx) => {
    const place = idx + 1;
    const cls = place <= 3 ? `rank-card rank-card--${place} anim-slam` : 'rank-card anim-slam';
    const card = createEl('article', cls);
    const label = place === 1 ? '1st · Champion' : place === 2 ? '2nd · Runner-Up' : place === 3 ? '3rd · Podium' : `${place}th Place`;
    card.appendChild(createEl('span', 'rank-place', label));
    card.appendChild(createEl('h3', 'rank-name', p.nickname));
    card.appendChild(createEl('div', 'rank-score', formatPoints(p.score)));
    card.appendChild(createEl('p', 'rank-stats', `Fooled ${p.fooledCount} · Spotted ${p.truthVotes} truth${p.truthVotes === 1 ? '' : 's'}`));
    podium.appendChild(card);
  });

  // Bonus title badges
  const topBluffer = ranked.slice().sort((a, b) => b.fooledCount - a.fooledCount)[0];
  if (topBluffer && topBluffer.fooledCount > 0) {
    awardsRow.appendChild(createEl('span', 'award-badge', `Master Bluffer: ${topBluffer.nickname} (${topBluffer.fooledCount} fooled)`));
  }
  const topBuff = ranked.slice().sort((a, b) => b.truthVotes - a.truthVotes)[0];
  if (topBuff && topBuff.truthVotes > 0) {
    awardsRow.appendChild(createEl('span', 'award-badge', `History Buff: ${topBuff.nickname} (${topBuff.truthVotes} truths)`));
  }
  const exactPlayers = state.players.filter((p) => p.exactMatches > 0);
  if (exactPlayers.length > 0) {
    awardsRow.appendChild(
      createEl('span', 'award-badge', `Uncanny Guesser: ${exactPlayers.map((p) => p.nickname).join(', ')}`)
    );
  }
}

// --------------------------------------------------------------------------
// 11. Event Binding & Bootstrapping
// --------------------------------------------------------------------------
function isFullscreenActive() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function updateFullscreenButton() {
  const btn = $('btn-fullscreen');
  if (!btn) return;
  const active = isFullscreenActive();
  btn.textContent = active ? 'Exit Fullscreen' : 'Fullscreen';
  btn.setAttribute('aria-pressed', String(active));
}

function toggleFullscreen() {
  const docEl = document.documentElement;
  if (isFullscreenActive()) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) {
      Promise.resolve(exit.call(document)).catch(() => {
        showToast('Could not exit fullscreen.');
      });
    }
    return;
  }

  const req = docEl.requestFullscreen || docEl.webkitRequestFullscreen;
  if (!req) {
    showToast('Fullscreen mode is not supported by this browser.');
    return;
  }
  Promise.resolve(req.call(docEl)).catch(() => {
    showToast('Fullscreen was blocked by the browser.');
  });
}

function bindEvents() {
  const fsBtn = $('btn-fullscreen');
  if (fsBtn) {
    fsBtn.addEventListener('click', toggleFullscreen);
  }
  document.addEventListener('fullscreenchange', updateFullscreenButton);
  document.addEventListener('webkitfullscreenchange', updateFullscreenButton);
  updateFullscreenButton();

  $('btn-mute').addEventListener('click', () => {
    state.muted = !state.muted;
    saveState();
    $('btn-mute').textContent = state.muted ? 'Sound: Off' : 'Sound: On';
    $('btn-mute').setAttribute('aria-pressed', String(state.muted));
    if (!state.muted) SoundFX.playVote();
    broadcastStateSync();
  });

  $('btn-copy-url').addEventListener('click', () => {
    const url = getJoinUrl();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => showToast('Join link copied!'),
        () => showToast('Select and copy the URL shown above.')
      );
    } else {
      showToast('Select and copy the URL shown above.');
    }
  });

  $('btn-retry-peer').addEventListener('click', () => {
    peerRetryAttempt = 0;
    initPeer();
  });

  $('btn-packs-all').addEventListener('click', () => {
    state.hasExplicitPackSelection = true;
    state.selectedPackIds = packCatalog.map((p) => p.packId);
    saveState();
    renderPackChips();
    updateStartButtonState();
    broadcastStateSync();
  });

  $('btn-packs-none').addEventListener('click', () => {
    state.hasExplicitPackSelection = true;
    state.selectedPackIds = [];
    saveState();
    renderPackChips();
    updateStartButtonState();
    broadcastStateSync();
  });

  $('round-selector').addEventListener('click', (evt) => {
    const pill = evt.target.closest('.round-pill');
    if (!pill) return;
    state.totalRounds = Number(pill.dataset.rounds) || CONFIG.DEFAULT_ROUNDS;
    saveState();
    renderRoundPills();
    updateStartButtonState();
    broadcastStateSync();
  });

  $('btn-start-game').addEventListener('click', startGame);
  $('btn-end-submit').addEventListener('click', () => {
    stopPhaseTimer();
    startVotePhase();
  });
  $('btn-end-vote').addEventListener('click', () => {
    stopPhaseTimer();
    startResultsPhase();
  });
  $('btn-skip-reveal').addEventListener('click', finalizeResultsReveal);
  $('btn-next-round').addEventListener('click', nextRoundOrGameOver);
  $('btn-play-again').addEventListener('click', playAgain);

  // Reset confirmation modal
  const openResetModal = () => {
    $('modal-reset').hidden = false;
    $('btn-cancel-reset').focus();
  };
  $('btn-reset-room').addEventListener('click', openResetModal);
  $('btn-gameover-new-room').addEventListener('click', openResetModal);
  $('btn-cancel-reset').addEventListener('click', () => {
    $('modal-reset').hidden = true;
  });
  $('btn-confirm-reset').addEventListener('click', resetRoom);
  $('modal-reset').addEventListener('click', (evt) => {
    if (evt.target === $('modal-reset')) $('modal-reset').hidden = true;
  });
  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape' && !$('modal-reset').hidden) {
      $('modal-reset').hidden = true;
    }
  });
}

function init() {
  const restored = loadState();
  bindEvents();
  renderJoinQR();
  renderCurrentView();
  loadPacks();
  initPeer();

  if (restored) {
    // Give phones a fair reconnection window if host refreshed mid-phase
    if ((state.phase === PHASES.SUBMIT || state.phase === PHASES.VOTE) && state.currentItem) {
      const remaining = Math.max(10, getRemainingSeconds());
      const handler = state.phase === PHASES.SUBMIT ? startVotePhase : startResultsPhase;
      startPhaseTimer(remaining, handler);
      showToast(`Restored room ${state.roomCode} — waiting for phones to reconnect.`);
    } else if (state.phase === PHASES.RESULTS && state.currentItem) {
      state.revealCompleted = true;
      revealedOptionIds = new Set(state.options.map((o) => o.id));
      renderCurrentView();
      showToast(`Restored room ${state.roomCode} results.`);
    } else if (state.phase !== PHASES.LOBBY) {
      showToast(`Restored room ${state.roomCode}.`);
    }
  }
}

init();
