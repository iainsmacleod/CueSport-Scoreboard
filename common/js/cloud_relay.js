'use strict';

/**
 * CueSport Cloud relay client — WebSocket room hub for dock, mobile, and stream listing.
 */
(function () {
    const STORAGE_PREFIX = 'cloudRelay_';
    const MANAGED_SERVER_URL = 'https://cuesportscoreboard.com';
    const LEGACY_MANAGED_SERVER_URL = 'https://cuesport.macleod.systems';

    let ws = null;
    let reconnectTimer = null;
    let pingTimer = null;
    /** Same keepalive as the phone and dashboard Cloud client. */
    const PING_INTERVAL_MS = 20000;
    let reconnectAttempts = 0;
    let graceTimer = null;
    let reconnectGraceUntil = 0;
    const MAX_RECONNECT_ATTEMPTS = 10;
    const INITIAL_RECONNECT_DELAY = 1000;
    const MAX_RECONNECT_DELAY = 60000;
    /** Soft-UI grace: stay on Stats/Remote and queue outbound work during brief blips. */
    const GRACE_MS = 10000;
    const SESSION_QUEUE_CAP = 32;

    let isEnabled = false;
    let isConnected = false;
    let isJoined = false;
    let isBlockedByServer = false;
    let blockedReason = null;
    /** Soft seat conflict: key in use elsewhere; offer Take over without disabling Cloud. */
    let seatConflictActive = false;
    let joinWithTakeover = false;
    let replaying = false;
    /** Serialize inbound mobile/guest commands so Call Early cannot race rack/frame writes. */
    let commandQueue = Promise.resolve();
    let lastState = {};
    let commandHandlers = [];
    let stateHandlers = [];
    let presenceHandlers = [];
    let hadControlClient = false;
    let dockRole = null;
    let dockPermissions = null;
    /** request_id -> { resolve, reject, timer } for stats over WebSocket */
    const pendingStats = new Map();
    /** Outbound session messages queued during reconnect grace (FIFO). */
    let sessionQueue = [];
    /** Latest state snapshot to publish after rejoin (coalesced). */
    let pendingStateBase = null;

    /** Enable players, score display, and Ball Scoring when mobile/guest first joins. */
    function ensureBallScoringForMobileControl() {
        try {
            let changed = false;

            function enablePlayerIfNeeded(slot) {
                const key = 'usePlayer' + slot;
                if (dockStorage(key, 'no') === 'yes') {
                    return;
                }
                const cb = document.getElementById('usePlayer' + slot + 'Setting');
                if (cb) {
                    cb.checked = true;
                }
                if (typeof playerSetting === 'function') {
                    playerSetting(slot);
                } else if (typeof window.setStorageItem === 'function') {
                    window.setStorageItem(key, 'yes');
                }
                changed = true;
            }

            enablePlayerIfNeeded(1);
            enablePlayerIfNeeded(2);

            const bothPlayers =
                dockStorage('usePlayer1', 'no') === 'yes' &&
                dockStorage('usePlayer2', 'no') === 'yes';
            if (!bothPlayers) {
                return changed;
            }

            // Score Display is required for Ball Scoring / mobile score controls.
            if (dockStorage('scoreDisplay', 'yes') !== 'yes') {
                const scoreCb = document.getElementById('scoreDisplay');
                if (scoreCb) {
                    scoreCb.disabled = false;
                    scoreCb.checked = true;
                }
                if (typeof scoreDisplaySetting === 'function') {
                    scoreDisplaySetting();
                } else if (typeof window.setStorageItem === 'function') {
                    window.setStorageItem('scoreDisplay', 'yes');
                    if (typeof syncScoreDisplayDependentUI === 'function') {
                        syncScoreDisplayDependentUI();
                    }
                }
                changed = true;
            } else {
                const scoreCb = document.getElementById('scoreDisplay');
                if (scoreCb) {
                    scoreCb.disabled = false;
                    if (!scoreCb.checked) {
                        scoreCb.checked = true;
                        if (typeof scoreDisplaySetting === 'function') {
                            scoreDisplaySetting();
                        }
                        changed = true;
                    }
                }
            }

            if (dockStorage('enableBallTracker', 'no') === 'yes') {
                if (changed) {
                    console.log('CueSport Cloud: enabled players/score display for mobile/guest control');
                }
                return changed;
            }

            const checkbox = document.getElementById('ballTrackerCheckbox');
            if (checkbox) {
                checkbox.disabled = false;
                checkbox.checked = true;
            }
            if (typeof useBallTracker === 'function') {
                useBallTracker();
            } else if (typeof window.setStorageItem === 'function') {
                window.setStorageItem('enableBallTracker', 'yes');
            }
            console.log('CueSport Cloud: enabled players, score display, and Ball Scoring for mobile/guest control');
            return true;
        } catch (err) {
            console.error('CueSport Cloud: failed to enable scoring prerequisites for mobile:', err);
            return false;
        }
    }

    function handlePresenceForControlClients(clients) {
        const list = Array.isArray(clients) ? clients : [];
        const hasControl = list.includes('mobile') || list.includes('mobile_guest');
        if (hasControl && !hadControlClient) {
            ensureBallScoringForMobileControl();
        }
        hadControlClient = hasControl;
        if (hasControl) {
            pushDockStateSoon(0);
        }
    }

    function instanceKey(key) {
        const instanceId = new URLSearchParams(window.location.search).get('instance') || '';
        const prefixed = STORAGE_PREFIX + key;
        return instanceId ? `${instanceId}_${prefixed}` : prefixed;
    }

    function getStorageItem(key) {
        return localStorage.getItem(instanceKey(key));
    }

    function setStorageItem(key, value) {
        localStorage.setItem(instanceKey(key), value);
    }

    function getServerUrl() {
        const stored = (getStorageItem('serverUrl') || '').replace(/\/$/, '');
        const selfHost = getStorageItem('connectionMode') === 'selfhost';
        if (!selfHost && stored === LEGACY_MANAGED_SERVER_URL) {
            setStorageItem('serverUrl', MANAGED_SERVER_URL);
            return MANAGED_SERVER_URL;
        }
        return (stored || MANAGED_SERVER_URL).replace(/\/$/, '');
    }

    function getWsUrl() {
        let base = getServerUrl();
        if (base.startsWith('https://')) base = base.replace('https://', 'wss://');
        else if (base.startsWith('http://')) base = base.replace('http://', 'ws://');
        else if (!base.startsWith('ws')) base = 'wss://' + base;
        return base.replace(/\/$/, '') + '/ws';
    }

    function getRoomId() {
        return getStorageItem('roomId') || '';
    }

    function getAccessToken() {
        return getStorageItem('accessToken') || '';
    }

    function getApiKey() {
        return getStorageItem('apiKey') || '';
    }

    function getClientType() {
        return 'dock';
    }

    function onCommand(fn) {
        if (typeof fn === 'function') commandHandlers.push(fn);
    }

    function onState(fn) {
        if (typeof fn === 'function') stateHandlers.push(fn);
    }

    function onPresence(fn) {
        if (typeof fn === 'function') presenceHandlers.push(fn);
    }

    function dispatchCommand(msg) {
        if (!msg || msg.source === 'dock') return;
        if (!isJoined) {
            console.warn('cloudRelay: command ignored (not joined):', msg.action);
            return;
        }
        commandQueue = commandQueue.then(function () {
            return dispatchOneCommand(msg);
        }, function () {
            return dispatchOneCommand(msg);
        });
        commandQueue.catch(function (err) {
            console.error('cloudRelay command handler error', err);
        });
    }

    function dispatchOneCommand(msg) {
        replaying = true;
        const pending = [];
        try {
            for (const fn of commandHandlers) {
                pending.push(Promise.resolve(fn(msg.action, msg.payload || {}, msg)));
            }
        } catch (err) {
            replaying = false;
            throw err;
        }
        return Promise.all(pending).catch(function (err) {
            console.error('cloudRelay command handler error', err);
        }).finally(function () {
            replaying = false;
        });
    }

    function dispatchState(state) {
        lastState = state || {};
        for (const fn of stateHandlers) {
            fn(lastState);
        }
    }

    function sendRaw(obj) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(obj));
            return true;
        }
        return false;
    }

    function getInstanceKey() {
        return new URLSearchParams(window.location.search).get('instance') || 'default';
    }

    function sendJoin() {
        const roomId = getRoomId();
        const apiKey = getApiKey();
        const token = getAccessToken();
        const msg = {
            type: 'join',
            client: getClientType(),
            // Cloud room identity is the OBS Dock Key; instance_id is local metadata only.
            instance_id: getInstanceKey(),
        };
        if (getClientType() === 'dock') {
            if (!apiKey) {
                console.warn('cloudRelay: dock requires api_key (OBS Dock Key)');
                return false;
            }
            msg.api_key = apiKey;
            if (token) msg.access_token = token;
            // Release version from control_panel.html (versionNum) for admin upgrade tracking.
            const dockVersion = (typeof versionNum !== 'undefined' && versionNum)
                ? String(versionNum).trim()
                : (typeof window !== 'undefined' && window.versionNum
                    ? String(window.versionNum).trim()
                    : '');
            if (dockVersion) msg.client_version = dockVersion;
            const sessionId = getOrCreateDockClientSessionId(apiKey);
            if (sessionId) msg.client_session_id = sessionId;
            if (joinWithTakeover) {
                msg.takeover = true;
                joinWithTakeover = false;
            }
            // Room is assigned from the Dock Key on the server; do not send a cached UUID.
        } else if (token) {
            msg.access_token = token;
            if (roomId) msg.room_id = roomId;
        } else if (apiKey) {
            msg.api_key = apiKey;
            if (roomId) msg.room_id = roomId;
        } else {
            console.warn('cloudRelay: no access_token or api_key');
            return false;
        }
        return sendRaw(msg);
    }

    function getOrCreateDockClientSessionId(apiKey) {
        const key = String(apiKey || '').trim();
        if (!key) return '';
        const storageKey = 'dock:' + key.slice(0, 24);
        if (typeof sessionStorage === 'undefined') return newClientSessionId();
        const fullKey = 'cuesport_client_session:' + storageKey;
        try {
            let id = sessionStorage.getItem(fullKey);
            if (!id) {
                id = newClientSessionId();
                sessionStorage.setItem(fullKey, id);
            }
            return id;
        } catch (_) {
            return newClientSessionId();
        }
    }

    function newClientSessionId() {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
        return 'dock-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    }

    function sendEvent(payload) {
        if (!isJoined || replaying) return false;
        return sendRaw({
            type: 'event',
            room_id: getRoomId(),
            payload: payload,
            source: 'dock',
            ts: new Date().toISOString(),
        });
    }

    function sendCommand(action, payload) {
        if (!isJoined) return false;
        return sendRaw({
            type: 'command',
            room_id: getRoomId(),
            action: action,
            payload: payload || {},
            source: 'dock',
            ts: new Date().toISOString(),
        });
    }

    /** Read dock storage (instance-aware) — not cloudRelay_ prefixed keys */
    function dockStorage(key, fallback) {
        if (typeof window.getStorageItem === 'function') {
            const v = window.getStorageItem(key);
            return v != null ? v : fallback;
        }
        const instanceId = new URLSearchParams(window.location.search).get('instance') || '';
        const prefixed = instanceId ? `${instanceId}_${key}` : key;
        const v = localStorage.getItem(prefixed);
        return v != null ? v : fallback;
    }

    function imageFileName(img) {
        if (!img || !img.getAttribute('src')) return '';
        const raw = img.getAttribute('src') || '';
        try {
            return decodeURIComponent(raw.split('/').pop().split('?')[0]);
        } catch (_) {
            return '';
        }
    }

    function computeRackBreakerPromptEnabled() {
        if (typeof window.isRackBreakerPromptEnabled === 'function') {
            return window.isRackBreakerPromptEnabled();
        }
        const bothPlayers =
            dockStorage('usePlayer1', 'no') === 'yes' &&
            dockStorage('usePlayer2', 'no') === 'yes';
        if (!bothPlayers) {
            return false;
        }
        const type = dockStorage('gameType', 'game1') || 'game1';
        return type === 'game1' || type === 'game2' || type === 'game3' ||
            type === 'game4' || type === 'game5' || type === 'game6' ||
            type === 'game7' || type === 'game8';
    }

    function computeBallTrackerVisible() {
        if (typeof window.isBallTrackerControlsVisible === 'function') {
            return window.isBallTrackerControlsVisible();
        }
        if (dockStorage('enableBallTracker', 'no') !== 'yes') {
            return false;
        }
        return dockStorage('usePlayer1', 'no') === 'yes' &&
            dockStorage('usePlayer2', 'no') === 'yes' &&
            dockStorage('scoreDisplay', 'yes') === 'yes';
    }

    function computePlayerSlotPickerVisible(ballTrackerVisible, rackBreakerPromptEnabled) {
        if (!ballTrackerVisible) {
            return false;
        }
        return dockStorage('usePlayerToggle', 'no') === 'yes' || rackBreakerPromptEnabled;
    }

    function computeAwaitingBreaker(hasRackBreaker, gameScoringLocked) {
        const tracker = document.getElementById('ballTrackerDiv');
        if (tracker && tracker.classList.contains('ball-tracker-awaiting-breaker')) {
            return true;
        }
        if (gameScoringLocked || hasRackBreaker) {
            return false;
        }
        if (typeof window.isRackBreakerBallGridLockEnabled === 'function' &&
            typeof window.getRackBreakerSlot === 'function') {
            return window.isRackBreakerBallGridLockEnabled() && !window.getRackBreakerSlot();
        }
        const rackBreakerPromptEnabled = computeRackBreakerPromptEnabled();
        return dockStorage('enableBallTracker', 'no') === 'yes' &&
            rackBreakerPromptEnabled &&
            !hasRackBreaker;
    }

    function collectBallGridSnapshot() {
        if (typeof window.updateSnookerBallAvailability === 'function') {
            window.updateSnookerBallAvailability();
        }
        if (typeof window.updateScoringUndoButton === 'function') {
            window.updateScoringUndoButton();
        }
        const tracker = document.getElementById('ballTrackerDiv');
        const undoEl = document.getElementById('snookerUndoBtn');
        const snooker = typeof window.isSnookerBallMode === 'function' && window.isSnookerBallMode();
        const ballTrackerVisible = computeBallTrackerVisible();
        // Mobile remote: export balls whenever ball scoring is on (ignore Controls-tab noShow).
        const visible = !!ballTrackerVisible;
        const rackBreakerSlotRaw = dockStorage('rackBreakerSlot', '') || '';
        const hasRackBreaker = rackBreakerSlotRaw === '1' || rackBreakerSlotRaw === '2';
        const gameScoringLocked = typeof window.isGameScoringLocked === 'function'
            ? window.isGameScoringLocked()
            : !!(tracker && tracker.classList.contains('ball-tracker-locked'));
        const awaitingBreaker = computeAwaitingBreaker(hasRackBreaker, gameScoringLocked);
        const locked = !!(tracker && tracker.classList.contains('ball-tracker-locked')) ||
            (typeof window.isGameScoringLocked === 'function' && window.isGameScoringLocked());
        const balls = [];
        if (tracker) {
            tracker.querySelectorAll('.ball').forEach(function (el) {
                if (el.id === 'snookerUndoBtn' || el.id === 'poolFoulBtn' || el.id === 'poolRespotBtn') {
                    // Always include pool foul / respot controls for mobile (not object balls).
                    if (el.id === 'poolFoulBtn') {
                        balls.push({
                            id: el.id,
                            file: imageFileName(el.querySelector('img')),
                            title: 'Foul',
                            hidden: el.classList.contains('noShow'),
                            faded: false,
                            disabled: el.classList.contains('snooker-ball-disabled') ||
                                el.getAttribute('aria-disabled') === 'true',
                            foul: true,
                            respot: false,
                            freeball: false,
                        });
                    } else if (el.id === 'poolRespotBtn') {
                        balls.push({
                            id: el.id,
                            file: imageFileName(el.querySelector('img')) || 'respot-small.png',
                            title: 'Respot',
                            hidden: el.classList.contains('noShow'),
                            faded: false,
                            disabled: el.classList.contains('snooker-ball-disabled') ||
                                el.getAttribute('aria-disabled') === 'true',
                            foul: false,
                            respot: true,
                            freeball: false,
                        });
                    }
                    return;
                }
                const img = el.querySelector('img');
                const hidden = el.classList.contains('noShow') ||
                    el.classList.contains('snooker-spacer') ||
                    (img && img.style.display === 'none');
                balls.push({
                    id: el.id,
                    file: imageFileName(img),
                    title: el.getAttribute('title') || el.id,
                    hidden: !!hidden,
                    faded: el.classList.contains('faded'),
                    disabled: el.classList.contains('snooker-ball-disabled') ||
                        el.classList.contains('ball-win-cooldown') ||
                        el.getAttribute('aria-disabled') === 'true',
                    cooldown: el.classList.contains('ball-win-cooldown'),
                    clicked: el.classList.contains('snooker-ball-clicked'),
                    // Roles match control_panel SNOOKER_BALL_META — do not infer from title text.
                    foul: snooker && el.id === 'ball 11',
                    respot: false,
                    freeball: snooker && el.id === 'ball 10',
                });
            });
        }
        const undoDisabled = !undoEl ||
            undoEl.classList.contains('snooker-ball-disabled') ||
            undoEl.getAttribute('aria-disabled') === 'true' ||
            undoEl.classList.contains('noShow');
        let snookerFoulTargets = [];
        if (snooker) {
            if (typeof window.updateSnookerFoulTargetVisibility === 'function') {
                window.updateSnookerFoulTargetVisibility();
            }
            // Same availability rules as the dock foul modal (red only while reds remain).
            if (typeof window.getSnookerFoulTargetsForPublish === 'function') {
                snookerFoulTargets = window.getSnookerFoulTargetsForPublish() || [];
            } else {
                const foulContainer = document.getElementById('snookerFoulTargets');
                if (foulContainer) {
                    foulContainer.querySelectorAll('[data-foul]').forEach(function (el) {
                        if (el.classList.contains('noShow')) return;
                        const key = el.getAttribute('data-foul');
                        if (!key) return;
                        const img = el.querySelector('img');
                        snookerFoulTargets.push({
                            key: key,
                            file: imageFileName(img),
                            alt: (img && img.alt) ? img.alt : key,
                            points: typeof window.getSnookerFoulPointsForKey === 'function'
                                ? window.getSnookerFoulPointsForKey(key)
                                : undefined,
                        });
                    });
                }
            }
        }
        return {
            visible: visible,
            snooker: !!snooker,
            awaitingBreaker: awaitingBreaker,
            locked: locked,
            canUndo: !undoDisabled && visible,
            balls: balls,
            snookerFoulTargets: snookerFoulTargets,
            foulsP1: typeof window.getRackFouls === 'function'
                ? window.getRackFouls('1')
                : Math.max(0, parseInt(dockStorage('snookerFrameFoulsP1', '0') || '0', 10) || 0),
            foulsP2: typeof window.getRackFouls === 'function'
                ? window.getRackFouls('2')
                : Math.max(0, parseInt(dockStorage('snookerFrameFoulsP2', '0') || '0', 10) || 0),
            snookerCurrentBreak: snooker && typeof window.getSnookerCurrentBreak === 'function'
                ? window.getSnookerCurrentBreak()
                : 0,
            snookerPointsRemaining: snooker && typeof window.getSnookerPointsRemainingOnTable === 'function'
                ? window.getSnookerPointsRemainingOnTable()
                : 0,
            snookerScoreMargin: (function () {
                if (!snooker || typeof window.getSnookerScoreMargin !== 'function') {
                    return { diff: 0, remaining: 0, display: '0' };
                }
                const activeSlot = dockStorage('activePlayer', '1') || '1';
                const margin = window.getSnookerScoreMargin(activeSlot) || {};
                return {
                    diff: Number(margin.diff) || 0,
                    remaining: Number(margin.remaining) || 0,
                    display: margin.display != null ? String(margin.display) : '0',
                    showMargin: !!margin.showMargin,
                };
            })(),
            snookerBreakBalls: snooker && typeof window.getSnookerBreakBallsForPublish === 'function'
                ? window.getSnookerBreakBallsForPublish()
                : [],
        };
    }

    async function collectExtendedGameState(baseState) {
        const state = Object.assign({}, baseState || {});
        try {
            state.rackBreakerSlot = dockStorage('rackBreakerSlot', '') || '';
            state.activePlayer = dockStorage('activePlayer', '1') || '1';
            try {
                state.ballState = JSON.parse(dockStorage('ballState', '{}') || '{}');
            } catch (_) {
                state.ballState = {};
            }
            state.ballScoringEnabled = dockStorage('enableBallTracker', 'no') === 'yes';
            state.ballTrackerEnabled = baseState && baseState.ballTrackerEnabled === true
                ? true
                : state.ballScoringEnabled;
            const rackBreakerPromptEnabled = computeRackBreakerPromptEnabled();
            const rackBreakerSlotRaw = dockStorage('rackBreakerSlot', '') || '';
            const hasRackBreaker = rackBreakerSlotRaw === '1' || rackBreakerSlotRaw === '2';
            state.rackBreakerSlot = hasRackBreaker ? rackBreakerSlotRaw : '';
            state.gameScoringLocked = typeof window.isGameScoringLocked === 'function'
                ? window.isGameScoringLocked()
                : false;
            state.awaitingBreaker = computeAwaitingBreaker(hasRackBreaker, state.gameScoringLocked);
            state.breakerPromptVisible = typeof window.isPlayerSlotPickerBreakerMode === 'function'
                ? window.isPlayerSlotPickerBreakerMode()
                : (rackBreakerPromptEnabled && !hasRackBreaker);
            try {
                const lastWinner = typeof window.getLastRackWinnerSlot === 'function'
                    ? window.getLastRackWinnerSlot()
                    : (window.PlayerStats && typeof window.PlayerStats.getLastRackWinnerSlot === 'function'
                        ? window.PlayerStats.getLastRackWinnerSlot()
                        : null);
                state.lastRackWinnerSlot = lastWinner === '1' || lastWinner === '2' ? lastWinner : '';
            } catch (_) {
                state.lastRackWinnerSlot = '';
            }
            state.playerSlotPickerVisible = computePlayerSlotPickerVisible(
                computeBallTrackerVisible(),
                rackBreakerPromptEnabled
            );
            if (!state.playerSlotPickerVisible || !rackBreakerPromptEnabled) {
                state.playerSlotMode = 'off';
            } else if (hasRackBreaker) {
                state.playerSlotMode = 'active';
            } else if (state.gameScoringLocked && state.breakerPromptVisible) {
                state.playerSlotMode = 'match_locked';
            } else if (state.breakerPromptVisible) {
                state.playerSlotMode = 'breaker';
            } else {
                state.playerSlotMode = 'off';
            }
            state.obsConnected = dockStorage('isConnected', 'false') === 'true';
            // Stream tab / OBS socket available (OBS Remote Control and Replay Settings or live socket).
            state.replayEnabled = dockStorage('websocketEnabled', 'false') === 'true' || state.obsConnected;
            // Prefer storage; also trust control_panel Monitor / Instant Replay button labels.
            const monitorBtn = document.getElementById('btnMonitorGame');
            const instantBtn = document.getElementById('btnReplayClip');
            const monitoringFromStorage = dockStorage('isMonitoringActive', 'false') === 'true';
            const monitoringFromUi = !!(
                (monitorBtn && /stop\s*monitoring/i.test(monitorBtn.textContent || '')) ||
                (instantBtn && !instantBtn.classList.contains('noShow'))
            );
            state.monitoringActive = monitoringFromStorage || monitoringFromUi;
            // Mobile Stream tab: monitoring/clips stay hidden until OBS Remote Control and Replay Settings
            // (or monitoring is already running on the dock). Explicit Disable wins over
            // stale UI heuristics so the unlock section returns after Disable.
            const replayControlsStored = dockStorage('replayControlsEnabled', '');
            if (replayControlsStored === 'false') {
                state.replayControlsEnabled = false;
            } else {
                state.replayControlsEnabled = replayControlsStored === 'true' || state.monitoringActive;
            }
            state.replayPlaybackActive = typeof isReplayPlaybackActive === 'boolean'
                ? !!isReplayPlaybackActive
                : /replay\s*active/i.test((document.getElementById('btnMonitorGame') || {}).textContent || '');
            // replayHistory is stored without instance prefix (matches control_panel.js)
            // Entries may be legacy path strings or { path, label } objects.
            let replayHistory = [];
            try {
                const raw = localStorage.getItem('replayHistory');
                replayHistory = raw ? JSON.parse(raw) : [];
                if (!Array.isArray(replayHistory)) replayHistory = [];
            } catch (_) {
                replayHistory = [];
            }
            function replayEntryPath(entry) {
                if (typeof entry === 'string') return entry.trim();
                if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
                    return entry.path.trim();
                }
                return '';
            }
            function replayEntryDisplayLabel(entry, index) {
                if (entry && typeof entry === 'object' && typeof entry.label === 'string') {
                    const custom = entry.label.trim();
                    if (custom) return custom.slice(0, 20);
                }
                return 'Clip ' + (index + 1);
            }
            state.replayClipCount = replayHistory.filter(function (e) { return !!replayEntryPath(e); }).length;
            state.replayClips = [0, 1, 2, 3, 4].map(function (i) {
                if (replayEntryPath(replayHistory[i])) return true;
                const clipBtn = document.getElementById('prvReplayClip' + (i + 1));
                if (!clipBtn) return false;
                // control_panel sets display to inline-block when the slot has a clip
                return clipBtn.style.display === 'inline-block' ||
                    (clipBtn.style.display !== 'none' && !clipBtn.disabled && clipBtn.offsetParent !== null);
            });
            state.replayClipLabels = [0, 1, 2, 3, 4].map(function (i) {
                if (!state.replayClips[i]) return '';
                if (replayEntryPath(replayHistory[i])) {
                    return replayEntryDisplayLabel(replayHistory[i], i);
                }
                return 'Clip ' + (i + 1);
            });
            if (!state.replayClipCount) {
                state.replayClipCount = state.replayClips.filter(Boolean).length;
            }
            // Match control_panel updateCallGameButton: never call early once race is complete.
            state.canCallGame = !state.gameScoringLocked &&
                window.PlayerStats &&
                typeof window.PlayerStats.canCallGame === 'function' &&
                window.PlayerStats.canCallGame();
            state.canResetScores = typeof window.canResetOrEndMatch === 'function'
                ? window.canResetOrEndMatch()
                : true;
            if (!state.gameType) {
                state.gameType = dockStorage('gameType', 'game1') || 'game1';
            }
            state.ballSelection = dockStorage('ballSelection', 'american') || 'american';
            state.snookerGoldEnabled = dockStorage('snookerGoldEnabled', 'no') === 'yes';
            state.pointBased = dockStorage('pointBased', 'no');
            state.useBallSet = dockStorage('useBallSet', 'no') === 'yes';
            state.playerBallSet = dockStorage('playerBallSet', 'p1Open') || 'p1Open';
            try {
                const pendingRaw = dockStorage('pendingBallElection', '') || '';
                const pending = pendingRaw ? JSON.parse(pendingRaw) : null;
                state.pendingBallElection = pending && pending.suggestedSet ? pending : null;
            } catch (_) {
                state.pendingBallElection = null;
            }
            const gt = state.gameType || dockStorage('gameType', 'game1') || 'game1';
            if (gt === 'game1') {
                state.earlyGameBallEnabled = dockStorage('winOnBreakEnabled', 'no') === 'yes';
            } else if (gt === 'game2') {
                state.earlyGameBallEnabled = dockStorage('earlyGameBallEnabled9', 'no') === 'yes';
            } else if (gt === 'game3') {
                state.earlyGameBallEnabled = dockStorage('earlyGameBallEnabled10', 'no') === 'yes';
            } else {
                state.earlyGameBallEnabled = false;
            }
            state.snookerFreeBallOffered = dockStorage('snookerFreeBallOffered', 'no') === 'yes';
            state.snookerPhase = dockStorage('snookerPhase', 'red') || 'red';
            state.snookerRedsPotted = Math.min(15, Math.max(0,
                parseInt(dockStorage('snookerRedsPotted', '0') || '0', 10) || 0));
            state.snookerAfterFreeball = dockStorage('snookerAfterFreeball', 'no') === 'yes';
            state.dualScoreMode = typeof window.isDualScoreMode === 'function'
                ? window.isDualScoreMode()
                : (state.gameType === 'game5' || state.gameType === 'game6' || state.gameType === 'game8' ||
                    (state.gameType === 'game7' && (state.pointBased === 'yes' || dockStorage('pointBased', 'no') === 'yes')));
            state.primaryScoreLabel = typeof window.getPrimaryScoreSuffix === 'function'
                ? window.getPrimaryScoreSuffix()
                : (state.gameType === 'game8' ? 'Frames' : (state.gameType === 'game4' ? 'Balls' : 'Racks'));
            state.secondaryScoreLabel = typeof window.getSecondaryScoreSuffix === 'function'
                ? window.getSecondaryScoreSuffix()
                : (state.gameType === 'game8' ? 'Points' : 'Balls');
            state.raceLabel = state.gameType === 'game8' ? 'Best Of' : 'Race';
            function undoStackLen(key) {
                try {
                    const arr = JSON.parse(dockStorage(key, '[]') || '[]');
                    return Array.isArray(arr) ? arr.length : 0;
                } catch (_) {
                    return 0;
                }
            }
            const snookerMode = typeof window.isSnookerBallMode === 'function'
                ? window.isSnookerBallMode()
                : state.gameType === 'game8';
            state.canUndo = snookerMode
                ? (undoStackLen('snookerUndoStack') > 0 || undoStackLen('scoringUndoStack') > 0)
                : undoStackLen('scoringUndoStack') > 0;
            if (state.breakerPromptVisible) {
                state.canUndo = false;
            }
            state.ballGrid = collectBallGridSnapshot();
            state.ballGrid.awaitingBreaker = state.awaitingBreaker;
            state.ballGrid.locked = state.gameScoringLocked;
            state.ballGrid.canUndo = state.canUndo;
            state.ballGrid.snookerRedsPotted = state.snookerRedsPotted;
            // Match progress heuristics for mobile UI
            const p1 = Number(state.p1Score) || 0;
            const p2 = Number(state.p2Score) || 0;
            const p1b = Number(state.p1Balls) || 0;
            const p2b = Number(state.p2Balls) || 0;
            const ballsTouched = state.ballState && Object.keys(state.ballState).some((k) => state.ballState[k]);
            state.matchInProgress = !!(
                state.canCallGame ||
                state.gameScoringLocked ||
                state.rackBreakerSlot ||
                state.breakerPromptVisible ||
                ballsTouched ||
                p1 > 0 ||
                p2 > 0 ||
                p1b > 0 ||
                p2b > 0
            );
            state.instanceKey = getInstanceKey();
            if (typeof window.streamSharing?.getPromotionListingState === 'function') {
                const promo = window.streamSharing.getPromotionListingState();
                state.streamPromotionListed = !!promo.listed;
                state.obsStreaming = !!promo.obsStreaming;
                state.streamUrl = promo.listed ? (promo.streamUrl || '') : '';
            } else {
                state.streamPromotionListed = false;
                state.obsStreaming = false;
                state.streamUrl = '';
            }
            // Overlay career stats (same payload the browser source uses).
            try {
                state.overlayStatsMode = dockStorage('overlayStatsMode', '') || '';
                const overlayRaw = dockStorage('overlayStatsPayload', '');
                state.overlayStats = overlayRaw ? JSON.parse(overlayRaw) : null;
            } catch (_) {
                state.overlayStatsMode = '';
                state.overlayStats = null;
            }
        } catch (err) {
            console.warn('cloudRelay: extended state collection error', err);
        }
        return state;
    }

    let sendStateGeneration = 0;
    let pushStateTimer = null;

    function invalidatePendingState() {
        sendStateGeneration += 1;
    }

    async function sendState(baseState) {
        if (!isJoined) {
            if (isCloudReconnecting()) {
                pendingStateBase = baseState || collectDockScoreSnapshot();
                return true;
            }
            return false;
        }
        const localGen = ++sendStateGeneration;
        const state = await collectExtendedGameState(baseState);
        // Drop superseded publishes when a newer sendState started.
        if (localGen !== sendStateGeneration) {
            return false;
        }
        lastState = state;
        state.stateSeq = localGen;
        return sendRaw({
            type: 'state',
            room_id: getRoomId(),
            state: state,
            ts: new Date().toISOString(),
        });
    }

    function sendSession(action, payload) {
        const msg = {
            type: 'session',
            room_id: getRoomId(),
            action: action,
            payload: payload || {},
            ts: new Date().toISOString(),
        };
        if (isJoined) return sendRaw(msg);
        if (isCloudReconnecting()) {
            enqueueSession(msg);
            return true;
        }
        return false;
    }

    function clearOutboundQueues() {
        sessionQueue = [];
        pendingStateBase = null;
    }

    function enqueueSession(msg) {
        sessionQueue.push(msg);
        while (sessionQueue.length > SESSION_QUEUE_CAP) {
            sessionQueue.shift();
        }
    }

    function flushOutboundQueues() {
        if (!isJoined) return;
        const sessions = sessionQueue.slice();
        sessionQueue = [];
        for (let i = 0; i < sessions.length; i++) {
            const msg = sessions[i];
            msg.room_id = getRoomId() || msg.room_id;
            sendRaw(msg);
        }
        if (pendingStateBase) {
            const base = pendingStateBase;
            pendingStateBase = null;
            sendState(base);
        }
    }

    function clearGraceTimer() {
        if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
        reconnectGraceUntil = 0;
    }

    function beginReconnectGrace() {
        reconnectGraceUntil = Date.now() + GRACE_MS;
        if (graceTimer) clearTimeout(graceTimer);
        graceTimer = setTimeout(function () {
            graceTimer = null;
            reconnectGraceUntil = 0;
            // Grace expired while still disconnected — drop queued work and notify tabs.
            if (!isJoined) {
                clearOutboundQueues();
                updateCloudUI();
            }
        }, GRACE_MS);
    }

    function endReconnectGrace(options) {
        const dropQueues = !!(options && options.dropQueues);
        clearGraceTimer();
        if (dropQueues) clearOutboundQueues();
    }

    function isCloudReconnecting() {
        return !!(isEnabled && !isBlockedByServer && !isJoined && reconnectGraceUntil > Date.now());
    }

    /** Joined, or still within soft-UI reconnect grace. */
    function isCloudUsableForTabs() {
        return isCloudConnected() || isCloudReconnecting();
    }

    /** Sync score snapshot for cloud publish — avoids awaiting OBS getStreamUrl races. */
    function collectDockScoreSnapshot() {
        function scoreInt(key) {
            const n = parseInt(dockStorage(key, '0'), 10);
            return Number.isFinite(n) ? n : 0;
        }
        return {
            player1Name: dockStorage('p1NameCtrlPanel', '') || '',
            player2Name: dockStorage('p2NameCtrlPanel', '') || '',
            player1Id: (function () {
                const el = document.getElementById('p1Name');
                return el ? (el.getAttribute('data-player-id') || '') : '';
            }()),
            player2Id: (function () {
                const el = document.getElementById('p2Name');
                return el ? (el.getAttribute('data-player-id') || '') : '';
            }()),
            p1Score: scoreInt('p1ScoreCtrlPanel'),
            p2Score: scoreInt('p2ScoreCtrlPanel'),
            p1Balls: scoreInt('p1BallsCtrlPanel'),
            p2Balls: scoreInt('p2BallsCtrlPanel'),
            gameType: dockStorage('gameType', 'game1') || 'game1',
            raceInfo: dockStorage('raceInfo', '') || '',
            gameInfo: dockStorage('gameInfo', '') || '',
            pointBased: dockStorage('pointBased', 'no') || 'no',
            ballTrackerEnabled: dockStorage('enableBallTracker', 'no') === 'yes',
            timestamp: new Date().toISOString(),
        };
    }

    function pushDockStateSoon(delayMs) {
        if (pushStateTimer) clearTimeout(pushStateTimer);
        pushStateTimer = setTimeout(function () {
            pushStateTimer = null;
            // Prefer direct cloud publish with sync scores. Routing through
            // streamSharing.sendUpdate() awaits OBS getStreamUrl and often drops
            // monitoring/clip updates behind in-flight score publishes.
            if (isJoined || isCloudReconnecting()) {
                sendState(collectDockScoreSnapshot());
                return;
            }
            if (window.streamSharing && typeof window.streamSharing.sendUpdate === 'function') {
                window.streamSharing.sendUpdate();
            }
        }, delayMs == null ? 50 : delayMs);
    }

    function stopPing() {
        if (pingTimer) {
            clearInterval(pingTimer);
            pingTimer = null;
        }
    }

    function startPing() {
        stopPing();
        pingTimer = setInterval(function () {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            try {
                ws.send(JSON.stringify({ type: 'ping', ts: new Date().toISOString() }));
            } catch (_) { /* the close handler reconnects */ }
        }, PING_INTERVAL_MS);
    }

    function connect() {
        if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
            return;
        }
        if (isBlockedByServer) {
            alert(`CueSport Scoreboard Cloud blocked:\n${blockedReason || 'Access denied'}`);
            return;
        }
        if (!getRoomId()) {
            console.warn('cloudRelay: room will be assigned on join (Dock Key; instance metadata: ' + getInstanceKey() + ')');
        }
        if (!getApiKey()) {
            console.warn('cloudRelay: cannot connect without OBS Dock Key');
            return;
        }

        try {
            ws = new WebSocket(getWsUrl());
            ws.onopen = function () {
                reconnectAttempts = 0;
                isConnected = true;
                sendJoin();
                startPing();
            };
            ws.onmessage = function (event) {
                try {
                    const data = JSON.parse(event.data);
                    handleMessage(data);
                } catch (err) {
                    console.error('cloudRelay parse error', err);
                }
            };
            ws.onerror = function () {
                isConnected = false;
                isJoined = false;
            };
            ws.onclose = function () {
                stopPing();
                isConnected = false;
                isJoined = false;
                if (isBlockedByServer || seatConflictActive) {
                    endReconnectGrace({ dropQueues: true });
                    updateCloudUI();
                    return;
                }
                if (isEnabled && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                    beginReconnectGrace();
                    const delay = Math.min(
                        INITIAL_RECONNECT_DELAY * Math.pow(2, reconnectAttempts),
                        MAX_RECONNECT_DELAY
                    );
                    reconnectAttempts++;
                    reconnectTimer = setTimeout(connect, delay);
                    updateCloudUI();
                    return;
                }
                // Reconnect budget exhausted — hard offline for tabs.
                endReconnectGrace({ dropQueues: true });
                updateCloudUI();
            };
        } catch (err) {
            console.error('cloudRelay connect error', err);
        }
    }

    /**
     * Account stats over the authenticated room WebSocket (no HTTP/CORS).
     * Preferred for OBS docks loaded from file://.
     */
    function requestStats(limit) {
        return new Promise(function (resolve, reject) {
            if (!isCloudConnected()) {
                reject(new Error('Not connected to CueSport Scoreboard Cloud'));
                return;
            }
            const requestId = 'stats_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
            const timer = setTimeout(function () {
                pendingStats.delete(requestId);
                reject(new Error('Stats request timed out'));
            }, 15000);
            pendingStats.set(requestId, { resolve: resolve, reject: reject, timer: timer });
            const ok = sendRaw({
                type: 'stats',
                request_id: requestId,
                limit: limit || 5000,
            });
            if (!ok) {
                clearTimeout(timer);
                pendingStats.delete(requestId);
                reject(new Error('WebSocket not open'));
            }
        });
    }

    function handleMessage(data) {
        if (data.type === 'pong') return;
        if (data.type === 'joined') {
            isJoined = true;
            seatConflictActive = false;
            endReconnectGrace({ dropQueues: false });
            if (data.room_id) setStorageItem('roomId', data.room_id);
            dockRole = data.role || null;
            dockPermissions = data.permissions || null;
            if (data.state) dispatchState(data.state);
            if (window.cloudCommands && typeof window.cloudCommands.initCloudCommands === 'function') {
                window.cloudCommands.initCloudCommands();
            }
            flushOutboundQueues();
            updateCloudUI();
            // Push authoritative dock snapshot to room (mobile + DB)
            pushDockStateSoon();
            return;
        }
        if (data.type === 'role_updated') {
            dockRole = data.role || null;
            dockPermissions = data.permissions || null;
            try {
                window.dispatchEvent(new CustomEvent('cloudRelayRoleChange', {
                    detail: { role: dockRole, permissions: dockPermissions },
                }));
            } catch (_) { /* ignore */ }
            updateCloudUI();
            return;
        }
        if (data.type === 'stats') {
            const pending = data.request_id ? pendingStats.get(data.request_id) : null;
            if (pending) {
                clearTimeout(pending.timer);
                pendingStats.delete(data.request_id);
                if (data.ok === false) {
                    pending.reject(new Error(data.error || 'Stats failed'));
                } else {
                    pending.resolve({
                        players: Array.isArray(data.players) ? data.players : [],
                        matches: Array.isArray(data.matches) ? data.matches : [],
                        summary: data.summary || null,
                        tables: Array.isArray(data.tables) ? data.tables : [],
                        role: data.role || null,
                        permissions: data.permissions || null,
                    });
                    if (data.permissions) dockPermissions = data.permissions;
                    if (data.role != null) dockRole = data.role;
                }
            }
            return;
        }
        if (data.type === 'error') {
            if (pendingStats.size) {
                for (const pending of pendingStats.values()) {
                    clearTimeout(pending.timer);
                    pending.reject(new Error(data.message || data.code || 'Cloud error'));
                }
                pendingStats.clear();
            }
            if (data.code === 'api_key_in_use') {
                applySeatConflict(data.message);
                console.error('cloudRelay error:', data.code, data.message);
                if (typeof alert === 'function') {
                    alert(`CueSport Scoreboard Cloud: ${data.message || data.code}`);
                }
                return;
            }
            if (
                data.code === 'subscription_required' ||
                data.code === 'invalid_api_key' ||
                data.code === 'api_key_revoked' ||
                data.code === 'dock_key_required' ||
                data.code === 'room_deleted' ||
                data.code === 'room_limit'
            ) {
                // Hard auth errors — stop reconnect fighting and sync dock UI.
                applyServerBlock(data.message);
            }
            console.error('cloudRelay error:', data.code, data.message);
            // unknown_type is often a version skew (e.g. new dock vs old server) — don't alert.
            if (data.code !== 'unknown_type' && typeof alert === 'function') {
                alert(`CueSport Scoreboard Cloud: ${data.message || data.code}`);
            }
            return;
        }
        if (data.type === 'command') {
            dispatchCommand(data);
            return;
        }
        if (data.type === 'state') {
            dispatchState(data.state);
            return;
        }
        if (data.type === 'presence') {
            const clients = data.clients || [];
            for (const fn of presenceHandlers) fn(clients);
            // When a mobile/guest client joins, enable Ball Scoring if needed and refresh state.
            handlePresenceForControlClients(clients);
            return;
        }
    }

    function disconnect() {
        stopPing();
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        endReconnectGrace({ dropQueues: true });
        if (ws) {
            try {
                ws.onopen = null;
                ws.onmessage = null;
                ws.onerror = null;
                ws.onclose = null;
                if (ws.readyState === WebSocket.OPEN) {
                    try { ws.send(JSON.stringify({ type: 'disconnect' })); } catch (_) { /* ignore */ }
                }
                if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                    ws.close();
                }
            } catch (_) { /* ignore */ }
        }
        ws = null;
        isConnected = false;
        isJoined = false;
        hadControlClient = false;
        dockRole = null;
        dockPermissions = null;
        updateCloudUI();
    }

    function clearBlockedState() {
        isBlockedByServer = false;
        blockedReason = null;
        seatConflictActive = false;
    }

    /** Drop the live socket without toggling Cloud enabled / credentials. */
    function abortLiveSocket({ exhaustReconnect = false } = {}) {
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (exhaustReconnect) reconnectAttempts = MAX_RECONNECT_ATTEMPTS;
        else reconnectAttempts = 0;
        endReconnectGrace({ dropQueues: true });
        if (ws) {
            try { ws.onclose = null; } catch (_) { /* ignore */ }
            try { ws.onerror = null; } catch (_) { /* ignore */ }
            try { ws.onmessage = null; } catch (_) { /* ignore */ }
            try { ws.onopen = null; } catch (_) { /* ignore */ }
            try {
                if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
            } catch (_) { /* ignore */ }
            ws = null;
        }
        isConnected = false;
        isJoined = false;
        hadControlClient = false;
    }

    /**
     * Soft seat conflict: keep Cloud enabled + credentials, stop reconnect loop,
     * and expose Take over so the operator can displace the other dock.
     */
    function applySeatConflict(message) {
        seatConflictActive = true;
        isBlockedByServer = false;
        blockedReason = message || API_KEY_IN_USE_FALLBACK;
        abortLiveSocket({ exhaustReconnect: true });
        updateCloudUI();
    }

    const API_KEY_IN_USE_FALLBACK =
        'This OBS Dock Key is already in use by another dock. Use Take over if this is your dock.';

    /** Operator-confirmed displace of the other dock holding this key. */
    function takeoverDockSeat() {
        if (!getApiKey()) {
            alert('Paste an OBS Dock Key before taking over.');
            return;
        }
        if (!window.confirm('Take over this Dock Key? The other dock using it will be disconnected.')) {
            return;
        }
        clearBlockedState();
        joinWithTakeover = true;
        reconnectAttempts = 0;
        isEnabled = true;
        setStorageItem('enabled', 'true');
        disconnect();
        connect();
        updateCloudUI();
    }

    /** Disable Cloud, kill the socket, and show Blocked / toggle off. */
    function applyServerBlock(message) {
        seatConflictActive = false;
        isBlockedByServer = true;
        blockedReason = message || 'Access denied';
        setStorageItem('enabled', 'false');
        isEnabled = false;
        abortLiveSocket({ exhaustReconnect: false });
        updateCloudUI();
    }

    function setEnabled(enabled) {
        isEnabled = !!enabled;
        setStorageItem('enabled', isEnabled ? 'true' : 'false');
        if (isEnabled) {
            // Allow retry after a previous invalid-key block without a full page refresh.
            clearBlockedState();
            reconnectAttempts = 0;
            connect();
        } else {
            disconnect();
        }
        updateCloudUI();
    }

    function isCloudEnabled() {
        return isEnabled;
    }

    function isCloudConnected() {
        return isConnected && isJoined;
    }

    function getLastState() {
        return lastState;
    }

    /**
     * Update dock cloud credentials. Clears blocked status and drops any live
     * socket so the next connect/join cannot reuse a stale key or room.
     */
    function setCredentials({ serverUrl, roomId, accessToken, apiKey }) {
        if (serverUrl != null) setStorageItem('serverUrl', serverUrl);
        if (accessToken != null) setStorageItem('accessToken', accessToken);
        if (apiKey != null) {
            const prevKey = getStorageItem('apiKey') || '';
            setStorageItem('apiKey', apiKey);
            // New Dock Key → drop cached room so join is resolved from the key.
            if (roomId === undefined && String(apiKey) !== String(prevKey)) {
                setStorageItem('roomId', '');
            }
        }
        if (roomId != null) setStorageItem('roomId', roomId);
        clearBlockedState();
        reconnectAttempts = 0;
        const wasEnabled = isEnabled;
        disconnect();
        if (wasEnabled) {
            connect();
        } else {
            updateCloudUI();
        }
    }

    function clearSession() {
        setStorageItem('accessToken', '');
        setStorageItem('apiKey', '');
        setStorageItem('roomId', '');
        setStorageItem('signedInEmail', '');
        setStorageItem('enabled', 'false');
        isEnabled = false;
        clearBlockedState();
        reconnectAttempts = 0;
        disconnect();
    }

    function updateCloudUI() {
        const statusEl = document.getElementById('cloudRelayStatus');
        const toggle = document.getElementById('cloudRelayToggle');
        const takeoverBtn = document.getElementById('cloudDockTakeoverBtn');
        const reconnecting = isCloudReconnecting();
        if (statusEl) {
            if (isBlockedByServer) statusEl.textContent = 'Blocked';
            else if (seatConflictActive) statusEl.textContent = 'In use';
            else if (isCloudConnected()) statusEl.textContent = 'Connected';
            else if (reconnecting) statusEl.textContent = 'Reconnecting…';
            else if (isEnabled) statusEl.textContent = 'Connecting…';
            else statusEl.textContent = 'Off';
            const roomId = isCloudConnected() ? getRoomId() : '';
            if (roomId) {
                statusEl.title = `OBS Dock UUID: ${roomId}`;
            } else if (seatConflictActive && blockedReason) {
                statusEl.title = blockedReason;
            } else {
                statusEl.removeAttribute('title');
            }
        }
        if (takeoverBtn) {
            takeoverBtn.classList.toggle('noShow', !seatConflictActive);
        }
        if (toggle) toggle.checked = isEnabled;
        try {
            window.dispatchEvent(new CustomEvent('cloudRelayStateChange', {
                detail: {
                    connected: isCloudConnected(),
                    enabled: isEnabled,
                    reconnecting: reconnecting,
                    usable: isCloudUsableForTabs(),
                },
            }));
        } catch (_) { /* ignore */ }
        if (window.streamSharing && typeof window.streamSharing.refreshUi === 'function') {
            window.streamSharing.refreshUi();
        }
        const emailEl = document.getElementById('cloudSignedInEmail');
        const statusSep = document.getElementById('cloudStatusSep');
        if (emailEl) {
            const email = getStorageItem('signedInEmail') || '';
            emailEl.textContent = email ? `Signed in: ${email}` : '';
            emailEl.classList.toggle('noShow', !email);
            if (statusSep) statusSep.classList.toggle('noShow', !email);
        }
    }

    function hasCredentials() {
        // Dock seats require an OBS Dock Key (JWT alone is not enough).
        return !!getApiKey();
    }

    function init() {
        isEnabled = getStorageItem('enabled') === 'true';
        if (isEnabled && getApiKey()) {
            connect();
        }
        updateCloudUI();
    }

    window.cloudRelay = {
        connect,
        disconnect,
        sendEvent,
        sendState,
        sendCommand,
        sendSession,
        requestStats,
        setEnabled,
        isConnected: isCloudConnected,
        isUsableForTabs: isCloudUsableForTabs,
        isReconnecting: isCloudReconnecting,
        isEnabled: isCloudEnabled,
        getLastState,
        setCredentials,
        clearSession,
        onCommand,
        onState,
        onPresence,
        pushDockStateSoon,
        invalidatePendingState,
        get replaying() { return replaying; },
        hasCredentials,
        ensureBallScoringForMobileControl,
        init,
        updateCloudUI,
        takeoverDockSeat,
        getServerUrl,
        getRoomId,
        getAccessToken,
        getApiKey,
        getRole: function () { return dockRole; },
        getPermissions: function () { return dockPermissions; },
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
