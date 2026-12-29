/* ==========================================================================
   The Best is History — Cloud Firestore Real-Time Transport
   Replaces PeerJS/WebRTC with reliable HTTPS/WSS Firestore listeners.
   Works identically on GitHub Pages, local HTTP servers, phones, and TVs.
   ========================================================================== */

(function () {
  'use strict';

  const FIREBASE_CONFIG = {
    apiKey: 'AIzaSyBPhLWRiuMaHBFtsru8luSIqmxyS-l5TB8',
    appId: '1:110678784319:web:5ccfaf4daa7c3ada4d7b8a',
    authDomain: 'the-best-is-history.firebaseapp.com',
    messagingSenderId: '110678784319',
    projectId: 'the-best-is-history',
    storageBucket: 'the-best-is-history.firebasestorage.app',
    firestoreDatabaseId: 'the-best-is-history-db',
  };

  const SDK_VERSION = '10.14.1';
  const MAX_OUTBOX_EVENTS = 10;

  let firebasePromise = null;

  function loadFirebase() {
    if (firebasePromise) return firebasePromise;
    firebasePromise = (async () => {
      const [appMod, fsMod] = await Promise.all([
        import(`https://www.gstatic.com/firebasejs/${SDK_VERSION}/firebase-app.js`),
        import(`https://www.gstatic.com/firebasejs/${SDK_VERSION}/firebase-firestore.js`),
      ]);
      const app = appMod.getApps().length
        ? appMod.getApp()
        : appMod.initializeApp(FIREBASE_CONFIG);
      const db = fsMod.getFirestore(app, FIREBASE_CONFIG.firestoreDatabaseId);
      return { db, fs: fsMod };
    })();
    return firebasePromise;
  }

  function randomId(prefix = 'm') {
    const rand = Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
  }

  function generateHostToken() {
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return `ht_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }

  // --------------------------------------------------------------------------
  // Host Session (TV / Authoritative Server)
  // --------------------------------------------------------------------------
  function createHostSession({ roomCode, hostToken, phase, onStatus, onMessage, onConflict }) {
    let destroyed = false;
    let unsubInbox = null;
    let dbRef = null;
    let fsRef = null;
    let ready = false;
    const seenMsgIds = new Set();
    const playerConns = new Map(); // playerId -> virtualConn
    const mailboxes = new Map(); // playerId -> { syncSeq, stateJson, events, flushTimer, flushing, dirty }

    function getVirtualConn(senderId) {
      let vc = playerConns.get(senderId);
      if (!vc) {
        vc = {
          senderId,
          open: true,
          send(payload) {
            sendToPlayer(senderId, payload);
          },
          close() {
            vc.open = false;
          },
        };
        playerConns.set(senderId, vc);
      }
      vc.open = true;
      return vc;
    }

    function getMailbox(playerId) {
      let mb = mailboxes.get(playerId);
      if (!mb) {
        mb = {
          syncSeq: 0,
          stateJson: '',
          events: [],
          flushTimer: null,
          flushing: false,
          dirty: false,
        };
        mailboxes.set(playerId, mb);
      }
      return mb;
    }

    async function flushMailbox(playerId) {
      if (destroyed || !dbRef || !fsRef || !ready) return;
      const mb = mailboxes.get(playerId);
      if (!mb || mb.flushing) return;
      if (!mb.dirty) return;

      mb.flushing = true;
      mb.dirty = false;
      const payload = {
        playerId,
        syncSeq: mb.syncSeq,
        stateJson: mb.stateJson,
        events: mb.events.slice(-MAX_OUTBOX_EVENTS),
        updatedAt: Date.now(),
      };

      try {
        const ref = fsRef.doc(dbRef, 'rooms', roomCode, 'players', playerId);
        await fsRef.setDoc(ref, payload);
        mb.retryCount = 0;
      } catch (err) {
        console.warn('Firestore mailbox write failed:', playerId, err);
        mb.dirty = true;
        mb.retryCount = (mb.retryCount || 0) + 1;
      } finally {
        mb.flushing = false;
        if (mb.dirty && !destroyed) {
          const delay = mb.retryCount > 0
            ? Math.min(2000, 150 * Math.pow(2, Math.min(mb.retryCount - 1, 4)))
            : 0;
          mb.flushTimer = setTimeout(() => {
            mb.flushTimer = null;
            flushMailbox(playerId);
          }, delay);
        }
      }
    }

    function sendToPlayer(playerId, payload) {
      if (!playerId || !payload || typeof payload !== 'object' || destroyed) return;
      const mb = getMailbox(playerId);
      let json = '';
      try {
        json = JSON.stringify(payload);
      } catch (err) {
        console.warn('Failed to serialise outgoing payload:', err);
        return;
      }

      if (payload.type === 'STATE_SYNC') {
        mb.stateJson = json;
      } else {
        mb.events.push({ id: randomId('e'), payloadJson: json });
        if (mb.events.length > MAX_OUTBOX_EVENTS) {
          mb.events = mb.events.slice(-MAX_OUTBOX_EVENTS);
        }
      }
      mb.syncSeq += 1;
      mb.dirty = true;

      if (!mb.flushQueued && !mb.flushTimer && !mb.flushing) {
        mb.flushQueued = true;
        queueMicrotask(() => {
          mb.flushQueued = false;
          flushMailbox(playerId);
        });
      }
    }

    async function setRoomState({ open, phase: nextPhase }) {
      if (destroyed || !dbRef || !fsRef || !ready) return;
      try {
        const roomRef = fsRef.doc(dbRef, 'rooms', roomCode);
        await fsRef.updateDoc(roomRef, {
          open: Boolean(open),
          phase: String(nextPhase || 'LOBBY').slice(0, 24),
          updatedAt: Date.now(),
        });
      } catch (err) {
        console.warn('Firestore room update failed:', err);
      }
    }

    async function closeRoom() {
      if (!dbRef || !fsRef || !ready) return;
      try {
        const roomRef = fsRef.doc(dbRef, 'rooms', roomCode);
        await fsRef.updateDoc(roomRef, {
          open: false,
          phase: 'CLOSED',
          updatedAt: Date.now(),
        });
      } catch (err) {
        // Ignore teardown errors
      }
    }

    function destroy() {
      destroyed = true;
      ready = false;
      if (unsubInbox) {
        try {
          unsubInbox();
        } catch (err) {
          // Ignore
        }
        unsubInbox = null;
      }
      mailboxes.forEach((mb) => {
        if (mb.flushTimer) {
          clearTimeout(mb.flushTimer);
          mb.flushTimer = null;
        }
      });
      mailboxes.clear();
      playerConns.clear();
    }

    (async () => {
      try {
        onStatus?.('warn', 'Connecting lobby…');
        const { db, fs } = await loadFirebase();
        if (destroyed) return;
        dbRef = db;
        fsRef = fs;

        const roomRef = fs.doc(db, 'rooms', roomCode);
        const now = Date.now();
        const existingSnap = await fs.getDoc(roomRef);
        if (destroyed) return;

        if (existingSnap.exists()) {
          const data = existingSnap.data();
          if (data.hostToken !== hostToken) {
            if (typeof onConflict === 'function') {
              onConflict();
              return;
            }
          }
          await fs.updateDoc(roomRef, {
            open: true,
            phase: String(phase || 'LOBBY').slice(0, 24),
            updatedAt: now,
          });
        } else {
          await fs.setDoc(roomRef, {
            roomCode,
            hostToken,
            open: true,
            phase: String(phase || 'LOBBY').slice(0, 24),
            createdAt: now,
            updatedAt: now,
          });
        }
        if (destroyed) return;

        ready = true;
        // Flush any queued messages written before init completed
        mailboxes.forEach((mb, pid) => {
          if (mb.dirty) flushMailbox(pid);
        });

        const inboxRef = fs.collection(db, 'rooms', roomCode, 'inbox');
        const q = fs.query(inboxRef, fs.orderBy('createdAt', 'asc'));
        unsubInbox = fs.onSnapshot(
          q,
          (snapshot) => {
            if (destroyed) return;
            snapshot.docChanges().forEach((change) => {
              if (change.type !== 'added') return;
              const docSnap = change.doc;
              if (seenMsgIds.has(docSnap.id)) return;
              seenMsgIds.add(docSnap.id);

              const data = docSnap.data();
              if (!data || typeof data.payloadJson !== 'string' || !data.senderId) {
                fs.deleteDoc(docSnap.ref).catch(() => {});
                return;
              }

              let payload = null;
              try {
                payload = JSON.parse(data.payloadJson);
              } catch (err) {
                fs.deleteDoc(docSnap.ref).catch(() => {});
                return;
              }

              // Always delete processed inbox messages so rooms stay lean
              fs.deleteDoc(docSnap.ref).catch(() => {});

              if (payload && typeof payload === 'object') {
                const vc = getVirtualConn(data.senderId);
                onMessage?.(vc, payload);
              }
            });
          },
          (err) => {
            console.warn('Firestore inbox listener error:', err);
            if (!destroyed) {
              onStatus?.(
                'err',
                'Offline / Sync error',
                `Lost live sync with Cloud Firestore: ${err && err.message ? err.message : 'Network error'}.`
              );
            }
          }
        );

        onStatus?.('ok', 'Room live');
      } catch (err) {
        console.warn('Host Firestore init error:', err);
        if (!destroyed) {
          onStatus?.(
            'err',
            'Offline / Sync error',
            `Could not connect to Cloud Firestore: ${err && err.message ? err.message : 'Check your internet connection and retry.'}`
          );
        }
      }
    })();

    return {
      sendToPlayer,
      sendDirect(conn, payload) {
        if (conn && conn.senderId) {
          sendToPlayer(conn.senderId, payload);
        }
      },
      setRoomState,
      closeRoom,
      destroy,
      isReady: () => ready,
    };
  }

  // --------------------------------------------------------------------------
  // Player Session (Phone Controller)
  // --------------------------------------------------------------------------
  function createPlayerSession({
    roomCode,
    playerId,
    deliverInitialState = false,
    onOpen,
    onMessage,
    onError,
    onRoomMissing,
  }) {
    let destroyed = false;
    let unsubMailbox = null;
    let dbRef = null;
    let fsRef = null;
    let initialSnapHandled = false;
    let lastStateJson = '';
    const seenEventIds = new Set();

    function destroy() {
      destroyed = true;
      if (unsubMailbox) {
        try {
          unsubMailbox();
        } catch (err) {
          // Ignore
        }
        unsubMailbox = null;
      }
    }

    function processSnapshotData(data, isInitial) {
      if (!data) return;

      if (isInitial) {
        // Record pre-existing event IDs so stale JOIN_ERROR/PLAYER_REMOVED never replay on rejoin
        if (Array.isArray(data.events)) {
          data.events.forEach((ev) => {
            if (ev && ev.id) seenEventIds.add(ev.id);
          });
        }
        if (typeof data.stateJson === 'string' && data.stateJson) {
          lastStateJson = data.stateJson;
          if (deliverInitialState) {
            try {
              const syncMsg = JSON.parse(data.stateJson);
              if (syncMsg && typeof syncMsg === 'object') onMessage?.(syncMsg);
            } catch (err) {
              // Ignore malformed state sync
            }
          }
        }
        return;
      }

      // Process newly arrived discrete events first (e.g. JOIN_ACK before STATE_SYNC)
      if (Array.isArray(data.events)) {
        data.events.forEach((ev) => {
          if (!ev || !ev.id || seenEventIds.has(ev.id)) return;
          seenEventIds.add(ev.id);
          try {
            const msg = JSON.parse(ev.payloadJson);
            if (msg && typeof msg === 'object') onMessage?.(msg);
          } catch (err) {
            // Ignore malformed event
          }
        });
      }

      if (typeof data.stateJson === 'string' && data.stateJson && data.stateJson !== lastStateJson) {
        lastStateJson = data.stateJson;
        try {
          const syncMsg = JSON.parse(data.stateJson);
          if (syncMsg && typeof syncMsg === 'object') onMessage?.(syncMsg);
        } catch (err) {
          // Ignore malformed state sync
        }
      }
    }

    async function send(payload) {
      if (destroyed || !dbRef || !fsRef) return false;
      let payloadJson = '';
      try {
        payloadJson = JSON.stringify(payload);
      } catch (err) {
        return false;
      }
      try {
        const inboxRef = fsRef.collection(dbRef, 'rooms', roomCode, 'inbox');
        await fsRef.addDoc(inboxRef, {
          senderId: playerId,
          payloadJson,
          createdAt: Date.now(),
        });
        return true;
      } catch (err) {
        console.warn('Player Firestore send error:', err);
        onError?.(err);
        return false;
      }
    }

    async function pullLatest() {
      if (destroyed || !dbRef || !fsRef) return false;
      try {
        const mailboxRef = fsRef.doc(dbRef, 'rooms', roomCode, 'players', playerId);
        const snap = await fsRef.getDoc(mailboxRef);
        if (destroyed || !snap.exists()) return false;
        const data = snap.data();
        if (data && typeof data.stateJson === 'string' && data.stateJson) {
          lastStateJson = data.stateJson;
          const syncMsg = JSON.parse(data.stateJson);
          if (syncMsg && typeof syncMsg === 'object') {
            onMessage?.(syncMsg);
            return true;
          }
        }
      } catch (err) {
        console.warn('Player pullLatest error:', err);
      }
      return false;
    }

    (async () => {
      try {
        const { db, fs } = await loadFirebase();
        if (destroyed) return;
        dbRef = db;
        fsRef = fs;

        const roomRef = fs.doc(db, 'rooms', roomCode);
        const mailboxRef = fs.doc(db, 'rooms', roomCode, 'players', playerId);

        // Check room existence and attach listener in parallel to cut join/vote latency
        const roomCheckPromise = fs.getDoc(roomRef).then(
          (roomSnap) => {
            if (destroyed) return false;
            if (!roomSnap.exists() || roomSnap.data()?.open === false) {
              destroy();
              onRoomMissing?.();
              return false;
            }
            return true;
          },
          (err) => {
            console.warn('Room check error:', err);
            if (!destroyed) onError?.(err);
            return false;
          }
        );

        unsubMailbox = fs.onSnapshot(
          mailboxRef,
          (snap) => {
            if (destroyed) return;
            const data = snap.exists() ? snap.data() : null;

            if (!initialSnapHandled) {
              initialSnapHandled = true;
              processSnapshotData(data, true);
              roomCheckPromise.then((ok) => {
                if (ok && !destroyed) onOpen?.();
              });
              return;
            }

            processSnapshotData(data, false);
          },
          (err) => {
            console.warn('Player mailbox listener error:', err);
            if (!destroyed) onError?.(err);
          }
        );
      } catch (err) {
        console.warn('Player Firestore init error:', err);
        if (!destroyed) onError?.(err);
      }
    })();

    return {
      send,
      pullLatest,
      destroy,
    };
  }

  window.BIHTransport = {
    generateHostToken,
    createHostSession,
    createPlayerSession,
    isLoaded: () => true,
  };
})();
