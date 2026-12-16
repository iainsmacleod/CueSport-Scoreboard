'use strict';
// CueSport ScoreBoard is a modified version of G4ScoreBoard by Iain MacLeod. The purpose of this modification was to simplify and enhance the UI/UX for users.
// I have removed the Salotto logo, as I myself have not asked for permission to use - but if you choose to use it, it can be uploaded as a custom logo.
// This implementation now uses 5 custom logos, 2 associated with players, and 3 for a slideshow functionality.

//  G4ScoreBoard addon for OBS version 1.6.0 Copyright 2022-2023 Norman Gholson IV
//  https://g4billiards.com http://www.g4creations.com
//  this is a purely javascript/html/css driven scoreboard system for OBS Studio
//  free to use and modify and use as long as this copyright statment remains intact. 
//  Salotto logo is the copyright of Salotto and is used with their permission.
//  for more information about Salotto please visit https://salotto.app

// Declared here (strict mode) — also assigned from control_panel_post.js after load.
var p1namemsg;
var p2namemsg;
var p1ScoreValue;
var p2ScoreValue;
var c1value;
var c2value;
var playerx;
var pColormsg;
var racemsg;
var gamemsg;
var tev;
var timerIsRunning;
var countDownTime;
var playerNumber;
var msg;
var msg2;

//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////
// functions
//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////			
// Get instance from URL or use 'default'
const urlParams = new URLSearchParams(window.location.search);
const INSTANCE_ID = urlParams.get('instance') || '';
// BroadcastChannels must exist before any control_panel API runs (post.js loads at end of body).
var bc = new BroadcastChannel(`main_${INSTANCE_ID}`);
var bcr = new BroadcastChannel(`recv_${INSTANCE_ID}`);
// Create OBSWebSocket client instance
const obs = new OBSWebSocket();
// Track readiness (post-Identify)
let isObsReady = false;
// UI button click handlers, async and awaiting hotkey dispatch
// Initialize from localStorage - use getStorageItem for consistency with prefix handling
let isMonitoringActive = getStorageItem('isMonitoringActive') === 'true' || false;
let isConnected = getStorageItem('isConnected') === 'true' || false;
const REPLAY_CLIP_LABEL_MAX = 20;

function normalizeReplayEntry(entry) {
    if (typeof entry === 'string') {
        const path = entry.trim();
        return path ? { path: path, label: '' } : null;
    }
    if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
        const path = entry.path.trim();
        if (!path) return null;
        const label = typeof entry.label === 'string'
            ? entry.label.trim().slice(0, REPLAY_CLIP_LABEL_MAX)
            : '';
        return { path: path, label: label };
    }
    return null;
}

function loadReplayHistory() {
    let raw;
    try {
        raw = JSON.parse(localStorage.getItem('replayHistory')) || [];
    } catch (_) {
        raw = [];
    }
    if (!Array.isArray(raw)) raw = [];
    return raw.map(normalizeReplayEntry).filter(Boolean);
}

function saveReplayHistory(history) {
    const normalized = (history || []).map(normalizeReplayEntry).filter(Boolean);
    localStorage.setItem('replayHistory', JSON.stringify(normalized));
    return normalized;
}

function sanitizeReplayClipLabel(label) {
    if (label == null) return '';
    return String(label).trim().slice(0, REPLAY_CLIP_LABEL_MAX);
}

function getReplayClipDisplayLabel(entry, index) {
    const custom = entry && typeof entry.label === 'string' ? entry.label.trim() : '';
    return custom || ('Clip ' + (index + 1));
}

let replayHistory = loadReplayHistory();
/** True while an Instant Replay / historic clip is playing in OBS (monitor button → Replay Active). */
let isReplayPlaybackActive = false;

function toggleReplayClipsVisibility() {
    const replayClips = document.getElementById("replayClips");
    const playButtons = replayClips.querySelectorAll("button.clip-button");

    const hasVisibleClip = Array.from(playButtons).some(btn => btn.style.display === "inline-block");
    const connected = getStorageItem("isConnected") !== "false";

    replayClips.classList.toggle("noShow", !connected || !hasVisibleClip);
}

function getBallTrackerPanel() {
    return document.getElementById("ballTrackerDiv");
}

function isBallTrackerControlsVisible() {
    if (!isScoreDisplayEnabled()) {
        return false;
    }
    const checkbox = document.getElementById("ballTrackerCheckbox");
    return !!(checkbox && checkbox.checked);
}

function syncPlayerTrackingSectionHeader() {
    const block = document.getElementById("playerTrackingBlock");
    if (block) {
        block.classList.toggle("noShow", !isBallTrackerControlsVisible());
    }
}

function syncControlsTabLayout() {
    syncBallSetSettingsVisibility();

    const showTracker = isBallTrackerControlsVisible();
    const panel = getBallTrackerPanel();
    if (panel) {
        panel.classList.toggle("noShow", !showTracker);
    }
    syncPlayerTrackingSectionHeader();

    if (showTracker) {
        syncRackBreakerPlayerToggleVisibility();
    } else {
        const playerToggle = document.getElementById("playerToggle");
        if (playerToggle) {
            playerToggle.classList.add("noShow");
        }
    }

    syncBallSetControlsVisibility();
    if (typeof updateScoringUndoButton === "function") {
        updateScoringUndoButton();
    }
}

function updatePlayerBallControlVisibility() {
    syncControlsTabLayout();
}

// Show/hide Replay Controls based on configuration
function updateReplayControlsVisibility() {
    const replaySectionHeader = document.getElementById('replayLabel');
    const replayControlsDiv = document.getElementById('replay-controls');
    // Always show replay controls; configuration alerts fire when buttons are used
    replaySectionHeader.classList.remove('noShow');
    replayControlsDiv.classList.remove('noShow');
}

// Initialize control panel UI on load
document.addEventListener("DOMContentLoaded", function () {
    // In your initialization code
    loadReplaySources();
    updateReplayControlsVisibility();
    updateReplayButtonsVisibility();
    updateReplaySourceSettingsVisibility();
    updatePlayerBallControlVisibility();
    initControlPanelTooltips();
});

document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape" && event.key !== "Esc") {
        return;
    }
    if (!isScoringPickerOpen()) {
        return;
    }
    event.preventDefault();
    closeScoringPickers();
});

/**
 * Position a fixed tooltip inside the viewport: prefer above the anchor,
 * flip below if needed, and clamp horizontally so it never widens the tab.
 */
function positionFixedTooltip(tip, anchor) {
    if (!tip || !anchor) {
        return;
    }
    const gap = 6;
    const pad = 8;
    const anchorRect = anchor.getBoundingClientRect();

    // Reset placement so measurement uses natural size within max-width
    tip.style.top = "0px";
    tip.style.left = "0px";
    tip.classList.remove("tooltip-below");

    const tipRect = tip.getBoundingClientRect();
    const tipWidth = tipRect.width || tip.offsetWidth || 0;
    const tipHeight = tipRect.height || tip.offsetHeight || 0;

    let top = anchorRect.top - tipHeight - gap;
    if (top < pad) {
        top = anchorRect.bottom + gap;
        tip.classList.add("tooltip-below");
    }
    if (top + tipHeight > window.innerHeight - pad) {
        top = Math.max(pad, window.innerHeight - pad - tipHeight);
    }

    let left = anchorRect.left + (anchorRect.width / 2) - (tipWidth / 2);
    const maxLeft = window.innerWidth - pad - tipWidth;
    left = Math.min(Math.max(pad, left), Math.max(pad, maxLeft));

    tip.style.top = Math.round(top) + "px";
    tip.style.left = Math.round(left) + "px";
    tip.style.bottom = "auto";
    tip.style.right = "auto";
    tip.style.margin = "0";
    tip.style.transform = "none";
}

function initControlPanelTooltips() {
    const wraps = document.querySelectorAll(".tooltip");
    wraps.forEach(function (wrap) {
        const tip = wrap.querySelector(".tooltiptext");
        if (!tip || wrap._tooltipBound) {
            return;
        }
        wrap._tooltipBound = true;

        const reposition = function () {
            positionFixedTooltip(tip, wrap);
        };

        wrap.addEventListener("mouseenter", reposition);
        wrap.addEventListener("focusin", reposition);
    });

    const refreshOpen = function () {
        document.querySelectorAll(".tooltip:hover").forEach(function (wrap) {
            const tip = wrap.querySelector(".tooltiptext");
            if (tip) {
                positionFixedTooltip(tip, wrap);
            }
        });
    };
    window.addEventListener("resize", refreshOpen);
    window.addEventListener("scroll", refreshOpen, true);
}

/** Switch dock tabs without requiring a click event (e.g. Clear Game → Setup). */
function selectControlPanelTab(tabName) {
    if (!tabName || !document.getElementById(tabName)) return false;
    if (tabName === "StatsSettings" &&
        typeof window.isStatsTabAvailable === "function" &&
        !window.isStatsTabAvailable()) {
        return false;
    }
    var i, tabcontent, tablinks;
    tabcontent = document.getElementsByClassName("tabcontent");
    for (i = 0; i < tabcontent.length; i++) {
        tabcontent[i].style.display = "none";
    }
    tablinks = document.getElementsByClassName("tablinks");
    for (i = 0; i < tablinks.length; i++) {
        tablinks[i].className = tablinks[i].className.replace(" active", "");
    }
    document.getElementById(tabName).style.display = "block";
    var tabButton = document.getElementById(getTabButtonId(tabName));
    if (tabButton) {
        tabButton.className += " active";
    }
    setStorageItem("lastSelectedTab", tabName);
    if (tabName === "GeneralSettings") {
        refreshLocalStorageUsage();
    }
    if (tabName === "RemoteSettings" && typeof window.onRemoteTabShown === "function") {
        window.onRemoteTabShown();
    } else if (typeof window.hideRemoteDetailsForPrivacy === "function") {
        window.hideRemoteDetailsForPrivacy();
    }
    return true;
}

function formatStorageBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(2) + " MB";
}

function measureLocalStorageBytes() {
    let total = 0;
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;
            const value = localStorage.getItem(key) || "";
            // UTF-16 code units (DOMString) — typical browser accounting for localStorage.
            total += (key.length + value.length) * 2;
        }
    } catch (err) {
        console.warn("Could not measure localStorage:", err);
    }
    return total;
}

async function refreshLocalStorageUsage() {
    const body = document.getElementById("localStorageUsageBody");
    if (!body) return;
    body.textContent = "Measuring…";

    const lines = [];
    const localBytes = measureLocalStorageBytes();
    lines.push("Instance Settings / localStorage: " + formatStorageBytes(localBytes));

    try {
        if (window.PlayerStats && typeof window.PlayerStats.estimateStatsStorage === "function") {
            const stats = await window.PlayerStats.estimateStatsStorage();
            lines.push(
                "Player stats (IndexedDB, approx.): " + formatStorageBytes(stats.bytes) +
                " — " + stats.players + " player(s), " + stats.matches + " match(es)"
            );
        } else {
            lines.push("Player stats (IndexedDB): unavailable");
        }
    } catch (err) {
        console.warn("Could not measure IndexedDB stats:", err);
        lines.push("Player stats (IndexedDB): unavailable");
    }

    body.innerHTML = lines.map(function (line) {
        return "<div>" + line + "</div>";
    }).join("");
}

function openTab(evt, tabName) {
    if (tabName === "StatsSettings" &&
        typeof window.isStatsTabAvailable === "function" &&
        !window.isStatsTabAvailable()) {
        return;
    }
    selectControlPanelTab(tabName);
    if (evt && evt.currentTarget) {
        // selectControlPanelTab already marked the mapped button; keep click target in sync
        // when it is the same control (no-op if already active).
        if (evt.currentTarget.className.indexOf(" active") === -1) {
            evt.currentTarget.className += " active";
        }
    }
    console.log(`Last Stored Tab- ${tabName}`);
}

const TAB_BUTTON_BY_CONTENT = {
    GameInfo: "gameInfoTab",
    Controls: "controlsTab",
    Images: "imagesTab",
    StatsSettings: "statsTab",
    RemoteSettings: "remoteTab",
    GeneralSettings: "generalSettingsTab"
};

function getTabButtonId(tabContentId) {
    if (TAB_BUTTON_BY_CONTENT[tabContentId]) {
        return TAB_BUTTON_BY_CONTENT[tabContentId];
    }
    return tabContentId.charAt(0).toLowerCase() + tabContentId.slice(1) + "Tab";
}

document.addEventListener("DOMContentLoaded", function () {
    // Try to get the last selected tab from localStorage
    const lastSelectedTab = getStorageItem("lastSelectedTab");
    let tabToOpen = lastSelectedTab;

    // Replay/Share was retired into Settings.
    if (tabToOpen === "ReplaySettings") {
        tabToOpen = "GeneralSettings";
    }
    if (tabToOpen === "StatsSettings" &&
        typeof window.isStatsTabAvailable === "function" &&
        !window.isStatsTabAvailable()) {
        tabToOpen = "GameInfo";
    }

    if (tabToOpen && document.getElementById(tabToOpen)) {
        const tabButton = document.getElementById(getTabButtonId(tabToOpen));

        if (tabButton) {
            tabButton.click();
        } else {
            // Fallback to first tab if button not found
            document.querySelector(".tablinks").click();
        }
    } else {
        // Otherwise default to the first tab
        document.querySelector(".tablinks").click();
    }
});

function toggleAnimationSetting() {
    if (isSnookerBallMode()) {
        const checkbox = document.getElementById("winAnimation");
        if (checkbox) {
            checkbox.checked = false;
        }
        return;
    }
    if (!document.getElementById("winAnimation").checked) {
        setStorageItem("winAnimation", "no");
        console.log("Win animation disabled");
    } else if (document.getElementById("winAnimation").checked) {
        setStorageItem("winAnimation", "yes");
        console.log("Win animation enabled");
    }
}

function syncWinAnimationControls() {
    const winDiv = document.getElementById("winAnimationDiv");
    const checkbox = document.getElementById("winAnimation");
    if (!winDiv || !checkbox) {
        return;
    }
    const snookerMode = isSnookerBallMode();
    winDiv.classList.toggle("noShow", snookerMode);
    if (snookerMode) {
        checkbox.checked = false;
        checkbox.disabled = true;
        return;
    }
    checkbox.disabled = false;
    checkbox.checked = getStorageItem("winAnimation") === "yes";
}

function isDualScoreMode() {
    const type = getStorageItem("gameType");
    if (type === "game5" || type === "game6" || type === "game8") {
        return true;
    }
    return type === "game7" && getStorageItem("pointBased") === "yes";
}

function isStraightPool() {
    return getStorageItem("gameType") === "game4";
}

function isSnooker() {
    return getStorageItem("gameType") === "game8";
}

/** Bank / One Pocket — ball counters decide the rack (first to 8). */
function isPocketScoreGame() {
    const type = getStorageItem("gameType");
    return type === "game5" || type === "game6";
}

/** Straight / Bank / One Pocket — foul deducts 1 from the fouler's ball count. */
function isBallFoulPenaltyGame() {
    const type = getActiveGameType();
    return type === "game4" || type === "game5" || type === "game6";
}

/** One Pocket: the selected slot is who receives the next scored ball (not always the shooter). */
function usesScoringPlayerLabel() {
    return getActiveGameType() === "game6";
}

function getPlayerSlotRoleLabel() {
    return usesScoringPlayerLabel() ? "Scoring Player" : "Active Player";
}

/** 8 / 9 / 10-Ball — potting the game ball awards a rack. */
function isTrackerRackWinGame() {
    const type = getActiveGameType();
    return type === "game1" || type === "game2" || type === "game3";
}

/** All game types with both players — prompt for breaker at rack/frame start (when Ball Scoring is on). */
function isRackBreakerPromptEnabled() {
    const bothPlayers =
        getStorageItem("usePlayer1") === "yes" &&
        getStorageItem("usePlayer2") === "yes";
    if (!bothPlayers) {
        return false;
    }
    const type = getActiveGameType();
    return type === "game1" || type === "game2" || type === "game3" ||
        type === "game4" || type === "game5" || type === "game6" ||
        type === "game7" || type === "game8";
}

/** Ball Scoring on for 8/9/10 — lock the ball grid until a breaker is chosen. */
function isRackBreakerBallGridLockEnabled() {
    return getStorageItem("enableBallTracker") === "yes" && isRackBreakerPromptEnabled();
}

function getRackBreakerSlot() {
    const slot = getStorageItem("rackBreakerSlot");
    return slot === "1" || slot === "2" ? slot : null;
}

function isRackOpponentVisited() {
    return getStorageItem("rackOpponentVisited") === "yes";
}

/**
 * True while the breaker's first visit is still open: breaker is active, the
 * opponent has not taken the table, and no object balls are down yet.
 * Used so Win on Break / 8-restore only apply on the actual break — not after a dry break.
 */
function isEightBallOnBreakVisit() {
    if (countFadedObjectBalls() > 0) {
        return false;
    }
    const breaker = getRackBreakerSlot();
    if (!breaker) {
        // No breaker recorded — treat first-object 8 as the legacy break path.
        return true;
    }
    return getActivePlayerSlot() === breaker && !isRackOpponentVisited();
}

function setRackOpponentVisited(yes) {
    setStorageItem("rackOpponentVisited", yes ? "yes" : "no");
}

/** Non-breaker surrendered the table after their first visit (miss / foul / loss of turn). */
function isRackIncomingLostTurn() {
    return getStorageItem("rackIncomingLostTurn") === "yes";
}

function setRackIncomingLostTurn(yes) {
    setStorageItem("rackIncomingLostTurn", yes ? "yes" : "no");
}

function clearRackBreakerState(clearLastKnown) {
    setStorageItem("rackBreakerSlot", "");
    setRackOpponentVisited(false);
    setRackIncomingLostTurn(false);
    if (clearLastKnown) {
        setStorageItem("lastRackBreakerSlot", "");
    }
}

/** True when a rack/frame is visibly in progress (not a fresh rack awaiting breaker). */
function hasMidRackActivity() {
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    if (Object.keys(ballState).some(function (id) { return ballState[id]; })) {
        return true;
    }
    try {
        const owners = JSON.parse(getStorageItem("pocketBallOwners") || "{}");
        if (owners && Object.keys(owners).length > 0) {
            return true;
        }
    } catch (e) {
        /* ignore */
    }
    if (isPocketScoreGame() || (getActiveGameType() === "game7" && isDualScoreMode())) {
        const p1b = parseInt(getStorageItem("p1BallsCtrlPanel"), 10) || 0;
        const p2b = parseInt(getStorageItem("p2BallsCtrlPanel"), 10) || 0;
        if (p1b > 0 || p2b > 0) {
            return true;
        }
    }
    if (isSnookerBallMode()) {
        if ((parseInt(getStorageItem("snookerRedsPotted") || "0", 10) > 0)) {
            return true;
        }
        if ((parseInt(getStorageItem("snookerCurrentBreak") || "0", 10) > 0)) {
            return true;
        }
        const p1 = parseInt(getStorageItem("p1BallsCtrlPanel"), 10) || 0;
        const p2 = parseInt(getStorageItem("p2BallsCtrlPanel"), 10) || 0;
        if (p1 > 0 || p2 > 0) {
            return true;
        }
    }
    return false;
}

/** After refresh, restore breaker/active-player when a rack was already underway. */
function resumeRackBreakerAfterPageLoad() {
    if (!isRackBreakerPromptEnabled()) {
        return;
    }
    if (getRackBreakerSlot()) {
        return;
    }
    if (!hasMidRackActivity()) {
        return;
    }
    const last = getStorageItem("lastRackBreakerSlot");
    // Only restore a previously chosen breaker — never invent one from active player
    // (that broke Restart Match by re-applying a breaker after clearLastKnown).
    if (last !== "1" && last !== "2") {
        return;
    }
    setStorageItem("rackBreakerSlot", last);
}

function updateRackBreakerPickerLabels() {
    const p1Name = (document.getElementById("p1Name")?.value || "").trim() || "Player 1";
    const p2Name = (document.getElementById("p2Name")?.value || "").trim() || "Player 2";
    const btn1 = document.getElementById("rackBreakerP1Btn");
    const btn2 = document.getElementById("rackBreakerP2Btn");
    const name1 = btn1 ? btn1.querySelector(".slot-name") : null;
    const name2 = btn2 ? btn2.querySelector(".slot-name") : null;
    if (name1) name1.textContent = p1Name;
    else if (btn1) btn1.textContent = p1Name;
    if (name2) name2.textContent = p2Name;
    else if (btn2) btn2.textContent = p2Name;
}

function updateRackBreakerBallLock() {
    const tracker = getBallTrackerPanel();
    if (!tracker) {
        return;
    }
    // Lock the grid while awaiting a breaker pick, and also once the race is
    // complete (End Match) so post-rack reset/cooldown cannot re-activate balls.
    const trackerEnabled = getStorageItem("enableBallTracker") === "yes";
    const lockForBreaker = isRackBreakerBallGridLockEnabled() && !getRackBreakerSlot();
    const lockForMatchEnd = trackerEnabled && isGameScoringLocked();
    tracker.classList.toggle("ball-tracker-awaiting-breaker", lockForBreaker || lockForMatchEnd);
}

function isPlayerSlotPickerBreakerMode() {
    if (!isRackBreakerPromptEnabled()) {
        return false;
    }
    return !getRackBreakerSlot();
}

function onPlayerSlotButton(slot) {
    if (slot !== "1" && slot !== "2") {
        return;
    }
    if (isPlayerSlotPickerBreakerMode()) {
        if (isGameScoringLocked()) {
            openResetScoresModal("endMatch");
            return;
        }
        selectRackBreaker(slot);
        return;
    }
    if (slot === getActivePlayerSlot() || isGameScoringLocked()) {
        return;
    }
    const checkbox = document.getElementById("playerToggleCheckbox");
    if (checkbox) {
        checkbox.checked = slot === "1";
    }
    togglePlayer(slot === "1");
    syncPlayerSlotPickerUI();
}

/** Re-read last rack winner underline after async PlayerStats writes settle. */
function refreshLastRackWinnerUi() {
    if (typeof syncPlayerSlotPickerUI === 'function') {
        syncPlayerSlotPickerUI();
    }
}

function syncPlayerSlotPickerUI() {
    const question = document.getElementById("playerSlotQuestion");
    const btn1 = document.getElementById("rackBreakerP1Btn");
    const btn2 = document.getElementById("rackBreakerP2Btn");
    if (!question || !btn1 || !btn2) {
        return;
    }
    updateRackBreakerPickerLabels();
    syncDockSlotBallBadges();
    const breakerMode = isPlayerSlotPickerBreakerMode();
    const locked = isGameScoringLocked();
    const activeSlot = getActivePlayerSlot();
    if (breakerMode && locked) {
        question.textContent = "End Match to continue";
    } else {
        question.textContent = breakerMode ? "Breaking Player?" : getPlayerSlotRoleLabel();
    }

    function setBreakerBtnState(btn, matchLocked) {
        btn.disabled = false;
        btn.classList.remove("rack-breaker-disabled");
        btn.classList.remove("rack-breaker-current");
        btn.classList.toggle("rack-breaker-match-locked", matchLocked);
        btn.classList.remove("rack-breaker-inactive");
        if (matchLocked) {
            btn.setAttribute("aria-disabled", "false");
        } else {
            btn.removeAttribute("aria-disabled");
        }
        btn.removeAttribute("aria-pressed");
    }

    function setActivePlayerBtnState(btn, isActiveSlot) {
        // Current active player cannot be re-selected (avoids false switch/undo/publish events).
        btn.disabled = !!isActiveSlot;
        btn.classList.remove("rack-breaker-disabled");
        btn.classList.toggle("rack-breaker-inactive", !isActiveSlot);
        btn.classList.toggle("rack-breaker-current", !!isActiveSlot);
        btn.setAttribute("aria-pressed", isActiveSlot ? "true" : "false");
        if (isActiveSlot) {
            btn.setAttribute("aria-disabled", "true");
        } else {
            btn.setAttribute("aria-disabled", "false");
        }
    }

    if (breakerMode) {
        setBreakerBtnState(btn1, locked);
        setBreakerBtnState(btn2, locked);
        const lastWinner = (!locked && typeof window.getLastRackWinnerSlot === 'function')
            ? window.getLastRackWinnerSlot()
            : (!locked && window.PlayerStats && typeof window.PlayerStats.getLastRackWinnerSlot === 'function'
                ? window.PlayerStats.getLastRackWinnerSlot()
                : null);
        btn1.classList.toggle('rack-breaker-last-winner', lastWinner === '1');
        btn2.classList.toggle('rack-breaker-last-winner', lastWinner === '2');
    } else {
        setActivePlayerBtnState(btn1, activeSlot === '1');
        setActivePlayerBtnState(btn2, activeSlot === '2');
        btn1.classList.remove('rack-breaker-last-winner');
        btn2.classList.remove('rack-breaker-last-winner');
    }
}

function syncRackBreakerPlayerToggleVisibility() {
    const playerToggle = document.getElementById("playerToggle");
    const useToggleSetting = document.getElementById("useToggleSetting");
    if (!playerToggle || !useToggleSetting) {
        return;
    }
    if (!isBallTrackerControlsVisible()) {
        playerToggle.classList.add("noShow");
        return;
    }
    const showPicker = useToggleSetting.checked ||
        isRackBreakerPromptEnabled();
    playerToggle.classList.toggle("noShow", !showPicker);
}

function updateRackBreakerButtonState() {
    syncPlayerSlotPickerUI();
}

/**
 * Rack/frame is committed when Breaking Player (or End Match) is shown —
 * drop in-rack undo history; corrections go through stats / score controls.
 */
function commitScoringHistoryForBreakerPrompt() {
    clearAllScoringUndoHistory();
}

/** Match is complete — show breaker prompt with buttons disabled until End Match. */
function showRackBreakerPickerForMatchLocked() {
    if (!isRackBreakerPromptEnabled()) {
        return;
    }
    clearRackBreakerState();
    commitScoringHistoryForBreakerPrompt();
    updateRackBreakerBallLock();
    syncPlayerSlotPickerUI();
    syncRackBreakerPlayerToggleVisibility();
    updatePlayerBallControlVisibility();
    if (typeof bc !== "undefined") {
        bc.postMessage({ clockDisplay: "hideActivePlayer", rackBreakerSlot: "" });
    }
}

function showRackBreakerPicker() {
    if (!isRackBreakerPromptEnabled()) {
        hideRackBreakerPicker();
        return;
    }
    if (isGameScoringLocked()) {
        showRackBreakerPickerForMatchLocked();
        return;
    }
    clearRackBreakerState();
    commitScoringHistoryForBreakerPrompt();
    updateRackBreakerBallLock();
    syncPlayerSlotPickerUI();
    syncRackBreakerPlayerToggleVisibility();
    updatePlayerBallControlVisibility();
    if (typeof bc !== "undefined") {
        bc.postMessage({ clockDisplay: "hideActivePlayer", rackBreakerSlot: "" });
    }
}

function hideRackBreakerPicker() {
    updateRackBreakerBallLock();
    syncPlayerSlotPickerUI();
    syncRackBreakerPlayerToggleVisibility();
    updatePlayerBallControlVisibility();
}

function syncRackBreakerPickerVisibility() {
    // Do not call resumeRackBreakerAfterPageLoad here — that is page-load only.
    // Calling it after an intentional clear (reset frame/rack) re-applies the old
    // breaker whenever mid-rack markers have not been cleared yet.
    if (!isRackBreakerPromptEnabled()) {
        hideRackBreakerPicker();
        updateRackBreakerBallLock();
        updateRackBreakerButtonState();
        syncRackBreakerPlayerToggleVisibility();
        updatePlayerBallControlVisibility();
        return;
    }
    if (isGameScoringLocked()) {
        showRackBreakerPickerForMatchLocked();
        return;
    }
    if (getRackBreakerSlot()) {
        hideRackBreakerPicker();
        syncRackBreakerPlayerToggleVisibility();
        updatePlayerBallControlVisibility();
        return;
    }
    showRackBreakerPicker();
    syncRackBreakerPlayerToggleVisibility();
    updatePlayerBallControlVisibility();
}

function captureBreakerPickUndoBefore() {
    return {
        rackBreakerSlot: getStorageItem("rackBreakerSlot") || "",
        rackOpponentVisited: getStorageItem("rackOpponentVisited") || "no",
        rackIncomingLostTurn: getStorageItem("rackIncomingLostTurn") || "no",
        activePlayer: getActivePlayerSlot(),
        lastRackBreakerSlot: getStorageItem("lastRackBreakerSlot") || ""
    };
}

function selectRackBreaker(slot) {
    if (slot !== "1" && slot !== "2") {
        return;
    }
    if (!isRackBreakerPromptEnabled() || isGameScoringLocked()) {
        return;
    }
    const breakerPickUndo = isPlayerSlotPickerBreakerMode();
    const beforeBreakerPick = breakerPickUndo ? captureBreakerPickUndoBefore() : null;
    setStorageItem("rackBreakerSlot", slot);
    setStorageItem("lastRackBreakerSlot", slot);
    const checkbox = document.getElementById("playerToggleCheckbox");
    if (checkbox) {
        checkbox.checked = slot === "1";
    }
    if (breakerPickUndo && beforeBreakerPick) {
        pushScoringUndo({ type: "breakerPick", slot: slot, before: beforeBreakerPick });
    }
    togglePlayer(slot === "1", { skipUndo: true, force: true });
    // Fresh rack: visit flags must stay clear after forcing active player onto the breaker.
    setRackOpponentVisited(false);
    setRackIncomingLostTurn(false);
    hideRackBreakerPicker();
    syncRackBreakerPlayerToggleVisibility();
    updatePlayerBallControlVisibility();
    updateResetScoreButton();
    // Breaker pick is real match activity — start cloud session (not mere name entry).
    if (window.PlayerStats && typeof window.PlayerStats.onBreakerSelected === "function") {
        window.PlayerStats.onBreakerSelected();
    }
    if (window.streamSharing && typeof window.streamSharing.sendUpdate === 'function') {
        window.streamSharing.sendUpdate();
    }
}

/**
 * Track visits for B&R / TR.
 * Compusport TR: non-breaker clears on their first continuous visit after the breaker
 * left balls (a miss / foul / loss of turn by the incoming player ends the attempt).
 */
function noteRackVisitTransition(prevSlot, nextSlot) {
    if (!isRackBreakerPromptEnabled()) {
        return;
    }
    const breaker = getRackBreakerSlot();
    if (!breaker || (nextSlot !== "1" && nextSlot !== "2")) {
        return;
    }
    if (prevSlot && prevSlot !== nextSlot &&
        (prevSlot === "1" || prevSlot === "2") &&
        prevSlot !== breaker) {
        setRackIncomingLostTurn(true);
    }
    if (nextSlot !== breaker) {
        setRackOpponentVisited(true);
    }
}

/**
 * Classify rack outcome for stats (8/9/10-ball / bank / one-pocket).
 * B&R: breaker wins with no opponent visit.
 * TR: non-breaker wins on first continuous visit after breaker left balls.
 */
function getRackRunClassification(winnerSlot) {
    const breaker = getRackBreakerSlot();
    if (!breaker || (winnerSlot !== "1" && winnerSlot !== "2")) {
        return { breakAndRun: false, tableRun: false, breakerSlot: null };
    }
    const opponentVisited = isRackOpponentVisited();
    const incomingLostTurn = isRackIncomingLostTurn();
    if (winnerSlot === breaker && !opponentVisited) {
        return { breakAndRun: true, tableRun: false, breakerSlot: breaker };
    }
    if (winnerSlot !== breaker && opponentVisited && !incomingLostTurn) {
        return { breakAndRun: false, tableRun: true, breakerSlot: breaker };
    }
    return { breakAndRun: false, tableRun: false, breakerSlot: breaker };
}

function maybeShowRackBreakerPickerAfterRackChange() {
    if (!isRackBreakerPromptEnabled()) {
        return;
    }
    if (isGameScoringLocked()) {
        showRackBreakerPickerForMatchLocked();
        return;
    }
    showRackBreakerPicker();
}

/** Game ball id that wins the rack for 8 / 9 / 10-Ball, else null. */
function getGameWinningBallId() {
    const type = getStorageItem("gameType");
    if (type === "game1") {
        return "ball 8";
    }
    if (type === "game2") {
        return "ball 9";
    }
    if (type === "game3") {
        return "ball 10";
    }
    return null;
}

/** Games where Ball Tracker auto-updates score (and aids should turn on). */
function isBallTrackerAutoScoreGame() {
    const type = getStorageItem("gameType");
    return type === "game1" || type === "game2" || type === "game3" ||
        type === "game4" || type === "game5" || type === "game6";
}

const POCKET_RACK_BALL_TARGET = 8;

function isSnookerBallMode() {
    return isSnooker() || getActiveBallSelection() === "snooker";
}

function getActiveGameType() {
    const select = document.getElementById(GAME_TYPE_SELECT_ID);
    if (select && select.value) {
        return select.value;
    }
    return getStoredGameType();
}

function getActiveBallSelection() {
    const select = document.getElementById("ballSelection");
    if (select && select.value) {
        return select.value;
    }
    return getStorageItem("ballSelection") || "american";
}

function repairGameTypeSelectOptions() {
    const select = document.getElementById(GAME_TYPE_SELECT_ID);
    if (!select) {
        return;
    }
    for (let i = 0; i < select.options.length && i < VALID_GAME_TYPES.length; i++) {
        if (select.options[i].value !== VALID_GAME_TYPES[i]) {
            select.options[i].value = VALID_GAME_TYPES[i];
        }
    }
}

function syncGameTypeSelect(value) {
    const select = document.getElementById(GAME_TYPE_SELECT_ID);
    const resolved = normalizeGameType(value || getStoredGameType());
    if (!select) {
        updatePlayerTrackingHeader(resolved);
        return;
    }
    repairGameTypeSelectOptions();
    select.value = resolved;
    if (!select.value) {
        const option = select.querySelector('option[value="' + resolved + '"]');
        if (option) {
            option.selected = true;
        }
    }
    updatePlayerTrackingHeader(resolved);
}

function getGameTypeDisplayLabel(gameType) {
    const resolved = normalizeGameType(gameType || getStoredGameType());
    const select = document.getElementById(GAME_TYPE_SELECT_ID);
    if (select) {
        const option = select.querySelector('option[value="' + resolved + '"]');
        if (option && option.textContent) {
            return String(option.textContent).trim();
        }
    }
    const labels = {
        game1: '8-Ball',
        game2: '9-Ball',
        game3: '10-Ball',
        game4: 'Straight',
        game5: 'Bank',
        game6: 'One Pocket',
        game7: 'Custom',
        game8: 'Snooker',
    };
    return labels[resolved] || resolved;
}

function updatePlayerTrackingHeader(gameType) {
    const el = document.getElementById('playerToggleLabel');
    if (!el) {
        return;
    }
    const label = getGameTypeDisplayLabel(gameType);
    el.textContent = label
        ? ('Player Tracking and Ball Scoring - ' + label)
        : 'Player Tracking and Ball Scoring';
}

function getPrimaryScoreSuffix() {
    if (isSnooker()) {
        return "Frames";
    }
    return isStraightPool() ? "Balls" : "Racks";
}

function getSecondaryScoreSuffix() {
    return isSnooker() ? "Points" : "Balls";
}

const SNOOKER_BALL_META = {
    1: { file: "snooker-red-small.png", title: "Red Ball (1-point)", points: 1 },
    2: { file: "snooker-yellow-small.png", title: "Yellow Ball (2-point)", points: 2 },
    3: { file: "snooker-green-small.png", title: "Green Ball (3-point)", points: 3 },
    4: { file: "snooker-brown-small.png", title: "Brown Ball (4-point)", points: 4 },
    5: { file: "snooker-blue-small.png", title: "Blue Ball (5-point)", points: 5 },
    6: { file: "snooker-pink-small.png", title: "Pink Ball (6-point)", points: 6 },
    7: { file: "snooker-black-small.png", title: "Black Ball (7-point)", points: 7 },
    8: { file: "snooker-gold-small.png", title: "Golden Ball (20-point)", points: 20 },
    // Slot 9 is the visual gap between object colors and Free / Foul / Undo.
    9: { spacer: true, title: "" },
    10: { file: "snooker-freeball-small.png", title: "Free Ball", points: null },
    11: { file: "foul-small.png", title: "Foul Ball", foul: true }
};

const SNOOKER_FOUL_POINTS = {
    white: 4,
    red: 4,
    yellow: 4,
    green: 4,
    brown: 4,
    gold: 20,
    blue: 5,
    pink: 6,
    black: 7
};

function getSnookerActivePlayer() {
    return getActivePlayerSlot();
}

function getActivePlayerSlot() {
    const stored = getStorageItem("activePlayer");
    if (stored === "1" || stored === "2") {
        return stored;
    }
    const checkbox = document.getElementById("playerToggleCheckbox");
    if (checkbox) {
        return checkbox.checked ? "1" : "2";
    }
    return "1";
}

function isSnookerGoldEnabled() {
    return getStorageItem("snookerGoldEnabled") === "yes";
}

function isSnookerGoldenBallFouled() {
    return getStorageItem("snookerGoldenBallFouled") === "yes";
}

function setSnookerGoldenBallFouled(fouled) {
    setStorageItem("snookerGoldenBallFouled", fouled ? "yes" : "no");
}

/** Golden Ball fouled — removed from the frame; no further pots or fouls on it. */
function removeSnookerGoldenBallFromPlay() {
    setSnookerGoldenBallFouled(true);
    markSnookerColorCleared(8);
}

/** Golden Ball may be potted only when the option is on, final black is cleared, active player has 147+, and it was not fouled off. */
function isSnookerGoldenBallAvailable() {
    if (!isSnookerGoldEnabled() || !isSnookerBallMode()) {
        return false;
    }
    if (isSnookerGoldenBallFouled() || isSnookerColorCleared(8)) {
        return false;
    }
    if (!isSnookerColorCleared(7)) {
        return false;
    }
    const active = getActivePlayerSlot();
    const pts = parseInt(getStorageItem("p" + active + "BallsCtrlPanel"), 10) || 0;
    return pts >= 147;
}

let snookerColorFeedbackTimer = null;
let snookerColorFeedbackBall = null;

function getSnookerRedsPotted() {
    const n = parseInt(getStorageItem("snookerRedsPotted") || "0", 10);
    return Number.isFinite(n) ? Math.min(15, Math.max(0, n)) : 0;
}

/**
 * Reds potted for Remaining / Possible Break — use the stored counter only.
 * (Previously invented +1 red when phase=color to paper over overlay races;
 * Free Ball visits never increment reds, so Remaining stays correct without heuristics.)
 */
function getEffectiveSnookerRedsPotted() {
    return getSnookerRedsPotted();
}

function setSnookerRedsPotted(n) {
    setStorageItem("snookerRedsPotted", String(Math.min(15, Math.max(0, n))));
}

function getSnookerPhase() {
    return getStorageItem("snookerPhase") === "color" ? "color" : "red";
}

function setSnookerPhase(phase) {
    setStorageItem("snookerPhase", phase === "color" ? "color" : "red");
}

function getSnookerAfterFreeball() {
    return getStorageItem("snookerAfterFreeball") === "yes";
}

function setSnookerAfterFreeball(yes) {
    setStorageItem("snookerAfterFreeball", yes ? "yes" : "no");
}

/** Foul just recorded — Free Ball waits until Active Player is changed. */
function getSnookerFoulAwaitingPlayerChange() {
    return getStorageItem("snookerFoulAwaitingPlayerChange") === "yes";
}

function setSnookerFoulAwaitingPlayerChange(yes) {
    setStorageItem("snookerFoulAwaitingPlayerChange", yes ? "yes" : "no");
}

/** Incoming player may take Free Ball (foul already happened + player changed). */
function isSnookerFreeBallOffered() {
    return getStorageItem("snookerFreeBallOffered") === "yes";
}

function setSnookerFreeBallOffered(yes) {
    setStorageItem("snookerFreeBallOffered", yes ? "yes" : "no");
}

function clearSnookerFreeBallOfferState() {
    setSnookerFoulAwaitingPlayerChange(false);
    setSnookerFreeBallOffered(false);
}

function clearSnookerColorFeedback() {
    if (snookerColorFeedbackTimer) {
        clearTimeout(snookerColorFeedbackTimer);
        snookerColorFeedbackTimer = null;
    }
    if (snookerColorFeedbackBall) {
        snookerColorFeedbackBall.classList.remove("snooker-ball-clicked");
        snookerColorFeedbackBall = null;
    }
}

function resetSnookerSequenceState(options) {
    const keepReds = options && options.keepReds;
    const keepBreaks = options && options.keepBreaks;
    const keepUndoStack = options && options.keepUndoStack;
    if (!keepReds) {
        setSnookerRedsPotted(0);
        setSnookerClearedColors([]);
        setSnookerGoldenBallFouled(false);
        setSnookerRespottedBlack(false);
        clearSnookerRespottedBlackCooldown();
    }
    setSnookerPhase("red");
    setSnookerAfterFreeball(false);
    if (!(options && options.preserveFreeBallOfferState)) {
        clearSnookerFreeBallOfferState();
    }
    clearSnookerColorFeedback();
    if (!keepBreaks) {
        resetSnookerBreakTracking(options && options.keepFrameHighs);
    }
    // Player changes keep undo history; new frame / leave snooker clears it.
    if (!keepUndoStack) {
        clearSnookerUndoStack();
    }
    updateSnookerBallAvailability();
}

function getSnookerClearedColors() {
    try {
        const parsed = JSON.parse(getStorageItem("snookerClearedColors") || "[]");
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

function setSnookerClearedColors(list) {
    setStorageItem("snookerClearedColors", JSON.stringify(Array.isArray(list) ? list : []));
}

function markSnookerColorCleared(ballNum) {
    const cleared = getSnookerClearedColors();
    if (cleared.indexOf(ballNum) === -1) {
        cleared.push(ballNum);
        setSnookerClearedColors(cleared);
    }
}

function isSnookerColorCleared(ballNum) {
    return getSnookerClearedColors().indexOf(ballNum) !== -1;
}

/** WPBSA: after black ties the frame, black is respotted until pot or foul decides it. */
function isSnookerRespottedBlack() {
    return getStorageItem("snookerRespottedBlack") === "yes";
}

function setSnookerRespottedBlack(on) {
    setStorageItem("snookerRespottedBlack", on ? "yes" : "no");
}

let snookerRespottedBlackTimer = null;
const SNOOKER_RESPOTTED_BLACK_COOLDOWN_MS = 500;

function isSnookerRespottedBlackCooldown() {
    return getStorageItem("snookerRespottedBlackCooldown") === "yes";
}

function clearSnookerRespottedBlackCooldown() {
    if (snookerRespottedBlackTimer) {
        clearTimeout(snookerRespottedBlackTimer);
        snookerRespottedBlackTimer = null;
    }
    setStorageItem("snookerRespottedBlackCooldown", "no");
    const black = document.getElementById("ball 7");
    if (black) {
        black.classList.remove("ball-win-cooldown");
    }
}

/**
 * Brief pause before the respotted black is clickable again (referee re-spot feel).
 * Matches tracker rack-win / early-game-ball cooldown duration.
 */
function startSnookerRespottedBlackCooldown() {
    clearSnookerRespottedBlackCooldown();
    setStorageItem("snookerRespottedBlackCooldown", "yes");
    const black = document.getElementById("ball 7");
    if (black) {
        black.classList.add("snooker-ball-disabled", "ball-win-cooldown");
        black.setAttribute("aria-disabled", "true");
    }
    snookerRespottedBlackTimer = setTimeout(function () {
        snookerRespottedBlackTimer = null;
        setStorageItem("snookerRespottedBlackCooldown", "no");
        if (black) {
            black.classList.remove("ball-win-cooldown", "snooker-ball-clicked");
        }
        updateSnookerBallAvailability();
    }, SNOOKER_RESPOTTED_BLACK_COOLDOWN_MS);
}

/** Foul on a respotted black ends the deciding period (black stays down). */
function resolveSnookerRespottedBlackOnFoul() {
    if (!isSnookerRespottedBlack()) {
        return false;
    }
    markSnookerColorCleared(7);
    setSnookerRespottedBlack(false);
    clearSnookerRespottedBlackCooldown();
    return true;
}

function getSnookerCurrentBreak() {
    return parseInt(getStorageItem("snookerCurrentBreak") || "0", 10) || 0;
}

function setSnookerCurrentBreak(n) {
    setStorageItem("snookerCurrentBreak", String(Math.max(0, n || 0)));
}

const SNOOKER_BREAK_BALLS_KEY = "snookerBreakBalls";
const SNOOKER_BREAK_BALL_ORDER = [
    "red", "yellow", "green", "brown", "blue", "pink", "black", "gold", "freeball"
];
const SNOOKER_BREAK_BALL_COLORS = {
    red: "#e53935",
    yellow: "#fdd835",
    green: "#43a047",
    brown: "#8d6e63",
    blue: "#1e88e5",
    pink: "#ff66c4",
    black: "#f5f5f5",
    gold: "#ffc107",
    freeball: "#b0bec5"
};
const SNOOKER_NUM_TO_BREAK_KEY = {
    1: "red",
    2: "yellow",
    3: "green",
    4: "brown",
    5: "blue",
    6: "pink",
    7: "black",
    8: "gold",
    10: "freeball"
};

function getSnookerBreakBallCounts() {
    try {
        const parsed = JSON.parse(getStorageItem(SNOOKER_BREAK_BALLS_KEY) || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        return {};
    }
}

function setSnookerBreakBallCounts(counts) {
    try {
        setStorageItem(SNOOKER_BREAK_BALLS_KEY, JSON.stringify(counts || {}));
    } catch (e) {
        console.error("Failed to persist snooker break balls:", e);
    }
}

function clearSnookerBreakBallCounts() {
    setSnookerBreakBallCounts({});
}

function recordSnookerBreakBall(ballKey) {
    if (!ballKey) {
        return;
    }
    const counts = getSnookerBreakBallCounts();
    counts[ballKey] = (parseInt(counts[ballKey], 10) || 0) + 1;
    setSnookerBreakBallCounts(counts);
}

/** Balls used in the active visit break — only colors with count > 0, snooker order. */
function getSnookerBreakBallsForPublish() {
    const counts = getSnookerBreakBallCounts();
    return SNOOKER_BREAK_BALL_ORDER.filter(function (key) {
        return (parseInt(counts[key], 10) || 0) > 0;
    }).map(function (key) {
        return {
            key: key,
            count: parseInt(counts[key], 10) || 0,
            color: SNOOKER_BREAK_BALL_COLORS[key] || "#90a4ae"
        };
    });
}

function getSnookerFrameHighBreak(player) {
    const key = player === "2" ? "snookerFrameHighBreakP2" : "snookerFrameHighBreakP1";
    return parseInt(getStorageItem(key) || "0", 10) || 0;
}

function setSnookerFrameHighBreak(player, n) {
    const key = player === "2" ? "snookerFrameHighBreakP2" : "snookerFrameHighBreakP1";
    setStorageItem(key, String(Math.max(0, n || 0)));
}

function resetSnookerBreakTracking(keepFrameHighs) {
    setSnookerCurrentBreak(0);
    clearSnookerBreakBallCounts();
    if (!keepFrameHighs) {
        setSnookerFrameHighBreak("1", 0);
        setSnookerFrameHighBreak("2", 0);
        clearRackFouls();
    }
}

/** Per-rack/frame foul counts (all game types). Storage keys retained for snooker compatibility. */
function getRackFouls(player) {
    const key = player === "2" ? "snookerFrameFoulsP2" : "snookerFrameFoulsP1";
    return Math.max(0, parseInt(getStorageItem(key) || "0", 10) || 0);
}

function setRackFouls(player, value) {
    if (player !== "1" && player !== "2") {
        return;
    }
    const key = player === "2" ? "snookerFrameFoulsP2" : "snookerFrameFoulsP1";
    setStorageItem(key, String(Math.max(0, parseInt(value, 10) || 0)));
    updateRackFoulDisplay();
}

function clearRackFouls() {
    setRackFouls("1", 0);
    setRackFouls("2", 0);
}

function incrementRackFoul(player) {
    if (player !== "1" && player !== "2") {
        return;
    }
    setRackFouls(player, getRackFouls(player) + 1);
}

function shortPlayerLabel(player) {
    const input = document.getElementById(player === "2" ? "p2Name" : "p1Name");
    const raw = (input && input.value ? input.value : "").trim();
    if (!raw) {
        return player === "2" ? "P2" : "P1";
    }
    const first = raw.split(/\s+/)[0];
    return first.length > 10 ? first.slice(0, 9) + "…" : first;
}

function renderRackBreakBallCircles(container, balls) {
    if (!container) {
        return;
    }
    container.innerHTML = "";
    if (!Array.isArray(balls) || !balls.length) {
        return;
    }
    balls.forEach(function (ball) {
        if (!ball || !(ball.count > 0)) {
            return;
        }
        const el = document.createElement("span");
        el.className = "rack-break-ball";
        el.style.setProperty("--break-ball-color", ball.color || "#90a4ae");
        el.dataset.ball = ball.key || "";
        el.title = (ball.key || "ball") + " × " + ball.count;
        el.setAttribute("aria-label", (ball.key || "ball") + " potted " + ball.count + " times");
        el.textContent = String(ball.count);
        container.appendChild(el);
    });
}

/** Live rack/frame foul totals on the ball-tracker action row. */
function updateRackFoulDisplay() {
    const counter = document.getElementById("rackFoulCounter");
    if (!counter) {
        return;
    }
    const show = isBallTrackerControlsVisible();
    counter.classList.toggle("noShow", !show);
    const heading = document.getElementById("rackFoulHeading");
    if (heading) {
        heading.textContent = "Fouls";
    }
    const period = isSnooker() ? "frame" : "rack";
    counter.title = "Fouls this " + period;
    const foulsP1 = getRackFouls("1");
    const foulsP2 = getRackFouls("2");
    const showFoulRow = foulsP1 > 0 || foulsP2 > 0;
    const p1Name = document.getElementById("rackFoulP1Name");
    const p2Name = document.getElementById("rackFoulP2Name");
    const p1Count = document.getElementById("rackFoulP1");
    const p2Count = document.getElementById("rackFoulP2");
    const p1Wrap = document.getElementById("rackFoulP1Wrap");
    const p2Wrap = document.getElementById("rackFoulP2Wrap");
    const foulRow = document.getElementById("rackFoulRow");
    const foulSep = document.getElementById("rackFoulSep");
    if (p1Name) {
        p1Name.textContent = shortPlayerLabel("1");
    }
    if (p2Name) {
        p2Name.textContent = shortPlayerLabel("2");
    }
    if (p1Count) {
        p1Count.textContent = String(foulsP1);
    }
    if (p2Count) {
        p2Count.textContent = String(foulsP2);
    }
    const active = getActivePlayerSlot();
    if (p1Wrap) {
        p1Wrap.classList.toggle("is-active", active === "1");
        p1Wrap.classList.toggle("noShow", !showFoulRow);
    }
    if (p2Wrap) {
        p2Wrap.classList.toggle("is-active", active === "2");
        p2Wrap.classList.toggle("noShow", !showFoulRow);
    }
    if (foulSep) {
        foulSep.classList.toggle("noShow", !showFoulRow);
    }
    if (foulRow) {
        foulRow.classList.toggle("noShow", !showFoulRow);
    }

    const snookerLive = show && isSnookerBallMode();
    const statsRow = document.getElementById("rackSnookerStatsRow");
    const breakGroup = document.getElementById("rackBreakGroup");
    const remainingGroup = document.getElementById("rackRemainingGroup");
    const diffGroup = document.getElementById("rackDiffGroup");
    const marginLine = document.getElementById("rackSnookerMarginLine");
    const marginSep = document.getElementById("rackSnookerMarginSep");
    const ptsValue = document.getElementById("rackPointsRemainingValue");
    const marginValue = document.getElementById("rackScoreMarginValue");
    const breakLabel = document.getElementById("rackCurrentBreakLabel");
    const breakBallsEl = document.getElementById("rackBreakBalls");
    const currentBreak = snookerLive ? getSnookerCurrentBreak() : 0;
    const breakBalls = snookerLive ? getSnookerBreakBallsForPublish() : [];
    const scoreMargin = snookerLive ? getSnookerScoreMargin(active) : null;
    const pointsRemaining = snookerLive
        ? (scoreMargin && scoreMargin.remaining != null
            ? scoreMargin.remaining
            : getSnookerPointsRemainingOnTable())
        : 0;
    const marginDiff = scoreMargin ? scoreMargin.diff : 0;
    // Hide Remaining/Diff only before any frame points are scored (0–0), not when tied mid-frame.
    const showMargin = !!(scoreMargin && scoreMargin.showMargin);
    const showDiff = snookerLive && showMargin;
    const showRemaining = showDiff && pointsRemaining > 0;
    const showMarginLine = showRemaining || showDiff;
    if (statsRow) {
        statsRow.classList.toggle("noShow", !snookerLive);
    }
    if (breakGroup) {
        breakGroup.classList.remove("noShow");
    }
    if (remainingGroup) {
        remainingGroup.classList.toggle("noShow", !showRemaining);
    }
    if (diffGroup) {
        diffGroup.classList.toggle("noShow", !showDiff);
    }
    if (marginSep) {
        marginSep.classList.toggle("noShow", !(showRemaining && showDiff));
    }
    if (marginLine) {
        marginLine.classList.toggle("noShow", !showMarginLine);
    }
    if (ptsValue && showRemaining) {
        ptsValue.textContent = String(pointsRemaining);
    }
    if (marginValue) {
        marginValue.textContent = scoreMargin ? scoreMargin.display : "0";
        marginValue.classList.toggle("is-ahead", showDiff && marginDiff > 0);
        marginValue.classList.toggle("is-behind", showDiff && marginDiff < 0);
    }
    if (breakLabel) {
        breakLabel.textContent = "Break " + currentBreak;
    }
    renderRackBreakBallCircles(breakBallsEl, snookerLive && currentBreak > 0 ? breakBalls : []);
    syncBallTrackerActionRowVisibility();
}

window.getRackFouls = getRackFouls;
window.isBallTrackerControlsVisible = isBallTrackerControlsVisible;
window.updateRackFoulDisplay = updateRackFoulDisplay;

function getSnookerFrameFouls(player) {
    return getRackFouls(player);
}

function setSnookerFrameFouls(player, value) {
    setRackFouls(player, value);
}

function incrementSnookerFrameFoul(player) {
    incrementRackFoul(player);
}

function getRackFoulSnapshot() {
    return {
        foulsP1: getRackFouls("1"),
        foulsP2: getRackFouls("2")
    };
}

/** Apply a pool/generic foul: count against fouler, optional −1 ball, hand table to opponent. */
function applyPoolFoul() {
    if (isSnookerBallMode() || isGameScoringLocked()) {
        return false;
    }
    if (isRackBreakerBallGridLockEnabled() && !getRackBreakerSlot()) {
        return false;
    }
    if (window.streamSharing && typeof window.streamSharing.invalidatePendingPublishes === "function") {
        window.streamSharing.invalidatePendingPublishes();
    }

    const before = captureScoringUndoSnapshot();
    before.foulsP1 = getRackFouls("1");
    before.foulsP2 = getRackFouls("2");
    const active = getActivePlayerSlot();
    const opponent = active === "1" ? "2" : "1";

    incrementRackFoul(active);
    // Straight / Bank / One Pocket: −1 from fouler's ball count (may go below 0).
    // Avoid postScore/postBalls so we do not touch pot career stats or clamp at 0.
    if (isBallFoulPenaltyGame()) {
        if (isStraightPool()) {
            const parsed = parseInt(getStorageItem("p" + active + "ScoreCtrlPanel"), 10);
            const cur = Number.isFinite(parsed) ? parsed : 0;
            setPrimaryScoreAbsolute(active, cur - 1, { allowNegative: true });
        } else {
            const parsed = parseInt(getStorageItem("p" + active + "BallsCtrlPanel"), 10);
            const cur = Number.isFinite(parsed) ? parsed : 0;
            setBallsScoreAbsolute(active, cur - 1);
        }
    }
    pushScoringUndo({
        type: "foul",
        foulingPlayer: active,
        before: before
    });

    window.__foulApplying = true;
    try {
        const nextIsP1 = opponent === "1";
        const playerToggle = document.getElementById("playerToggleCheckbox");
        if (playerToggle) {
            playerToggle.checked = nextIsP1;
        }
        togglePlayer(nextIsP1, { skipUndo: true });
    } finally {
        window.__foulApplying = false;
    }

    if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
        window.streamSharing.sendUpdate();
    } else if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === "function") {
        window.cloudRelay.pushDockStateSoon(0);
    }
    console.log("Foul counted for player " + active + "; active player → " + opponent);
    return true;
}

window.applyPoolFoul = applyPoolFoul;

/** Ball-tracker action controls (not object balls). */
function isTrackerActionBallId(ballId) {
    return ballId === "snookerUndoBtn" ||
        ballId === "poolFoulBtn" ||
        ballId === "poolRespotBtn";
}

/** Bank / One Pocket — respot returns a faded ball to the table with no score change. */
function isPoolRespotGame() {
    return isPocketScoreGame();
}

function getFadedObjectBallElements() {
    return Array.prototype.filter.call(
        document.querySelectorAll("#ballTrackerDiv .ball"),
        function (ball) {
            if (!ball || isTrackerActionBallId(ball.id)) {
                return false;
            }
            if (ball.classList.contains("noShow") || ball.classList.contains("snooker-spacer")) {
                return false;
            }
            return ball.classList.contains("faded");
        }
    );
}

function canApplyPoolRespot() {
    if (!isPoolRespotGame() || isSnookerBallMode() || isGameScoringLocked()) {
        return false;
    }
    if (isRackBreakerBallGridLockEnabled() && !getRackBreakerSlot()) {
        return false;
    }
    return getFadedObjectBallElements().length > 0;
}

/**
 * Unfade a potted object ball without changing scores or pot/career stats.
 * Used when a scored ball must return to the table (Bank / One Pocket).
 */
function applyRespotBall(ballId) {
    if (!canApplyPoolRespot() || !ballId || isTrackerActionBallId(ballId)) {
        return false;
    }
    const ball = document.getElementById(ballId);
    if (!ball || !ball.classList.contains("faded")) {
        return false;
    }
    if (window.streamSharing && typeof window.streamSharing.invalidatePendingPublishes === "function") {
        window.streamSharing.invalidatePendingPublishes();
    }

    const owners = getPocketBallOwners();
    const previousOwner = owners[ballId] || null;
    pushScoringUndo({
        type: "respot",
        ballId: ballId,
        previousOwner: previousOwner
    });

    ball.classList.remove("faded");
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    ballState[ballId] = false;
    setStorageItem("ballState", JSON.stringify(ballState));
    if (previousOwner) {
        delete owners[ballId];
        setPocketBallOwners(owners);
    }
    if (typeof bc !== "undefined") {
        bc.postMessage({ resetBall: ballId });
    }

    updatePoolRespotButton();
    updateScoringUndoButton();
    publishCloudStateAfterTrackerChange();
    console.log("Respot (no score change):", ballId);
    return true;
}

function clearPoolRespotHoverLabel() {
    const label = document.getElementById("poolRespotHoverLabel");
    if (label) {
        label.textContent = "";
    }
}

function updatePoolRespotHoverLabel(element) {
    const label = document.getElementById("poolRespotHoverLabel");
    if (!label || !element) {
        return;
    }
    label.textContent = element.getAttribute("title") || element.getAttribute("data-ball-id") || "Respot";
}

function populatePoolRespotTargets() {
    const container = document.getElementById("poolRespotTargets");
    if (!container) {
        return 0;
    }
    container.innerHTML = "";
    const faded = getFadedObjectBallElements();
    faded.forEach(function (srcBall) {
        const img = srcBall.querySelector("img");
        const target = document.createElement("div");
        target.className = "ball snooker-foul-target";
        target.setAttribute("data-ball-id", srcBall.id);
        target.setAttribute("title", srcBall.getAttribute("title") || srcBall.id);
        target.setAttribute("onclick", "selectPoolRespot(this)");
        target.setAttribute("onmouseenter", "updatePoolRespotHoverLabel(this)");
        target.setAttribute("onmouseleave", "clearPoolRespotHoverLabel()");
        if (img) {
            const clone = img.cloneNode(true);
            target.appendChild(clone);
        }
        container.appendChild(target);
    });
    return faded.length;
}

function openPoolRespotPicker() {
    const btn = document.getElementById("poolRespotBtn");
    if (btn && (btn.classList.contains("snooker-ball-disabled") ||
        btn.getAttribute("aria-disabled") === "true" ||
        btn.classList.contains("noShow"))) {
        return;
    }
    if (!canApplyPoolRespot()) {
        updatePoolRespotButton();
        return;
    }
    const modal = document.getElementById("poolRespotModal");
    if (!modal) {
        return;
    }
    const count = populatePoolRespotTargets();
    if (!count) {
        updatePoolRespotButton();
        return;
    }
    clearPoolRespotHoverLabel();
    modal.style.display = "block";
}

function cancelPoolRespot() {
    const modal = document.getElementById("poolRespotModal");
    if (modal) {
        modal.style.display = "none";
    }
    clearPoolRespotHoverLabel();
}

/** Close foul / respot pickers (cancel without choosing is always safe). */
function closeScoringPickers() {
    cancelSnookerFoul();
    cancelPoolRespot();
}

function isScoringPickerOpen() {
    const foul = document.getElementById("snookerFoulModal");
    const respot = document.getElementById("poolRespotModal");
    return !!(foul && foul.style.display === "block")
        || !!(respot && respot.style.display === "block");
}

function poolRespotModalBackdrop(event) {
    if (event && event.target && event.target.id === "poolRespotModal") {
        cancelPoolRespot();
    }
}

function selectPoolRespot(element) {
    const ballId = element && element.getAttribute("data-ball-id");
    cancelPoolRespot();
    if (ballId) {
        applyRespotBall(ballId);
    }
}

window.applyRespotBall = applyRespotBall;
window.openPoolRespotPicker = openPoolRespotPicker;
window.cancelPoolRespot = cancelPoolRespot;
window.closeScoringPickers = closeScoringPickers;
window.selectPoolRespot = selectPoolRespot;
window.poolRespotModalBackdrop = poolRespotModalBackdrop;
window.updatePoolRespotHoverLabel = updatePoolRespotHoverLabel;
window.clearPoolRespotHoverLabel = clearPoolRespotHoverLabel;

/** Add pot points to the active player's continuous break and frame high. */
function addToSnookerBreak(player, points, ballKey) {
    if (!points || (player !== "1" && player !== "2")) {
        return;
    }
    const nextBreak = getSnookerCurrentBreak() + points;
    setSnookerCurrentBreak(nextBreak);
    if (ballKey) {
        recordSnookerBreakBall(ballKey);
    }
    if (nextBreak > getSnookerFrameHighBreak(player)) {
        setSnookerFrameHighBreak(player, nextBreak);
    }
}

const SNOOKER_UNDO_STACK_MAX = 40;
const SNOOKER_UNDO_STACK_KEY = "snookerUndoStack";
let snookerUndoStack = [];

function loadSnookerUndoStackFromStorage() {
    try {
        const raw = getStorageItem(SNOOKER_UNDO_STACK_KEY);
        if (!raw) {
            snookerUndoStack = [];
            return;
        }
        const parsed = JSON.parse(raw);
        snookerUndoStack = Array.isArray(parsed) ? parsed.slice(-SNOOKER_UNDO_STACK_MAX) : [];
    } catch (e) {
        snookerUndoStack = [];
    }
}

function persistSnookerUndoStack() {
    try {
        setStorageItem(SNOOKER_UNDO_STACK_KEY, JSON.stringify(snookerUndoStack || []));
    } catch (e) {
        console.error("Failed to persist snooker undo stack:", e);
    }
}

function captureSnookerUndoSnapshot() {
    return {
        p1Points: parseInt(getStorageItem("p1BallsCtrlPanel"), 10) || 0,
        p2Points: parseInt(getStorageItem("p2BallsCtrlPanel"), 10) || 0,
        phase: getSnookerPhase(),
        afterFreeball: getSnookerAfterFreeball(),
        foulAwaitingPlayerChange: getSnookerFoulAwaitingPlayerChange(),
        freeBallOffered: isSnookerFreeBallOffered(),
        redsPotted: getSnookerRedsPotted(),
        clearedColors: getSnookerClearedColors().slice(),
        respottedBlack: isSnookerRespottedBlack(),
        goldenBallFouled: isSnookerGoldenBallFouled(),
        currentBreak: getSnookerCurrentBreak(),
        breakBalls: Object.assign({}, getSnookerBreakBallCounts()),
        frameHighP1: getSnookerFrameHighBreak("1"),
        frameHighP2: getSnookerFrameHighBreak("2"),
        foulsP1: getSnookerFrameFouls("1"),
        foulsP2: getSnookerFrameFouls("2"),
        activePlayer: getSnookerActivePlayer(),
        recordedBallPlayer: null
    };
}

function commitSnookerUndoSnapshot(snapshot, recordedBallPlayer) {
    if (!snapshot) {
        return;
    }
    snapshot.recordedBallPlayer = recordedBallPlayer === "1" || recordedBallPlayer === "2"
        ? recordedBallPlayer
        : null;
    snapshot.ts = Date.now();
    snookerUndoStack.push(snapshot);
    if (snookerUndoStack.length > SNOOKER_UNDO_STACK_MAX) {
        snookerUndoStack.shift();
    }
    persistSnookerUndoStack();
    updateScoringUndoButton();
}

function clearSnookerUndoStack() {
    snookerUndoStack = [];
    persistSnookerUndoStack();
    updateScoringUndoButton();
}

const SCORING_UNDO_STACK_MAX = 40;
const SCORING_UNDO_STACK_KEY = "scoringUndoStack";
let scoringUndoStack = [];

function loadScoringUndoStackFromStorage() {
    try {
        const raw = getStorageItem(SCORING_UNDO_STACK_KEY);
        if (!raw) {
            scoringUndoStack = [];
            return;
        }
        const parsed = JSON.parse(raw);
        scoringUndoStack = Array.isArray(parsed) ? parsed.slice(-SCORING_UNDO_STACK_MAX) : [];
    } catch (e) {
        scoringUndoStack = [];
    }
}

function persistScoringUndoStack() {
    try {
        setStorageItem(SCORING_UNDO_STACK_KEY, JSON.stringify(scoringUndoStack || []));
    } catch (e) {
        console.error("Failed to persist scoring undo stack:", e);
    }
}

function clearScoringUndoStack() {
    scoringUndoStack = [];
    persistScoringUndoStack();
    updateScoringUndoButton();
}

/** Clear pool/8-9-10 and snooker scoring undo history (e.g. score reset, clear game). */
function clearAllScoringUndoHistory() {
    clearScoringUndoStack();
    clearSnookerUndoStack();
    updateScoringUndoButton();
}

function captureScoringUndoSnapshot(options) {
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    const snapshotBallState = Object.assign({}, ballState);
    if (options && options.unfadeBallId) {
        snapshotBallState[options.unfadeBallId] = false;
    }
    function parseStoredInt(key) {
        const n = parseInt(getStorageItem(key), 10);
        return Number.isFinite(n) ? n : 0;
    }
    return {
        ballState: snapshotBallState,
        pocketOwners: getPocketBallOwners(),
        playerBallSet: getStorageItem("playerBallSet") || "p1Open",
        ballSetOpenLastPotSlot: getStorageItem("ballSetOpenLastPotSlot") || "",
        ballSetOpenSamePlayerPots: getStorageItem("ballSetOpenSamePlayerPots") || "0",
        ballSetElectionArmed: getStorageItem("ballSetElectionArmed") || "no",
        pendingBallElection: getStorageItem("pendingBallElection") || "",
        rackBreakerSlot: getStorageItem("rackBreakerSlot") || "",
        rackOpponentVisited: getStorageItem("rackOpponentVisited") || "no",
        rackIncomingLostTurn: getStorageItem("rackIncomingLostTurn") || "no",
        activePlayer: getActivePlayerSlot(),
        // Use finite parse (not || 0) so foul penalties below 0 survive undo snapshots.
        p1Score: parseStoredInt("p1ScoreCtrlPanel"),
        p2Score: parseStoredInt("p2ScoreCtrlPanel"),
        p1Balls: parseStoredInt("p1BallsCtrlPanel"),
        p2Balls: parseStoredInt("p2BallsCtrlPanel"),
        foulsP1: getRackFouls("1"),
        foulsP2: getRackFouls("2")
    };
}

function pushScoringUndo(entry) {
    if (!entry || !entry.type) {
        return;
    }
    if (entry.ts == null) {
        entry.ts = Date.now();
    }
    scoringUndoStack.push(entry);
    if (scoringUndoStack.length > SCORING_UNDO_STACK_MAX) {
        scoringUndoStack.shift();
    }
    persistScoringUndoStack();
    updateScoringUndoButton();
}

function discardLastScoringUndoIf(predicate) {
    if (!scoringUndoStack.length) {
        return null;
    }
    const last = scoringUndoStack[scoringUndoStack.length - 1];
    if (!predicate(last)) {
        return null;
    }
    scoringUndoStack.pop();
    persistScoringUndoStack();
    updateScoringUndoButton();
    return last;
}

function setPrimaryScoreAbsolute(player, value, options) {
    if (player !== "1" && player !== "2") {
        return;
    }
    const allowNegative = !!(options && options.allowNegative);
    const min = allowNegative ? -999 : 0;
    const next = Math.min(999, Math.max(min, parseInt(value, 10) || 0));
    setStorageItem("p" + player + "ScoreCtrlPanel", next);
    setStorageItem("p" + player + "Score", next);
    const input = document.getElementById("p" + player + "Score");
    if (input) {
        input.value = next;
    }
    if (typeof bc !== "undefined") {
        bc.postMessage({ player: player, score: next });
    }
}

function setBallsScoreAbsolute(player, value) {
    if (player !== "1" && player !== "2") {
        return;
    }
    const next = Math.min(999, Math.max(-999, parseInt(value, 10) || 0));
    setStorageItem("p" + player + "BallsCtrlPanel", next);
    setStorageItem("p" + player + "Balls", next);
    const input = document.getElementById("p" + player + "Balls");
    if (input) {
        input.value = next;
    }
    if (typeof bc !== "undefined") {
        bc.postMessage({ player: player, balls: next });
    }
}

function restoreBallSetUndoSnapshot(before) {
    if (!before) {
        return;
    }
    const ballSet = before.playerBallSet || "p1Open";
    setStorageItem("playerBallSet", ballSet);
    const radio = document.querySelector('input[name="p1BallSetSelect"][value="' + ballSet + '"]');
    if (radio) {
        radio.checked = true;
    }
    if (typeof bc !== "undefined") {
        bc.postMessage({ playerBallSet: ballSet });
    }
    setStorageItem("ballSetOpenLastPotSlot", before.ballSetOpenLastPotSlot || "");
    setStorageItem("ballSetOpenSamePlayerPots", before.ballSetOpenSamePlayerPots || "0");
    // Missing keys are snapshots from before the election fields existed: clear the prompt.
    setStorageItem("ballSetElectionArmed", before.ballSetElectionArmed || "no");
    setStorageItem("pendingBallElection", before.pendingBallElection || "");
    if (typeof syncBallElectionModal === "function") syncBallElectionModal();
    if (typeof syncDockSlotBallBadges === "function") syncDockSlotBallBadges();
}

function captureBallSetUndoSnapshot() {
    return {
        playerBallSet: getStorageItem("playerBallSet") || "p1Open",
        ballSetOpenLastPotSlot: getStorageItem("ballSetOpenLastPotSlot") || "",
        ballSetOpenSamePlayerPots: getStorageItem("ballSetOpenSamePlayerPots") || "0",
        ballSetElectionArmed: getStorageItem("ballSetElectionArmed") || "no",
        pendingBallElection: getStorageItem("pendingBallElection") || ""
    };
}

function restoreTrackerFromScoringSnapshot(before) {
    if (!before) {
        return;
    }
    clearTrackerRackWinCooldownTimer();
    clearEarlyGameBallRejectCooldown();
    clearTrackerRackWinPending();

    const ballState = before.ballState && typeof before.ballState === "object" ? before.ballState : {};
    setStorageItem("ballState", JSON.stringify(ballState));
    document.querySelectorAll("#ballTrackerDiv .ball").forEach(function (ball) {
        if (isTrackerActionBallId(ball.id)) {
            return;
        }
        const faded = !!ballState[ball.id];
        ball.classList.toggle("faded", faded);
        ball.classList.remove("ball-win-cooldown");
        ball.removeAttribute("aria-disabled");
        if (typeof bc !== "undefined") {
            if (faded) {
                bc.postMessage({ toggle: ball.id });
            } else {
                bc.postMessage({ resetBall: ball.id });
            }
        }
    });

    setPocketBallOwners(before.pocketOwners || {});
    restoreBallSetUndoSnapshot(before);

    setStorageItem("rackBreakerSlot", before.rackBreakerSlot || "");
    setStorageItem("rackOpponentVisited", before.rackOpponentVisited === "yes" ? "yes" : "no");
    setStorageItem("rackIncomingLostTurn", before.rackIncomingLostTurn === "yes" ? "yes" : "no");
    if (before.activePlayer === "1" || before.activePlayer === "2") {
        setSnookerActivePlayerFromUndo(before.activePlayer);
    }
    if (before.foulsP1 != null || before.foulsP2 != null) {
        setRackFouls("1", before.foulsP1 || 0);
        setRackFouls("2", before.foulsP2 || 0);
    }
    syncRackBreakerPickerVisibility();
    syncPlayerSlotPickerUI();
    updateRackBreakerBallLock();
}

function syncBallTrackerRows() {
    const objectRow = document.getElementById("ballTrackerObjectRow");
    const actionRow = document.getElementById("ballTrackerActionRow");
    const foulRow = document.getElementById("ballTrackerFoulRow");
    if (!objectRow || !actionRow) {
        return;
    }
    const foulCounter = document.getElementById("rackFoulCounter");
    const b10 = document.getElementById("ball 10");
    const b11 = document.getElementById("ball 11");
    const poolFoul = document.getElementById("poolFoulBtn");
    const poolRespot = document.getElementById("poolRespotBtn");
    const undo = document.getElementById("snookerUndoBtn");

    if (isSnookerBallMode()) {
        // Game colors + Free / Foul / Undo on one row (spacer between groups).
        // Rack/frame foul totals stay on their own row below.
        for (let i = 1; i <= 9; i++) {
            const el = document.getElementById("ball " + i);
            if (el) {
                objectRow.appendChild(el);
            }
        }
        if (b10) {
            objectRow.appendChild(b10);
        }
        if (b11) {
            objectRow.appendChild(b11);
        }
        if (undo) {
            objectRow.appendChild(undo);
        }
        if (poolFoul) {
            actionRow.appendChild(poolFoul);
        }
        if (poolRespot) {
            actionRow.appendChild(poolRespot);
        }
    } else {
        // Pool: numbered object balls in order; Foul / Respot / Undo on the second row.
        for (let i = 1; i <= 15; i++) {
            const el = document.getElementById("ball " + i);
            if (el) {
                objectRow.appendChild(el);
            }
        }
        if (poolFoul) {
            actionRow.appendChild(poolFoul);
        }
        if (poolRespot) {
            actionRow.appendChild(poolRespot);
        }
        if (undo) {
            actionRow.appendChild(undo);
        }
    }
    if (foulRow && foulCounter) {
        foulRow.appendChild(foulCounter);
    }
    updateRackFoulDisplay();
    syncBallTrackerActionRowVisibility();
}

function syncBallTrackerActionRowVisibility() {
    const actionRow = document.getElementById("ballTrackerActionRow");
    if (actionRow) {
        const hasBallControls = Array.prototype.some.call(actionRow.querySelectorAll(".ball"), function (ball) {
            return !ball.classList.contains("noShow");
        });
        actionRow.classList.toggle("has-controls", hasBallControls);
    }
    const foulRow = document.getElementById("ballTrackerFoulRow");
    const foulCounter = document.getElementById("rackFoulCounter");
    if (foulRow) {
        const hasFoulCounter = !!(foulCounter && !foulCounter.classList.contains("noShow"));
        foulRow.classList.toggle("has-controls", hasFoulCounter);
    }
}

function syncPoolFoulButtonVisibility() {
    const btn = document.getElementById("poolFoulBtn");
    if (!btn) {
        return;
    }
    // Snooker uses ball 11 + foul picker; pool games get a dedicated Foul control.
    const show = !isSnookerBallMode() && isBallTrackerControlsVisible();
    btn.classList.toggle("noShow", !show);
    syncBallTrackerActionRowVisibility();
}

function syncPoolRespotButtonVisibility() {
    const btn = document.getElementById("poolRespotBtn");
    if (!btn) {
        return;
    }
    const show = isPoolRespotGame() && !isSnookerBallMode() && isBallTrackerControlsVisible();
    btn.classList.toggle("noShow", !show);
    syncBallTrackerActionRowVisibility();
}

/** Enable Respot only when at least one object ball is faded (Bank / One Pocket). */
function updatePoolRespotButton() {
    syncPoolRespotButtonVisibility();
    const btn = document.getElementById("poolRespotBtn");
    if (!btn) {
        return;
    }
    if (btn.classList.contains("noShow")) {
        btn.classList.add("snooker-ball-disabled");
        btn.setAttribute("aria-disabled", "true");
        return;
    }
    const canRespot = canApplyPoolRespot();
    btn.classList.toggle("snooker-ball-disabled", !canRespot);
    if (canRespot) {
        btn.removeAttribute("aria-disabled");
        btn.title = "Respot a potted ball (no score change)";
    } else {
        btn.setAttribute("aria-disabled", "true");
        btn.title = "No potted balls to respot";
    }
}

function updateScoringUndoButton() {
    const btn = document.getElementById("snookerUndoBtn");
    syncPoolFoulButtonVisibility();
    updatePoolRespotButton();
    updateRackFoulDisplay();
    if (!btn) {
        return;
    }
    const show = isBallTrackerControlsVisible();
    const awaitingBreaker = isPlayerSlotPickerBreakerMode();
    const hasSnookerUndo = isSnookerBallMode() && snookerUndoStack.length > 0;
    const hasPoolUndo = scoringUndoStack.length > 0;
    // Rack/frame is committed once Breaking Player / End Match is shown.
    const canUndo = show && !awaitingBreaker && (hasSnookerUndo || hasPoolUndo);
    btn.classList.toggle("noShow", !show);
    btn.classList.toggle("snooker-ball-disabled", !canUndo);
    if (canUndo) {
        btn.removeAttribute("aria-disabled");
        btn.title = isSnookerBallMode() && hasSnookerUndo
            ? "Undo last pot, foul, or player change"
            : "Undo last scoring action (pots, fouls, respot, breaker, player change)";
    } else {
        btn.setAttribute("aria-disabled", "true");
        btn.title = awaitingBreaker
            ? "Rack/frame committed — choose Breaking Player (edit via stats if needed)"
            : "Undo last scoring action";
    }
    syncBallTrackerActionRowVisibility();
}

function setSnookerActivePlayerFromUndo(player) {
    const slot = player === "2" ? "2" : "1";
    setStorageItem("activePlayer", slot);
    setStorageItem("toggleState", slot === "1");
    const checkbox = document.getElementById("playerToggleCheckbox");
    if (checkbox) {
        checkbox.checked = slot === "1";
    }
    updateActivePlayerNameDisplay();
    const useToggleCheckbox = document.getElementById("useToggleSetting");
    if (useToggleCheckbox && useToggleCheckbox.checked && typeof bc !== "undefined") {
        const breakerSlot = getRackBreakerSlot() || "";
        const bothPlayers = getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
        if (bothPlayers && isRackBreakerPromptEnabled() && !breakerSlot) {
            bc.postMessage({ clockDisplay: "hideActivePlayer", rackBreakerSlot: "" });
        } else {
            bc.postMessage({ clockDisplay: "toggleActivePlayer", player: slot === "1", rackBreakerSlot: breakerSlot });
        }
    }
}

function setSnookerPointsAbsolute(player, value) {
    if (player !== "1" && player !== "2") {
        return;
    }
    const next = Math.min(999, Math.max(0, parseInt(value, 10) || 0));
    setStorageItem("p" + player + "BallsCtrlPanel", next);
    setStorageItem("p" + player + "Balls", next);
    const ballsInput = document.getElementById("p" + player + "Balls");
    if (ballsInput) {
        ballsInput.value = next;
    }
    if (typeof bc !== "undefined") {
        bc.postMessage({ player: player, balls: next });
    }
}

async function undoLastScoringAction() {
    if (isPlayerSlotPickerBreakerMode()) {
        return;
    }
    const btn = document.getElementById("snookerUndoBtn");
    if (btn && (btn.classList.contains("snooker-ball-disabled") || btn.getAttribute("aria-disabled") === "true")) {
        return;
    }
    const snookerLast = (isSnookerBallMode() && snookerUndoStack.length)
        ? snookerUndoStack[snookerUndoStack.length - 1]
        : null;
    const scoringLast = scoringUndoStack.length
        ? scoringUndoStack[scoringUndoStack.length - 1]
        : null;
    if (!snookerLast && !scoringLast) {
        return;
    }
    // Prefer the newest entry across snooker snapshots and typed scoring undos
    // (e.g. Active Player switch uses scoringUndoStack like other game types).
    const snookerTs = snookerLast && snookerLast.ts != null ? snookerLast.ts : 0;
    const scoringTs = scoringLast && scoringLast.ts != null ? scoringLast.ts : 0;
    if (snookerLast && (!scoringLast || snookerTs >= scoringTs)) {
        await undoLastSnookerAction();
        return;
    }
    if (window.PlayerStats && typeof window.PlayerStats.flushRackRecordQueue === "function") {
        try {
            await window.PlayerStats.flushRackRecordQueue();
        } catch (err) {
            console.error("flushRackRecordQueue before undo:", err);
        }
    }
    const entry = scoringUndoStack.pop();
    persistScoringUndoStack();
    updateScoringUndoButton();
    try {
        await applyScoringUndoEntry(entry);
    } catch (err) {
        console.error("Scoring undo failed:", err);
    }
    updateScoreControlAvailability();
    updateCallGameButton();
    updateResetScoreButton();
    if (window.PlayerStats && typeof window.PlayerStats.maybeDiscardCloudIfFreshStart === "function") {
        window.PlayerStats.maybeDiscardCloudIfFreshStart();
    }
    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }
    if (window.PlayerStats && typeof window.PlayerStats.broadcastOverlayStatsIfEnabled === "function") {
        window.PlayerStats.broadcastOverlayStatsIfEnabled();
    }
    console.log("Scoring action undone:", entry && entry.type);
}

async function applyScoringUndoEntry(entry) {
    if (!entry) {
        return;
    }
    if (entry.type === "breakerPick") {
        const before = entry.before || {};
        setStorageItem("rackBreakerSlot", before.rackBreakerSlot || "");
        setStorageItem("lastRackBreakerSlot", before.lastRackBreakerSlot || "");
        setRackOpponentVisited(before.rackOpponentVisited === "yes");
        setRackIncomingLostTurn(before.rackIncomingLostTurn === "yes");
        setSnookerActivePlayerFromUndo(before.activePlayer === "2" ? "2" : "1");
        syncRackBreakerPickerVisibility();
        syncPlayerSlotPickerUI();
        updateRackBreakerBallLock();
        updateScoringUndoButton();
        return;
    }
    if (entry.type === "playerSwitch") {
        const before = entry.before || {};
        setRackOpponentVisited(before.rackOpponentVisited === "yes");
        setRackIncomingLostTurn(before.rackIncomingLostTurn === "yes");
        setSnookerActivePlayerFromUndo(before.activePlayer === "2" ? "2" : "1");
        if (isSnookerBallMode() && before.snookerCurrentBreak != null) {
            setSnookerCurrentBreak(before.snookerCurrentBreak || 0);
            setSnookerBreakBallCounts(
                before.snookerBreakBalls && typeof before.snookerBreakBalls === "object"
                    ? before.snookerBreakBalls
                    : {}
            );
            if (before.snookerPhase) {
                setSnookerPhase(before.snookerPhase);
            }
            setSnookerAfterFreeball(!!before.snookerAfterFreeball);
            setSnookerFoulAwaitingPlayerChange(!!before.snookerFoulAwaitingPlayerChange);
            setSnookerFreeBallOffered(!!before.snookerFreeBallOffered);
            updateSnookerBallAvailability();
            refreshSnookerOverlayStats();
        }
        syncPlayerSlotPickerUI();
        updateRackBreakerBallLock();
        updateScoringUndoButton();
        return;
    }
    if (entry.type === "foul") {
        const before = entry.before || {};
        setRackFouls("1", before.foulsP1 || 0);
        setRackFouls("2", before.foulsP2 || 0);
        if (before.p1Score != null) {
            setPrimaryScoreAbsolute("1", before.p1Score, { allowNegative: true });
        }
        if (before.p2Score != null) {
            setPrimaryScoreAbsolute("2", before.p2Score, { allowNegative: true });
        }
        if (before.p1Balls != null) {
            setBallsScoreAbsolute("1", before.p1Balls);
        }
        if (before.p2Balls != null) {
            setBallsScoreAbsolute("2", before.p2Balls);
        }
        setRackOpponentVisited(before.rackOpponentVisited === "yes");
        setRackIncomingLostTurn(before.rackIncomingLostTurn === "yes");
        setSnookerActivePlayerFromUndo(before.activePlayer === "2" ? "2" : "1");
        syncPlayerSlotPickerUI();
        updateRackBreakerBallLock();
        updateScoringUndoButton();
        updateScoreControlAvailability();
        if (window.PlayerStats && typeof window.PlayerStats.broadcastOverlayStatsIfEnabled === "function") {
            window.PlayerStats.broadcastOverlayStatsIfEnabled();
        }
        return;
    }
    if (entry.type === "respot") {
        const ballId = entry.ballId;
        const ball = ballId ? document.getElementById(ballId) : null;
        if (ball && !ball.classList.contains("faded")) {
            ball.classList.add("faded");
            const ballState = JSON.parse(getStorageItem("ballState") || "{}");
            ballState[ballId] = true;
            setStorageItem("ballState", JSON.stringify(ballState));
            if (typeof bc !== "undefined") {
                bc.postMessage({ toggle: ballId });
            }
        }
        if (entry.previousOwner === "1" || entry.previousOwner === "2") {
            const owners = getPocketBallOwners();
            owners[ballId] = entry.previousOwner;
            setPocketBallOwners(owners);
        }
        updatePoolRespotButton();
        updateScoringUndoButton();
        updateScoreControlAvailability();
        publishCloudStateAfterTrackerChange();
        return;
    }
    if (entry.type === "fade") {
        const ball = document.getElementById(entry.ballId);
        if (ball && ball.classList.contains("faded")) {
            ball.classList.remove("faded");
            const ballState = JSON.parse(getStorageItem("ballState") || "{}");
            ballState[entry.ballId] = false;
            setStorageItem("ballState", JSON.stringify(ballState));
            if (typeof bc !== "undefined") {
                bc.postMessage({ resetBall: entry.ballId });
            }
        }
        restoreBallSetUndoSnapshot(entry.ballSetBefore);
        if (entry.recordedBall && entry.player) {
            await undoTrackerBallPot(entry.player);
        }
        return;
    }

    if (entry.type === "earlyGameBallReject") {
        const ball = document.getElementById(entry.ballId);
        if (ball && ball.classList.contains("faded")) {
            ball.classList.remove("faded");
            const ballState = JSON.parse(getStorageItem("ballState") || "{}");
            ballState[entry.ballId] = false;
            setStorageItem("ballState", JSON.stringify(ballState));
            if (typeof bc !== "undefined") {
                bc.postMessage({ resetBall: entry.ballId });
            }
        }
        clearEarlyGameBallRejectCooldown();
        if (entry.recordedBall && entry.player) {
            await undoTrackerBallPot(entry.player);
        }
        return;
    }

    if (entry.type === "rackWin" || entry.type === "rackLoss" || entry.type === "snookerFrame") {
        // Restore scores before tracker/breaker UI so race-lock checks see the pre-win scoreline.
        if (entry.before) {
            setPrimaryScoreAbsolute("1", entry.before.p1Score);
            setPrimaryScoreAbsolute("2", entry.before.p2Score);
            setBallsScoreAbsolute("1", entry.before.p1Balls);
            setBallsScoreAbsolute("2", entry.before.p2Balls);
        }
        restoreTrackerFromScoringSnapshot(entry.before);
        if (entry.player && window.PlayerStats && typeof window.PlayerStats.undoLastRack === "function") {
            await window.PlayerStats.undoLastRack(entry.player);
        }
        // Game-ball pot was recorded for the shooter (active player), not always entry.player (rackLoss credits opponent).
        if (entry.recordedBall && entry.recordedBallPlayer) {
            await undoTrackerBallPot(entry.recordedBallPlayer);
        }
        if (entry.type === "snookerFrame" && isSnookerBallMode()) {
            updateSnookerBallAvailability();
            updateSnookerGoldVisibility();
            refreshSnookerOverlayStats();
        }
        // Do not re-prompt for breaker — snapshot already restored Active Player / breaker for further undos.
        updateScoreControlAvailability();
        updateCallGameButton();
        updateScoringUndoButton();
        return;
    }

    if (entry.type === "straightPot") {
        const ball = document.getElementById(entry.ballId);
        if (ball && ball.classList.contains("faded")) {
            ball.classList.remove("faded");
            const ballState = JSON.parse(getStorageItem("ballState") || "{}");
            ballState[entry.ballId] = false;
            setStorageItem("ballState", JSON.stringify(ballState));
            if (typeof bc !== "undefined") {
                bc.postMessage({ resetBall: entry.ballId });
            }
        }
        const owners = getPocketBallOwners();
        delete owners[entry.ballId];
        setPocketBallOwners(owners);
        if (entry.player) {
            postScore("sub", entry.player);
        }
        return;
    }

    if (entry.type === "pocketPot") {
        if (entry.awardedRack) {
            if (entry.before) {
                setPrimaryScoreAbsolute("1", entry.before.p1Score);
                setPrimaryScoreAbsolute("2", entry.before.p2Score);
                setBallsScoreAbsolute("1", entry.before.p1Balls);
                setBallsScoreAbsolute("2", entry.before.p2Balls);
            }
            restoreTrackerFromScoringSnapshot(entry.before);
            if (entry.player && window.PlayerStats && typeof window.PlayerStats.undoLastRack === "function") {
                await window.PlayerStats.undoLastRack(entry.player);
            }
            // Ball pot that triggered the rack was also recorded — undo it if still last.
            if (entry.player && window.PlayerStats && typeof window.PlayerStats.undoLastBall === "function") {
                try {
                    await window.PlayerStats.undoLastBall(entry.player);
                } catch (err) {
                    console.error("undoLastBall after pocket rack undo:", err);
                }
            }
            updateScoreControlAvailability();
            updateCallGameButton();
            updateScoringUndoButton();
            return;
        }
        const ball = document.getElementById(entry.ballId);
        if (ball && ball.classList.contains("faded")) {
            ball.classList.remove("faded");
            const ballState = JSON.parse(getStorageItem("ballState") || "{}");
            ballState[entry.ballId] = false;
            setStorageItem("ballState", JSON.stringify(ballState));
            if (typeof bc !== "undefined") {
                bc.postMessage({ resetBall: entry.ballId });
            }
        }
        const owners = getPocketBallOwners();
        delete owners[entry.ballId];
        setPocketBallOwners(owners);
        if (entry.player) {
            postBalls("sub", entry.player);
        }
    }
}

async function undoLastSnookerAction() {
    if (!isSnookerBallMode()) {
        return;
    }
    const btn = document.getElementById("snookerUndoBtn");
    if (btn && (btn.classList.contains("snooker-ball-disabled") || btn.getAttribute("aria-disabled") === "true")) {
        return;
    }
    if (snookerUndoStack.length === 0) {
        return;
    }
    const snap = snookerUndoStack.pop();
    persistSnookerUndoStack();
    updateScoringUndoButton();
    clearSnookerColorFeedback();

    setSnookerPointsAbsolute("1", snap.p1Points);
    setSnookerPointsAbsolute("2", snap.p2Points);
    setSnookerPhase(snap.phase);
    setSnookerAfterFreeball(!!snap.afterFreeball);
    setSnookerFoulAwaitingPlayerChange(!!snap.foulAwaitingPlayerChange);
    setSnookerFreeBallOffered(!!snap.freeBallOffered);
    setSnookerRedsPotted(snap.redsPotted || 0);
    setSnookerClearedColors(Array.isArray(snap.clearedColors) ? snap.clearedColors : []);
    setSnookerRespottedBlack(!!snap.respottedBlack);
    clearSnookerRespottedBlackCooldown();
    setSnookerGoldenBallFouled(!!snap.goldenBallFouled);
    setSnookerCurrentBreak(snap.currentBreak || 0);
    setSnookerBreakBallCounts(
        snap.breakBalls && typeof snap.breakBalls === "object" ? snap.breakBalls : {}
    );
    setSnookerFrameHighBreak("1", snap.frameHighP1 || 0);
    setSnookerFrameHighBreak("2", snap.frameHighP2 || 0);
    setSnookerFrameFouls("1", snap.foulsP1 || 0);
    setSnookerFrameFouls("2", snap.foulsP2 || 0);
    if (snap.activePlayer === "1" || snap.activePlayer === "2") {
        setSnookerActivePlayerFromUndo(snap.activePlayer);
    }

    if (snap.recordedBallPlayer &&
        window.PlayerStats &&
        typeof window.PlayerStats.undoLastBall === "function") {
        try {
            await window.PlayerStats.undoLastBall(snap.recordedBallPlayer);
        } catch (err) {
            console.error("PlayerStats snooker undo ball error:", err);
        }
    }

    updateSnookerBallAvailability();
    updateSnookerGoldVisibility();
    updateScoreControlAvailability();
    refreshSnookerOverlayStats();
    updateScoringUndoButton();
    updateResetScoreButton();
    if (window.PlayerStats && typeof window.PlayerStats.maybeDiscardCloudIfFreshStart === "function") {
        window.PlayerStats.maybeDiscardCloudIfFreshStart();
    }
    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }
    console.log("Snooker action undone");
}

/** End the current visit without adding foul/award points to the break. */
function endSnookerBreak() {
    setSnookerCurrentBreak(0);
    clearSnookerBreakBallCounts();
    if (window.PlayerStats && typeof window.PlayerStats.broadcastOverlayStatsIfEnabled === 'function') {
        window.PlayerStats.broadcastOverlayStatsIfEnabled();
    }
}

function getSnookerFrameBreakSnapshot() {
    // Fold any in-progress break into the frame high before snapshotting.
    const active = getSnookerActivePlayer();
    const current = getSnookerCurrentBreak();
    if (current > getSnookerFrameHighBreak(active)) {
        setSnookerFrameHighBreak(active, current);
    }
    return {
        highBreakP1: getSnookerFrameHighBreak("1"),
        highBreakP2: getSnookerFrameHighBreak("2"),
        foulsP1: getSnookerFrameFouls("1"),
        foulsP2: getSnookerFrameFouls("2"),
        p1Score: parseInt(getStorageItem("p1BallsCtrlPanel"), 10) || 0,
        p2Score: parseInt(getStorageItem("p2BallsCtrlPanel"), 10) || 0
    };
}

function applySnookerFrameWinToDisplay(winnerSlot) {
    if (winnerSlot !== "1" && winnerSlot !== "2") {
        return;
    }
    const key = "p" + winnerSlot + "ScoreCtrlPanel";
    let frames = parseInt(getStorageItem(key), 10) || 0;
    const raceTarget = getRaceTarget();
    if (raceTarget !== null && frames >= raceTarget) {
        return;
    }
    frames = Math.min(999, frames + 1);
    setStorageItem(key, frames);
    setStorageItem("p" + winnerSlot + "Score", frames);
    const input = document.getElementById("p" + winnerSlot + "Score");
    if (input) {
        input.value = frames;
    }
    bc.postMessage({ player: winnerSlot, score: frames });
    if (winnerSlot === "1") {
        p1ScoreValue = frames;
    } else {
        p2ScoreValue = frames;
    }
}

function updateSnookerRackFrameLabels() {
    updateResetScoreButton();
    const racksHeader = document.getElementById("statsBoardRacksHeader");
    if (racksHeader) {
        racksHeader.textContent = isSnooker() ? "Frames W/L" : "Racks W/L";
    }
    const raceLabel = document.getElementById("raceInfo");
    if (raceLabel) {
        raceLabel.textContent = isSnooker() ? "Best Of:" : "Race Info:";
    }
}

function isRaceComplete() {
    return isGameScoringLocked();
}

function getRaceTarget() {
    const raceInput = document.getElementById("raceInfoTxt");
    let raceString = '';

    if (raceInput && raceInput.value && raceInput.value.trim().length > 0) {
        raceString = raceInput.value.trim();
    } else {
        raceString = (getStorageItem("raceInfo") || '').toString().trim();
    }

    const gameType = typeof isSnooker === 'function' && isSnooker()
        ? 'game8'
        : (getStorageItem('gameType') || 'game1');
    if (window.ScoreboardHelpers && typeof window.ScoreboardHelpers.parseRaceTarget === 'function') {
        return window.ScoreboardHelpers.parseRaceTarget(raceString, gameType);
    }

    if (!raceString) {
        return null;
    }

    const matches = raceString.match(/\d+/g);
    if (!matches || matches.length === 0) {
        return null;
    }

    const target = parseInt(matches[matches.length - 1], 10);
    if (!Number.isFinite(target) || target <= 0) {
        return null;
    }

    if (gameType === 'game8') {
        return Math.floor(target / 2) + 1;
    }

    return target;
}

function isGameScoringLocked() {
    const raceTarget = getRaceTarget();
    if (raceTarget === null) {
        return false;
    }
    const p1Input = document.getElementById("p1Score");
    const p2Input = document.getElementById("p2Score");
    const p1Value = p1Input
        ? (parseInt(p1Input.value, 10) || 0)
        : (parseInt(getStorageItem("p1ScoreCtrlPanel"), 10) || 0);
    const p2Value = p2Input
        ? (parseInt(p2Input.value, 10) || 0)
        : (parseInt(getStorageItem("p2ScoreCtrlPanel"), 10) || 0);
    if (window.ScoreboardHelpers && typeof window.ScoreboardHelpers.isRaceLocked === 'function') {
        return window.ScoreboardHelpers.isRaceLocked(p1Value, p2Value, raceTarget);
    }
    return p1Value >= raceTarget || p2Value >= raceTarget;
}

function updateBallTrackerLockState() {
    const locked = isGameScoringLocked();
    const tracker = getBallTrackerPanel();
    if (tracker) {
        tracker.classList.toggle("ball-tracker-locked", locked);
    }
    document.querySelectorAll("#ballTrackerDiv .ball").forEach(function (ball) {
        if (locked) {
            ball.classList.add("snooker-ball-disabled");
            ball.setAttribute("aria-disabled", "true");
        } else if (!isSnookerBallMode()) {
            ball.classList.remove("snooker-ball-disabled");
            ball.removeAttribute("aria-disabled");
        }
    });
    if (!locked && isSnookerBallMode()) {
        updateSnookerBallAvailability();
    }
    ["sendP1Balls", "sendP1BallsSub", "sendP2Balls", "sendP2BallsSub"].forEach(function (id) {
        const btn = document.getElementById(id);
        if (btn) {
            btn.disabled = locked;
            btn.classList.toggle("disabled", locked);
        }
    });
    ["p1Balls", "p2Balls"].forEach(function (id) {
        const input = document.getElementById(id);
        if (input) {
            input.readOnly = locked;
            input.classList.toggle("read-only", locked);
        }
    });
    if (locked) {
        closeScoringPickers();
    }
    // Keep awaiting-breaker styling in sync when race lock flips (End Match).
    updateRackBreakerBallLock();
}

/** Mid-match reset label (race complete → End Match). */
function getResetScoreActionLabel() {
    return "Restart Match";
}

/**
 * Fresh match start: no racks/frames, no balls/points, no fouls, no breaker.
 * Restart Match has nothing to clear — disable it. End Match stays available when race is complete.
 */
function isMatchFreshStart() {
    if (isRaceComplete()) {
        return false;
    }
    function storedScore(key) {
        const n = parseInt(getStorageItem(key), 10);
        return Number.isFinite(n) ? n : 0;
    }
    if (storedScore("p1ScoreCtrlPanel") !== 0 || storedScore("p2ScoreCtrlPanel") !== 0) {
        return false;
    }
    if (storedScore("p1BallsCtrlPanel") !== 0 || storedScore("p2BallsCtrlPanel") !== 0) {
        return false;
    }
    if (getRackFouls("1") > 0 || getRackFouls("2") > 0) {
        return false;
    }
    if (getRackBreakerSlot()) {
        return false;
    }
    return true;
}

function canResetOrEndMatch() {
    return !isMatchFreshStart();
}

/** Label/style for reset: "Restart Match" until race/Best Of is met, then "End Match". Always danger. */
function updateResetScoreButton() {
    const resetBtn = document.getElementById("resetScores");
    if (!resetBtn) {
        return;
    }
    const endMatch = isRaceComplete();
    const label = endMatch ? "End Match" : getResetScoreActionLabel();
    const hint = endMatch ? "Save Match Stats" : "Discard Match Stats";
    const labelEl = resetBtn.querySelector(".match-action-label");
    const hintEl = resetBtn.querySelector(".match-action-hint");
    if (labelEl && hintEl) {
        labelEl.textContent = label;
        hintEl.textContent = hint;
    } else {
        resetBtn.textContent = label;
    }
    resetBtn.classList.add("danger-btn");
    // Danger class owns color; clear any leftover inline race-complete green.
    resetBtn.style.backgroundColor = "";
    resetBtn.style.color = "";
    const enabled = canResetOrEndMatch();
    resetBtn.classList.toggle("disabled", !enabled);
    resetBtn.setAttribute("aria-disabled", enabled ? "false" : "true");
    if (enabled) {
        resetBtn.removeAttribute("tabindex");
    } else {
        resetBtn.setAttribute("tabindex", "-1");
    }
}

window.isMatchFreshStart = isMatchFreshStart;
window.canResetOrEndMatch = canResetOrEndMatch;

/** Show Call Match Early when racks/frames exist and the race is not yet complete. */
function updateCallGameButton() {
    const wrap = document.getElementById("callGameWrap");
    if (!wrap) {
        return;
    }
    const canCall = !isRaceComplete() &&
        window.PlayerStats &&
        typeof window.PlayerStats.canCallGame === "function" &&
        window.PlayerStats.canCallGame();
    wrap.classList.toggle("noShow", !canCall);
}

function setSnookerBallDisabled(ballNum, disabled) {
    const el = document.getElementById("ball " + ballNum);
    if (!el) {
        return;
    }
    el.classList.toggle("snooker-ball-disabled", !!disabled);
    el.setAttribute("aria-disabled", disabled ? "true" : "false");
}

function getSnookerRemainingReds() {
    return Math.max(0, 15 - getEffectiveSnookerRedsPotted());
}

function refreshSnookerOverlayStats() {
    if (window.PlayerStats && typeof window.PlayerStats.publishSnookerOverlayLiveStats === "function") {
        window.PlayerStats.publishSnookerOverlayLiveStats();
    } else if (window.PlayerStats && typeof window.PlayerStats.broadcastOverlayStatsIfEnabled === "function") {
        window.PlayerStats.broadcastOverlayStatsIfEnabled();
    }
    updateRackFoulDisplay();
}

/** True once the frame is in colors-only clearance and yellow→black are all off the table. */
function areSnookerColorsAllCleared() {
    if (getSnookerRemainingReds() > 0) {
        return false;
    }
    for (let i = 2; i <= 7; i++) {
        if (!isSnookerColorCleared(i)) {
            return false;
        }
    }
    return true;
}

/** Next color that must be potted in clearance order (yellow→…→black), or null if all cleared. */
function getNextSnookerClearanceColor() {
    for (let i = 2; i <= 7; i++) {
        if (!isSnookerColorCleared(i)) {
            return i;
        }
    }
    return null;
}

/**
 * WPBSA: Free Ball nominates a ball other than the ball on.
 * When Black is the only object ball remaining, Free Ball cannot apply.
 */
function isOnlySnookerBlackRemaining() {
    if (getSnookerRemainingReds() > 0) {
        return false;
    }
    return getNextSnookerClearanceColor() === 7;
}

/** Points for the lowest ball still on the table (free ball scores this value). */
function getSnookerLowestBallPoints() {
    if (!isSnookerBallMode()) {
        return 1;
    }
    if (getSnookerRemainingReds() > 0) {
        return (SNOOKER_BALL_META[1] && SNOOKER_BALL_META[1].points) || 1;
    }
    const nextColor = getNextSnookerClearanceColor();
    if (nextColor && SNOOKER_BALL_META[nextColor]) {
        return (SNOOKER_BALL_META[nextColor].points) || 1;
    }
    return 1;
}

/**
 * WPBSA foul value for a selected foul key.
 * Cue-ball (white) fouls use the value of the ball on (min 4).
 * Object-ball fouls use that ball's value (min 4 for yellow–brown).
 */
function getSnookerFoulPointsForKey(foulKey) {
    const key = String(foulKey || "").trim().toLowerCase();
    if (!key) {
        return 0;
    }
    if (key === "white") {
        return Math.max(4, getSnookerLowestBallPoints());
    }
    return SNOOKER_FOUL_POINTS[key] || 0;
}

function refreshSnookerFreeBallLabel() {
    const el = document.getElementById("ball 10");
    if (!el || !isSnookerBallMode()) {
        return;
    }
    const pts = getSnookerLowestBallPoints();
    el.title = "Free Ball (" + pts + "-point)";
}

/** Final-colors package: 27 normally, or 47 when Golden Ball is enabled and still in play. */
function getSnookerFinalColorsPoints() {
    let pts = 27;
    if (isSnookerGoldEnabled() && !isSnookerGoldenBallFouled() && !isSnookerColorCleared(8)) {
        pts += (SNOOKER_BALL_META[8] && SNOOKER_BALL_META[8].points) || 20;
    }
    return pts;
}

/**
 * Points left on the table for frame mathematics / Points Remaining:
 *   (unpotted reds × 8) + final colors package (27, or 47 with Golden Ball).
 * Once reds are gone, sum only the uncleared colors still on the table (+ gold if available).
 */
function getSnookerPointsRemainingOnTable() {
    if (!isSnookerBallMode()) {
        return 0;
    }
    const redsOnTable = getSnookerRemainingReds();
    if (redsOnTable > 0) {
        return redsOnTable * 8 + getSnookerFinalColorsPoints();
    }

    // Colors-only clearance: count what's still on the table.
    let pts = 0;
    for (let i = 2; i <= 7; i++) {
        if (!isSnookerColorCleared(i)) {
            pts += (SNOOKER_BALL_META[i] && SNOOKER_BALL_META[i].points) || 0;
        }
    }
    if (isSnookerGoldEnabled() && !isSnookerGoldenBallFouled() && !isSnookerColorCleared(8)) {
        pts += (SNOOKER_BALL_META[8] && SNOOKER_BALL_META[8].points) || 20;
    }
    return pts;
}

window.getSnookerBreakBallsForPublish = getSnookerBreakBallsForPublish;
window.getSnookerCurrentBreak = getSnookerCurrentBreak;
window.getSnookerPointsRemainingOnTable = getSnookerPointsRemainingOnTable;
window.getEffectiveSnookerRedsPotted = getEffectiveSnookerRedsPotted;
window.getSnookerRedsPotted = getSnookerRedsPotted;
window.getSnookerAfterFreeball = getSnookerAfterFreeball;
window.getSnookerFinalColorsPoints = getSnookerFinalColorsPoints;

/**
 * Remaining points for a player's maximum continuing break:
 * table remaining (reds×8 + 27/47, or clearance colors) plus +7 when this player
 * is at the table on a color-after-red (owed color for the visit).
 */
function getSnookerRemainingTablePoints(playerSlot) {
    if (!isSnookerBallMode()) {
        return 0;
    }
    let pts = getSnookerPointsRemainingOnTable();
    const slot = playerSlot === "2" || playerSlot === 2 ? "2" : (playerSlot === "1" || playerSlot === 1 ? "1" : null);
    const atTable = !slot || getActivePlayerSlot() === slot;
    if (atTable && getSnookerPhase() === "color") {
        pts += 7;
    }
    return pts;
}

/**
 * Possible break = current break (active player) + remaining table potential for that player.
 */
function getSnookerPossibleBreak(playerSlot) {
    if (!isSnookerBallMode()) {
        return 0;
    }
    const slot = playerSlot === "2" || playerSlot === 2 ? "2" : "1";
    const current = getActivePlayerSlot() === slot ? getSnookerCurrentBreak() : 0;
    return current + getSnookerRemainingTablePoints(slot);
}

/**
 * Frame score margin vs opponent, compared to points left on the table.
 * Points Remaining = reds×8 + 27/47 (or clearance colors) — not visit-scoped.
 * When |diff| > remaining, the trailing player cannot catch up without fouls:
 *   lagging → pointsRemainingTone "danger" (red)
 *   leading → pointsRemainingTone "safe" (green)
 * showMargin is false while both players are still on 0 frame points.
 */
function getSnookerScoreMargin(playerSlot) {
    if (!isSnookerBallMode()) {
        return {
            diff: 0,
            remaining: 0,
            display: "0",
            critical: false,
            safe: false,
            pointsRemainingTone: "",
            showMargin: false
        };
    }
    const slot = playerSlot === "2" || playerSlot === 2 ? "2" : "1";
    const other = slot === "1" ? "2" : "1";
    const mine = parseInt(getStorageItem("p" + slot + "BallsCtrlPanel"), 10) || 0;
    const theirs = parseInt(getStorageItem("p" + other + "BallsCtrlPanel"), 10) || 0;
    const showMargin = mine !== 0 || theirs !== 0;
    const diff = mine - theirs;
    const remaining = getSnookerPointsRemainingOnTable();
    let display;
    if (diff > 0) {
        display = "+" + diff;
    } else if (diff < 0) {
        display = String(diff);
    } else {
        display = "0";
    }
    const cannotComeback = Math.abs(diff) > remaining;
    const critical = showMargin && diff < 0 && cannotComeback;
    const safe = showMargin && diff > 0 && cannotComeback;
    return {
        diff: diff,
        remaining: remaining,
        display: display,
        critical: critical,
        safe: safe,
        pointsRemainingTone: critical ? "danger" : (safe ? "safe" : ""),
        showMargin: showMargin
    };
}

window.getSnookerScoreMargin = getSnookerScoreMargin;

function updateSnookerBallAvailability() {
    if (!isSnookerBallMode()) {
        for (let i = 1; i <= 11; i++) {
            const el = document.getElementById("ball " + i);
            if (el) {
                el.classList.remove("snooker-ball-disabled", "snooker-ball-clicked");
                el.removeAttribute("aria-disabled");
            }
        }
        return;
    }

    if (isGameScoringLocked()) {
        for (let i = 1; i <= 11; i++) {
            setSnookerBallDisabled(i, true);
        }
        updateSnookerFoulTargetVisibility();
        updateScoringUndoButton();
        return;
    }

    const phase = getSnookerPhase();
    const reds = getSnookerRedsPotted();
    const redsDone = reds >= 15;
    const expectColor = phase === "color";
    // After all reds and the color that follows the 15th red, colors-only clearance.
    const clearance = redsDone && !expectColor;
    const allColorsCleared = areSnookerColorsAllCleared();
    const nextClearanceColor = clearance ? getNextSnookerClearanceColor() : null;

    setSnookerBallDisabled(1, expectColor || redsDone);
    // Free Ball only after a foul and then an Active Player change (incoming visit).
    // Not available when only Black remains (cannot nominate a ball other than the ball on).
    const freeBallOk = isSnookerFreeBallOffered() && !expectColor && !allColorsCleared
        && !isOnlySnookerBlackRemaining();
    setSnookerBallDisabled(10, !freeBallOk);

    if (clearance) {
        // Must pot yellow→green→brown→blue→pink→black in order.
        // Allow the next clearance color even if it still has the brief post-pot
        // "clicked" flash (color after 15th red → yellow stays legal).
        for (let i = 2; i <= 7; i++) {
            const el = document.getElementById("ball " + i);
            if (el && el.classList.contains("snooker-ball-clicked") && i !== nextClearanceColor) {
                setSnookerBallDisabled(i, true);
                continue;
            }
            // Respotted black: brief cooldown before the deciding black is live again.
            if (i === 7 && isSnookerRespottedBlack() && isSnookerRespottedBlackCooldown()) {
                setSnookerBallDisabled(7, true);
                continue;
            }
            setSnookerBallDisabled(i, i !== nextClearanceColor);
        }
    } else {
        const colorsEnabled = expectColor;
        for (let i = 2; i <= 7; i++) {
            const el = document.getElementById("ball " + i);
            if (el && el.classList.contains("snooker-ball-clicked")) {
                setSnookerBallDisabled(i, true);
                continue;
            }
            setSnookerBallDisabled(i, !colorsEnabled);
        }
    }

    // Golden Ball: option toggle may show it; only enabled after final black + 147; stays off if fouled or potted.
    if (isSnookerGoldEnabled()) {
        const goldenEl = document.getElementById("ball 8");
        if (goldenEl && (isSnookerGoldenBallFouled() || isSnookerColorCleared(8))) {
            setSnookerBallDisabled(8, true);
        } else if (goldenEl && goldenEl.classList.contains("snooker-ball-clicked")) {
            setSnookerBallDisabled(8, true);
        } else {
            setSnookerBallDisabled(8, !isSnookerGoldenBallAvailable());
        }
    }

    // Foul ball is unavailable once the frame has no colors left to foul on.
    setSnookerBallDisabled(11, allColorsCleared);
    refreshSnookerFreeBallLabel();
    updateSnookerFoulTargetVisibility();
    updateScoringUndoButton();
}

function flashSnookerColorFeedback(ballEl, afterFeedback) {
    clearSnookerColorFeedback();
    if (ballEl) {
        snookerColorFeedbackBall = ballEl;
        ballEl.classList.add("snooker-ball-clicked", "snooker-ball-disabled");
        ballEl.setAttribute("aria-disabled", "true");
    }
    if (typeof afterFeedback === "function") {
        afterFeedback();
    } else {
        updateSnookerBallAvailability();
    }
    if (ballEl) {
        // Clear the flash on the next task so the same color can be legal again
        // (e.g. yellow after the color that follows the 15th red).
        setTimeout(function () {
            ballEl.classList.remove("snooker-ball-clicked");
            if (snookerColorFeedbackBall === ballEl) {
                snookerColorFeedbackBall = null;
            }
            updateSnookerBallAvailability();
        }, 0);
    }
}

function refreshBallSelectionOptions() {
    const select = document.getElementById("ballSelection");
    if (!select) {
        return;
    }
    const snookerOption = select.querySelector('option[value="snooker"]');
    if (!snookerOption) {
        return;
    }
    const game = getStorageItem("gameType") || "game1";
    const allowSnooker = game === "game7" || game === "game8";
    snookerOption.disabled = !allowSnooker;
    snookerOption.hidden = !allowSnooker;
    if (!allowSnooker && (select.value === "snooker" || getStorageItem("ballSelection") === "snooker")) {
        select.value = "american";
        setStorageItem("ballSelection", "american");
        updateControlPanelBallImages("american");
        bc.postMessage({ ballSelection: "american" });
    }
}

function enableActivePlayerTrackerAids() {
    const bothPlayers = getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
    if (bothPlayers) {
        const toggleCheckbox = document.getElementById("useToggleSetting");
        if (toggleCheckbox) {
            toggleCheckbox.checked = true;
            toggleSetting();
        }
    }
}

function enableSnookerScoringAids() {
    enableActivePlayerTrackerAids();
}

function enableBallTrackerScoringAids() {
    enableActivePlayerTrackerAids();
}

function syncSetupVariantOptionSlot() {
    const slot = document.getElementById("setupVariantOptionSlot");
    const goldDiv = document.getElementById("snookerGoldDiv");
    const earlyDiv = document.getElementById("earlyGameBallDiv");
    const pointDiv = document.getElementById("pointBasedDiv");
    if (!slot || !goldDiv || !pointDiv) {
        return;
    }
    const gameType = getStorageItem("gameType");
    const isCustom = gameType === "game7";
    const showPoint = isCustom;
    const showGold = !isCustom && isSnookerBallMode();
    const showEarly = gameType === "game1" || gameType === "game2" || gameType === "game3";
    pointDiv.classList.toggle("noShow", !showPoint);
    goldDiv.classList.toggle("noShow", !showGold);
    if (earlyDiv) {
        earlyDiv.classList.toggle("noShow", !showEarly);
    }
    slot.classList.toggle("noShow", !showPoint && !showGold && !showEarly);

    const earlyLabel = document.getElementById("labelForEarlyGameBallCheckbox");
    if (earlyLabel) {
        earlyLabel.textContent = gameType === "game1"
            ? "Win on Break"
            : "Early Game Ball/Win on Break";
    }
    const earlyCheckbox = document.getElementById("earlyGameBallCheckbox");
    if (earlyCheckbox) {
        earlyCheckbox.checked = isEarlyGameBallEnabled();
    }
}

function updateSnookerUiVisibility() {
    const snookerMode = isSnookerBallMode();
    const goldCheckbox = document.getElementById("snookerGoldCheckbox");
    if (goldCheckbox) {
        goldCheckbox.checked = isSnookerGoldEnabled();
    }
    syncSetupVariantOptionSlot();
    syncControlsTabLayout();
    updateSnookerGoldVisibility();
    if (snookerMode) {
        updateSnookerBallAvailability();
        setStorageItem("enableBallDisplay", "no");
        const displayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (displayCheckbox) {
            displayCheckbox.checked = false;
        }
    } else {
        clearSnookerUndoStack();
    }
    updateScoringUndoButton();
    if (typeof syncBallDisplayControls === "function") {
        syncBallDisplayControls();
    }
    if (typeof syncWinAnimationControls === "function") {
        syncWinAnimationControls();
    }
}

const SNOOKER_FOUL_KEY_TO_NUM = {
    red: 1,
    yellow: 2,
    green: 3,
    brown: 4,
    blue: 5,
    pink: 6,
    black: 7,
    gold: 8
};

function updateSnookerGoldVisibility() {
    const optionOn = isSnookerGoldEnabled();
    const ball8 = document.getElementById("ball 8");
    const foulGold = document.getElementById("snookerFoulGold");
    if (!isSnookerBallMode()) {
        // Golden option hides ball 8 in snooker; restore it for pool trackers.
        if (ball8) {
            ball8.classList.remove("noShow");
        }
        if (foulGold) {
            foulGold.classList.add("noShow");
        }
        return;
    }
    if (ball8) {
        // Option off → hide. Fouled or potted → removed from table (hide). Otherwise show
        // (disabled until unlock: final black + 147).
        const onTable = optionOn && !isSnookerGoldenBallFouled() && !isSnookerColorCleared(8);
        ball8.classList[onTable ? "remove" : "add"]("noShow");
    }
    if (foulGold) {
        // Golden Ball foul while the ball is still in play (option on, not yet fouled/potted off).
        const foulGoldAvailable = optionOn && !isSnookerGoldenBallFouled() && !isSnookerColorCleared(8);
        foulGold.classList[foulGoldAvailable ? "remove" : "add"]("noShow");
    }
}

/**
 * Foul picker: cue ball + object balls still on the table.
 * Cleared colors (final clearance) are hidden so they cannot be selected.
 * Red is shown only while reds remain on the table.
 */
function updateSnookerFoulTargetVisibility() {
    updateSnookerGoldVisibility();
    const container = document.getElementById("snookerFoulTargets");
    if (!container) {
        return;
    }
    if (!isSnookerBallMode()) {
        container.querySelectorAll("[data-foul]").forEach(function (el) {
            const key = el.getAttribute("data-foul");
            if (key === "gold" || key === "red") {
                el.classList.add("noShow");
            } else {
                el.classList.remove("noShow");
            }
        });
        return;
    }
    const redsLeft = getSnookerRemainingReds() > 0;
    container.querySelectorAll("[data-foul]").forEach(function (el) {
        const key = el.getAttribute("data-foul");
        if (!key || key === "white") {
            el.classList.remove("noShow");
            return;
        }
        if (key === "red") {
            el.classList[redsLeft ? "remove" : "add"]("noShow");
            return;
        }
        if (key === "gold") {
            // Handled by updateSnookerGoldVisibility above.
            return;
        }
        const n = SNOOKER_FOUL_KEY_TO_NUM[key];
        if (n == null) {
            return;
        }
        el.classList[isSnookerColorCleared(n) ? "add" : "remove"]("noShow");
    });
}

const SNOOKER_FOUL_PUBLISH_DEFS = [
    { key: "white", file: "snooker-white-small.png", alt: "White" },
    { key: "red", file: "snooker-red-small.png", alt: "Red" },
    { key: "yellow", file: "snooker-yellow-small.png", alt: "Yellow" },
    { key: "green", file: "snooker-green-small.png", alt: "Green" },
    { key: "brown", file: "snooker-brown-small.png", alt: "Brown" },
    { key: "blue", file: "snooker-blue-small.png", alt: "Blue" },
    { key: "pink", file: "snooker-pink-small.png", alt: "Pink" },
    { key: "black", file: "snooker-black-small.png", alt: "Black" },
    { key: "gold", file: "snooker-gold-small.png", alt: "Gold" }
];

/**
 * Build foul picker targets from scoring state (same rules as the dock modal).
 * Published to mobile so remote control matches dock availability.
 */
function getSnookerFoulTargetsForPublish() {
    if (!isSnookerBallMode()) {
        return [];
    }
    const redsLeft = getSnookerRemainingReds() > 0;
    const goldOk = isSnookerGoldEnabled()
        && !isSnookerGoldenBallFouled()
        && !isSnookerColorCleared(8);
    return SNOOKER_FOUL_PUBLISH_DEFS.filter(function (def) {
        const key = def.key;
        if (key === "white") {
            return true;
        }
        if (key === "red") {
            return redsLeft;
        }
        if (key === "gold") {
            return goldOk;
        }
        const n = SNOOKER_FOUL_KEY_TO_NUM[key];
        if (n == null) {
            return false;
        }
        return !isSnookerColorCleared(n);
    }).map(function (def) {
        return {
            key: def.key,
            file: def.file,
            alt: def.alt,
            points: getSnookerFoulPointsForKey(def.key)
        };
    });
}

function snookerGoldToggle() {
    const checkbox = document.getElementById("snookerGoldCheckbox");
    const enabled = checkbox && checkbox.checked;
    setStorageItem("snookerGoldEnabled", enabled ? "yes" : "no");
    updateSnookerGoldVisibility();
    updateSnookerBallAvailability();
    if (!enabled) {
        cancelSnookerFoul();
    }
    // Recalculate Possible Break / Points Remaining (27 vs 47) and push overlay.
    if (isSnookerBallMode()) {
        refreshSnookerOverlayStats();
    }
}

/** Per-game storage key for Win on Break (8) / Early Game Ball (9/10). */
function getWinOnBreakStorageKey(gameType) {
    const type = gameType || getStorageItem("gameType");
    if (type === "game1") {
        return "winOnBreakEnabled";
    }
    if (type === "game2") {
        return "earlyGameBallEnabled9";
    }
    if (type === "game3") {
        return "earlyGameBallEnabled10";
    }
    return null;
}

/** 8 / 9 / 10-Ball: Win on Break or Early Game Ball/Win on Break for the active game type only. */
function isEarlyGameBallEnabled() {
    const key = getWinOnBreakStorageKey();
    return !!(key && getStorageItem(key) === "yes");
}

function earlyGameBallToggle() {
    const key = getWinOnBreakStorageKey();
    if (!key) {
        return;
    }
    const checkbox = document.getElementById("earlyGameBallCheckbox");
    const enabled = checkbox && checkbox.checked;
    setStorageItem(key, enabled ? "yes" : "no");
}

/**
 * For 9/10-Ball with Early Game Ball/Win on Break off, every ball below the game ball must already be faded.
 * Hidden balls (e.g. 10–15 in 9-Ball) are ignored.
 */
function arePrecedingObjectBallsPotted() {
    const winningId = getGameWinningBallId();
    if (!winningId) {
        return true;
    }
    const match = /^ball\s+(\d+)$/i.exec(winningId);
    const winNum = match ? parseInt(match[1], 10) : NaN;
    if (!Number.isFinite(winNum) || winNum < 2) {
        return true;
    }
    for (let n = 1; n < winNum; n++) {
        const ball = document.getElementById("ball " + n);
        if (!ball || ball.classList.contains("noShow")) {
            continue;
        }
        if (!ball.classList.contains("faded")) {
            return false;
        }
    }
    return true;
}

/**
 * True when every visible ball in `numbers` is faded on the tracker.
 */
function isEightBallGroupFullyPotted(numbers) {
    if (!numbers || !numbers.length) {
        return false;
    }
    for (let i = 0; i < numbers.length; i++) {
        const ball = document.getElementById("ball " + numbers[i]);
        if (!ball || ball.classList.contains("noShow")) {
            continue;
        }
        if (!ball.classList.contains("faded")) {
            return false;
        }
    }
    return true;
}

/** All visible 8-Ball object balls (1–7, 9–15) are faded — table cleared for a legal 8. */
function areAllEightBallObjectBallsPotted() {
    for (let n = 1; n <= 15; n++) {
        if (n === 8) {
            continue;
        }
        const ball = document.getElementById("ball " + n);
        if (!ball || ball.classList.contains("noShow")) {
            continue;
        }
        if (!ball.classList.contains("faded")) {
            return false;
        }
    }
    return true;
}

/**
 * Ball numbers for one player's 8-Ball group from the P1-centric playerBallSet.
 * American/Unity: red/smalls = 1–7 (solids), yellow/bigs = 9–15 (stripes).
 * International: red/smalls = 9–15 (reds), yellow/bigs = 1–7 (yellows).
 * Returns null while Chosen Ball is off, or the table is still Open.
 */
function getEightBallGroupBallNumbersForSlot(slot) {
    // Never apply a stale group when Chosen Ball / Ball Set is disabled.
    if (getStorageItem("useBallSet") !== "yes") {
        return null;
    }
    const set = getStorageItem("playerBallSet") || "p1Open";
    if (set !== "p1red/smalls" && set !== "p1yellow/bigs") {
        return null;
    }
    const selection = getStorageItem("ballSelection") || "american";
    const p1HasLowGroup = selection === "international"
        ? set === "p1yellow/bigs"
        : set === "p1red/smalls";
    const lowGroup = [1, 2, 3, 4, 5, 6, 7];
    const highGroup = [9, 10, 11, 12, 13, 14, 15];
    const p1Group = p1HasLowGroup ? lowGroup : highGroup;
    if (slot === "1") {
        return p1Group;
    }
    return p1HasLowGroup ? highGroup : lowGroup;
}

/** Active Player has cleared their assigned 8-Ball group (opponent balls may remain). */
function areActivePlayerEightBallGroupPotted() {
    const group = getEightBallGroupBallNumbersForSlot(getActivePlayerSlot());
    if (!group) {
        return false;
    }
    return isEightBallGroupFullyPotted(group);
}

/**
 * When groups are not tracked (Chosen Ball off / still Open), a legal 8 requires
 * at least one full group down (solids or stripes), or the whole table.
 */
function isUnassignedEightBallClearForWin() {
    if (getEightBallGroupBallNumbersForSlot(getActivePlayerSlot())) {
        return false;
    }
    const lowGroup = [1, 2, 3, 4, 5, 6, 7];
    const highGroup = [9, 10, 11, 12, 13, 14, 15];
    return isEightBallGroupFullyPotted(lowGroup) ||
        isEightBallGroupFullyPotted(highGroup) ||
        areAllEightBallObjectBallsPotted();
}

/**
 * Resolve potting the game ball for 8 / 9 / 10-Ball.
 * 9/10: Early Game Ball/Win on Break on → early win; off → require all lower balls (else reject).
 * 8: Win on Break only while the breaker is still on the break visit with no prior object pots;
 *    own group (or unassigned clear) → win; otherwise out of sequence → loss.
 * 8 with Win on Break off on the break visit → reject (no win on break).
 */
function resolveTrackerGameBallPot(ballId) {
    const type = getStorageItem("gameType");

    if (type === "game2" || type === "game3") {
        if (isEarlyGameBallEnabled() || arePrecedingObjectBallsPotted()) {
            return creditTrackerRackWin(ballId);
        }
        return rejectTrackerEarlyGameBall(ballId);
    }

    if (type === "game1") {
        const othersDown = countFadedObjectBalls();
        if (othersDown === 0 && isEightBallOnBreakVisit()) {
            if (isEarlyGameBallEnabled()) {
                return creditTrackerRackWin(ballId);
            }
            return rejectTrackerEarlyGameBall(ballId);
        }
        // Legal win: Active Player cleared their assigned group, or (no group tracked)
        // one full group / whole table is down, or every object ball is down.
        if (areActivePlayerEightBallGroupPotted() ||
            isUnassignedEightBallClearForWin() ||
            areAllEightBallObjectBallsPotted()) {
            return creditTrackerRackWin(ballId);
        }
        // 8 potted with own group still up — including after a dry break — loss of rack.
        return creditTrackerRackLoss(ballId);
    }

    return creditTrackerRackWin(ballId);
}

function applySnookerTrackerLayout() {
    const snookerMode = isSnookerBallMode();
    for (let i = 1; i <= 15; i++) {
        const ball = document.getElementById(`ball ${i}`);
        if (!ball) {
            continue;
        }
        ball.classList.remove("snooker-spacer", "faded");
        if (!snookerMode) {
            const img = ball.querySelector("img");
            if (img) {
                img.style.display = "";
            }
            ball.classList.remove("snooker-ball-disabled", "snooker-ball-clicked", "noShow");
            ball.removeAttribute("aria-disabled");
            continue;
        }
        if (i === 9) {
            // Visual gap between object colors and Free / Foul / Undo.
            ball.classList.remove("noShow");
            ball.classList.add("snooker-spacer");
            continue;
        }
        if (i >= 12) {
            ball.classList.add("noShow");
            ball.classList.remove("snooker-spacer");
            continue;
        }
        ball.classList.remove("noShow");
        const img = ball.querySelector("img");
        if (img) {
            img.style.display = "";
        }
    }
    if (snookerMode) {
        updateControlPanelBallImages("snooker");
        updateSnookerGoldVisibility();
        updateSnookerBallAvailability();
    } else {
        // Restore balls 10-15 for non-snooker (gameType may still hide some for 9/10-ball)
        const game = getStorageItem("gameType");
        if (game === "game2") {
            ["10", "11", "12", "13", "14", "15"].forEach(function (num) {
                const el = document.getElementById("ball " + num);
                if (el) {
                    el.classList.add("noShow");
                }
            });
        } else if (game === "game3") {
            const b10 = document.getElementById("ball 10");
            if (b10) {
                b10.classList.remove("noShow");
            }
            ["11", "12", "13", "14", "15"].forEach(function (num) {
                const el = document.getElementById("ball " + num);
                if (el) {
                    el.classList.add("noShow");
                }
            });
        } else {
            ["10", "11", "12", "13", "14", "15"].forEach(function (num) {
                const el = document.getElementById("ball " + num);
                if (el) {
                    el.classList.remove("noShow");
                }
            });
        }
        // Leaving snooker layout must also restore pool ball art for the active ball type
        updateControlPanelBallImages(getStorageItem("ballSelection") || "american");
    }
    syncBallTrackerRows();
}

function addSnookerPoints(player, delta) {
    if (!delta || (player !== "1" && player !== "2")) {
        return false;
    }
    // Race lock is based on frame score (primary), not in-frame points.
    let p1Frames = parseInt(getStorageItem("p1ScoreCtrlPanel"), 10) || 0;
    let p2Frames = parseInt(getStorageItem("p2ScoreCtrlPanel"), 10) || 0;
    const raceTarget = getRaceTarget();
    const raceLocked = raceTarget !== null && (p1Frames >= raceTarget || p2Frames >= raceTarget);

    if (raceLocked) {
        updateScoreControlAvailability();
        return false;
    }

    let current = parseInt(getStorageItem("p" + player + "BallsCtrlPanel"), 10) || 0;
    let next = current + delta;
    if (next < 0) {
        next = 0;
    }
    if (next > 999) {
        next = 999;
    }
    if (next === current) {
        return false;
    }

    setStorageItem("p" + player + "BallsCtrlPanel", next);
    setStorageItem("p" + player + "Balls", next);
    const ballsInput = document.getElementById("p" + player + "Balls");
    if (ballsInput) {
        ballsInput.value = next;
    }
    bc.postMessage({ player: player, balls: next });
    stopClock();
    updateScoreControlAvailability();
    if (window.streamSharing && !window.__snookerFoulApplying) {
        window.streamSharing.sendUpdate();
    }
    return true;
}

function recordSnookerBallPotted(player) {
    if (!window.PlayerStats || typeof window.PlayerStats.recordBallWin !== "function") {
        return Promise.resolve();
    }
    if (player !== "1" && player !== "2") {
        return Promise.resolve();
    }
    return window.PlayerStats.recordBallWin(player).catch(function (err) {
        console.error("PlayerStats snooker ball pot error:", err);
    });
}

/** 8 / 9 / 10-Ball Ball Scoring: credit Active Player balls-potted (match-scoped). */
function recordTrackerBallPot(player) {
    if (!window.PlayerStats || typeof window.PlayerStats.recordBallWin !== "function") {
        return Promise.resolve();
    }
    if (player !== "1" && player !== "2") {
        return Promise.resolve();
    }
    return window.PlayerStats.recordBallWin(player).catch(function (err) {
        console.error("PlayerStats tracker ball pot error:", err);
    });
}

function undoTrackerBallPot(player) {
    if (!window.PlayerStats || typeof window.PlayerStats.undoLastBall !== "function") {
        return Promise.resolve();
    }
    if (player !== "1" && player !== "2") {
        return Promise.resolve();
    }
    return window.PlayerStats.undoLastBall(player).then(function () {
        if (typeof window.PlayerStats.broadcastOverlayStatsIfEnabled === "function") {
            window.PlayerStats.broadcastOverlayStatsIfEnabled();
        }
    }).catch(function (err) {
        console.error("PlayerStats tracker ball undo error:", err);
    });
}

function openSnookerFoulPicker() {
    if (isGameScoringLocked()) {
        return;
    }
    const modal = document.getElementById("snookerFoulModal");
    if (!modal) {
        return;
    }
    updateSnookerFoulTargetVisibility();
    clearSnookerFoulHoverLabel();
    modal.style.display = "block";
}

function cancelSnookerFoul() {
    const modal = document.getElementById("snookerFoulModal");
    if (modal) {
        modal.style.display = "none";
    }
    clearSnookerFoulHoverLabel();
}

function snookerFoulModalBackdrop(event) {
    if (event && event.target && event.target.id === "snookerFoulModal") {
        cancelSnookerFoul();
    }
}

function updateSnookerFoulHoverLabel(element) {
    const label = document.getElementById("snookerFoulHoverLabel");
    if (!label || !element) {
        return;
    }
    const foulKey = element.getAttribute("data-foul");
    const points = getSnookerFoulPointsForKey(foulKey);
    if (!points) {
        label.textContent = "";
        return;
    }
    label.textContent = points + "-point foul";
}

function clearSnookerFoulHoverLabel() {
    const label = document.getElementById("snookerFoulHoverLabel");
    if (label) {
        label.textContent = "";
    }
}

function isCloudRemoteCommand() {
    return !!(window.cloudRelay && window.cloudRelay.replaying);
}

function applySnookerFoulByKey(foulKey) {
    if (!foulKey || !isSnookerBallMode()) {
        return false;
    }
    cancelSnookerFoul();
    if (foulKey === "gold") {
        if (!isSnookerGoldEnabled() || isSnookerGoldenBallFouled() || isSnookerColorCleared(8)) {
            return false;
        }
    } else if (foulKey !== "white") {
        if (foulKey === "red") {
            if (getSnookerRemainingReds() <= 0) {
                return false;
            }
        } else {
            const foulNum = SNOOKER_FOUL_KEY_TO_NUM[foulKey];
            if (foulNum != null && isSnookerColorCleared(foulNum)) {
                return false;
            }
        }
    }
    const points = getSnookerFoulPointsForKey(foulKey);
    if (!points) {
        return false;
    }

    // Cancel any in-flight cloud state publish that may have snapshotted pre-foul scores
    // while awaiting OBS GetStreamServiceSettings.
    if (window.streamSharing && typeof window.streamSharing.invalidatePendingPublishes === "function") {
        window.streamSharing.invalidatePendingPublishes();
    }

    const undoSnap = captureSnookerUndoSnapshot();
    const active = getSnookerActivePlayer();
    const opponent = active === "1" ? "2" : "1";

    // Suppress incidental sendUpdate from addSnookerPoints; we publish once at the end.
    window.__snookerFoulApplying = true;
    let applied = false;
    try {
        if (!addSnookerPoints(opponent, points)) {
            return false;
        }
        // Foul is credited to the player who fouled (active before the switch).
        incrementSnookerFrameFoul(active);
        // Foul ends the active player's break (foul points are not break points).
        endSnookerBreak();
        // Break ended — next shot can be a red (unless all reds are gone).
        setSnookerPhase("red");
        setSnookerAfterFreeball(false);
        // Free Ball becomes available only after the Active Player is changed.
        setSnookerFreeBallOffered(false);
        setSnookerFoulAwaitingPlayerChange(true);
        clearSnookerColorFeedback();
        if (foulKey === "gold") {
            removeSnookerGoldenBallFromPlay();
        }
        // WPBSA: a foul ends a respotted-black deciding period.
        resolveSnookerRespottedBlackOnFoul();
        commitSnookerUndoSnapshot(undoSnap, null);
        updateSnookerBallAvailability();
        updateSnookerGoldVisibility();
        cancelSnookerFoul();
        // Incoming player takes the table after a foul (also unlocks Free Ball).
        const nextIsP1 = opponent === "1";
        const playerToggle = document.getElementById("playerToggleCheckbox");
        if (playerToggle) {
            playerToggle.checked = nextIsP1;
        }
        togglePlayer(nextIsP1, { skipUndo: true });
        applied = true;
        console.log(`Snooker foul (${foulKey}) awarded ${points} to player ${opponent}; active player → ${opponent}`);
    } finally {
        window.__snookerFoulApplying = false;
    }

    if (applied) {
        // One authoritative publish after points + player switch are both committed.
        if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
            window.streamSharing.sendUpdate();
        } else if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === "function") {
            window.cloudRelay.pushDockStateSoon(0);
        }
    }
    return applied;
}

function selectSnookerFoul(element) {
    if (!element) {
        return;
    }
    applySnookerFoulByKey(element.getAttribute("data-foul"));
}

window.applySnookerFoulByKey = applySnookerFoulByKey;
window.getSnookerFoulPointsForKey = getSnookerFoulPointsForKey;
window.updateSnookerFoulTargetVisibility = updateSnookerFoulTargetVisibility;
window.getSnookerFoulTargetsForPublish = getSnookerFoulTargetsForPublish;
window.getSnookerRemainingReds = getSnookerRemainingReds;

async function handleSnookerBallClick(element) {
    if (!element || !element.id || isGameScoringLocked()) {
        return;
    }
    const matchEarly = element.id.match(/^ball\s+(\d+)$/);
    const numEarly = matchEarly ? parseInt(matchEarly[1], 10) : NaN;
    // Remote Free Ball: dock disable flag can lag the offered publish — honor offered state.
    const freeballRemoteOk = numEarly === 10 &&
        isCloudRemoteCommand() &&
        typeof isSnookerFreeBallOffered === "function" &&
        isSnookerFreeBallOffered();
    if (!freeballRemoteOk &&
        (element.classList.contains("snooker-ball-disabled") || element.getAttribute("aria-disabled") === "true")) {
        return;
    }
    const match = matchEarly;
    if (!match) {
        return;
    }
    const num = numEarly;
    const meta = SNOOKER_BALL_META[num];
    if (!meta || meta.spacer) {
        return;
    }
    if (meta.foul) {
        // Remote mobile/guest uses snooker_foul — never open dock modal for cloud commands.
        if (!isCloudRemoteCommand()) {
            openSnookerFoulPicker();
        }
        return;
    }
    if (num === 8) {
        if (!isSnookerGoldenBallAvailable()) {
            return;
        }
        const undoSnap = captureSnookerUndoSnapshot();
        const scorer = getSnookerActivePlayer();
        if (!addSnookerPoints(scorer, meta.points)) {
            return;
        }
        addToSnookerBreak(scorer, meta.points, "gold");
        markSnookerColorCleared(8);
        flashSnookerColorFeedback(element, function () {
            updateSnookerBallAvailability();
            refreshSnookerOverlayStats();
        });
        refreshSnookerOverlayStats();
        await recordSnookerBallPotted(scorer);
        commitSnookerUndoSnapshot(undoSnap, scorer);
        return;
    }
    if (typeof meta.points !== "number" && num !== 10) {
        return;
    }

    const phase = getSnookerPhase();
    const reds = getSnookerRedsPotted();
    const isRed = num === 1;
    const isFreeball = num === 10;
    const isColor = num >= 2 && num <= 7;
    const redsDone = reds >= 15;
    const expectColor = phase === "color";
    const clearance = redsDone && !expectColor;

    if (isRed) {
        if (expectColor || redsDone) {
            return;
        }
        const undoSnap = captureSnookerUndoSnapshot();
        const scorer = getSnookerActivePlayer();
        if (!addSnookerPoints(scorer, meta.points)) {
            return;
        }
        addToSnookerBreak(scorer, meta.points, "red");
        setSnookerRedsPotted(reds + 1);
        setSnookerAfterFreeball(false);
        setSnookerFreeBallOffered(false);
        setSnookerFoulAwaitingPlayerChange(false);
        setSnookerPhase("color");
        updateSnookerBallAvailability();
        refreshSnookerOverlayStats();
        await recordSnookerBallPotted(scorer);
        commitSnookerUndoSnapshot(undoSnap, scorer);
        return;
    }

    if (isFreeball) {
        // Free Ball: only after a foul and an Active Player change (incoming visit).
        if (!isSnookerFreeBallOffered() || expectColor || areSnookerColorsAllCleared()
            || isOnlySnookerBlackRemaining()) {
            return;
        }
        const undoSnap = captureSnookerUndoSnapshot();
        const scorer = getSnookerActivePlayer();
        const freeBallPoints = getSnookerLowestBallPoints();
        if (!addSnookerPoints(scorer, freeBallPoints)) {
            return;
        }
        addToSnookerBreak(scorer, freeBallPoints, "freeball");
        setSnookerFreeBallOffered(false);
        setSnookerFoulAwaitingPlayerChange(false);
        if (!redsDone) {
            setSnookerAfterFreeball(true);
            setSnookerPhase("color");
        }
        updateSnookerBallAvailability();
        refreshSnookerOverlayStats();
        await recordSnookerBallPotted(scorer);
        commitSnookerUndoSnapshot(undoSnap, scorer);
        return;
    }

    if (isColor) {
        if (!expectColor && !clearance) {
            return;
        }
        if (clearance) {
            const nextColor = getNextSnookerClearanceColor();
            if (num !== nextColor) {
                return;
            }
        }
        if (clearance && isSnookerColorCleared(num)) {
            return;
        }
        const undoSnap = captureSnookerUndoSnapshot();
        const scorer = getSnookerActivePlayer();
        if (!addSnookerPoints(scorer, meta.points)) {
            return;
        }
        addToSnookerBreak(scorer, meta.points, SNOOKER_NUM_TO_BREAK_KEY[num] || null);

        const afterFreeball = getSnookerAfterFreeball();
        setSnookerAfterFreeball(false);

        if (clearance) {
            // Colors-only phase: potting a color removes it for the rest of the frame —
            // except a tying black, which is respotted until pot or foul decides the frame.
            const p1Pts = parseInt(getStorageItem("p1BallsCtrlPanel"), 10) || 0;
            const p2Pts = parseInt(getStorageItem("p2BallsCtrlPanel"), 10) || 0;
            if (num === 7 && p1Pts === p2Pts) {
                // Leave black uncleared; start cooldown before it can be potted again.
                setSnookerRespottedBlack(true);
                flashSnookerColorFeedback(element, function () {
                    setSnookerPhase("red");
                    startSnookerRespottedBlackCooldown();
                    updateSnookerBallAvailability();
                    refreshSnookerOverlayStats();
                });
                refreshSnookerOverlayStats();
                await recordSnookerBallPotted(scorer);
                commitSnookerUndoSnapshot(undoSnap, scorer);
                return;
            }
            markSnookerColorCleared(num);
            if (num === 7) {
                setSnookerRespottedBlack(false);
                clearSnookerRespottedBlackCooldown();
            }
            flashSnookerColorFeedback(element, function () {
                setSnookerPhase("red");
                updateSnookerBallAvailability();
                refreshSnookerOverlayStats();
            });
            refreshSnookerOverlayStats();
            await recordSnookerBallPotted(scorer);
            commitSnookerUndoSnapshot(undoSnap, scorer);
            return;
        }

        // Reds phase: color is re-spotted after each red. After the 15th red's color, clearance begins (yellow first).
        for (let i = 2; i <= 7; i++) {
            setSnookerBallDisabled(i, true);
        }
        if (isSnookerGoldEnabled()) {
            setSnookerBallDisabled(8, true);
        }

        flashSnookerColorFeedback(element, function () {
            setSnookerPhase("red");
            updateSnookerBallAvailability();
            refreshSnookerOverlayStats();
            if (afterFreeball) {
                console.log("Snooker color after freeball — sequence returns to red/color alternation");
            }
        });
        refreshSnookerOverlayStats();
        await recordSnookerBallPotted(scorer);
        commitSnookerUndoSnapshot(undoSnap, scorer);
        return;
    }
}

function updateActivePlayerNameDisplay() {
    syncPlayerSlotPickerUI();
    updateRackFoulDisplay();
}

function updateScoreLabels() {
    const suffix = getPrimaryScoreSuffix();
    const secondary = getSecondaryScoreSuffix();
    const p1Name = (document.getElementById("p1Name")?.value || "").trim();
    const p2Name = (document.getElementById("p2Name")?.value || "").trim();
    const p1NameEl = document.getElementById("p1ScorePlayerName");
    const p2NameEl = document.getElementById("p2ScorePlayerName");
    const p1ScoreLabel = document.getElementById("p1ScoreLabel");
    const p2ScoreLabel = document.getElementById("p2ScoreLabel");
    const p1BallsLabel = document.getElementById("p1BallsLabel");
    const p2BallsLabel = document.getElementById("p2BallsLabel");

    if (p1NameEl) {
        p1NameEl.textContent = p1Name || "Player/Team 1";
    }
    if (p2NameEl) {
        p2NameEl.textContent = p2Name || "Player/Team 2";
    }
    // Metric labels only — player name lives in .score-player-name for dual-score rows.
    if (p1ScoreLabel) {
        p1ScoreLabel.textContent = suffix;
    }
    if (p2ScoreLabel) {
        p2ScoreLabel.textContent = suffix;
    }
    if (p1BallsLabel) {
        p1BallsLabel.textContent = secondary;
    }
    if (p2BallsLabel) {
        p2BallsLabel.textContent = secondary;
    }
    updateActivePlayerNameDisplay();
    updateRackBreakerPickerLabels();
}

function isScoreDisplayEnabled() {
    return getStorageItem("usePlayer1") === "yes" &&
        getStorageItem("usePlayer2") === "yes" &&
        getStorageItem("scoreDisplay") === "yes";
}

function syncScoreDisplayDependentUI() {
    const bothPlayersEnabled = getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
    const scoresOn = isScoreDisplayEnabled();
    const manualScoreIds = ["scoreLabel", "scoreInfoP1", "scoreInfoP2", "scoreEditing"];

    manualScoreIds.forEach(function (id) {
        const el = document.getElementById(id);
        if (el) {
            el.classList[(bothPlayersEnabled && scoresOn) ? "remove" : "add"]("noShow");
        }
    });

    const ballTrackerCheckbox = document.getElementById("ballTrackerCheckbox");
    const ballDisplayCheckbox = document.getElementById("ballDisplayCheckbox");
    const ballTrackerPanel = getBallTrackerPanel();
    const ballTrackerDirectionDiv = document.getElementById("ballTrackerDirectionDiv");

    if (!scoresOn) {
        if (ballTrackerCheckbox) {
            ballTrackerCheckbox.disabled = true;
            ballTrackerCheckbox.checked = false;
        }
        if (ballDisplayCheckbox) {
            ballDisplayCheckbox.disabled = true;
            ballDisplayCheckbox.checked = false;
        }
        if (ballTrackerPanel) {
            ballTrackerPanel.classList.add("noShow");
        }
        if (ballTrackerDirectionDiv) {
            ballTrackerDirectionDiv.classList.add("noShow");
        }
        if (typeof bc !== "undefined") {
            bc.postMessage({ displayBallTracker: false });
        }
    } else if (bothPlayersEnabled) {
        if (ballTrackerCheckbox) {
            ballTrackerCheckbox.disabled = false;
            ballTrackerCheckbox.checked = getStorageItem("enableBallTracker") === "yes";
        }
        if (ballDisplayCheckbox) {
            ballDisplayCheckbox.disabled = false;
            ballDisplayCheckbox.checked = getStorageItem("enableBallDisplay") === "yes";
        }
        useBallTracker();
        syncActivePlayerRequiredForBallTracker();
    }

    updateScoreModeUI();

    if (bothPlayersEnabled && typeof bc !== "undefined") {
        bc.postMessage({ scoreDisplay: scoresOn ? "yes" : "no" });
    }
    syncControlsTabLayout();
    if (window.PlayerStats && typeof window.PlayerStats.syncOverlayStatsControlsAvailability === 'function') {
        window.PlayerStats.syncOverlayStatsControlsAvailability();
    }
}

function updateScoreModeUI() {
    const bothPlayersEnabled = getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
    const scoresOn = isScoreDisplayEnabled();
    const dualMode = isDualScoreMode() && bothPlayersEnabled && scoresOn;
    const isCustom = getStorageItem("gameType") === "game7";
    const scoreInfoP1Balls = document.getElementById("scoreInfoP1Balls");
    const scoreInfoP2Balls = document.getElementById("scoreInfoP2Balls");

    syncSetupVariantOptionSlot();

    if (scoreInfoP1Balls) {
        scoreInfoP1Balls.classList[dualMode ? "remove" : "add"]("noShow");
    }
    if (scoreInfoP2Balls) {
        scoreInfoP2Balls.classList[dualMode ? "remove" : "add"]("noShow");
    }

    updateScoreLabels();

    const dualDisplay = dualMode ? "yes" : "no";
    setStorageItem("dualScoreDisplay", dualDisplay);
    bc.postMessage({ dualScoreDisplay: dualDisplay });

    if (window.PlayerStats && typeof window.PlayerStats.onScoreModeChanged === "function") {
        window.PlayerStats.onScoreModeChanged();
    }
    updateSnookerRackFrameLabels();
}

function pointBasedSetting() {
    const checkbox = document.getElementById("pointBased");
    const enabled = checkbox && checkbox.checked;
    setStorageItem("pointBased", enabled ? "yes" : "no");
    updateScoreModeUI();

    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }
}

let gameTypeSwitchChain = Promise.resolve();

/**
 * Finalize the open match before leaving a game type:
 * End Match if race/Best Of is complete, Call Match Early if racks/frames exist, else Restart Match.
 * Must run while storage still has the previous gameType.
 */
function finalizeMatchBeforeGameTypeSwitch() {
    if (isRaceComplete()) {
        performResetScores({ endMatch: true });
        return Promise.resolve("endMatch");
    }
    if (window.PlayerStats &&
        typeof window.PlayerStats.canCallGame === "function" &&
        window.PlayerStats.canCallGame() &&
        typeof window.PlayerStats.callGame === "function") {
        return window.PlayerStats.callGame().then(function (saved) {
            performResetScores({ endMatch: !!saved });
            return saved ? "callGame" : "reset";
        }).catch(function (err) {
            console.error("PlayerStats callGame on game-type switch error:", err);
            performResetScores({ endMatch: false });
            return "reset";
        });
    }
    performResetScores({ endMatch: false });
    return Promise.resolve("reset");
}

function gameType(value, options) {
    const run = function () {
        const restore = !!(options && options.restore);
        const previous = getStorageItem("gameType");
        const switching = !restore && previous != null && String(value) !== String(previous);

        syncGameTypeSelect(value);
        syncControlsTabLayout();
        syncSetupVariantOptionSlot();

        if (!switching) {
            applyGameTypeChange(value, options);
            return Promise.resolve();
        }

        // Finalize under the previous game type, then apply the new one.
        return finalizeMatchBeforeGameTypeSwitch().then(function () {
            applyGameTypeChange(value, options);
        });
    };
    // Serialize switches so rapid changes cannot overlap Call Game / apply.
    gameTypeSwitchChain = gameTypeSwitchChain.then(run, run);
    return gameTypeSwitchChain;
}

function applyGameTypeChange(value, options) {
    const restore = !!(options && options.restore);
    const resolved = normalizeGameType(value);
    setStorageItem("gameType", resolved);
    syncGameTypeSelect(resolved);

    const gameType = resolved;
    cancelSnookerFoul();
    cancelPoolRespot();

    // 9-Ball or 10-Ball -> hide both
    if (["game2", "game3"].includes(gameType)) {
        const ballSelectionWrap = document.getElementById("ballSelectionWrap");
        if (ballSelectionWrap) {
            ballSelectionWrap.classList.add("noShow");
        }
        setStorageItem("ballSelection", "american");
        document.getElementById("ballSelection").value = "american";
        ballType("american");
        enableBallTrackerScoringAids();

        // 8-Ball or Custom -> show both
    } else if (["game1", "game7"].includes(gameType)) {
        const ballSelectionWrap = document.getElementById("ballSelectionWrap");
        if (ballSelectionWrap) {
            ballSelectionWrap.classList.remove("noShow");
        }
        if (getStorageItem("useBallSet") !== "yes") {
            document.getElementById('p1colorOpen').checked = true;
            setStorageItem("playerBallSet", "p1Open");
            bc.postMessage({ playerBallSet: "p1Open" });
        }
        // Leaving Snooker: drop forced snooker ball set (Custom may still choose snooker via Ball Type)
        if (getStorageItem("ballSelection") === "snooker") {
            setStorageItem("ballSelection", "american");
            // Snooker forced Display Balls off — restore Feature Settings default when tracker is on.
            if (getStorageItem("enableBallTracker") === "yes") {
                setStorageItem("enableBallDisplay", "yes");
            }
        }
        const currentBall = getStorageItem("ballSelection") || "american";
        document.getElementById("ballSelection").value = currentBall;
        ballType(currentBall);
        console.log("Ball set toggle enabled and reset to Open Table");
        if (gameType === "game1") {
            enableBallTrackerScoringAids();
        }

        // Snooker -> force snooker balls; show gold toggle only (no ball set / type dropdown)
    } else if (gameType === "game8") {
        const ballSelectionWrap = document.getElementById("ballSelectionWrap");
        if (ballSelectionWrap) {
            ballSelectionWrap.classList.add("noShow");
        }
        setStorageItem("playerBallSet", "p1Open");
        document.getElementById('p1colorOpen').checked = true;
        bc.postMessage({ playerBallSet: "p1Open" });
        setStorageItem("ballSelection", "snooker");
        document.getElementById("ballSelection").value = "snooker";
        ballType("snooker");
        enableSnookerScoringAids();
        // Page restore must keep live visit break / reds / clearance; switching into Snooker resets
        if (!restore) {
            resetSnookerSequenceState();
        } else {
            updateSnookerBallAvailability();
        }

        // All other game types -> hide ball set, show ball type
    } else {
        const ballSelectionWrap = document.getElementById("ballSelectionWrap");
        if (ballSelectionWrap) {
            ballSelectionWrap.classList.remove("noShow");
        }
        if (getStorageItem("ballSelection") === "snooker") {
            setStorageItem("ballSelection", "american");
            if (getStorageItem("enableBallTracker") === "yes") {
                setStorageItem("enableBallDisplay", "yes");
            }
        }
        document.getElementById("ballSelection").value = getStorageItem("ballSelection") || "american";
        ballType(document.getElementById("ballSelection").value);
        if (isBallTrackerAutoScoreGame()) {
            enableBallTrackerScoringAids();
        }
    }

    refreshBallSelectionOptions();
    applySnookerTrackerLayout();
    syncBallSetSettingsVisibility();

    if (getStorageItem("gameType") === "game2") {
        document.getElementById("ball 10").classList.add("noShow");
        document.getElementById("ball 11").classList.add("noShow");
        document.getElementById("ball 12").classList.add("noShow");
        document.getElementById("ball 13").classList.add("noShow");
        document.getElementById("ball 14").classList.add("noShow");
        document.getElementById("ball 15").classList.add("noShow");
    } else if (getStorageItem("gameType") === "game3") {
        document.getElementById("ball 10").classList.remove("noShow");
        document.getElementById("ball 11").classList.add("noShow");
        document.getElementById("ball 12").classList.add("noShow");
        document.getElementById("ball 13").classList.add("noShow");
        document.getElementById("ball 14").classList.add("noShow");
        document.getElementById("ball 15").classList.add("noShow");
    } else if (!isSnookerBallMode()) {
        document.getElementById("ball 10").classList.remove("noShow");
        document.getElementById("ball 11").classList.remove("noShow");
        document.getElementById("ball 12").classList.remove("noShow");
        document.getElementById("ball 13").classList.remove("noShow");
        document.getElementById("ball 14").classList.remove("noShow");
        document.getElementById("ball 15").classList.remove("noShow");
    }
    syncPoolFoulButtonVisibility();
    syncBallTrackerRows();
    bc.postMessage({ gameType: resolved, ballSelection: getStorageItem("ballSelection") });
    updateScoreModeUI();
    updateSnookerUiVisibility();
    updateScoreControlAvailability();
    const raceVal = (document.getElementById("raceInfoTxt") && document.getElementById("raceInfoTxt").value) ||
        getStorageItem("raceInfo") || "";
    bc.postMessage({ race: getRaceOverlayText(raceVal) });
    if (restore) {
        applySavedBallStates();
    } else if (!isSnookerBallMode()) {
        resetBallTracker();
    }

    // Send update to stream sharing if enabled
    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }

    // Reset ball style to American when switching to 9-/10-ball
    if (value === "game2" || value === "game3") {
        setStorageItem("ballSelection", "american");
        bc.postMessage({ ballSelection: "american" });
        updateControlPanelBallImages("american");
        console.log("Ball style reset to American for non-8-ball game");
    } else if (value === "game8") {
        updateControlPanelBallImages("snooker");
        bc.postMessage({ ballSelection: "snooker" });
    }
    useBallTracker();
    if (!restore) {
        clearRackBreakerState(true);
        clearAllScoringUndoHistory();
    }
    syncControlsTabLayout();
    syncRackBreakerPickerVisibility();
    if (window.PlayerStats && typeof window.PlayerStats.renderStatsVisibilityPanel === "function") {
        window.PlayerStats.renderStatsVisibilityPanel();
    }
}

function ballType(value) {
    setStorageItem("ballSelection", value);

    // Update the label text based on ball type
    const redLabel = document.querySelector('label[for="p1colorRed"] span');
    const yellowLabel = document.querySelector('label[for="p1colorYellow"] span');
    if (redLabel) {
        if (value === "american" || value === "ultimate") {
            redLabel.textContent = "Smalls/Lows/Solids";
        } else if (value === "unity") {
            redLabel.textContent = "Pink";
        } else {
            redLabel.textContent = "Red";
        }
    }
    if (yellowLabel) {
        if (value === "american" || value === "ultimate") {
            yellowLabel.textContent = "Bigs/Highs/Stripes";
        } else if (value === "unity") {
            yellowLabel.textContent = "Blue";
        } else {
            yellowLabel.textContent = "Yellow";
        }
    }

    // Keep control-panel tracker art in sync (e.g. leaving Snooker → Bank/Straight/One Pocket)
    updateControlPanelBallImages(value);

    // Send ball type change message to browser source
    bc.postMessage({ ballType: value });

    const snookerMode = value === "snooker" || getStorageItem("gameType") === "game8";
    if (snookerMode) {
        setStorageItem("enableBallDisplay", "no");
        const displayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (displayCheckbox) {
            displayCheckbox.checked = false;
        }
    }
    syncBallDisplayControls();
    broadcastBallDisplayState();
    syncBallSetSettingsVisibility();
    console.log(`Ball Type ${value}`)
}

function isBallSetToggleApplicable() {
    const gameType = getActiveGameType();
    if (gameType === "game1") {
        return true;
    }
    return gameType === "game7" && getActiveBallSelection() !== "snooker";
}

function syncBallSetSettingsVisibility() {
    const ballSetDiv = document.getElementById("ballSetDiv");
    const ballSetCheckbox = document.getElementById("ballSetCheckbox");
    if (!ballSetDiv) {
        return;
    }
    const applicable = isBallSetToggleApplicable();
    ballSetDiv.classList.toggle("noShow", !applicable);
    if (!ballSetCheckbox) {
        syncBallSetControlsVisibility();
        return;
    }
    if (!applicable) {
        ballSetCheckbox.disabled = true;
        ballSetCheckbox.checked = false;
        syncBallSetControlsVisibility();
        return;
    }
    ballSetCheckbox.disabled = false;
    ballSetCheckbox.checked = getStorageItem("useBallSet") === "yes";
    syncBallSetControlsVisibility();
    if (!ballSetCheckbox.checked) {
        // Drop any leftover group from a prior session so 8-ball win checks stay Open.
        document.getElementById("p1colorOpen") && (document.getElementById("p1colorOpen").checked = true);
        setStorageItem("playerBallSet", "p1Open");
        return;
    }
    const savedBallSet = getStorageItem("playerBallSet");
    if (!savedBallSet) {
        return;
    }
    const radio = document.querySelector(`input[name="p1BallSetSelect"][value="${savedBallSet}"]`);
    if (radio) {
        radio.checked = true;
    }
}

function syncBallSetControlsVisibility() {
    const ballSet = document.getElementById("ballSet");
    if (!ballSet) {
        return;
    }
    const show = isScoreDisplayEnabled() &&
        isBallSetToggleApplicable() &&
        getStorageItem("useBallSet") === "yes" &&
        !isBallTrackerControlsVisible();
    ballSet.classList.toggle("noShow", !show);
}

function useBallSetToggle() {
    // Allow ball set toggle only for 8-ball
    var useBallSet = document.getElementById("ballSetCheckbox");
    var isChecked = useBallSet.checked;
    var storageValue = isChecked ? "yes" : "no";

    console.log(`Use Ball Set Toggle ${isChecked}`);
    setStorageItem("useBallSet", storageValue);
    if (!isChecked) {
        // Reset to "Open Table" and hide the ball images
        document.getElementById('p1colorOpen').checked = true;
        setStorageItem("playerBallSet", "p1Open");
        bc.postMessage({ playerBallSet: "p1Open" });
        setStorageItem("ballSetElectionArmed", "no");
        setStorageItem("pendingBallElection", "");
        clearBallSetOpenPotTracking();
        syncBallElectionModal();
        syncDockSlotBallBadges();
    }
    syncBallSetControlsVisibility();
    syncControlsTabLayout();
}

function ballSetChange() {
    const getSelectedP1Set = () => {
        const selectedRadio = document.querySelector('input[name="p1BallSetSelect"]:checked');
        if (selectedRadio) {
            return selectedRadio.value;
        }
        return null; // Or handle the case where no radio button is selected
    };

    const prev = getStorageItem("playerBallSet") || "p1Open";
    var p1Selected = getSelectedP1Set()
    // Store the selection
    setStorageItem("playerBallSet", p1Selected);

    bc.postMessage({ playerBallSet: p1Selected });

    if (p1Selected === "p1red/smalls" || p1Selected === "p1yellow/bigs") {
        setStorageItem("pendingBallElection", "");
        setStorageItem("ballSetElectionArmed", "no");
        clearBallSetOpenPotTracking();
    } else if (p1Selected === "p1Open" && prev !== "p1Open") {
        // Manual return to Open: the next object pot asks again.
        setStorageItem("pendingBallElection", "");
        setStorageItem("ballSetElectionArmed", "yes");
    }
    syncBallElectionModal();
    syncDockSlotBallBadges();

    console.log(`Player 1 Ball Set Selected ${p1Selected}`)
}

function isBallDisplayAllowed() {
    // Snooker never shows the ball grid on the OBS overlay
    return !isSnookerBallMode();
}

function isBallDisplayEnabled() {
    return getStorageItem("enableBallDisplay") === "yes" &&
        getStorageItem("enableBallTracker") === "yes" &&
        isBallDisplayAllowed();
}

/**
 * Apply Display Balls rules for the current mode (after gameType / ballSelection settle).
 * Snooker / no tracker → forced off. Otherwise leave an existing yes/no preference alone;
 * only seed missing keys to the Feature Settings default (on).
 */
function syncBallDisplayAfterModeChange(options) {
    const opts = options || {};
    const trackerOn = getStorageItem("enableBallTracker") === "yes";
    if (!trackerOn || !isBallDisplayAllowed()) {
        setStorageItem("enableBallDisplay", "no");
    } else if (getStorageItem("enableBallDisplay") === null || opts.restoreDefaultOn) {
        setStorageItem("enableBallDisplay", "yes");
    }
    syncBallDisplayControls();
    broadcastBallDisplayState();
}

function syncBallDisplayControls() {
    const trackerCheckbox = document.getElementById("ballTrackerCheckbox");
    const displayCheckbox = document.getElementById("ballDisplayCheckbox");
    const displayDiv = document.getElementById("ballDisplayDiv");
    const directionDiv = document.getElementById("ballTrackerDirectionDiv");
    if (!trackerCheckbox || !displayCheckbox) {
        return;
    }

    const trackerOn = !!trackerCheckbox.checked;
    const displayAllowed = isBallDisplayAllowed();

    if (displayDiv) {
        displayDiv.classList.toggle("noShow", !displayAllowed);
    }

    if (!displayAllowed) {
        displayCheckbox.checked = false;
        displayCheckbox.disabled = true;
        setStorageItem("enableBallDisplay", "no");
    } else if (!trackerOn) {
        displayCheckbox.checked = false;
        displayCheckbox.disabled = true;
        setStorageItem("enableBallDisplay", "no");
    } else {
        displayCheckbox.disabled = false;
        const stored = getStorageItem("enableBallDisplay") === "yes";
        displayCheckbox.checked = stored;
    }

    const showDirection = trackerOn && displayAllowed && displayCheckbox.checked;
    if (directionDiv) {
        directionDiv.classList.toggle("noShow", !showDirection);
    }
}

function broadcastBallDisplayState() {
    const player1Enabled = getStorageItem("usePlayer1") === "yes";
    const player2Enabled = getStorageItem("usePlayer2") === "yes";
    const bothPlayersEnabled = player1Enabled && player2Enabled;
    const show = bothPlayersEnabled && isBallDisplayEnabled();
    bc.postMessage({
        displayBallTracker: show,
        ballTrackerType: getStorageItem("ballSelection")
    });
}

function useBallDisplay() {
    const trackerCheckbox = document.getElementById("ballTrackerCheckbox");
    const displayCheckbox = document.getElementById("ballDisplayCheckbox");
    if (!trackerCheckbox || !displayCheckbox) {
        return;
    }
    if (!trackerCheckbox.checked || !isBallDisplayAllowed()) {
        displayCheckbox.checked = false;
        setStorageItem("enableBallDisplay", "no");
    } else {
        setStorageItem("enableBallDisplay", displayCheckbox.checked ? "yes" : "no");
    }
    syncBallDisplayControls();
    broadcastBallDisplayState();
    if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
        window.streamSharing.sendUpdate();
    }
}

function useBallTracker() {
    if (!isScoreDisplayEnabled()) {
        const checkbox = document.getElementById("ballTrackerCheckbox");
        if (checkbox) {
            checkbox.checked = false;
            checkbox.disabled = true;
        }
        const displayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (displayCheckbox) {
            displayCheckbox.checked = false;
            displayCheckbox.disabled = true;
        }
        getBallTrackerPanel()?.classList.add("noShow");
        document.getElementById("ballTrackerDirectionDiv")?.classList.add("noShow");
        if (typeof bc !== "undefined") {
            bc.postMessage({ displayBallTracker: false });
        }
        syncBallSetSettingsVisibility();
        syncControlsTabLayout();
        if (window.PlayerStats && typeof window.PlayerStats.syncOverlayStatsControlsAvailability === 'function') {
            window.PlayerStats.syncOverlayStatsControlsAvailability();
        }
        return;
    }
    const player1Enabled = getStorageItem("usePlayer1") === "yes";
    const player2Enabled = getStorageItem("usePlayer2") === "yes";
    const bothPlayersEnabled = player1Enabled && player2Enabled;
    const checked = document.getElementById("ballTrackerCheckbox").checked;
    console.log('Both players enabled evaluation:', bothPlayersEnabled)
    setStorageItem("enableBallTracker", checked ? "yes" : "no");
    if (checked) {
        getBallTrackerPanel()?.classList.remove("noShow");
    } else {
        // Hide tracker UI; Display Balls cannot stay on without the tracker
        getBallTrackerPanel()?.classList.add("noShow");
        setStorageItem("enableBallDisplay", "no");
        const displayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (displayCheckbox) {
            displayCheckbox.checked = false;
        }
        cancelSnookerFoul();
        cancelPoolRespot();
    }

    // Ball Tracker scoring needs an Active Player — force/lock that setting while tracker is on
    syncActivePlayerRequiredForBallTracker();

    syncBallDisplayControls();
    broadcastBallDisplayState();
    syncControlsTabLayout();
    updateSnookerUiVisibility();

    if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
        window.streamSharing.sendUpdate();
    }
    syncRackBreakerPickerVisibility();
    syncPoolFoulButtonVisibility();
    updateScoringUndoButton();
    if (window.PlayerStats && typeof window.PlayerStats.syncOverlayStatsControlsAvailability === 'function') {
        window.PlayerStats.syncOverlayStatsControlsAvailability();
    }
}

/**
 * Ball Tracker awards points to the Active Player, so Active Player Indicator must stay
 * on whenever the tracker is enabled (both players present).
 */
function syncActivePlayerRequiredForBallTracker() {
    const trackerCheckbox = document.getElementById("ballTrackerCheckbox");
    const toggleCheckbox = document.getElementById("useToggleSetting");
    if (!trackerCheckbox || !toggleCheckbox) {
        return;
    }
    const bothPlayers =
        getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
    const trackerOn = !!trackerCheckbox.checked;

    if (!bothPlayers) {
        return;
    }

    if (trackerOn) {
        if (!toggleCheckbox.checked) {
            toggleCheckbox.checked = true;
            setStorageItem("usePlayerToggle", "yes");
            document.getElementById("playerToggle").classList.remove("noShow");
            const activePlayer = getActivePlayerSlot() === "1";
            bc.postMessage({ clockDisplay: "showActivePlayer", player: activePlayer });
            syncPlayerSlotPickerUI();
        }
        toggleCheckbox.disabled = true;
    } else {
        toggleCheckbox.disabled = false;
    }
}

function toggleBallTrackerDirection() {
    // Get current direction from localStorage or default to "vertical"
    const currentDirection = getStorageItem("ballTrackerDirection") || "vertical";
    // Toggle direction
    const newDirection = currentDirection === "horizontal" ? "vertical" : "horizontal";
    // Send message to browser source
    bc.postMessage({ ballTracker: newDirection });
    // Update localStorage
    setStorageItem("ballTrackerDirection", newDirection);
    console.log(`Changed ball tracker to ${newDirection} orientation`);
    // Update button label to reflect NEW direction (current state after toggle)
    document.getElementById("ballTrackerDirectionDiv").innerHTML = newDirection.charAt(0).toUpperCase() + newDirection.slice(1).toLowerCase() + " Ball Display";
}

function updateControlPanelBallImages(selection) {
    console.log(`Updating control panel ball images to: ${selection}`);

    // Update all ball images in the control panel
    for (let i = 1; i <= 15; i++) {
        const ballElement = document.getElementById(`ball ${i}`);
        if (ballElement) {
            const img = ballElement.querySelector('img');
            if (img) {
                let imageSrc;

                if (selection === "snooker") {
                    const meta = SNOOKER_BALL_META[i];
                    if (meta && meta.spacer) {
                        img.style.display = "none";
                        ballElement.removeAttribute("title");
                        continue;
                    }
                    if (meta && meta.file) {
                        imageSrc = `./common/images/${meta.file}`;
                        img.style.display = "";
                        if (i === 10) {
                            refreshSnookerFreeBallLabel();
                        } else {
                            ballElement.title = meta.title || "";
                        }
                    } else {
                        continue;
                    }
                } else if (selection === "international") {
                    // International ball naming convention
                    if (i >= 1 && i <= 7) {
                        imageSrc = `./common/images/yellow-international-small-ball.png`;
                    } else if (i === 8) {
                        imageSrc = `./common/images/international-8-small-ball.png`;
                    } else if (i >= 9 && i <= 15) {
                        imageSrc = `./common/images/red-international-small-ball.png`;
                    }
                    img.style.display = "";
                    ballElement.title = `Ball ${i}`;
                } else if (selection === "unity") {
                    // Unity ball naming convention
                    imageSrc = `./common/images/${i}-ball-unity-small.png`;
                    img.style.display = "";
                    ballElement.title = `Ball ${i}`;
                } else if (selection === "ultimate") {
                    // Ultimate Pool Balls naming convention
                    imageSrc = `./common/images/ultimate-${i}ball-small.png`;
                    img.style.display = "";
                    ballElement.title = `Ball ${i}`;
                } else {
                    // American ball naming convention (default)
                    imageSrc = `./common/images/${i}ball_small.png`;
                    img.style.display = "";
                    ballElement.title = `Ball ${i}`;
                }
                if (imageSrc) {
                    img.src = imageSrc;
                }
            }
        }
    }
}

function toggleBallSelection() {
    // Get the selected value from the dropdown
    const ballSelectionElement = document.getElementById("ballSelection");
    const newSelection = ballSelectionElement ? ballSelectionElement.value : "american";
    
    // Only allow changing ball style for 8-ball (game1) and custom (game7); snooker (game8) is locked
    const currentGame = getStoredGameType() || (document.getElementById(GAME_TYPE_SELECT_ID) ? document.getElementById(GAME_TYPE_SELECT_ID).value : DEFAULT_GAME_TYPE);
    if (currentGame === "game2" || currentGame === "game3") {
        console.log("Ball style selection is not available for 9- or 10-ball (game2/game3)");
        // Reset to american if trying to change during 9-ball or 10-ball
        if (ballSelectionElement) {
            ballSelectionElement.value = "american";
        }
        return;
    }
    if (currentGame === "game8") {
        if (ballSelectionElement) {
            ballSelectionElement.value = "snooker";
        }
        setStorageItem("ballSelection", "snooker");
        updateControlPanelBallImages("snooker");
        applySnookerTrackerLayout();
        updateSnookerUiVisibility();
        setStorageItem("enableBallDisplay", "no");
        const displayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (displayCheckbox) {
            displayCheckbox.checked = false;
        }
        syncBallDisplayControls();
        bc.postMessage({ ballSelection: "snooker", displayBallTracker: false });
        return;
    }
    if (newSelection === "snooker" && currentGame !== "game7") {
        console.log("Snooker ball style is only available for Snooker or Custom");
        if (ballSelectionElement) {
            ballSelectionElement.value = getStorageItem("ballSelection") || "american";
        }
        return;
    }
    
    // Send message to browser source
    setStorageItem("ballSelection", newSelection);
    if (newSelection === "snooker") {
        setStorageItem("enableBallDisplay", "no");
        const displayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (displayCheckbox) {
            displayCheckbox.checked = false;
        }
    }
    syncBallDisplayControls();
    bc.postMessage({
        ballSelection: newSelection,
        displayBallTracker: isBallDisplayEnabled()
    });
    // Update localStorage
    console.log(`Changed ball selection to ${newSelection} ball style`);

    // Update control panel ball images
    updateControlPanelBallImages(newSelection);
    applySnookerTrackerLayout();
    updateSnookerUiVisibility();
    ballType(newSelection);
    if (newSelection === "snooker") {
        resetSnookerSequenceState();
    } else {
        ballSetChange();
        clearSnookerColorFeedback();
    }
    useBallTracker();
}

function togglePot(element) {
    if (isGameScoringLocked()) {
        return Promise.resolve();
    }
    if (isRackBreakerBallGridLockEnabled() && !getRackBreakerSlot()) {
        return Promise.resolve();
    }
    if (element.classList.contains("ball-win-cooldown")) {
        return Promise.resolve();
    }
    if (isSnookerBallMode()) {
        return Promise.resolve(handleSnookerBallClick(element));
    }

    const wasFaded = element.classList.contains('faded');

    // Toggle the 'faded' class on the element
    element.classList.toggle('faded');
    const nowFaded = element.classList.contains('faded');

    // Parse the current ball state from localStorage or default to an empty object
    const ballState = JSON.parse(getStorageItem('ballState') || '{}');

    // Update the state by reading the current status from the element
    ballState[element.id] = nowFaded;

    // Save the updated state back to localStorage
    setStorageItem('ballState', JSON.stringify(ballState));

    // Broadcast the change if needed
    bc.postMessage({ toggle: element.id });
    console.log(`Toggle pot state of`, element.id);

    if (nowFaded === wasFaded) {
        return Promise.resolve();
    }

    // 8-Ball / Custom: while Open, assign Chosen Ball from Active Player
    // (8-Ball: 2nd pot same player, or 1st pot after player change).
    // Snapshot first so undo can return the table to Open, including the
    // first-pot counter that has not assigned a group yet.
    let ballSetBefore = null;
    if (nowFaded) {
        ballSetBefore = captureBallSetUndoSnapshot();
        maybeAssignBallSetFromPot(element.id);
    }

    // Bank / One Pocket: tracker pots award a ball to the selected player slot
    // (One Pocket: Scoring Player — may differ from the shooter);
    // re-enabling deducts from the player who originally received that ball.
    if (isPocketScoreGame()) {
        if (nowFaded) {
            creditPocketBallPot(element.id);
        } else {
            discardLastScoringUndoIf(function (e) {
                return e.type === "pocketPot" && e.ballId === element.id && !e.awardedRack;
            });
            debitPocketBallUnpot(element.id);
        }
        updatePoolRespotButton();
        publishCloudStateAfterTrackerChange();
        return Promise.resolve();
    }

    // 8 / 9 / 10-Ball: potting the game ball awards a rack (or 8-ball out-of-sequence loss);
    // early / illegal pots may reject and reappear after a short cooldown.
    if (isTrackerRackWinGame()) {
        const winningId = getGameWinningBallId();
        if (nowFaded && element.id !== winningId) {
            // Next rack underway — clear pending game-ball fade without deducting.
            clearPendingTrackerRackWinBallIfNeeded(element.id);
            const player = getActivePlayerSlot();
            pushScoringUndo({
                type: "fade",
                ballId: element.id,
                player: player,
                recordedBall: true,
                ballSetBefore: ballSetBefore
            });
            recordTrackerBallPot(player);
        }
        if (!nowFaded && element.id !== winningId) {
            const discarded = discardLastScoringUndoIf(function (e) {
                return e.type === "fade" && e.ballId === element.id;
            });
            if (discarded && discarded.ballSetBefore) {
                restoreBallSetUndoSnapshot(discarded.ballSetBefore);
            }
            if (discarded && discarded.recordedBall && discarded.player) {
                undoTrackerBallPot(discarded.player);
            }
        }
        if (element.id === winningId) {
            if (nowFaded) {
                // Await rack-win stats so Cloud publish includes lastRackWinnerSlot.
                return Promise.resolve(resolveTrackerGameBallPot(element.id));
            }
            if (getStorageItem("trackerRackWinBall") === element.id) {
                const discarded = discardLastScoringUndoIf(function (e) {
                    return (e.type === "rackWin" || e.type === "rackLoss") && e.ballId === element.id;
                });
                debitTrackerRackWin(element.id);
                if (discarded && discarded.recordedBall && discarded.recordedBallPlayer) {
                    undoTrackerBallPot(discarded.recordedBallPlayer);
                }
            } else {
                const discarded = discardLastScoringUndoIf(function (e) {
                    return e.type === "earlyGameBallReject" && e.ballId === element.id;
                });
                clearEarlyGameBallRejectCooldown();
                if (discarded && discarded.recordedBall && discarded.player) {
                    undoTrackerBallPot(discarded.player);
                }
            }
        }
        // Object-ball fades (and rejects) must reach mobile; rack-win paths publish themselves.
        publishCloudStateAfterTrackerChange();
        return Promise.resolve();
    }

    // Straight Pool: every pot +1 primary Balls; unclick −1; 14.1 re-rack at one ball left.
    if (isStraightPool()) {
        if (nowFaded) {
            creditStraightPoolPot(element.id);
            maybeStraightPoolRerack();
        } else {
            discardLastScoringUndoIf(function (e) {
                return e.type === "straightPot" && e.ballId === element.id;
            });
            debitStraightPoolUnpot(element.id);
        }
        publishCloudStateAfterTrackerChange();
        return Promise.resolve();
    }

    return Promise.resolve();
}

/**
 * Map a potted object ball (1–7 or 9–15) to the P1-centric playerBallSet value.
 * American/Unity: 1–7 → solids/smalls, 9–15 → stripes/bigs.
 * International: 1–7 → yellows, 9–15 → reds (tracker art matches group colour).
 */
function getBallSetValueForPottedBall(num, activeSlot) {
    const selection = getStorageItem("ballSelection") || "american";
    let p1GetsRedSmalls;
    if (selection === "international") {
        p1GetsRedSmalls = num >= 9 && num <= 15;
    } else {
        p1GetsRedSmalls = num >= 1 && num <= 7;
    }
    if (activeSlot === "1") {
        return p1GetsRedSmalls ? "p1red/smalls" : "p1yellow/bigs";
    }
    return p1GetsRedSmalls ? "p1yellow/bigs" : "p1red/smalls";
}

/** Count faded object balls (1–7, 9–15) on the Ball Scoring grid — excludes the 8. */
function countFadedObjectBalls() {
    let count = 0;
    for (let n = 1; n <= 15; n++) {
        if (n === 8) {
            continue;
        }
        const ball = document.getElementById("ball " + n);
        if (ball && ball.classList.contains("faded")) {
            count++;
        }
    }
    return count;
}

/**
 * While Ball Set Toggle + Ball Scoring are on (8-Ball / Custom) and the table is Open,
 * assign Chosen Ball for the Active Player from a potted object ball.
 * 8-Ball open-table rule:
 *   - breaker on their break visit → assign on their 2nd object pot (first may be off the break)
 *   - after a player change, including a dry break → assign on that player's 1st object pot
 * Custom still assigns on the first object ball.
 * Stored P1-centric: if P2 pots a group, P1 is set to the opposite group.
 */
function clearBallSetOpenPotTracking() {
    setStorageItem("ballSetOpenLastPotSlot", "");
    setStorageItem("ballSetOpenSamePlayerPots", "0");
}

function isBallSetElectionArmed() {
    return getStorageItem("ballSetElectionArmed") === "yes";
}

function readPendingBallElection() {
    try {
        const parsed = JSON.parse(getStorageItem("pendingBallElection") || "null");
        if (parsed && (parsed.suggestedSet === "p1red/smalls" || parsed.suggestedSet === "p1yellow/bigs")) {
            return parsed;
        }
    } catch (e) {
        /* ignore */
    }
    return null;
}

/** Example ball and label for each 8-ball group, matching the active ball style. */
function ballSetChoicePresentation(style) {
    const selection = style || getStorageItem("ballSelection") || "american";
    if (selection === "international") {
        return {
            low: { value: "p1red/smalls", label: "Reds", image: "./common/images/red-international-small-ball.png" },
            high: { value: "p1yellow/bigs", label: "Yellows", image: "./common/images/yellow-international-small-ball.png" }
        };
    }
    if (selection === "unity") {
        return {
            low: { value: "p1red/smalls", label: "Pink", image: "./common/images/1-ball-unity-small.png" },
            high: { value: "p1yellow/bigs", label: "Blue", image: "./common/images/15-ball-unity-small.png" }
        };
    }
    if (selection === "ultimate") {
        return {
            low: { value: "p1red/smalls", label: "Solids", image: "./common/images/ultimate-1ball-small.png" },
            high: { value: "p1yellow/bigs", label: "Stripes", image: "./common/images/ultimate-15ball-small.png" }
        };
    }
    return {
        low: { value: "p1red/smalls", label: "Solids", image: "./common/images/1ball_small.png" },
        high: { value: "p1yellow/bigs", label: "Stripes", image: "./common/images/15ball_small.png" }
    };
}

function ballSetChoiceByValue(value, style) {
    const pres = ballSetChoicePresentation(style);
    if (value === "p1yellow/bigs") return pres.high;
    return pres.low;
}

function syncDockSlotBallBadges() {
    const img1 = document.getElementById("rackBreakerP1Ball");
    const img2 = document.getElementById("rackBreakerP2Ball");
    if (!img1 || !img2) return;
    const gameType = getStorageItem("gameType");
    const applicable = (gameType === "game1" || gameType === "game7") && !isSnookerBallMode();
    const set = getStorageItem("playerBallSet") || "p1Open";
    const assigned = getStorageItem("useBallSet") === "yes" && applicable
        && (set === "p1red/smalls" || set === "p1yellow/bigs");
    if (!assigned) {
        img1.classList.add("noShow");
        img2.classList.add("noShow");
        img1.removeAttribute("src");
        img2.removeAttribute("src");
        return;
    }
    const pres = ballSetChoicePresentation();
    const p1 = set === "p1red/smalls" ? pres.low : pres.high;
    const p2 = set === "p1red/smalls" ? pres.high : pres.low;
    img1.src = p1.image;
    img2.src = p2.image;
    img1.alt = p1.label;
    img2.alt = p2.label;
    img1.classList.remove("noShow");
    img2.classList.remove("noShow");
}

function syncBallElectionModal() {
    const modal = document.getElementById("ballElectionModal");
    if (!modal) return;
    const pending = readPendingBallElection();
    if (!pending) {
        modal.style.display = "none";
        modal.setAttribute("aria-hidden", "true");
        return;
    }
    const style = getStorageItem("ballSelection") || "american";
    const pres = ballSetChoicePresentation(style);
    const forP1 = pending.suggestedSet === "p1yellow/bigs" ? pres.high : pres.low;
    const forPlayer = pending.slot === "2" ? (forP1 === pres.low ? pres.high : pres.low) : forP1;
    const playerEl = document.getElementById("ballElectionPlayer");
    const groupEl = document.getElementById("ballElectionGroup");
    if (playerEl) playerEl.textContent = pending.playerName || "Player";
    if (groupEl) groupEl.textContent = forPlayer.label;
    const lowImg = document.getElementById("ballElectionLowImg");
    const highImg = document.getElementById("ballElectionHighImg");
    const lowLabel = document.getElementById("ballElectionLowLabel");
    const highLabel = document.getElementById("ballElectionHighLabel");
    if (lowImg) {
        lowImg.src = pres.low.image;
        lowImg.alt = pres.low.label;
    }
    if (highImg) {
        highImg.src = pres.high.image;
        highImg.alt = pres.high.label;
    }
    if (lowLabel) lowLabel.textContent = pres.low.label;
    if (highLabel) highLabel.textContent = pres.high.label;
    modal.style.display = "block";
    modal.setAttribute("aria-hidden", "false");
}

function publishBallElectionState() {
    syncBallElectionModal();
    syncDockSlotBallBadges();
    if (typeof publishCloudStateAfterTrackerChange === "function") {
        publishCloudStateAfterTrackerChange();
    }
}

/**
 * Open declines this ball only. The table stays open and the next object pot asks again.
 * A group choice sets playerBallSet and later pots do not ask.
 */
function resolveBallElection(choice) {
    const pending = readPendingBallElection();
    let selected = choice === "p1red/smalls" || choice === "p1yellow/bigs" ? choice : "p1Open";
    // Button labels are the group for the player in the question, not always Player 1.
    if (selected !== "p1Open" && pending && pending.slot === "2") {
        selected = selected === "p1red/smalls" ? "p1yellow/bigs" : "p1red/smalls";
    }
    setStorageItem("pendingBallElection", "");
    if (selected === "p1Open") {
        setStorageItem("playerBallSet", "p1Open");
        setStorageItem("ballSetElectionArmed", "yes");
        const openRadio = document.getElementById("p1colorOpen");
        if (openRadio) openRadio.checked = true;
        bc.postMessage({ playerBallSet: "p1Open" });
    } else {
        setStorageItem("playerBallSet", selected);
        setStorageItem("ballSetElectionArmed", "no");
        clearBallSetOpenPotTracking();
        const radio = document.querySelector('input[name="p1BallSetSelect"][value="' + selected + '"]');
        if (radio) radio.checked = true;
        bc.postMessage({ playerBallSet: selected });
    }
    publishBallElectionState();
}

function maybeAssignBallSetFromPot(ballId) {
    if (getStorageItem("useBallSet") !== "yes") {
        return;
    }
    if (getStorageItem("enableBallTracker") !== "yes") {
        return;
    }
    const gameType = getStorageItem("gameType");
    if (gameType !== "game1" && gameType !== "game7") {
        return;
    }
    if (isSnookerBallMode()) {
        return;
    }
    if (getStorageItem("playerBallSet") !== "p1Open") {
        return;
    }

    const match = /^ball\s+(\d+)$/i.exec(String(ballId || ""));
    const num = match ? parseInt(match[1], 10) : NaN;
    if (!Number.isFinite(num) || num === 8 || num < 1 || num > 15) {
        return;
    }

    const active = getActivePlayerSlot();
    const armed = isBallSetElectionArmed();
    if (gameType === "game1" && !armed) {
        const lastPotSlot = getStorageItem("ballSetOpenLastPotSlot") || "";
        let samePlayerPots = parseInt(getStorageItem("ballSetOpenSamePlayerPots") || "0", 10);
        if (!Number.isFinite(samePlayerPots) || samePlayerPots < 0) {
            samePlayerPots = 0;
        }
        if (lastPotSlot === active) {
            samePlayerPots += 1;
        } else {
            // First pot of the rack, or first pot after the active player changed.
            samePlayerPots = 1;
        }
        setStorageItem("ballSetOpenLastPotSlot", active);
        setStorageItem("ballSetOpenSamePlayerPots", String(samePlayerPots));
        const playerChanged = lastPotSlot !== "" && lastPotSlot !== active;
        const breaker = getRackBreakerSlot();
        // Only the breaker's continuing break visit waits for a 2nd object pot.
        // Dry break → other player: their first object pot nominates the group.
        const onBreakVisit = !!breaker
            && active === breaker
            && (lastPotSlot === "" || lastPotSlot === breaker);
        if (onBreakVisit && samePlayerPots < 2) {
            return;
        }
        // No breaker recorded yet: keep historical open-table delay for the first shooter.
        if (!breaker && !playerChanged && samePlayerPots < 2) {
            return;
        }
    }

    const value = getBallSetValueForPottedBall(num, active);
    const nameInput = document.getElementById(active === "2" ? "p2Name" : "p1Name");
    const playerName = (nameInput && nameInput.value || "").trim() || (active === "2" ? "Player 2" : "Player 1");
    setStorageItem("pendingBallElection", JSON.stringify({
        slot: active,
        playerName: playerName,
        suggestedSet: value,
        ballId: String(ballId),
        ballNum: num
    }));
    setStorageItem("ballSetElectionArmed", "yes");
    syncBallElectionModal();
    console.log("Ball set confirmation from " + ballId + " (active P" + active + "): " + value);
}

function getPocketBallOwners() {
    try {
        const parsed = JSON.parse(getStorageItem("pocketBallOwners") || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) {
        return {};
    }
}

function setPocketBallOwners(owners) {
    setStorageItem("pocketBallOwners", JSON.stringify(owners && typeof owners === "object" ? owners : {}));
}

function clearPocketBallOwners() {
    setPocketBallOwners({});
}

function creditPocketBallPot(ballId) {
    const player = getActivePlayerSlot();
    const before = captureScoringUndoSnapshot();
    const owners = getPocketBallOwners();
    owners[ballId] = player;
    setPocketBallOwners(owners);
    const scoreBefore = before.p1Score + before.p2Score;
    postBalls("add", player);
    const scoreAfter =
        (parseInt(getStorageItem("p1ScoreCtrlPanel"), 10) || 0) +
        (parseInt(getStorageItem("p2ScoreCtrlPanel"), 10) || 0);
    const awardedRack = scoreAfter > scoreBefore;
    if (awardedRack) {
        // postBalls → maybeAwardPocketRack already prompted Breaking Player and cleared undo.
        return;
    }
    pushScoringUndo({
        type: "pocketPot",
        player: player,
        ballId: ballId,
        awardedRack: false,
        before: before
    });
}

function debitPocketBallUnpot(ballId) {
    const owners = getPocketBallOwners();
    const player = owners[ballId] || getActivePlayerSlot();
    delete owners[ballId];
    setPocketBallOwners(owners);

    const current = parseInt(getStorageItem("p" + player + "BallsCtrlPanel"), 10) || 0;
    if (current > 0) {
        postBalls("sub", player);
    }
}

/**
 * 8 / 9 / 10-Ball: potting the game ball awards a rack to the Active Player.
 * Other balls reset for the next rack; the game ball stays faded and disabled briefly
 * so a double-click cannot award/undo immediately, then clears so the next rack can be won.
 */
function creditTrackerRackWin(ballId) {
    const player = getActivePlayerSlot();
    // Capture B&R / TR before clearing breaker state for the next-rack prompt.
    const rackRunClass = isRackBreakerPromptEnabled()
        ? getRackRunClassification(player)
        : null;
    const owners = getPocketBallOwners();
    owners[ballId] = player;
    setPocketBallOwners(owners);
    // Clear breaker before scoring publish paths so mobile never sees "Active Player" mid-rack-reset.
    if (isRackBreakerPromptEnabled() && !isGameScoringLocked()) {
        clearRackBreakerState();
        updateRackBreakerBallLock();
    }
    // Note winner before async recordRackWin so Cloud/mobile underline matches dock immediately.
    if (typeof window.noteLastRackWinnerSlot === 'function') {
        window.noteLastRackWinnerSlot(player);
    } else if (window.PlayerStats && typeof window.PlayerStats.noteLastRackWinnerSlot === 'function') {
        window.PlayerStats.noteLastRackWinnerSlot(player);
    }
    // Record the game-ball pot before the rack write so per-rack ball counts include it.
    recordTrackerBallPot(player);
    const scorePromise = postScore("add", player, { skipTrackerReset: true, rackRunClass: rackRunClass });
    resetBallTrackerKeepingBall(ballId, player);
    setStorageItem("trackerRackWinBall", ballId);
    startTrackerRackWinCooldown(ballId);
    // Commit in-rack undo history; Breaking Player prompt also clears (idempotent).
    commitScoringHistoryForBreakerPrompt();
    maybeShowRackBreakerPickerAfterRackChange();
    refreshLastRackWinnerUi();
    return Promise.resolve(scorePromise).then(function () {
        refreshLastRackWinnerUi();
        publishCloudStateAfterTrackerChange();
    });
}

/**
 * 8-Ball: game ball potted out of sequence — Active Player loses the rack (opponent scores).
 * Gift racks are not break-and-runs or table runs (opponent did not clear the table).
 * Counts as a foul on the shooter (illegal 8 / lose on the 8).
 */
function creditTrackerRackLoss(ballId) {
    const active = getActivePlayerSlot();
    const opponent = active === "1" ? "2" : "1";
    const breaker = getRackBreakerSlot();
    const rackRunClass = isRackBreakerPromptEnabled()
        ? {
            breakAndRun: false,
            tableRun: false,
            breakerSlot: (breaker === "1" || breaker === "2") ? breaker : null
        }
        : null;
    const owners = getPocketBallOwners();
    owners[ballId] = opponent;
    setPocketBallOwners(owners);
    if (isRackBreakerPromptEnabled() && !isGameScoringLocked()) {
        clearRackBreakerState();
        updateRackBreakerBallLock();
    }
    if (typeof window.noteLastRackWinnerSlot === 'function') {
        window.noteLastRackWinnerSlot(opponent);
    } else if (window.PlayerStats && typeof window.PlayerStats.noteLastRackWinnerSlot === 'function') {
        window.PlayerStats.noteLastRackWinnerSlot(opponent);
    }
    // Lose-on-8 is a foul on the shooter; count before recordRackWin reads frame fouls.
    incrementRackFoul(active);
    // Shooter's illegal/early 8 still counts as a pot before the rack write.
    recordTrackerBallPot(active);
    const scorePromise = postScore("add", opponent, { skipTrackerReset: true, rackRunClass: rackRunClass });
    resetBallTrackerKeepingBall(ballId, opponent);
    setStorageItem("trackerRackWinBall", ballId);
    startTrackerRackWinCooldown(ballId);
    // Commit in-rack undo history; Breaking Player prompt also clears (idempotent).
    commitScoringHistoryForBreakerPrompt();
    maybeShowRackBreakerPickerAfterRackChange();
    refreshLastRackWinnerUi();
    return Promise.resolve(scorePromise).then(function () {
        // recordRackWin clears after writing; without a session, drop the live counter here.
        if (getRackFouls("1") > 0 || getRackFouls("2") > 0) {
            clearRackFouls();
        }
        refreshLastRackWinnerUi();
        publishCloudStateAfterTrackerChange();
    });
}

/**
 * Unclicking the game ball (before cooldown release) deducts the rack from the credited player.
 */
function debitTrackerRackWin(ballId) {
    clearTrackerRackWinCooldownTimer();
    const ball = document.getElementById(ballId);
    if (ball) {
        ball.classList.remove("ball-win-cooldown");
        ball.removeAttribute("aria-disabled");
    }
    const owners = getPocketBallOwners();
    const player = owners[ballId] || getActivePlayerSlot();
    delete owners[ballId];
    setPocketBallOwners(owners);
    clearTrackerRackWinPending();

    const current = parseInt(getStorageItem("p" + player + "ScoreCtrlPanel"), 10) || 0;
    if (current > 0) {
        postScore("sub", player, { skipTrackerReset: true });
    }
    maybeShowRackBreakerPickerAfterRackChange();
    publishCloudStateAfterTrackerChange();
}

function clearTrackerRackWinPending() {
    setStorageItem("trackerRackWinBall", "");
}

let trackerRackWinCooldownTimer = null;
const TRACKER_RACK_WIN_COOLDOWN_MS = 500;

function clearTrackerRackWinCooldownTimer() {
    if (trackerRackWinCooldownTimer) {
        clearTimeout(trackerRackWinCooldownTimer);
        trackerRackWinCooldownTimer = null;
    }
}

function startTrackerRackWinCooldown(ballId) {
    clearTrackerRackWinCooldownTimer();
    const ball = document.getElementById(ballId);
    if (ball) {
        ball.classList.add("ball-win-cooldown");
        ball.setAttribute("aria-disabled", "true");
    }
    trackerRackWinCooldownTimer = setTimeout(function () {
        trackerRackWinCooldownTimer = null;
        releaseTrackerRackWinBall(ballId);
    }, TRACKER_RACK_WIN_COOLDOWN_MS);
}

let earlyGameBallRejectTimer = null;

function clearEarlyGameBallRejectCooldown() {
    if (earlyGameBallRejectTimer) {
        clearTimeout(earlyGameBallRejectTimer);
        earlyGameBallRejectTimer = null;
    }
    const winningId = getGameWinningBallId();
    if (winningId) {
        const ball = document.getElementById(winningId);
        if (ball) {
            ball.classList.remove("ball-win-cooldown");
            ball.removeAttribute("aria-disabled");
        }
    }
}

/**
 * Early Game Ball / Win on Break off: game ball potted too early — no rack awarded.
 * Still counts toward Balls Potted; ball reappears after a short cooldown.
 */
function rejectTrackerEarlyGameBall(ballId) {
    const player = getActivePlayerSlot();
    recordTrackerBallPot(player);
    pushScoringUndo({
        type: "earlyGameBallReject",
        ballId: ballId,
        player: player,
        recordedBall: true
    });
    startEarlyGameBallRejectCooldown(ballId);
    return Promise.resolve();
}

/**
 * Early Game Ball off: game ball was potted before all lower balls — no rack awarded;
 * re-enable the ball after the same brief cooldown used for rack wins.
 */
function startEarlyGameBallRejectCooldown(ballId) {
    clearEarlyGameBallRejectCooldown();
    clearTrackerRackWinCooldownTimer();
    const ball = document.getElementById(ballId);
    if (ball) {
        ball.classList.add("ball-win-cooldown");
        ball.setAttribute("aria-disabled", "true");
    }
    earlyGameBallRejectTimer = setTimeout(function () {
        earlyGameBallRejectTimer = null;
        releaseEarlyGameBallReject(ballId);
    }, TRACKER_RACK_WIN_COOLDOWN_MS);
}

function releaseEarlyGameBallReject(ballId) {
    const ball = document.getElementById(ballId);
    if (ball) {
        ball.classList.remove("ball-win-cooldown");
        ball.removeAttribute("aria-disabled");
    }
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    if (ball && ball.classList.contains("faded")) {
        ball.classList.remove("faded");
        ballState[ballId] = false;
        setStorageItem("ballState", JSON.stringify(ballState));
        bc.postMessage({ resetBall: ballId });
    }
    publishCloudStateAfterTrackerChange();
}

/**
 * After the win cooldown, clear the game-ball fade without debiting so it can win the next rack.
 * When the race is already complete, leave the grid deactivated for End Match.
 */
function releaseTrackerRackWinBall(ballId) {
    const matchLocked = isGameScoringLocked();
    const ball = document.getElementById(ballId);
    if (ball) {
        ball.classList.remove("ball-win-cooldown");
        if (!matchLocked) {
            ball.removeAttribute("aria-disabled");
        }
    }
    const pending = getStorageItem("trackerRackWinBall");
    if (pending && pending !== ballId) {
        return;
    }
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    const owners = getPocketBallOwners();
    delete owners[ballId];
    setPocketBallOwners(owners);
    clearTrackerRackWinPending();
    // Do not revive the table after a race-winning rack — wait for End Match.
    if (!matchLocked && ball && ball.classList.contains("faded")) {
        ball.classList.remove("faded");
        ballState[ballId] = false;
        setStorageItem("ballState", JSON.stringify(ballState));
        bc.postMessage({ resetBall: ballId });
    }
    updateBallTrackerLockState();
    publishCloudStateAfterTrackerChange();
}

/**
 * After a tracker rack win, clear all fades except the game ball (held through the cooldown).
 * If the race is already complete, keep every ball deactivated for End Match.
 */
function resetBallTrackerKeepingBall(keepBallId, ownerPlayer) {
    const matchLocked = isGameScoringLocked();
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    const ballElements = document.querySelectorAll("#ballTrackerDiv .ball");

    ballElements.forEach(function (ball) {
        if (isTrackerActionBallId(ball.id)) {
            return;
        }
        if (matchLocked) {
            // Race complete — leave the table visually settled and disabled.
            ball.classList.add("snooker-ball-disabled");
            ball.setAttribute("aria-disabled", "true");
            if (ball.id === keepBallId) {
                ball.classList.add("faded");
                ballState[ball.id] = true;
            }
            return;
        }
        if (ball.id === keepBallId) {
            // Already faded + synced from togglePot — keep through cooldown.
            ball.classList.add("faded");
            ballState[ball.id] = true;
            return;
        }
        if (ball.classList.contains("faded")) {
            ball.classList.remove("faded");
            bc.postMessage({ resetBall: ball.id });
        }
        ball.classList.remove("ball-win-cooldown");
        ballState[ball.id] = false;
    });

    setStorageItem("ballState", JSON.stringify(ballState));
    const owners = {};
    if (keepBallId && (ownerPlayer === "1" || ownerPlayer === "2")) {
        owners[keepBallId] = ownerPlayer;
    }
    setPocketBallOwners(owners);
    if (!matchLocked) {
        resetBallSet();
    }
    updateBallTrackerLockState();
}

/**
 * Next rack has started (another ball potted) — drop the pending game-ball fade without debit.
 */
function clearPendingTrackerRackWinBallIfNeeded(clickedBallId) {
    const pending = getStorageItem("trackerRackWinBall");
    if (!pending || pending === clickedBallId) {
        return;
    }
    clearTrackerRackWinCooldownTimer();
    const ball = document.getElementById(pending);
    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    const owners = getPocketBallOwners();
    delete owners[pending];
    setPocketBallOwners(owners);
    clearTrackerRackWinPending();
    if (ball) {
        ball.classList.remove("ball-win-cooldown");
        ball.removeAttribute("aria-disabled");
        if (ball.classList.contains("faded")) {
            ball.classList.remove("faded");
            ballState[pending] = false;
            setStorageItem("ballState", JSON.stringify(ballState));
            bc.postMessage({ resetBall: pending });
        }
    }
}

/**
 * Straight Pool: each pot adds 1 to primary Balls for the Active Player.
 * Does not reset the tracker (see postScore skip for game4).
 */
function creditStraightPoolPot(ballId) {
    const player = getActivePlayerSlot();
    postScore("add", player);
    const owners = getPocketBallOwners();
    owners[ballId] = player;
    setPocketBallOwners(owners);
    pushScoringUndo({ type: "straightPot", player: player, ballId: ballId });
}

/**
 * Unclicking a Straight Pool ball deducts 1 Ball from the credited player.
 */
function debitStraightPoolUnpot(ballId) {
    const owners = getPocketBallOwners();
    const player = owners[ballId] || getActivePlayerSlot();
    delete owners[ballId];
    setPocketBallOwners(owners);

    const current = parseInt(getStorageItem("p" + player + "ScoreCtrlPanel"), 10) || 0;
    if (current > 0) {
        postScore("sub", player);
    }
}

/**
 * 14.1 Continuous: when only one object ball remains, re-enable the pocketed
 * balls (re-rack) without changing scores. The Active Player keeps the table —
 * they continue the run by attempting the remaining ball (typically caroming
 * into the fresh rack). Do not re-prompt Breaking Player.
 */
function maybeStraightPoolRerack() {
    if (!isStraightPool()) {
        return;
    }
    const balls = Array.from(document.querySelectorAll("#ballTrackerDiv .ball")).filter(function (ball) {
        if (isTrackerActionBallId(ball.id)) {
            return false;
        }
        return !ball.classList.contains("noShow");
    });
    if (balls.length < 2) {
        return;
    }
    const remaining = balls.filter(function (ball) {
        return !ball.classList.contains("faded");
    });
    if (remaining.length !== 1) {
        return;
    }

    const ballState = JSON.parse(getStorageItem("ballState") || "{}");
    const owners = getPocketBallOwners();
    let restored = 0;

    balls.forEach(function (ball) {
        if (!ball.classList.contains("faded")) {
            return;
        }
        ball.classList.remove("faded");
        ballState[ball.id] = false;
        delete owners[ball.id];
        bc.postMessage({ resetBall: ball.id });
        restored += 1;
    });

    if (restored > 0) {
        setStorageItem("ballState", JSON.stringify(ballState));
        setPocketBallOwners(owners);
        console.log("Straight Pool: re-rack — restored " + restored + " balls (one remaining); Active Player continues");
        // Keep Active Player / breaker slot — 14.1 is continuous; only a miss/foul
        // (manual Active Player switch) ends the run.
        if (typeof updateRackBreakerBallLock === "function") {
            updateRackBreakerBallLock();
        }
        if (typeof syncPlayerSlotPickerUI === "function") {
            syncPlayerSlotPickerUI();
        }
    }
}

/**
 * Bank / One Pocket: first player to 8 balls wins the rack.
 * Awards the rack (primary +1), which also clears both ball scores and the tracker.
 */
function maybeAwardPocketRack(player) {
    if (!isPocketScoreGame() || (player !== "1" && player !== "2")) {
        return Promise.resolve();
    }
    const balls = parseInt(getStorageItem("p" + player + "BallsCtrlPanel"), 10) || 0;
    if (balls >= POCKET_RACK_BALL_TARGET) {
        console.log(`Pocket game: player ${player} reached ${POCKET_RACK_BALL_TARGET} — awarding rack`);
        // Capture B&R / TR before breaker state is cleared for next rack prompt.
        const rackRunClass = isRackBreakerPromptEnabled()
            ? getRackRunClassification(player)
            : null;
        if (isRackBreakerPromptEnabled() && !isGameScoringLocked()) {
            clearRackBreakerState();
            updateRackBreakerBallLock();
        }
        const scorePromise = postScore("add", player, { skipTrackerReset: true, rackRunClass: rackRunClass });
        if (typeof resetBallTracker === "function") {
            resetBallTracker();
        }
        if (typeof resetBallSet === "function") {
            resetBallSet();
        }
        commitScoringHistoryForBreakerPrompt();
        maybeShowRackBreakerPickerAfterRackChange();
        return scorePromise;
    }
    return Promise.resolve();
}

function applySavedBallStates() {
    // Retrieve the ballState object from localStorage (or default to an empty object)
    const ballState = JSON.parse(getStorageItem('ballState') || '{}');

    // Get all ball elements (assuming each ball has the class 'ball')
    const balls = document.querySelectorAll('.ball');

    // Iterate over each ball element and apply or remove the 'faded' class
    balls.forEach(function (ball) {
        if (ballState[ball.id]) {
            ball.classList.add("faded");
        } else {
            // ball.classList.remove("faded");
        }
    });
}

// Function to save the opacity value to localStorage
function saveOpacity() {
    var opacityValue = document.getElementById('scoreOpacity').value;
    setStorageItem('overlayOpacity', opacityValue);
    document.getElementById('sliderValue').innerText = opacityValue + '%'; // Update displayed value
}

// Function to save the uiScaling localStorage
function saveScaling() {
    var scalingValue = document.getElementById('uiScaling').value;
    setStorageItem('uiScalingValue', scalingValue);
    document.getElementById('sliderUiScalingValue').innerText = scalingValue + '%';
}

function toggleCheckbox(checkboxId, inputElement) {
    const checkbox = document.getElementById(checkboxId);
    console.log(`File size ${inputElement.files.length}`);
    checkbox.disabled = !inputElement.files.length; // Enable if file is selected, disable otherwise
}

function toggleSetting() {
    const toggleCheckbox = document.getElementById("useToggleSetting");
    const trackerCheckbox = document.getElementById("ballTrackerCheckbox");
    // Ball Tracker requires Active Player — refuse to turn the indicator off while tracker is on
    if (toggleCheckbox && trackerCheckbox && trackerCheckbox.checked && !toggleCheckbox.checked) {
        toggleCheckbox.checked = true;
        syncActivePlayerRequiredForBallTracker();
        return;
    }
    const checkbox = toggleCheckbox && toggleCheckbox.checked;
    console.log(`Display active player ${checkbox ? "enabled" : "disabled"}`);
    if (checkbox) {
        if (isBallTrackerControlsVisible()) {
            document.getElementById("playerToggle").classList.remove("noShow");
        }
        setStorageItem("usePlayerToggle", "yes");
        const activePlayer = getActivePlayerSlot() === "1";
        const breakerSlot = getRackBreakerSlot() || "";
        const bothPlayers = getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
        if (bothPlayers && isRackBreakerPromptEnabled() && !breakerSlot) {
            bc.postMessage({ clockDisplay: "hideActivePlayer", rackBreakerSlot: "" });
        } else {
            bc.postMessage({ clockDisplay: "showActivePlayer", player: activePlayer, rackBreakerSlot: breakerSlot });
        }
        syncPlayerSlotPickerUI();
        console.log(`Player ${activePlayer ? 1 : 2} is active`);
    } else {
        document.getElementById("playerToggle").classList.add("noShow");
        // document.getElementById("playerToggleLabel").classList.add("noShow");
        setStorageItem("usePlayerToggle", "no");
        bc.postMessage({ clockDisplay: 'hideActivePlayer' });
    }
    syncActivePlayerRequiredForBallTracker();
    updatePlayerBallControlVisibility();
    syncRackBreakerPlayerToggleVisibility();
}

function logoSlideshow() {
    if (document.getElementById("logoSlideshowChk").checked == true) {
        setStorageItem("slideShow", "yes");
        bc.postMessage({ clockDisplay: 'logoSlideShow-show' });
    } else {
        bc.postMessage({ clockDisplay: 'logoSlideShow-hide' });
        setStorageItem("slideShow", "no");
    }
}

function logoPost(input, xL) {
    if (input.files && input.files[0]) {
        const reader = new FileReader();
        reader.readAsDataURL(input.files[0]);
        reader.addEventListener("load", function () {
            try {
                setStorageItem("customLogo" + xL, reader.result);
            } catch (err) {
                alert("The selected image exceeds the maximum file size");
                input.value = ""; // Clear the input
                // Additional error handling here if needed
            }
            document.getElementById("l" + xL + "Img").src = getStorageItem("customLogo" + xL);

            // Update label and rebind container click to clearLogo
            if (xL >= 1 && xL <= 5) {
                var textElem = document.getElementById(`FileUploadLText${xL}`);
                if (textElem) {
                    textElem.textContent = "Clear";
                }
                // Choose the correct container ID based on the logo type
                var containerId;
                if (xL === 1) {
                    containerId = "uploadCustomLogo";
                } else if (xL === 2) {
                    containerId = "uploadCustomLogo2";
                } else {
                    containerId = "logoSsImg" + xL;
                }
                var container = document.getElementById(containerId);
                if (container) {
                    container.onclick = function (e) {
                        e.preventDefault();
                        clearLogo(xL);
                    };
                    // Apply the red background and white text to indicate "clear" mode
                    container.style.backgroundColor = "red";
                    container.style.color = "white";
                }
            } else {
                console.log(`No related element for changing innerHtml to clear`);
            }

            // Additional logic for slideshows or other settings...
        }, false);
        if (document.getElementById("logoSlideshowChk").checked == true) { setTimeout(slideOther, 50); };
        if (xL == 1 || xL == 2) { setTimeout(logoOther, 50); };
    }
}

function logoOther() {
    bc.postMessage({ clockDisplay: 'postLogo' });
}

function slideOther() {
    bc.postMessage({ clockDisplay: 'logoSlideShow-show' });
}

function swapColors() {
    // Get current colors with default "white"
    const p1original = getStorageItem('p1colorSet') || "white";
    const p2original = getStorageItem('p2colorSet') || "white";

    // If colors are identical, don't swap
    if (p1original === p2original) {
        return;
    }

    setTimeout(function () {
        document.getElementById("p1colorDiv").value = p2original;
        document.getElementById("p2colorDiv").value = p1original;
        bc.postMessage({ player: '1', color: p2original });
        bc.postMessage({ player: '2', color: p1original });
        document.getElementById("p2colorDiv").style.background = p1original;
        document.getElementById("p1colorDiv").style.background = p2original;
        setStorageItem('p1colorSet', p2original);
        setStorageItem('p2colorSet', p1original);
        document.getElementById("p2Name").style.background = `linear-gradient(to left, ${p1original}, white)`;
        document.getElementById("p1Name").style.background = `linear-gradient(to right, ${p2original}, white)`;
        c1value = p1original;
        c2value = p2original;
        if (c1value == "white" || c1value == "") {
            document.getElementById("p1colorDiv").style.color = "black"; document.getElementById("p1colorDiv").style.textShadow = "none";
        } else { document.getElementById("p1colorDiv").style.color = "white"; };
        if (c2value == "white" || c2value == "") {
            document.getElementById("p2colorDiv").style.color = "black"; document.getElementById("p2colorDiv").style.textShadow = "none";
        } else { document.getElementById("p2colorDiv").style.color = "white"; };
    }, 100);
}

function playerColorChange(player) {
    var cvalue = document.getElementById("p" + player + "colorDiv").value;
    if (player == 1) {
        playerx = player;
        pColormsg = document.getElementById("p" + player + "colorDiv").value;
        bc.postMessage({ player: playerx, color: pColormsg });
        var selectedColor = document.getElementById("p" + player + "colorDiv").value;
        document.getElementById("p1colorDiv").style.background = `${selectedColor}`;
        document.getElementById("p1Name").style.background = `linear-gradient(to right, ${selectedColor}, white)`;

        if (cvalue == "white" || cvalue == "") {
            document.getElementById("p1colorDiv").style.color = "black"; document.getElementById("p1colorDiv").style.textShadow = "none";
        } else { document.getElementById("p1colorDiv").style.color = "white"; };
        setStorageItem("p1colorSet", document.getElementById("p" + player + "colorDiv").value);
    } else {
        playerx = player;
        pColormsg = document.getElementById("p" + player + "colorDiv").value;
        bc.postMessage({ player: playerx, color: pColormsg });
        var selectedColor = document.getElementById("p" + player + "colorDiv").value;
        document.getElementById("p2colorDiv").style.background = `${selectedColor}`;
        document.getElementById("p2Name").style.background = `linear-gradient(to left, ${selectedColor}, white)`;

        if (cvalue == "white" || cvalue == "") {
            document.getElementById("p2colorDiv").style.color = "black"; document.getElementById("p2colorDiv").style.textShadow = "none";
        } else { document.getElementById("p2colorDiv").style.color = "white"; };
        setStorageItem("p2colorSet", document.getElementById("p" + player + "colorDiv").value);
    }
}

function setPlayerDetailSectionVisibility(player, visible) {
    const label = document.getElementById("player" + player + "DetailLabel");
    const details = document.getElementById("player" + player + "Details");
    const action = visible ? "remove" : "add";
    if (label) {
        label.classList[action]("noShow");
    }
    if (details) {
        details.classList[action]("noShow");
    }
}

function playerSetting(player) {
    var usePlayerSetting = document.getElementById("usePlayer" + player + "Setting");
    var isChecked = usePlayerSetting.checked;
    var storageValue = isChecked ? "yes" : "no";
    var usePlayer = isChecked ? "showPlayer" : "hidePlayer";

    setStorageItem("usePlayer" + player, storageValue);

    setPlayerDetailSectionVisibility(player, isChecked);

    // Check if both players are enabled
    const player1Enabled = getStorageItem("usePlayer1") === "yes";
    const player2Enabled = getStorageItem("usePlayer2") === "yes";
    const bothPlayersEnabled = player1Enabled && player2Enabled;
    const bothPlayersDisabled = !player1Enabled && !player2Enabled;
    const anyPlayerDisabled = !player1Enabled || !player2Enabled;

    // Handle score display checkbox
    const scoreDisplayCheckbox = document.getElementById("scoreDisplay");
    if (anyPlayerDisabled) {
        scoreDisplayCheckbox.disabled = true;
        scoreDisplayCheckbox.checked = false;
        setStorageItem("scoreDisplay", "no");
        resetBallSet()
    } else {
        scoreDisplayCheckbox.disabled = false;
    }

    // Handle clock, player toggle, and ball tracker checkboxes
    const clockCheckbox = document.getElementById("useClockSetting");
    const toggleCheckbox = document.getElementById("useToggleSetting");
    const ballTrackerCheckbox = document.getElementById("ballTrackerCheckbox");
    const ballSetCheckbox = document.getElementById("ballSetCheckbox");

    if (anyPlayerDisabled) {
        // Disable and uncheck the checkboxes
        clockCheckbox.disabled = true;
        clockCheckbox.checked = false;
        setStorageItem("useClock", "no");

        toggleCheckbox.disabled = true;
        toggleCheckbox.checked = false;
        setStorageItem("usePlayerToggle", "no");

        ballTrackerCheckbox.disabled = true;
        ballTrackerCheckbox.checked = false;
        setStorageItem("enableBallTracker", "no");
        setStorageItem("enableBallDisplay", "no");
        const ballDisplayCheckbox = document.getElementById("ballDisplayCheckbox");
        if (ballDisplayCheckbox) {
            ballDisplayCheckbox.checked = false;
            ballDisplayCheckbox.disabled = true;
        }

        if (ballSetCheckbox) {
            ballSetCheckbox.disabled = true;
            ballSetCheckbox.checked = false;
        }
        document.getElementById("ballSet").classList.add("noShow");
        setStorageItem("useBallSet", "no");

        document.getElementById("ballSelection").disabled = true;

        resetBallSet()

        // Hide related elements
        document.getElementById("clockInfo").classList.add("noShow");
        document.getElementById("extensionControls").classList.add("noShow");
        document.getElementById("clockControlLabel").classList.add("noShow");
        document.getElementById("playerToggle").classList.add("noShow");
        document.getElementById("playerToggleLabel").classList.add("noShow");
        document.getElementById("playerTrackingBlock")?.classList.add("noShow");
        document.getElementById("ballTrackerDirectionDiv").classList.add("noShow");
        getBallTrackerPanel()?.classList.add("noShow");

        // Send messages to hide these features
        bc.postMessage({ clockDisplay: 'noClock' });
        bc.postMessage({ clockDisplay: 'hideActivePlayer' });
        bc.postMessage({ displayBallTracker: false });
    } else {
        // Enable the checkboxes
        clockCheckbox.disabled = false;
        toggleCheckbox.disabled = false;
        ballTrackerCheckbox.disabled = false;
        if (ballSetCheckbox) {
            ballSetCheckbox.disabled = false;
        }
        document.getElementById("ballSelection").disabled = false;
        syncBallDisplayControls();
        syncControlsTabLayout();
        syncBallSetControlsVisibility();
        syncActivePlayerRequiredForBallTracker();
    }

    // Show/hide  elements based on individual players being enabled
    document.getElementById("logoName").classList[player1Enabled ? "remove" : "add"]("noShow");
    document.getElementById("customLogo1").classList[player1Enabled ? "remove" : "add"]("noShow");
    document.getElementById("uploadCustomLogo").classList[player1Enabled ? "remove" : "add"]("noShow");
    document.getElementById("logoName2").classList[player2Enabled ? "remove" : "add"]("noShow");
    document.getElementById("customLogo2").classList[player2Enabled ? "remove" : "add"]("noShow");
    document.getElementById("uploadCustomLogo2").classList[player2Enabled ? "remove" : "add"]("noShow");

    // Hide shared elements when both players are disabled
    document.getElementById("raceInfo").classList[bothPlayersDisabled ? "add" : "remove"]("noShow");
    document.getElementById("raceInfoTxt").classList[bothPlayersDisabled ? "add" : "remove"]("noShow");

    // Hide Race info when any player is disabled
    document.getElementById("raceInfo").classList[anyPlayerDisabled ? "add" : "remove"]("noShow");
    document.getElementById("raceInfoTxt").classList[anyPlayerDisabled ? "add" : "remove"]("noShow");

    bc.postMessage({ playerDisplay: usePlayer, playerNumber: player });

    //Hide/Show based on both players enabled
    document.getElementById("swapBtn").classList[bothPlayersEnabled ? "remove" : "add"]("noShow");
    syncScoreDisplayDependentUI();
    // document.getElementById("ballTypeDiv").classList[bothPlayersEnabled ? "remove" : "add"]("noShow");
    // document.getElementById("ballSet").classList[bothPlayersEnabled ? "remove" : "add"]("noShow");

    if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
        window.streamSharing.sendUpdate();
    }
}

function scoreDisplaySetting() {
    const scoreDisplay = document.getElementById("scoreDisplay");
    if (!document.getElementById("scoreDisplay").checked) {
        setStorageItem("scoreDisplay", "no");
    } else if (document.getElementById("scoreDisplay").checked) {
        setStorageItem("scoreDisplay", "yes");
    }
    syncScoreDisplayDependentUI();

    if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
        window.streamSharing.sendUpdate();
    }
}

function clockSetting() {
    const clockDiv = document.getElementById("clockInfo");
    if (!document.getElementById("useClockSetting").checked) {
        setStorageItem("useClock", "no");
        bc.postMessage({ clockDisplay: 'noClock' });
        document.getElementById("clockInfo").classList.add("noShow");
        document.getElementById("extensionControls").classList.add("noShow");
        document.getElementById("clockControlLabel").classList.add("noShow");
    } else if (document.getElementById("useClockSetting").checked) {
        setStorageItem("useClock", "yes");
        bc.postMessage({ clockDisplay: 'useClock' });
        document.getElementById("clockInfo").classList.remove("noShow");
        document.getElementById("extensionControls").classList.remove("noShow");
        document.getElementById("clockControlLabel").classList.remove("noShow");
    }

    if (window.streamSharing && typeof window.streamSharing.sendUpdate === "function") {
        window.streamSharing.sendUpdate();
    }
}

function clockDisplay(opt3) {
    var optmsg = opt3;
    bc.postMessage({ clockDisplay: optmsg });
    if (opt3 == "show") {
        document.getElementById("shotClockShow").innerHTML = "Hide Clock";
        document.getElementById("shotClockShow").setAttribute("onclick", "clockDisplay('hide')");
        document.getElementById("shotClockShow").style.background = "green";
        document.getElementById("shotClockShow").style.color = "black";
    } else if (opt3 == "hide") {
        document.getElementById("shotClockShow").innerHTML = "Show Clock";
        document.getElementById("shotClockShow").setAttribute("onclick", "clockDisplay('show')");
        document.getElementById("shotClockShow").style.background = "none";
        document.getElementById("shotClockShow").style.color = "lightgrey";
    }
}

function resetCurrentGame(options) {
    const skipStatsAbandon = !!(options && options.skipStatsAbandon);
    const fromCloudAbandon = !!(options && options.fromCloudAbandon);

    console.log("Resetting current game");
    if (window.PlayerStats) {
        if (fromCloudAbandon) {
            // Cloud already deleted the open match — clear local session without another discard.
            window.PlayerStats.onClearGame({ skipCloudDiscard: true }).catch(function (err) {
                console.error("PlayerStats onClearGame error:", err);
            });
        } else if (!skipStatsAbandon) {
            window.PlayerStats.onClearGame().catch(function (err) {
                console.error("PlayerStats onClearGame error:", err);
            });
        }
    }
    document.getElementById("raceInfoTxt").value = "";
    document.getElementById("gameInfoTxt").value = "";
    document.getElementById("p1Name").value = "";
    document.getElementById("p2Name").value = "";
    document.getElementById("p1Name").removeAttribute("data-player-id");
    document.getElementById("p2Name").removeAttribute("data-player-id");
    setStorageItem("p1NameCtrlPanel", "");
    setStorageItem("p2NameCtrlPanel", "");
    setStorageItem("raceInfo", "");
    setStorageItem("gameInfo", "");
    performResetScores({ endMatch: false, fromCloudAbandon: fromCloudAbandon });
    clearAllScoringUndoHistory();
    postNames();
    pushScores();
    postInfo();
    selectControlPanelTab("GameInfo");
}

function clearGame() {
    const confirmed = confirm("Are you sure you wish to clear player, score, and event information?");
    if (!confirmed) {
        return;
    }
    resetCurrentGame();
}
window.resetCurrentGame = resetCurrentGame;

function showCloudAbandonModal(message) {
    const modal = document.getElementById("cloudAbandonModal");
    const msgEl = document.getElementById("cloudAbandonModalMessage");
    const text = message || "This match was killed from CueSport Scoreboard Cloud. The game has been cleared.";
    if (msgEl) {
        msgEl.textContent = text;
    }
    if (modal) {
        modal.style.display = "block";
        return;
    }
    try {
        window.alert(text);
    } catch (_) { /* ignore */ }
}

function closeCloudAbandonModal() {
    const modal = document.getElementById("cloudAbandonModal");
    if (modal) {
        modal.style.display = "none";
    }
}

function cloudAbandonModalBackdrop(event) {
    if (event && event.target && event.target.id === "cloudAbandonModal") {
        closeCloudAbandonModal();
    }
}

/** Cloud Kill: clear the board like Clear Game and notify the operator. */
function applyCloudMatchAbandon(options) {
    const opts = options || {};
    const candidates = [];
    [opts.matchId, opts.sessionId, opts.dockMatchId].forEach(function (v) {
        if (v != null && String(v)) candidates.push(String(v));
    });
    const active = (window.PlayerStats
        && typeof window.PlayerStats.getActivePendingMatch === "function")
        ? window.PlayerStats.getActivePendingMatch()
        : null;
    const activeId = active && active.id ? String(active.id) : "";
    // Don't clear if the dock already moved on to a different live match.
    if (candidates.length && activeId && candidates.indexOf(activeId) < 0) {
        console.warn("cloud abandon ignored: matchId mismatch", candidates, activeId);
        return false;
    }
    // No pending match (or id already cleared) — still clear the board; cloud already deleted the row.
    const message = opts.message
        || "This match was killed from CueSport Scoreboard Cloud. The game has been cleared.";
    showCloudAbandonModal(message);
    resetCurrentGame({ fromCloudAbandon: true });
    return true;
}
window.applyCloudMatchAbandon = applyCloudMatchAbandon;
window.closeCloudAbandonModal = closeCloudAbandonModal;
window.cloudAbandonModalBackdrop = cloudAbandonModalBackdrop;

function postNames() {
    p1namemsg = document.getElementById("p1Name").value.substring(0, 20);
    p2namemsg = document.getElementById("p2Name").value.substring(0, 20);
    bc.postMessage({ player: '1', name: p1namemsg });
    bc.postMessage({ player: '2', name: p2namemsg });
    var p1FirstName = document.getElementById("p1Name").value.split(" ")[0];
    var p2FirstName = document.getElementById("p2Name").value.split(" ")[0];
    if (!p1Name.value == "") { document.getElementById("p1extensionBtn").innerHTML = p1FirstName.substring(0, 9) + "'s Extension"; } else { document.getElementById("p1extensionBtn").innerHTML = "P1's Extension"; }
    if (!p2Name.value == "") { document.getElementById("p2extensionBtn").innerHTML = p2FirstName.substring(0, 9) + "'s Extension"; } else { document.getElementById("p2extensionBtn").innerHTML = "P2's Extension"; }
    updateScoreLabels();
    setStorageItem("p1NameCtrlPanel", p1Name.value);
    setStorageItem("p2NameCtrlPanel", p2Name.value);
    // Send update to stream sharing if enabled
    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }
    if (window.PlayerStats) {
        window.PlayerStats.onNamesUpdated().catch(function (err) {
            console.error('PlayerStats onNamesUpdated error:', err);
        });
    }
}

function getRaceOverlayText(raceValue) {
    // Show the stored race / Best Of value as entered — do not rewrite as "Best of N" on overlay.
    return (raceValue == null ? "" : String(raceValue)).trim();
}

let scoreFieldsHaveManualEntry = false;

function markScoreFieldsDirty() {
    scoreFieldsHaveManualEntry = true;
    updatePushScoresButtonVisibility();
}

function clearScoreFieldsDirty() {
    scoreFieldsHaveManualEntry = false;
    updatePushScoresButtonVisibility();
}

function updatePushScoresButtonVisibility() {
    const wrap = document.getElementById("pushScoresWrap");
    if (!wrap) {
        return;
    }
    wrap.classList.toggle("noShow", !scoreFieldsHaveManualEntry);
}

function initPushScoresFieldListeners() {
    ["p1Score", "p2Score", "p1Balls", "p2Balls"].forEach(function (id) {
        const el = document.getElementById(id);
        if (!el || el.dataset.pushListenBound === "1") {
            return;
        }
        el.dataset.pushListenBound = "1";
        el.addEventListener("input", markScoreFieldsDirty);
        el.addEventListener("change", markScoreFieldsDirty);
    });
    updatePushScoresButtonVisibility();
}

let didResumeRackBreakerAfterLoad = false;

function updateScoreControlAvailability() {
    if (!didResumeRackBreakerAfterLoad) {
        didResumeRackBreakerAfterLoad = true;
        resumeRackBreakerAfterPageLoad();
    }
    const raceTarget = getRaceTarget();
    const p1Input = document.getElementById("p1Score");
    const p2Input = document.getElementById("p2Score");
    const p1Value = p1Input ? parseInt(p1Input.value, 10) || 0 : 0;
    const p2Value = p2Input ? parseInt(p2Input.value, 10) || 0 : 0;
    const winnerExists = raceTarget !== null && (p1Value >= raceTarget || p2Value >= raceTarget);
    const winnerIsP1 = winnerExists && raceTarget !== null && p1Value >= raceTarget && p1Value >= p2Value;
    const winnerIsP2 = winnerExists && raceTarget !== null && p2Value >= raceTarget && p2Value >= p1Value;

    const controls = [
        document.getElementById("sendP1Score"),
        document.getElementById("sendP1ScoreSub"),
        document.getElementById("sendP2Score"),
        document.getElementById("sendP2ScoreSub")
    ];

    controls.forEach(control => {
        if (control) {
            control.disabled = winnerExists;
            control.classList.toggle('disabled', winnerExists);
        }
    });

    [p1Input, p2Input].forEach(input => {
        if (input) {
            input.readOnly = winnerExists;
            input.classList.toggle('read-only', winnerExists);
        }
    });

    const winnerDecrementButton = winnerIsP1 ? document.getElementById("sendP1ScoreSub") : winnerIsP2 ? document.getElementById("sendP2ScoreSub") : null;
    const winnerInput = winnerIsP1 ? p1Input : winnerIsP2 ? p2Input : null;

    if (winnerExists && winnerDecrementButton && winnerInput) {
        winnerDecrementButton.disabled = false;
        winnerDecrementButton.classList.remove('disabled');
        winnerInput.readOnly = false;
        winnerInput.classList.remove('read-only');
    }

    const resetBtn = document.getElementById("resetScores");
    if (resetBtn) {
        updateResetScoreButton();
    }
    updateCallGameButton();
    updateBallTrackerLockState();
    syncRackBreakerPickerVisibility();
}

function postInfo() {
    if (raceInfoTxt.value == " ") {
        raceInfoTxt.value = null;
    }
    if (gameInfoTxt.value == " ") {
        gameInfoTxt.value = null;
    }
    racemsg = document.getElementById("raceInfoTxt").value;
    gamemsg = document.getElementById("gameInfoTxt").value;
    bc.postMessage({ race: getRaceOverlayText(racemsg) });
    bc.postMessage({ game: gamemsg });
    setStorageItem("raceInfo", raceInfoTxt.value);
    setStorageItem("gameInfo", gameInfoTxt.value);
    if (window.PlayerStats && typeof window.PlayerStats.syncActiveMatchGameInfoFromUI === "function") {
        window.PlayerStats.syncActiveMatchGameInfoFromUI();
    }
    // Send update to stream sharing if enabled
    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }
    updateScoreControlAvailability();
}

function postSources() {
    // Check if WebSocket is connected
    const isConnected = getStorageItem('isConnected') === 'true';
    if (!isConnected) {
        alert('A WebSocket connection is required for replay functionality. Please connect to OBS WebSocket first.');
        return;
    }
    
    const videoSourceEl = document.getElementById('replayVideoSourceName');
    const indicatorSourceEl = document.getElementById('replayIndicatorSourceName');

    // Clean up empty strings
    if (videoSourceEl && videoSourceEl.value.trim() === "") {
        videoSourceEl.value = "";
    }
    if (indicatorSourceEl && indicatorSourceEl.value.trim() === "") {
        indicatorSourceEl.value = "";
    }

    if (videoSourceEl) {
        setStorageItem("replayVideoSourceName", videoSourceEl.value);
    }
    if (indicatorSourceEl) {
        setStorageItem("replayIndicatorSourceName", indicatorSourceEl.value);
    }

    // Update visibility after saving
    updateReplayControlsVisibility();

    console.log('Replay source settings saved:', {
        videoSource: videoSourceEl ? videoSourceEl.value : '',
        indicatorSource: indicatorSourceEl ? indicatorSourceEl.value : ''
    });
}

function loadReplaySources() {
    const videoSource = getStorageItem("replayVideoSourceName") || "";
    const indicatorSource = getStorageItem("replayIndicatorSourceName") || "";

    const videoSourceInput = document.getElementById('replayVideoSourceName');
    const indicatorInput = document.getElementById('replayIndicatorSourceName');

    if (videoSourceInput) {
        videoSourceInput.value = videoSource;
    }
    if (indicatorInput) {
        indicatorInput.value = indicatorSource;
    }
}

function getReplaySettings() {
    return {
        videoSource: getStorageItem("replayVideoSourceName") || "",
        indicatorSource: getStorageItem("replayIndicatorSourceName") || ""
    };
}

function pushScores() {
    const p1Input = document.getElementById("p1Score");
    const p2Input = document.getElementById("p2Score");
    let enteredP1 = p1Input ? parseInt(p1Input.value, 10) || 0 : 0;
    let enteredP2 = p2Input ? parseInt(p2Input.value, 10) || 0 : 0;
    const raceTarget = getRaceTarget();

    if (raceTarget !== null) {
        enteredP1 = Math.min(Math.max(enteredP1, 0), raceTarget);
        enteredP2 = Math.min(Math.max(enteredP2, 0), raceTarget);

        if (enteredP1 >= raceTarget) {
            enteredP2 = Math.min(enteredP2, raceTarget);
        }

        if (enteredP2 >= raceTarget) {
            enteredP1 = Math.min(enteredP1, raceTarget);
        }
    }

    enteredP1 = Math.min(Math.max(enteredP1, 0), 999);
    enteredP2 = Math.min(Math.max(enteredP2, 0), 999);

    if (p1Input) {
        p1Input.value = enteredP1;
    }
    if (p2Input) {
        p2Input.value = enteredP2;
    }

    bc.postMessage({ player: '1', score: enteredP1 });
    bc.postMessage({ player: '2', score: enteredP2 });

    p1ScoreValue = enteredP1;
    p2ScoreValue = enteredP2;

    setStorageItem("p1ScoreCtrlPanel", p1ScoreValue);
    setStorageItem("p1Score", p1ScoreValue);
    setStorageItem("p2ScoreCtrlPanel", p2ScoreValue);
    setStorageItem("p2Score", p2ScoreValue);

    if (isDualScoreMode()) {
        const p1BallsInput = document.getElementById("p1Balls");
        const p2BallsInput = document.getElementById("p2Balls");
        let enteredP1Balls = p1BallsInput ? parseInt(p1BallsInput.value, 10) || 0 : 0;
        let enteredP2Balls = p2BallsInput ? parseInt(p2BallsInput.value, 10) || 0 : 0;
        enteredP1Balls = Math.min(Math.max(enteredP1Balls, -999), 999);
        enteredP2Balls = Math.min(Math.max(enteredP2Balls, -999), 999);

        if (p1BallsInput) {
            p1BallsInput.value = enteredP1Balls;
        }
        if (p2BallsInput) {
            p2BallsInput.value = enteredP2Balls;
        }

        bc.postMessage({ player: '1', balls: enteredP1Balls });
        bc.postMessage({ player: '2', balls: enteredP2Balls });
        setStorageItem("p1BallsCtrlPanel", enteredP1Balls);
        setStorageItem("p1Balls", enteredP1Balls);
        setStorageItem("p2BallsCtrlPanel", enteredP2Balls);
        setStorageItem("p2Balls", enteredP2Balls);
    }

    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }
    if (!isSnookerBallMode()) {
        resetBallTracker();
        resetBallSet();
    }
    updateScoreControlAvailability();
    if (isSnooker()) {
        refreshSnookerOverlayStats();
    }
    clearScoreFieldsDirty();
}

function postBalls(opt1, player) {
    if (isGameScoringLocked()) {
        return Promise.resolve();
    }
    let p1BallsValue = parseInt(getStorageItem("p1BallsCtrlPanel"), 10) || 0;
    let p2BallsValue = parseInt(getStorageItem("p2BallsCtrlPanel"), 10) || 0;
    let ballsChanged = false;
    let hadRecordedBallToUndo = false;

    if (player == "1") {
        if (opt1 == "add") {
            if (p1BallsValue < 999) {
                p1BallsValue = p1BallsValue + 1;
                ballsChanged = true;
            }
        } else if (p1BallsValue > -999) {
            hadRecordedBallToUndo = p1BallsValue > 0;
            p1BallsValue = p1BallsValue - 1;
            ballsChanged = true;
        }
        bc.postMessage({ player: player, balls: p1BallsValue });
        setStorageItem("p1BallsCtrlPanel", p1BallsValue);
        setStorageItem("p1Balls", p1BallsValue);
        document.getElementById("p1Balls").value = p1BallsValue;
        stopClock();
        resetExt('p1', 'noflash');
        resetExt('p2', 'noflash');
    } else if (player == "2") {
        if (opt1 == "add") {
            if (p2BallsValue < 999) {
                p2BallsValue = p2BallsValue + 1;
                ballsChanged = true;
            }
        } else if (p2BallsValue > -999) {
            hadRecordedBallToUndo = p2BallsValue > 0;
            p2BallsValue = p2BallsValue - 1;
            ballsChanged = true;
        }
        bc.postMessage({ player: player, balls: p2BallsValue });
        setStorageItem("p2BallsCtrlPanel", p2BallsValue);
        setStorageItem("p2Balls", p2BallsValue);
        document.getElementById("p2Balls").value = p2BallsValue;
        stopClock();
        resetExt('p1', 'noflash');
        resetExt('p2', 'noflash');
    }

    if (window.streamSharing) {
        window.streamSharing.sendUpdate();
    }

    let statsPromise = Promise.resolve();
    if (window.PlayerStats && ballsChanged && !isSnooker()) {
        if (opt1 === 'add') {
            statsPromise = window.PlayerStats.recordBallWin(player).catch(function (err) {
                console.error('PlayerStats recordBallWin error:', err);
            });
        } else if (hadRecordedBallToUndo) {
            statsPromise = window.PlayerStats.undoLastBall(player).catch(function (err) {
                console.error('PlayerStats undoLastBall error:', err);
            });
        }
    }

    if (ballsChanged && opt1 === 'add') {
        statsPromise = statsPromise.then(function () {
            return maybeAwardPocketRack(player);
        });
    }

    if (ballsChanged && isSnooker()) {
        refreshSnookerOverlayStats();
    }
    if (ballsChanged) {
        clearScoreFieldsDirty();
    }
    return statsPromise;
}

function resetPlayerBalls(player) {
    if (!isDualScoreMode()) {
        return;
    }
    const ballsInput = document.getElementById("p" + player + "Balls");
    if (ballsInput) {
        ballsInput.value = "0";
    }
    setStorageItem("p" + player + "BallsCtrlPanel", 0);
    setStorageItem("p" + player + "Balls", 0);
    bc.postMessage({ player: player, balls: 0 });
}

function resetBothPlayersBalls() {
    resetPlayerBalls('1');
    resetPlayerBalls('2');
    // Straight Pool keeps per-ball owners across primary score changes for unclick undo.
    if (!isStraightPool()) {
        clearPocketBallOwners();
    }
}

function postScore(opt1, player, options) {
    // Parse stored scores as integers
    let p1ScoreValue = parseInt(getStorageItem("p1ScoreCtrlPanel")) || 0;
    let p2ScoreValue = parseInt(getStorageItem("p2ScoreCtrlPanel")) || 0;
    const raceTarget = getRaceTarget();
    const raceLocked = window.ScoreboardHelpers && typeof window.ScoreboardHelpers.isRaceLocked === 'function'
        ? window.ScoreboardHelpers.isRaceLocked(p1ScoreValue, p2ScoreValue, raceTarget)
        : (raceTarget !== null && (p1ScoreValue >= raceTarget || p2ScoreValue >= raceTarget));
    const winnerSlot = window.ScoreboardHelpers && typeof window.ScoreboardHelpers.winnerSlotFromScores === 'function'
        ? window.ScoreboardHelpers.winnerSlotFromScores({ p1: p1ScoreValue, p2: p2ScoreValue }, raceTarget)
        : (raceLocked
            ? (p1ScoreValue >= raceTarget && p1ScoreValue >= p2ScoreValue
                ? '1'
                : (p2ScoreValue >= raceTarget && p2ScoreValue >= p1ScoreValue ? '2' : null))
            : null);
    const isWinner = (player === '1' || player === '2') && winnerSlot === player;
    let scoreChanged = false;
    let snookerFrameSnapshot = null;
    const skipTrackerReset = !!(options && options.skipTrackerReset) || isStraightPool();
    const rackRunClass = options && options.rackRunClass ? options.rackRunClass : null;

    if (raceLocked && !isWinner) {
        updateScoreControlAvailability();
        return Promise.resolve();
    }
    if (raceLocked && opt1 === "add") {
        updateScoreControlAvailability();
        return Promise.resolve();
    }

    // Capture in-frame points/breaks before they are cleared on frame award
    if (opt1 === "add" && isSnooker()) {
        snookerFrameSnapshot = getSnookerFrameBreakSnapshot();
        snookerFrameSnapshot.winnerSlot = player;
    }

    if (player !== "1" && player !== "2") {
        return Promise.resolve();
    }

    let scoreValue = player === "1" ? p1ScoreValue : p2ScoreValue;
    if (opt1 === "add") {
        if (raceTarget !== null && scoreValue + 1 > raceTarget) {
            scoreValue = raceTarget;
            document.getElementById("p" + player + "Score").value = scoreValue;
            updateScoreControlAvailability();
            return Promise.resolve();
        }

        if (scoreValue < 999) {
            scoreValue = scoreValue + 1;
            bc.postMessage({ player: player, score: scoreValue });
            setStorageItem("p" + player + "ScoreCtrlPanel", scoreValue);
            setStorageItem("p" + player + "Score", scoreValue);
            stopClock();
            document.getElementById("p" + player + "Score").value = scoreValue;
            resetExt('p1', 'noflash');
            resetExt('p2', 'noflash');
            resetBothPlayersBalls();
            scoreChanged = true;
        }
    } else if (scoreValue > -999) {
        scoreValue = scoreValue - 1;
        bc.postMessage({ player: player, score: scoreValue });
        setStorageItem("p" + player + "ScoreCtrlPanel", scoreValue);
        setStorageItem("p" + player + "Score", scoreValue);
        document.getElementById("p" + player + "Score").value = scoreValue;
        scoreChanged = true;
    }

    // Send update to stream sharing if enabled
    // Tracker rack wins/losses publish after breaker reset — avoid a mid-update snapshot.
    if (window.streamSharing && !skipTrackerReset) {
        window.streamSharing.sendUpdate();
    }
    if (opt1 === "add" && isSnooker()) {
        // Frame awarded — start a fresh points/sequence state for the next frame
        resetSnookerSequenceState();
        cancelSnookerFoul();
        commitScoringHistoryForBreakerPrompt();
        maybeShowRackBreakerPickerAfterRackChange();
    } else if (!isSnooker() && !skipTrackerReset) {
        // Straight Pool and tracker rack-win keep/partially keep tracker state.
        resetBallTracker();
        resetBallSet();
        if (opt1 === "add" && scoreChanged) {
            commitScoringHistoryForBreakerPrompt();
        }
    }
    updateScoreControlAvailability();

    // Pin last-winner before async stats write so Cloud state / underline match immediately.
    if (scoreChanged && opt1 === 'add') {
        if (typeof window.noteLastRackWinnerSlot === 'function') {
            window.noteLastRackWinnerSlot(player);
        } else if (window.PlayerStats && typeof window.PlayerStats.noteLastRackWinnerSlot === 'function') {
            window.PlayerStats.noteLastRackWinnerSlot(player);
        }
        refreshLastRackWinnerUi();
    }

    let statsPromise = Promise.resolve();
    if (window.PlayerStats && scoreChanged) {
        if (opt1 === 'add') {
            if (isSnooker() && snookerFrameSnapshot && typeof window.PlayerStats.recordSnookerFrame === "function") {
                statsPromise = window.PlayerStats.recordSnookerFrame(snookerFrameSnapshot).then(function () {
                    updateCallGameButton();
                    refreshLastRackWinnerUi();
                    if (typeof publishCloudStateAfterTrackerChange === 'function') {
                        publishCloudStateAfterTrackerChange();
                    }
                }).catch(function (err) {
                    console.error('PlayerStats recordSnookerFrame error:', err);
                });
            } else {
                statsPromise = window.PlayerStats.recordRackWin(player, rackRunClass ? { rackRunClass: rackRunClass } : undefined).then(function () {
                    return window.PlayerStats.checkMatchCompletion();
                }).then(function () {
                    updateCallGameButton();
                    updateScoreControlAvailability();
                    // Always refresh last-winner underline after async write (incl. skipTrackerReset).
                    refreshLastRackWinnerUi();
                    if (typeof publishCloudStateAfterTrackerChange === 'function') {
                        publishCloudStateAfterTrackerChange();
                    }
                    // Tracker rack win/loss already prompted for the next breaker; skipping
                    // avoids re-prompting after a rack that was already committed.
                    if (!skipTrackerReset) {
                        maybeShowRackBreakerPickerAfterRackChange();
                    }
                }).catch(function (err) {
                    console.error('PlayerStats recordRackWin error:', err);
                });
            }
        } else {
            statsPromise = window.PlayerStats.undoLastRack(player).then(function () {
                updateCallGameButton();
                updateScoreControlAvailability();
                refreshLastRackWinnerUi();
                if (typeof publishCloudStateAfterTrackerChange === 'function') {
                    publishCloudStateAfterTrackerChange();
                }
                if (!skipTrackerReset) {
                    maybeShowRackBreakerPickerAfterRackChange();
                }
            }).catch(function (err) {
                console.error('PlayerStats undoLastRack error:', err);
            });
        }
    }
    if (scoreChanged) {
        clearScoreFieldsDirty();
    }
    return statsPromise;
}

function shotClock(timex) {
    // Stop any existing timer
    stopClock();

    // Explicitly set tev based on the new timer
    tev = timex === 30000 ? 30 : 60;  // Set initial time explicitly
    console.log("Starting new timer with:", tev, "seconds");

    timerIsRunning = true;
    var stime = timex;
    bc.postMessage({ time: stime });

    // Store which button was clicked
    const buttonId = timex === 30000 ? 'shotClock30' : 'shotClock60';
    const button = document.getElementById(buttonId);
    const clockDisplay = document.getElementById("clockLocalDisplay");

    // Reset both buttons first
    document.getElementById("shotClock30").style.border = "2px solid black";
    document.getElementById("shotClock60").style.border = "2px solid black";
    document.getElementById("shotClock30").classList.remove("clkd");
    document.getElementById("shotClock60").classList.remove("clkd");

    // Then style only the clicked button
    if (timex == 30000) {
        document.getElementById("shotClock30").style.border = "2px solid black";
        document.getElementById("shotClock30").classList.add("clkd");
    } else {
        document.getElementById("shotClock60").style.border = "2px solid black";
        document.getElementById("shotClock60").classList.add("clkd");
    }

    // Disable both buttons while timer is running
    document.getElementById("shotClock30").setAttribute("onclick", "");
    document.getElementById("shotClock60").setAttribute("onclick", "");

    document.getElementById("stopClockDiv").classList.replace("obs28", "blue28");
    document.getElementById("stopClockDiv").classList.remove("hover");

    // Position clockLocalDisplay over the button that was clicked
    const buttonRect = button.getBoundingClientRect();
    clockDisplay.style.position = 'fixed';
    clockDisplay.style.left = buttonRect.left + 'px';
    clockDisplay.style.top = buttonRect.top + 'px';
    clockDisplay.style.width = '100px';
    clockDisplay.style.height = '24px';
    clockDisplay.style.display = 'flex';
    clockDisplay.style.justifyContent = 'center';
    clockDisplay.style.alignItems = 'center';
    clockDisplay.style.zIndex = '1';
}

function stopClock() {
    console.log("Stopping clock - Current tev:", tev); // Log before clearing

    // Reset ALL timer-related variables
    timerIsRunning = false;
    tev = null;  // Reset the time event variable
    countDownTime = null;  // Reset countdown time
    shotClockxr = null;  // Reset interval timer

    bc.postMessage({ clockDisplay: 'stopClock' });

    document.getElementById("shotClock30").style.border = "2px solid black";
    document.getElementById("shotClock60").style.border = "2px solid black";
    document.getElementById("shotClock30").setAttribute("onclick", "shotClock(30000)");
    document.getElementById("shotClock60").setAttribute("onclick", "shotClock(60000)");
    document.getElementById("clockLocalDisplay").style.display = 'none';
    clockDisplay("hide");
    if (getStorageItem("obsTheme") == "light") {
        document.getElementById("shotClock30").classList.remove("clkd");
        document.getElementById("shotClock60").classList.remove("clkd");
    } else {
        document.getElementById("shotClock30").classList.remove("clkd");
        document.getElementById("shotClock60").classList.remove("clkd");
    }
    document.getElementById("stopClockDiv").classList.replace("blue28", "obs28");
    document.getElementById("stopClockDiv").classList.add("hover");
}

function resetExtensions() {
    if (confirm("Click OK to confirm extension reset")) {
        resetExt('p1', 'noflash');
        resetExt('p2', 'noflash');
    } else { }
}

function add30(player) {
    var playermsgx = player;
    bc.postMessage({ clockDisplay: playermsgx + 'extension' });
    document.getElementById(player + "extensionBtn").setAttribute("onclick", "resetExt('" + player + "')");
    document.getElementById(player + "extensionBtn").classList.add("clkd");
    document.getElementById(player + "extensionBtn").style.background = "red";
    document.getElementById(player + "extensionBtn").style.color = "black";

    var playerName = document.getElementById(player + "Name").value.split(" ")[0] || player.toUpperCase();
    document.getElementById(player + "extensionBtn").innerHTML = "Reset " + playerName.substring(0, 9) + "'s Ext";

    setStorageItem(player + "Extension", "enabled");

    clockDisplay("hide");
}

function resetExt(player, flash) {
    var playermsgx = player;
    bc.postMessage({ clockDisplay: playermsgx + 'ExtReset' });

    document.getElementById(player + "extensionBtn").setAttribute("onclick", "add30('" + player + "')");
    document.getElementById(player + "extensionBtn").style.border = "2px solid black";
    document.getElementById(player + "extensionBtn").classList.remove("clkd");
    document.getElementById(player + "extensionBtn").style.background = "green";

    var playerName = document.getElementById(player + "Name").value.split(" ")[0] || player.toUpperCase();
    document.getElementById(player + "extensionBtn").innerHTML = playerName.substring(0, 9) + "'s Extension";

    // if (flash != "noflash") {
    // 	document.getElementById(player + "extensionBtn").style.border = "2px solid blue";
    // }

    setStorageItem(player + "Extension", "disabled");

}

function customLogoSetting() {
    const checkbox = document.getElementById("customLogo1");
    const isImageLoaded = getStorageItem("customLogo1") !== null;

    // Initially disable the checkbox if no image is loaded
    checkbox.disabled = !isImageLoaded;

    if (!checkbox.checked) {
        bc.postMessage({ clockDisplay: 'hidecustomLogo' });
        setStorageItem("useCustomLogo", "no");
    } else {
        bc.postMessage({ clockDisplay: 'showcustomLogo' });
        setStorageItem("useCustomLogo", "yes");
    }

    // Add event listener for checkbox toggle
    checkbox.addEventListener('change', function () {
        // Disable the checkbox immediately
        checkbox.disabled = true;

        // Handle the checkbox state
        if (checkbox.checked) {
            bc.postMessage({ clockDisplay: 'showcustomLogo' });
            setStorageItem("useCustomLogo", "yes");
        } else {
            bc.postMessage({ clockDisplay: 'hidecustomLogo' });
            setStorageItem("useCustomLogo", "no");
        }

        // Re-enable after timeout
        setTimeout(() => {
            checkbox.disabled = false; // Re-enable after timeout
        }, 1100); // 1100 ms delay
    });
}

function customLogoSetting2() {
    const checkbox = document.getElementById("customLogo2");
    const isImageLoaded = getStorageItem("customLogo2") !== null;

    // Initially disable the checkbox if no image is loaded
    checkbox.disabled = !isImageLoaded;

    if (!checkbox.checked) {
        bc.postMessage({ clockDisplay: 'hidecustomLogo2' });
        setStorageItem("useCustomLogo2", "no");
    } else {
        bc.postMessage({ clockDisplay: 'showcustomLogo2' });
        setStorageItem("useCustomLogo2", "yes");
    }

    // Add event listener for checkbox toggle
    checkbox.addEventListener('change', function () {
        // Disable the checkbox immediately
        checkbox.disabled = true;

        // Handle the checkbox state
        if (checkbox.checked) {
            bc.postMessage({ clockDisplay: 'showcustomLogo2' });
            setStorageItem("useCustomLogo2", "yes");
        } else {
            bc.postMessage({ clockDisplay: 'hidecustomLogo2' });
            setStorageItem("useCustomLogo2", "no");
        }

        // Re-enable after timeout
        setTimeout(() => {
            checkbox.disabled = false; // Re-enable after timeout
        }, 1100); // 1100 ms delay
    });
}

function togglePlayer(isChecked, options) {
    const skipUndo = !!(options && options.skipUndo) || !!window.__snookerFoulApplying || !!window.__foulApplying;
    const force = !!(options && options.force);
    const activePlayer = isChecked;
    const playerSlot = isChecked ? "1" : "2";
    const prevSlot = getActivePlayerSlot();

    // Re-activating the current player is a no-op (except forced breaker picks).
    if (!force && prevSlot === playerSlot) {
        return;
    }

    // Capture undo before mutating active player / visit / break state.
    // Snooker uses the same typed playerSwitch entry as other game types.
    let playerSwitchBefore = null;
    if (!skipUndo && prevSlot !== playerSlot) {
        if (isSnookerBallMode() || (isRackBreakerPromptEnabled() && getRackBreakerSlot())) {
            playerSwitchBefore = {
                activePlayer: prevSlot,
                rackOpponentVisited: getStorageItem("rackOpponentVisited") || "no",
                rackIncomingLostTurn: getStorageItem("rackIncomingLostTurn") || "no"
            };
            if (isSnookerBallMode()) {
                playerSwitchBefore.snookerCurrentBreak = getSnookerCurrentBreak();
                playerSwitchBefore.snookerBreakBalls = Object.assign({}, getSnookerBreakBallCounts());
                playerSwitchBefore.snookerPhase = getSnookerPhase();
                playerSwitchBefore.snookerAfterFreeball = getSnookerAfterFreeball();
                playerSwitchBefore.snookerFoulAwaitingPlayerChange = getSnookerFoulAwaitingPlayerChange();
                playerSwitchBefore.snookerFreeBallOffered = isSnookerFreeBallOffered();
            }
        }
    }

    noteRackVisitTransition(prevSlot, playerSlot);
    const player = isChecked ? 1 : 2; // Determine active player based on checkbox state
    const useToggleCheckbox = document.getElementById("useToggleSetting");
    if (useToggleCheckbox.checked) {
        const breakerSlot = getRackBreakerSlot() || "";
        const bothPlayers = getStorageItem("usePlayer1") === "yes" && getStorageItem("usePlayer2") === "yes";
        if (bothPlayers && isRackBreakerPromptEnabled() && !breakerSlot) {
            bc.postMessage({ clockDisplay: "hideActivePlayer", rackBreakerSlot: "" });
        } else {
            bc.postMessage({ clockDisplay: "toggleActivePlayer", player: activePlayer, rackBreakerSlot: breakerSlot });
        }
    } else {
        console.log(`Not changing visual active player indicator UI, due to useToggleSetting being disabled`);
    }
    setStorageItem("activePlayer", playerSlot);
    setStorageItem("toggleState", activePlayer);
    console.log(`Player ${player} is active`); // Log the active player
    syncPlayerSlotPickerUI();
    if (isSnookerBallMode()) {
        // Visit ended — keep frame high breaks, reds-potted count, and undo history.
        const foulAwaiting = getSnookerFoulAwaitingPlayerChange();
        endSnookerBreak();
        resetSnookerSequenceState({
            keepReds: true,
            keepBreaks: true,
            keepFrameHighs: true,
            keepUndoStack: true
        });
        // Free Ball is only offered to the incoming player after a foul + player change.
        // Not when Black is the only object ball left (cannot nominate another ball).
        if (foulAwaiting) {
            setSnookerFreeBallOffered(!isOnlySnookerBlackRemaining());
            updateSnookerBallAvailability();
        }
        updateScoringUndoButton();
    }
    // Manual Active Player change is undoable without reversing pots/points.
    // Fouls already commit their own snapshot and call togglePlayer with skipUndo.
    if (playerSwitchBefore) {
        pushScoringUndo({ type: "playerSwitch", before: playerSwitchBefore });
    }
    updateRackFoulDisplay();
    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === "function") {
        window.cloudRelay.pushDockStateSoon(0);
    }
}

function obsThemeChange() {
    const modernTheme = document.getElementById("cloudModernTheme");
    if (modernTheme) modernTheme.disabled = true;
    if (document.getElementById("obsTheme").value == "28") {
        setStorageItem("obsTheme", "28");
        document.getElementById("obsTheme").value = "28";
        document.getElementsByTagName("body")[0].style.background = "#2b2e38";
        document.styleSheets[0].disabled = false;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;

    }
    if (document.getElementById("obsTheme").value == "27") {
        setStorageItem("obsTheme", "27");
        document.getElementById("obsTheme").value = "27";
        document.getElementsByTagName("body")[0].style.background = "#1f1e1f";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = false;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (document.getElementById("obsTheme").value == "acri") {
        setStorageItem("obsTheme", "acri");
        document.getElementById("obsTheme").value = "acri";
        document.getElementsByTagName("body")[0].style.background = "#181819";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = false;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (document.getElementById("obsTheme").value == "grey") {
        setStorageItem("obsTheme", "grey");
        document.getElementById("obsTheme").value = "grey";
        document.getElementsByTagName("body")[0].style.background = "#2f2f2f";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = false;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (document.getElementById("obsTheme").value == "light") {
        setStorageItem("obsTheme", "light");
        document.getElementById("obsTheme").value = "light";
        document.getElementsByTagName("body")[0].style.background = "#e5e5e5";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = false;
        document.styleSheets[5].disabled = true;
    }
    if (document.getElementById("obsTheme").value == "rachni") {
        setStorageItem("obsTheme", "rachni");
        document.getElementById("obsTheme").value = "rachni";
        document.getElementsByTagName("body")[0].style.background = "#232629";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = false;
    }
    if (document.getElementById("obsTheme").value == "modern") {
        setStorageItem("obsTheme", "modern");
        document.getElementById("obsTheme").value = "modern";
        document.getElementsByTagName("body")[0].style.background = "";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
        if (modernTheme) modernTheme.disabled = false;
    }
}

function startThemeCheck() {
    if (getStorageItem("obsTheme") == null) { setStorageItem("obsTheme", "modern"); document.getElementById("obsTheme").value = "modern"; };
    const modernTheme = document.getElementById("cloudModernTheme");
    if (modernTheme) modernTheme.disabled = true;
    if (getStorageItem("obsTheme") == "28") {
        document.getElementById("obsTheme").value = "28";
        document.getElementsByTagName("body")[0].style.background = "#2b2e38";
        document.styleSheets[0].disabled = false;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (getStorageItem("obsTheme") == "27") {
        document.getElementById("obsTheme").value = "27";
        document.getElementsByTagName("body")[0].style.background = "#1f1e1f";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = false;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (getStorageItem("obsTheme") == "acri") {
        document.getElementById("obsTheme").value = "acri";
        document.getElementsByTagName("body")[0].style.background = "#181819";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = false;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (getStorageItem("obsTheme") == "grey") {
        document.getElementById("obsTheme").value = "grey";
        document.getElementsByTagName("body")[0].style.background = "#2f2f2f";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = false;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
    }
    if (getStorageItem("obsTheme") == "light") {
        document.getElementById("obsTheme").value = "light";
        document.getElementsByTagName("body")[0].style.background = "#e5e5e5";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = false;
        document.styleSheets[5].disabled = true;
    }
    if (getStorageItem("obsTheme") == "rachni") {
        document.getElementById("obsTheme").value = "rachni";
        document.getElementsByTagName("body")[0].style.background = "#232629";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = false;
    }
    if (getStorageItem("obsTheme") == "modern") {
        document.getElementById("obsTheme").value = "modern";
        document.getElementsByTagName("body")[0].style.background = "";
        document.styleSheets[0].disabled = true;
        document.styleSheets[1].disabled = true;
        document.styleSheets[2].disabled = true;
        document.styleSheets[3].disabled = true;
        document.styleSheets[4].disabled = true;
        document.styleSheets[5].disabled = true;
        if (modernTheme) modernTheme.disabled = false;
    }
}

function cLogoNameChange() {
    cLogoName = prompt("Rename \'Player 1 Logo\' checkbox label (13 character maximum)");
    if (cLogoName != null && cLogoName != "") {
        setStorageItem("clogoNameStored", cLogoName.substring(0, 13));
        document.getElementById("logoName").innerHTML = cLogoName.substring(0, 13);
    }
}

function cLogoNameChange2() {
    cLogoName2 = prompt("Rename \'Player 2 Logo\' checkbox label (13 character maximum)");
    if (cLogoName2 != null && cLogoName2 != "") {
        setStorageItem("clogoName2Stored", cLogoName2.substring(0, 13));
        document.getElementById("logoName2").innerHTML = cLogoName2.substring(0, 13);
    }
}

let pendingResetAction = null; // 'reset' | 'endMatch' | 'callGame'

function openResetScoresModal(action) {
    pendingResetAction = action;
    const modal = document.getElementById("resetScoresModal");
    const title = document.getElementById("resetScoresModalTitle");
    const message = document.getElementById("resetScoresModalMessage");
    const confirmBtn = document.getElementById("resetScoresModalConfirm");

    const resetLabel = getResetScoreActionLabel();
    const copy = {
        reset: {
            title: resetLabel,
            message: "Restart this match and clear all scores? This cannot be undone from here.",
            confirm: resetLabel,
            fallback: "Click OK to confirm restart match"
        },
        endMatch: {
            title: "End Match",
            message: "End the match and clear all scores? Recorded stats will be kept.",
            confirm: "End Match",
            fallback: "Click OK to end the match and clear all scores"
        },
        callGame: {
            title: "Call Match Early",
            message: "End this match early and keep completed racks/frames in match history? Scores will clear after saving. Please note, this is not ending the frame, this is the entire match, to complete a frame score it for the appropriate player.",
            confirm: "Call Match Early",
            fallback: "Click OK to call the match early and save completed racks/frames"
        },
        resetOverlay: {
            title: "Reset Overlay Position",
            message: "Move every overlay element back to its default location?",
            confirm: "Reset Positions",
            fallback: "Click OK to reset overlay positions"
        }
    };
    const cfg = copy[action] || copy.reset;

    if (!modal || !title || !message) {
        if (!confirm(cfg.fallback)) {
            pendingResetAction = null;
            return;
        }
        if (action === "callGame") {
            performCallGame();
        } else if (action === "resetOverlay") {
            performResetOverlayPositions();
        } else {
            performResetScores({ endMatch: action === "endMatch" });
        }
        return;
    }
    title.textContent = cfg.title;
    message.textContent = cfg.message;
    if (confirmBtn) {
        confirmBtn.textContent = cfg.confirm;
    }
    modal.style.display = "block";
}

function resetScores() {
    if (!canResetOrEndMatch()) {
        return;
    }
    openResetScoresModal(isRaceComplete() ? "endMatch" : "reset");
}

function callGameScores() {
    if (isRaceComplete()) {
        return;
    }
    if (!window.PlayerStats || typeof window.PlayerStats.canCallGame !== "function" ||
        !window.PlayerStats.canCallGame()) {
        return;
    }
    openResetScoresModal("callGame");
}

function cancelResetScores() {
    const modal = document.getElementById("resetScoresModal");
    if (modal) {
        modal.style.display = "none";
    }
    pendingResetAction = null;
}

function resetScoresModalBackdrop(event) {
    if (event && event.target && event.target.id === "resetScoresModal") {
        cancelResetScores();
    }
}

function confirmResetScores() {
    const action = pendingResetAction;
    cancelResetScores();
    if (action === "callGame") {
        performCallGame();
        return;
    }
    if (action === "resetOverlay") {
        performResetOverlayPositions();
        return;
    }
    performResetScores({ endMatch: action === "endMatch" });
}

function openResetOverlayPositionModal() {
    openResetScoresModal("resetOverlay");
}

function performResetOverlayPositions() {
    if (typeof bc !== "undefined") {
        bc.postMessage({ resetOverlayPositions: true });
    }
}

function performCallGame() {
    if (!window.PlayerStats || typeof window.PlayerStats.callGame !== "function") {
        return Promise.resolve();
    }
    return window.PlayerStats.callGame().then(function (saved) {
        if (saved) {
            return performResetScores({ endMatch: true });
        }
        updateCallGameButton();
        updateScoreControlAvailability();
    }).catch(function (err) {
        console.error("PlayerStats callGame error:", err);
        alert("Call Match Early failed: " + err.message);
        updateCallGameButton();
    });
}

function restoreRackBreakerPromptAfterScoreReset() {
    if (!isRackBreakerPromptEnabled()) {
        return;
    }
    // Clear breaker + last-known so resume-on-load cannot revive this rack's breaker.
    clearRackBreakerState(true);
    // showRackBreakerPicker clears again and updates lock/UI without page-load resume.
    showRackBreakerPicker();
}

function publishCloudStateAfterScoreReset() {
    if (window.streamSharing && typeof window.streamSharing.invalidatePendingPublishes === 'function') {
        window.streamSharing.invalidatePendingPublishes();
    }
    if (window.streamSharing && typeof window.streamSharing.sendUpdate === 'function') {
        window.streamSharing.sendUpdate();
    } else if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
}

/** Push dock state after tracker rack win / game-ball cooldown so mobile mirrors desktop. */
function publishCloudStateAfterTrackerChange() {
    publishCloudStateAfterScoreReset();
}

function performResetScores(options) {
    const endMatch = !!(options && options.endMatch);

        // Clear primary rack/frame scores
        document.getElementById("p1Score").value = "0";
        document.getElementById("p2Score").value = "0";
        bc.postMessage({ player: '1', score: '0' });
        bc.postMessage({ player: '2', score: '0' });
        p1ScoreValue = 0;
        p2ScoreValue = 0;
        setStorageItem("p1ScoreCtrlPanel", 0);
        setStorageItem("p2ScoreCtrlPanel", 0);
        setStorageItem("p1Score", 0);
        setStorageItem("p2Score", 0);

        const p1BallsInput = document.getElementById("p1Balls");
        const p2BallsInput = document.getElementById("p2Balls");
        if (p1BallsInput) {
            p1BallsInput.value = "0";
        }
        if (p2BallsInput) {
            p2BallsInput.value = "0";
        }
        bc.postMessage({ player: '1', balls: 0 });
        bc.postMessage({ player: '2', balls: 0 });
        setStorageItem("p1BallsCtrlPanel", 0);
        setStorageItem("p2BallsCtrlPanel", 0);
        setStorageItem("p1Balls", 0);
        setStorageItem("p2Balls", 0);

        resetExt('p1', 'noflash');
        resetExt('p2', 'noflash');
        // Clear snooker mid-frame markers before breaker restore so resume heuristics stay off.
        if (isSnookerBallMode()) {
            resetSnookerSequenceState();
            cancelSnookerFoul();
        }
        clearRackFouls();
        resetBallTracker();
        resetBallSet();
        clearAllScoringUndoHistory();

        if (window.PlayerStats) {
            // End Match / Call Match Early keeps recorded stats; mid-match Restart Match undoes the open session.
            // Cloud Kill already deleted the open session — skip a second discard.
            const fromCloudAbandon = !!(options && options.fromCloudAbandon);
            const opts = endMatch
                ? { endMatch: true }
                : (fromCloudAbandon ? { skipCloudDiscard: true } : undefined);
            return window.PlayerStats.onResetScores(opts).then(function () {
                updateScoreControlAvailability();
                restoreRackBreakerPromptAfterScoreReset();
                publishCloudStateAfterScoreReset();
                clearScoreFieldsDirty();
            }).catch(function (err) {
                console.error('PlayerStats onResetScores error:', err);
                updateScoreControlAvailability();
                restoreRackBreakerPromptAfterScoreReset();
                publishCloudStateAfterScoreReset();
                clearScoreFieldsDirty();
            });
        }
        updateScoreControlAvailability();
        restoreRackBreakerPromptAfterScoreReset();
        publishCloudStateAfterScoreReset();
        clearScoreFieldsDirty();
        return Promise.resolve();
}

function resetBallSet() {
    setStorageItem("playerBallSet", "p1Open");
    document.getElementById('p1colorOpen').checked = true;
    bc.postMessage({ playerBallSet: "p1Open" });
    clearBallSetOpenPotTracking();
    setStorageItem("ballSetElectionArmed", "no");
    setStorageItem("pendingBallElection", "");
    if (typeof syncBallElectionModal === "function") syncBallElectionModal();
    if (typeof syncDockSlotBallBadges === "function") syncDockSlotBallBadges();
}

function resetBallTracker() {
    clearTrackerRackWinCooldownTimer();
    clearEarlyGameBallRejectCooldown();
    // Retrieve the saved ball state from localStorage
    let ballState = JSON.parse(getStorageItem('ballState') || '{}');

    // Select ball elements in the tracker grid (not foul-modal targets)
    const ballElements = document.querySelectorAll("#ballTrackerDiv .ball");

    ballElements.forEach(function (ball) {
        if (isTrackerActionBallId(ball.id)) {
            return;
        }
        // Remove the 'faded' class to reset the ball
        ball.classList.remove('faded');
        ball.classList.remove('ball-win-cooldown');
        ball.removeAttribute('aria-disabled');

        // Update the ball state to false (not faded)
        ballState[ball.id] = false;
        bc.postMessage({ resetBall: ball.id });
    });

    // Save the updated state back to localStorage
    setStorageItem('ballState', JSON.stringify(ballState));
    clearPocketBallOwners();
    clearTrackerRackWinPending();

    console.log("All balls have been reset in ball tracker.");
    restoreRackBreakerPromptAfterScoreReset();
    updatePoolRespotButton();
}

function clearLogo(xL) {
    // Remove the custom logo from localStorage
    localStorage.removeItem("customLogo" + xL);

    // Clear the preview image source
    var imgElem = document.getElementById("l" + xL + "Img");
    if (imgElem) {
        imgElem.src = "./common/images/placeholder.png";
    }

    // Reset the file input field so that a file can be re-selected
    var fileInput = document.getElementById("FileUploadL" + xL);
    if (fileInput) {
        fileInput.value = "";
    }

    // Reset the label text to its default state
    var defaultText = (xL === 1) ? "Upload Player 1 Logo" :
        (xL === 2) ? "Upload Player 2 Logo" :
            "L" + (xL - 2);
    var textElem = document.getElementById("FileUploadLText" + xL);
    if (textElem) {
        textElem.textContent = defaultText;
    }

    // For player logos (1 and 2), uncheck their associated checkbuttons
    if (xL === 1 || xL === 2) {
        var checkbox = document.getElementById("customLogo" + xL);
        if (checkbox) {
            checkbox.checked = false;
        }
        if (xL === 1) {
            setStorageItem("useCustomLogo", "no");
            customLogoSetting();
        } else {
            setStorageItem("useCustomLogo2", "no");
            customLogoSetting2();
        }
        var fileInput = document.getElementById("FileUploadL" + xL);
        toggleCheckbox("customLogo" + xL, fileInput)
    }

    // Rebind the container's click so that it triggers a file input click
    var containerId;
    if (xL === 1) {
        containerId = "uploadCustomLogo";
    } else if (xL === 2) {
        containerId = "uploadCustomLogo2";
    } else {
        containerId = "logoSsImg" + xL;
    }
    var container = document.getElementById(containerId);
    if (container && fileInput) {
        container.onclick = function (e) {
            fileInput.click();
        };
        // Restore original styling by removing inline styles
        container.style.backgroundColor = "";
        container.style.color = "";
    }
}

function setStorageItem(key, value) {
    const prefix = INSTANCE_ID ? `${INSTANCE_ID}_` : '';
    localStorage.setItem(`${prefix}${key}`, value);
}

function getStorageItem(key, defaultValue = null) {
    const prefix = INSTANCE_ID ? `${INSTANCE_ID}_` : '';
    const value = localStorage.getItem(`${prefix}${key}`);
    return value !== null ? value : defaultValue;
}

const DEFAULT_GAME_TYPE = "game1";
const VALID_GAME_TYPES = ["game1", "game2", "game3", "game4", "game5", "game6", "game7", "game8"];
const GAME_TYPE_SELECT_ID = "gameTypeSelect";

/**
 * Feature Settings defaults for fresh installs and newly introduced keys.
 * Only writes when a key is absent — never overrides an explicit user choice.
 * All Feature Settings toggles default on.
 */
function getFeatureSettingDefaults() {
    return {
        usePlayer1: "yes",
        usePlayer2: "yes",
        scoreDisplay: "yes",
        usePlayerToggle: "yes",
        useClock: "yes",
        winAnimation: "yes",
        enableBallTracker: "yes",
        useBallSet: "yes"
    };
}

function ensureFeatureSettingDefaults() {
    const defaults = getFeatureSettingDefaults();
    Object.keys(defaults).forEach(function (key) {
        if (getStorageItem(key) === null) {
            setStorageItem(key, defaults[key]);
        }
    });
    if (getStorageItem("enableBallDisplay") === null) {
        const gameType = getStorageItem("gameType") || DEFAULT_GAME_TYPE;
        const ballSelection = getStorageItem("ballSelection") || "american";
        // Only treat as snooker when the game is Snooker, or Custom with snooker balls.
        // Ignore stale ballSelection=snooker left over on pool games (8/9/10/Straight/…).
        const snooker = gameType === "game8" || (gameType === "game7" && ballSelection === "snooker");
        const trackerOn = getStorageItem("enableBallTracker") === "yes";
        setStorageItem("enableBallDisplay", (!snooker && trackerOn) ? "yes" : "no");
    }
}

function normalizeGameType(value) {
    return VALID_GAME_TYPES.includes(value) ? value : DEFAULT_GAME_TYPE;
}

function getStoredGameType() {
    return normalizeGameType(getStorageItem("gameType") || "");
}

function ensureDefaultGameType() {
    const stored = getStorageItem("gameType");
    const normalized = normalizeGameType(stored || "");
    if (stored !== normalized) {
        setStorageItem("gameType", normalized);
    }
    return normalized;
}

const STATS_PROTECTED_KEYS = ['overlayStatsMode', 'overlayStatsPayload', 'statsVisibility', 'statsVisibilityGameType'];

function isStatsProtectedKey(key) {
    if (!key) {
        return false;
    }
    return STATS_PROTECTED_KEYS.some(function (protectedKey) {
        return key === protectedKey || key.endsWith('_' + protectedKey);
    });
}

function resetAll() {
    if (confirm("Click OK to confirm complete reset. This will clear all stored data for ALL scoreboard instance.")) {
        clearAllData();
    }
}
function clearAllData() {
    if (confirm('Are you sure you want to clear ALL locally stored data for CueSport Scoreboard, and reset to defaults?')) {
        removeAllData(INSTANCE_ID);
        location.reload(); // Reload the page to start fresh
        // Send refresh message to browser_source before clearing data
        bc.postMessage({ refresh: true });
    }
}
// cuesport_stats IndexedDB is never cleared here — only via Stats tab Clear.
function removeAllData() {
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (!isStatsProtectedKey(key)) {
            localStorage.removeItem(key);
        }
    }
}

function resetInstance() {
    if (confirm("Click OK to confirm complete reset. This will clear stored data for this scoreboard instance.")) {
        clearInstanceData();
    }
}

function clearInstanceData() {
    if (confirm('Are you sure you want to clear stored data for this scoreboard instance, and reset to defaults?')) {
        const INSTANCE_ID = urlParams.get('instance') || '';
        removeInstanceData(INSTANCE_ID);
        location.reload(); // Reload the page to start fresh
        // Send refresh message to browser_source before clearing data
        bc.postMessage({ refresh: true });
    }
}

function removeInstanceData(instanceId) {
    if (instanceId === null || instanceId === undefined) {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (!isStatsProtectedKey(key)) {
                localStorage.removeItem(key);
            }
        }
    } else {
        // Remove only items for this instance
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key.startsWith(instanceId) && !isStatsProtectedKey(key)) {
                localStorage.removeItem(key);
            }
        }
    }
}

function checkForUpdate() {
    const updateStatus = document.getElementById('updateStatus');
    updateStatus.textContent = "Checking for updates...";

    fetch('https://api.github.com/repos/iainsmacleod/CueSport-Scoreboard/releases/latest')
        .then(response => {
            if (!response.ok) {
                throw new Error(`GitHub API request failed: ${response.status}`);
            }
            return response.json();
        })
        .then(data => {
            const latestVersion = data.tag_name.replace(/^v/, '');
            if (compareVersions(latestVersion, versionNum) > 0) {
                updateStatus.innerHTML = `Update available! Latest version: ${latestVersion}&nbsp; 
<a href="${data.html_url}" target="_blank" rel="noopener noreferrer" style="color: red;">Download Update</a>`;

            } else {
                updateStatus.textContent = "You have the latest version.";
            }
        })
        .catch(error => {
            updateStatus.textContent = "Error checking for updates. Please try again later.";
            console.error("Update check failed:", error);
        });
}

function compareVersions(v1, v2) {
    const parts1 = v1.split('.').map(Number);
    const parts2 = v2.split('.').map(Number);

    for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
        const part1 = parts1[i] || 0;
        const part2 = parts2[i] || 0;
        if (part1 > part2) return 1;
        if (part1 < part2) return -1;
    }
    return 0;
}

function updateLayout() {
    // Force layout recalculation
    const tabContents = document.getElementsByClassName("tabcontent");
    for (let i = 0; i < tabContents.length; i++) {
        if (tabContents[i].style.display !== "none") {
            // Only update visible tabs
            LayoutRebuilder.ForceRebuildLayoutImmediate(tabContents[i]);
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const toggleBtn = document.getElementById('togglePassword');
    const passwordInput = document.getElementById('obsPassword');

    // Only add toggle event listener if password field exists
    if (toggleBtn && passwordInput) {
        toggleBtn.style.display = passwordInput.value ? 'flex' : 'none';

        toggleBtn.addEventListener('click', () => {
            if (!passwordInput.value) return; // Do nothing if no password

            if (passwordInput.type === 'password') {
                passwordInput.type = 'text';
                toggleBtn.textContent = 'Hide Password';
            } else {
                passwordInput.type = 'password';
                toggleBtn.textContent = 'Show Password';
            }
        });

        // Optionally, listen to input changes to hide/show button dynamically
        passwordInput.addEventListener('input', () => {
            toggleBtn.style.display = passwordInput.value ? 'flex' : 'none';
            // Reset input type and button text when emptied
            if (!passwordInput.value) {
                passwordInput.type = 'password';
                toggleBtn.textContent = 'Show';
            }
        });
    }
    
    // Initialize WebSocket toggle state and auto-connect if previously enabled
    initializeWebSocketSettings();
});

// Initialize WebSocket settings and auto-connect if previously enabled
function initializeWebSocketSettings() {
    // Update toggle state based on current connection status
    updateWebSocketToggle();
    
    // Check if WebSocket was previously enabled and configured
    const wasEnabled = getStorageItem('websocketEnabled') === 'true';
    const isConfigured = isWebSocketConfigured();
    
    if (wasEnabled && isConfigured && !isConnected) {
        // Auto-connect after a short delay to ensure DOM is ready
        setTimeout(() => {
            const toggle = document.getElementById('websocketToggle');
            if (toggle && !toggle.checked) {
                toggle.checked = true;
                connectWebSocket();
            }
        }, 500);
    } else if (!isConfigured && wasEnabled) {
        // Was enabled but configuration is missing - show modal
        const toggle = document.getElementById('websocketToggle');
        if (toggle) toggle.checked = false;
        setStorageItem('websocketEnabled', 'false');
    }
}

function getObsAddress() {
    // Try modal input first, then fallback to localStorage, then default
    const modalInput = document.getElementById('obsAddressModal');
    if (modalInput && modalInput.value.trim()) {
        return modalInput.value.trim();
    }
    const saved = getStorageItem('obsAddress');
    return saved || 'ws://127.0.0.1:4455'; // fallback to default if empty
}

function getObsPassword() {
    // Try modal input first, then fallback to localStorage
    const modalInput = document.getElementById('obsPasswordModal');
    if (modalInput && modalInput.value.trim()) {
        return modalInput.value.trim();
    }
    const saved = getStorageItem('obsPassword');
    return saved || ''; // fallback to empty if not set
}

function isWebSocketConfigured() {
    const address = getObsAddress();
    // Address is required, password is optional
    return address && address.trim() !== '';
}

function autoResumeReplayBuffer() {
    const autoResumeReplayBuffer = document.getElementById("autoResumeReplayBuffer").checked;
    if (autoResumeReplayBuffer) {
        // document.getElementById("autoResumeReplayBuffer").checked = true;
        setStorageItem("autoResumeReplayBuffer", "yes");
    } else {
        // document.getElementById("autoResumeReplayBuffer").checked = false;
        setStorageItem("autoResumeReplayBuffer", "no");
    }
}

async function toggleWebSocketConnection() {
    const toggle = document.getElementById('websocketToggle');
    if (!toggle) return;
    
    // If trying to enable but not configured, show modal
    if (toggle.checked && !isWebSocketConfigured()) {
        toggle.checked = false;
        openWebSocketSettingsModal();
        return;
    }
    
    if (toggle.checked) {
        // Connect
        await connectWebSocket();
    } else {
        // Disconnect
        await disconnectWebSocket();
    }
}

async function connectWebSocket() {
    if (isConnected) return; // Already connected
    
    const address = getObsAddress();
    const password = getObsPassword();

    if (!address || address.trim() === '') {
        const toggle = document.getElementById('websocketToggle');
        if (toggle) toggle.checked = false;
        openWebSocketSettingsModal();
        return;
    }

    try {
        await obs.connect(address, password);
        isConnected = true;
        setStorageItem('isConnected', 'true');
        setStorageItem('websocketEnabled', 'true'); // Persistent enabled state
        updateWebSocketToggle();
        updateReplayButtonsVisibility();
        updateReplaySourceSettingsVisibility();
        console.log('OBS WebSocket: Connected and authenticated');
        if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
            window.cloudRelay.pushDockStateSoon(0);
        }
    } catch (err) {
        console.error('Failed to connect:', err);
        const toggle = document.getElementById('websocketToggle');
        if (toggle) toggle.checked = false;
        setStorageItem('websocketEnabled', 'false');
        updateWebSocketToggle();
        if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
            window.cloudRelay.pushDockStateSoon(0);
        }
        alert('Failed to connect. Is OBS running and WebSocket enabled? Check your OBS settings.\n\nDetails: ' + (err.message || err.toString()));
        // Show modal if connection fails due to configuration
        openWebSocketSettingsModal();
    }
}

async function disconnectWebSocket() {
    if (!isConnected) return; // Already disconnected
    
    if (getStorageItem("isMonitoringActive") === "true") {
        await toggleReplayMonitoring();
    }
    
    try {
        await obs.disconnect();
        isConnected = false;
        setStorageItem('isConnected', 'false');
        setStorageItem('websocketEnabled', 'false'); // Persistent enabled state
        updateWebSocketToggle();
        updateReplayButtonsVisibility();
        updateReplaySourceSettingsVisibility();
        
        // Disconnect stream promotion since it requires WebSocket to check OBS streaming status
        if (window.streamSharing && typeof window.streamSharing.disconnect === 'function') {
            window.streamSharing.disconnect();
        }
        
        console.log('Disconnected from OBS WebSocket');
        if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
            window.cloudRelay.pushDockStateSoon(0);
        }
    } catch (err) {
        console.error('Failed to disconnect:', err);
        alert('Failed to disconnect: ' + (err.message || err.toString()));
    }
}

// WebSocket Settings Modal Functions
function openWebSocketSettingsModal() {
    const modal = document.getElementById('websocketSettingsModal');
    if (!modal) return;
    
    // Load current values into modal
    const addressInput = document.getElementById('obsAddressModal');
    const passwordInput = document.getElementById('obsPasswordModal');
    
    if (addressInput) {
        const saved = getStorageItem('obsAddress');
        addressInput.value = saved || 'ws://127.0.0.1:4455';
    }
    
    if (passwordInput) {
        const saved = getStorageItem('obsPassword');
        passwordInput.value = saved || '';
        passwordInput.type = 'password';
        const toggleBtn = document.getElementById('togglePasswordModal');
        if (toggleBtn) {
            const eyeIcon = toggleBtn.querySelector('.eye-icon');
            if (eyeIcon) {
                eyeIcon.textContent = '👁'; // Start with closed/hidden state (styled with CSS line through)
                toggleBtn.classList.add('hidden');
            }
        }
    }

    function submitWebSocketSettingsOnEnter(event) {
        if (event.key === 'Enter') {
            event.preventDefault();
            saveWebSocketSettings();
        }
    }
    if (addressInput && !addressInput.dataset.enterBound) {
        addressInput.addEventListener('keydown', submitWebSocketSettingsOnEnter);
        addressInput.dataset.enterBound = '1';
    }
    if (passwordInput && !passwordInput.dataset.enterBound) {
        passwordInput.addEventListener('keydown', submitWebSocketSettingsOnEnter);
        passwordInput.dataset.enterBound = '1';
    }
    
    modal.style.display = 'block';
}

function closeWebSocketSettingsModal() {
    const modal = document.getElementById('websocketSettingsModal');
    if (modal) {
        modal.style.display = 'none';
    }
}

function saveWebSocketSettings() {
    const addressInput = document.getElementById('obsAddressModal');
    const passwordInput = document.getElementById('obsPasswordModal');
    
    if (!addressInput) return;
    
    const address = addressInput.value.trim();
    if (!address) {
        alert('OBS WebSocket Address is required.');
        return;
    }
    
    // Save to localStorage
    setStorageItem('obsAddress', address);
    if (passwordInput) {
        setStorageItem('obsPassword', passwordInput.value);
    }
    
    closeWebSocketSettingsModal();
    
    // If toggle is on, attempt to connect
    const toggle = document.getElementById('websocketToggle');
    if (toggle && toggle.checked) {
        connectWebSocket();
    }
}

function togglePasswordVisibility() {
    const passwordInput = document.getElementById('obsPasswordModal');
    const toggleBtn = document.getElementById('togglePasswordModal');
    
    if (!passwordInput || !toggleBtn) return;
    
    const eyeIcon = toggleBtn.querySelector('.eye-icon');
    if (!eyeIcon) return;
    
    if (passwordInput.type === 'password') {
        passwordInput.type = 'text';
        eyeIcon.textContent = '👁'; // Open eye when visible
        toggleBtn.classList.remove('hidden');
        toggleBtn.title = 'Hide password';
    } else {
        passwordInput.type = 'password';
        eyeIcon.textContent = '👁'; // Same icon, styled as closed with CSS (line through)
        toggleBtn.classList.add('hidden');
        toggleBtn.title = 'Show password';
    }
}

// Close modal when clicking outside of it
window.onclick = function(event) {
    const websocketModal = document.getElementById('websocketSettingsModal');
    const streamModal = document.getElementById('streamPromotionSettingsModal');
    const statsModal = document.getElementById('statsModal');
    const matchEditModal = document.getElementById('statsMatchEditModal');
    const playerRenameModal = document.getElementById('statsPlayerRenameModal');
    
    if (event.target === websocketModal) {
        closeWebSocketSettingsModal();
    }
    if (event.target === streamModal) {
        closeStreamPromotionSettingsModal();
    }
    if (event.target === statsModal) {
        closeStatsModal();
    }
    if (event.target === matchEditModal) {
        closeMatchEditModal();
    }
    if (event.target === playerRenameModal) {
        closePlayerRenameModal();
    }
}


function updateConnectButton() {
    // Legacy function - now updates toggle instead
    updateWebSocketToggle();
}

function updateWebSocketToggle() {
    const toggle = document.getElementById('websocketToggle');
    if (!toggle) return;
    
    isConnected = getStorageItem('isConnected') === 'true';
    toggle.checked = isConnected;
    
    // Update replay source settings visibility based on WebSocket connection
    updateReplaySourceSettingsVisibility();
}

// Update replay source settings visibility based on WebSocket connection
function updateReplaySourceSettingsVisibility() {
    const isConnected = getStorageItem('isConnected') === 'true';
    const opacity = isConnected ? '1' : '0.6';

    document.querySelectorAll('#replayFormRows .replay-source-row').forEach((row) => {
        row.style.setProperty('opacity', opacity, 'important');
    });

    const videoSourceInput = document.getElementById('replayVideoSourceName');
    const indicatorSourceInput = document.getElementById('replayIndicatorSourceName');
    const autoResumeCheckbox = document.getElementById('autoResumeReplayBuffer');
    const sendSourceBtn = document.getElementById('sendSourceInfo');

    if (videoSourceInput) videoSourceInput.disabled = !isConnected;
    if (indicatorSourceInput) indicatorSourceInput.disabled = !isConnected;
    if (autoResumeCheckbox) autoResumeCheckbox.disabled = !isConnected;
    if (sendSourceBtn) {
        sendSourceBtn.disabled = !isConnected;
        sendSourceBtn.style.cursor = isConnected ? 'pointer' : 'not-allowed';
    }
}

async function getActiveSceneName() {
    try {
        const { currentProgramSceneName } = await obs.call('GetCurrentProgramScene');
        if (currentProgramSceneName) {
            return currentProgramSceneName;
        }
    } catch (err) {
        console.warn('GetCurrentProgramScene failed, falling back to GetCurrentScene', err);
    }

    try {
        const { name } = await obs.call('GetCurrentScene');
        if (name) {
            return name;
        }
    } catch (fallbackError) {
        console.error('Unable to determine active scene from OBS', fallbackError);
        throw new Error('Unable to determine active OBS scene');
    }

    throw new Error('Active scene name unavailable');
}

async function getSceneItemId(sceneName, sourceName) {
    const { sceneItems } = await obs.call('GetSceneItemList', { sceneName });
    const item = sceneItems.find(i => i.sourceName === sourceName);
    if (!item) throw new Error(`Source ${sourceName} not found in scene ${sceneName}`);
    return item.sceneItemId;
}

async function showSource(sceneName, sourceName) {
    // Handle optional/missing source name gracefully
    if (!sourceName || sourceName.trim() === "") {
        return; // Silently skip if source name is not provided (optional parameter)
    }

    try {
        const id = await getSceneItemId(sceneName, sourceName);
        if (id === null || id === undefined) {
            alert(`Error: Source "${sourceName}" not found in scene "${sceneName}". Please check the names.`);
            return;
        }
        await obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: id, sceneItemEnabled: true });
    } catch (error) {
        console.error(`Failed to show source "${sourceName}" in scene "${sceneName}":`, error);
        alert(`OBS Error: Could not show source "${sourceName}" in scene "${sceneName}". Please verify your inputs.`);
    }
}

async function hideSource(sceneName, sourceName) {
    // Handle optional/missing source name gracefully
    if (!sourceName || sourceName.trim() === "") {
        return; // Silently skip if source name is not provided (optional parameter)
    }

    try {
        const id = await getSceneItemId(sceneName, sourceName);
        if (id === null || id === undefined) {
            console.warn(`Source "${sourceName}" not found in scene "${sceneName}".`);
            alert(`Error: Source "${sourceName}" not found in scene "${sceneName}". Please check the names.`);
            return;
        }
        await obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: id, sceneItemEnabled: false });
        console.log(`Source "${sourceName}" hidden in scene "${sceneName}".`);
    } catch (error) {
        console.error(`Failed to hide source "${sourceName}" in scene "${sceneName}":`, error);
        alert(`OBS Error: Could not hide source "${sourceName}" in scene "${sceneName}". Please verify your inputs and OBS connection.`);
    }
}
obs.on('MediaInputPlaybackEnded', async ({ inputName }) => {
	const { videoSource, indicatorSource } = getReplaySettings();
	let sceneName = null;
	try {
		sceneName = await getActiveSceneName();
	} catch (err) {
		console.warn('Could not resolve active scene on playback end:', err);
	}

	if (inputName === videoSource && sceneName) {
		try {
			await hideSource(sceneName, indicatorSource);
			await hideSource(sceneName, videoSource);
			console.log(`MediaInputPlaybackEnded event received for ${inputName}, source hidden.`);
			if (document.getElementById("autoResumeReplayBuffer").checked) {
				await new Promise(resolve => setTimeout(resolve, 1000));
			}
		} catch (error) {
			console.error('Error hiding replay source on playback end:', error);
		}
	}
	if (inputName === videoSource) {
		setReplayPlaybackActive(false);
	}
	if (document.getElementById("autoResumeReplayBuffer").checked) {
		toggleReplayMonitoring();
	}
	return;
});

async function showReplayIndicator(sceneName) {
    const textSceneItemId = await getSceneItemId(sceneName, REPLAY_TEXT_NAME);
    await obs.call('SetSceneItemEnabled', {
        sceneName,
        sceneItemId: textSceneItemId,
        sceneItemEnabled: true,
    });
}

async function hideReplayIndicator(sceneName) {
    const textSceneItemId = await getSceneItemId(sceneName, REPLAY_TEXT_NAME);
    await obs.call('SetSceneItemEnabled', {
        sceneName,
        sceneItemId: textSceneItemId,
        sceneItemEnabled: false,
    });
}

// When the replay is saved, OBS emits ReplayBufferSaved with the file path
obs.on('ReplayBufferSaved', ({ savedReplayPath }) => {
	console.log('ReplayBufferSaved event received:', savedReplayPath);
});

// OBS v5 lifecycle events
obs.on('ConnectionOpened', () => {
    console.log('OBS WebSocket: ConnectionOpened');
});

obs.on('Identified', () => {
    isObsReady = true;
    console.log('OBS WebSocket: Identified (ready for requests)');
    // setButtonsEnabled(true);
});

obs.on('ConnectionClosed', () => {
    isObsReady = false;
    isConnected = false;
    setStorageItem('isConnected', 'false');
    updateConnectButton();
    updateReplaySourceSettingsVisibility();
    console.warn('OBS WebSocket: ConnectionClosed');
    
    // Disconnect stream promotion since it requires WebSocket to check OBS streaming status
    if (window.streamSharing && typeof window.streamSharing.disconnect === 'function') {
        window.streamSharing.disconnect();
    }
    
    // setButtonsEnabled(false);
});

/**
 * Start/stop OBS stream output (Cloud mobile Stream tab — account owner).
 * Uses obs-websocket v5 StartStream/StopStream with v4 name fallback.
 */
async function toggleObsStreaming() {
    if (!isObsReady) {
        const msg = 'OBS WebSocket is not connected. Connect it under Settings (OBS Remote Control and Replay Settings) first.';
        console.warn(msg);
        alert(msg);
        throw new Error(msg);
    }
    try {
        const status = await obs.call('GetStreamStatus');
        const active = !!(status && status.outputActive);
        const primary = active ? 'StopStream' : 'StartStream';
        const legacy = active ? 'StopStreaming' : 'StartStreaming';
        try {
            await obs.call(primary);
        } catch (err) {
            try {
                await obs.call(legacy);
            } catch (_) {
                throw err;
            }
        }
        // OBS can take a moment to flip outputActive.
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (window.streamSharing && typeof window.streamSharing.refreshStreamingStatus === 'function') {
            await window.streamSharing.refreshStreamingStatus();
        }
        // Re-check once more if OBS was still settling after StartStream.
        if (window.streamSharing && typeof window.streamSharing.refreshStreamingStatus === 'function') {
            await new Promise((resolve) => setTimeout(resolve, 700));
            await window.streamSharing.refreshStreamingStatus();
        }
        if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
            window.cloudRelay.pushDockStateSoon(0);
        }
        const streamingNow = !!(window.streamSharing &&
            typeof window.streamSharing.getPromotionListingState === 'function' &&
            window.streamSharing.getPromotionListingState().obsStreaming);
        return { streaming: streamingNow };
    } catch (err) {
        const msg = (err && err.message) ? err.message : String(err || 'Unknown OBS error');
        console.error('toggleObsStreaming failed:', err);
        alert('Failed to toggle OBS streaming:\n' + msg);
        throw err;
    }
}
window.toggleObsStreaming = toggleObsStreaming;

/**
 * Unlock/lock mobile monitoring + clip controls (account owner).
 * Does not start the OBS replay buffer by itself — Monitor Game still does that.
 */
async function setReplayControlsEnabled(enabled) {
    const on = !!enabled;
    setStorageItem('replayControlsEnabled', on ? 'true' : 'false');
    if (!on && getStorageItem('isMonitoringActive') === 'true') {
        if (typeof toggleReplayMonitoring === 'function') {
            await toggleReplayMonitoring();
        }
    }
    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
    return { enabled: on };
}
window.setReplayControlsEnabled = setReplayControlsEnabled;

/**
 * Mobile Instant Replay Control: enable auto-resume + unlock controls + start/stop buffer.
 * Start Monitoring turns auto-resume on and starts the OBS replay buffer.
 * Disable Monitoring only stops the buffer (section stays available to start again).
 */
async function setStreamMonitoringEnabled(enabled) {
    const on = !!enabled;
    if (on) {
        setStorageItem('autoResumeReplayBuffer', 'yes');
        const autoResumeCheckbox = document.getElementById('autoResumeReplayBuffer');
        if (autoResumeCheckbox) {
            autoResumeCheckbox.checked = true;
        }
        setStorageItem('replayControlsEnabled', 'true');
        if (getStorageItem('isMonitoringActive') !== 'true') {
            if (typeof toggleReplayMonitoring === 'function') {
                await toggleReplayMonitoring();
            }
        } else {
            markReplayControlsEnabled();
            setMonitorButtonText();
        }
    } else if (getStorageItem('isMonitoringActive') === 'true') {
        if (typeof toggleReplayMonitoring === 'function') {
            await toggleReplayMonitoring();
        }
    }
    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
    return {
        enabled: on,
        monitoring: getStorageItem('isMonitoringActive') === 'true',
    };
}
window.setStreamMonitoringEnabled = setStreamMonitoringEnabled;

function markReplayControlsEnabled() {
    setStorageItem('replayControlsEnabled', 'true');
}

// UI helpers
function setReplayPlaybackActive(active) {
    isReplayPlaybackActive = !!active;
    setMonitorButtonText();
}

function setMonitorButtonText() {
    const btn = document.getElementById('btnMonitorGame');
    if (!btn) return;
    if (isReplayPlaybackActive) {
        // Status chip: keep disabled chrome, but make the label read clearly active.
        btn.textContent = 'Replay Active';
        btn.classList.add('replay-active');
        btn.style.backgroundColor = '';
        btn.style.color = '';
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
    } else if (getStorageItem("isMonitoringActive") === "true") {
        btn.classList.remove('replay-active');
        btn.textContent = 'Stop Monitoring';
        btn.style.backgroundColor = 'red';  // red fill for Stop Monitoring
        btn.style.color = 'white';           // optionally set text color for contrast
        btn.disabled = false;
        btn.removeAttribute('aria-disabled');
    } else {
        btn.classList.remove('replay-active');
        btn.textContent = 'Resume Monitoring';
        btn.style.backgroundColor = 'green'; // green fill for Resume Monitoring
        btn.style.color = 'white';            // optionally set text color
        btn.disabled = false;
        btn.removeAttribute('aria-disabled');
    }
    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
}

function setReplayButtonText() {
    const btn = document.getElementById('btnReplayClip');
    if (!btn) return;
    if ((getStorageItem("isMonitoringActive") === "false")) {
        btnReplayClip.classList.add('noShow');
    }
}

// One-time wait for ReplayBufferSaved
function waitForReplaySaved(timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
        let settled = false;

        const handler = ({ savedReplayPath }) => {
            if (settled) return;
            settled = true;
            obs.off('ReplayBufferSaved', handler);
            resolve(savedReplayPath);
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            obs.off('ReplayBufferSaved', handler);
            reject(new Error('Timed out waiting for ReplayBufferSaved'));
        }, timeoutMs);

        obs.on('ReplayBufferSaved', (evt) => {
            clearTimeout(timer);
            handler(evt);
        });
    });
}

// Replay/Restart Clip handler
async function triggerInstantReplay() {
    if (!isObsReady) {
        console.log('Failed to control OBS: OBS connection is not ready, most likely the websocket connection has not been setup.');
        alert('Failed to control OBS: OBS connection is not ready, most likely the websocket connection has not been setup.');
        return;
    }

    // First time: need to save a clip first
    try {
        // If monitoring is not active, we can't save a new clip
        if ((getStorageItem("isMonitoringActive") === "false" || getStorageItem("isMonitoringActive") === null)) {
            console.warn('Cannot replay: monitoring is not active and no saved clip exists.');
            alert('Cannot replay: monitoring is not active and no saved clip exists.');
            return;
        }

        // Confirm replay buffer is running
        const { outputActive } = await obs.call('GetReplayBufferStatus');
        if (!outputActive) {
            console.warn('Replay buffer is not running; cannot save replay.');
            alert('Replay buffer is not running; cannot save replay.');
            return;
        }

        // Get and preserve current settings BEFORE saving
        const { videoSource } = getReplaySettings();
        if (!videoSource) {
            console.error('Replay video source name not configured.');
            alert('Replay video source name not configured.');
            return;
        }

        let originalSettings = null;
        try {
            const currentSettings = await obs.call('GetInputSettings', {
                inputName: videoSource
            });
            originalSettings = currentSettings.inputSettings;
            console.log('Preserved original Media Source settings before save');
        } catch (error) {
            console.warn('Could not get original settings:', error);
        }

        // NOW save the replay (this might change the settings)
        const savedPathPromise = waitForReplaySaved(8000);
        await obs.call('SaveReplayBuffer');
        const savedPath = await savedPathPromise;

        // Stop monitoring — mark playback first so the monitor button shows Replay Active
        setReplayPlaybackActive(true);
        try {
            const { outputActive } = await obs.call('GetReplayBufferStatus');
            if (outputActive) {
                try {
                    await obs.call('StopReplayBuffer');
                    await new Promise(r => setTimeout(r, 150)); // small delay
                } catch (err) {
                    console.error('Failed to stop replay buffer:', err);
                }
            }
            // Always update state and button text when playing a replay, regardless of buffer state
            isMonitoringActive = false;
            setStorageItem('isMonitoringActive', 'false');
            setMonitorButtonText();
        } catch (err) {
            console.error('Failed to stop replay buffer:', err);
            // Still update state even if check failed
            isMonitoringActive = false;
            setStorageItem('isMonitoringActive', 'false');
            setMonitorButtonText();
        }

        // Restore original settings and set the new file
        await obs.call('SetInputSettings', {
            inputName: videoSource,
            inputSettings: {
                ...originalSettings,  // Restore all original settings
                local_file: savedPath,  // Override just the file path
            },
            overlay: false
        });

        // Decide which scene to show replay sources on and start playback
        try {
            const sceneName = await getActiveSceneName();
            await showSource(sceneName, videoSource);
            const { indicatorSource } = getReplaySettings();
            if (indicatorSource) {
                await showSource(sceneName, indicatorSource);
            }
            await obs.call('TriggerMediaInputAction', {
                inputName: videoSource,
                mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'
            });
            console.log('Replay loaded and playing:', savedPath);
        } catch (playbackError) {
            console.error('Failed to start instant replay playback:', playbackError);
            const message = playbackError?.message || playbackError?.toString() || '';
            if (message.includes('Unable to determine active OBS scene')) {
                alert('Replay monitoring could not determine the active OBS scene. Please ensure OBS is connected and a program scene is active.');
            } else {
                alert(`Failed to play instant replay: ${message}`);
            }
            setReplayPlaybackActive(false);
        }

        // Update instant replay button
		setReplayButtonText();

        console.log('Replay ready and playback requested for:', savedPath);

        // Save new replay path to history (label rides with the entry on splice/shift)
        replayHistory = loadReplayHistory();
        replayHistory.push({ path: savedPath, label: '' });

        // Keep only the last 5 entries
        if (replayHistory.length > 5) {
            replayHistory.shift(); // removes the oldest (first) entry
        }

        replayHistory = saveReplayHistory(replayHistory);
        console.log('Updated Replay History:', replayHistory);

    } catch (error) {
        console.error('Replay Clip failed:', error);
    }
    updateReplayButtonsVisibility();
    toggleReplayClipsVisibility();
}

async function playPreviousReplay(index) {
    // Always rehydrate the array from localStorage
    replayHistory = loadReplayHistory();

    if (index < 0 || index >= replayHistory.length) {
        console.warn('Invalid replay index');
        return;
    }

    const filePath = replayHistory[index] && replayHistory[index].path;
    if (!filePath) {
        console.warn('No replay file found at this index.');
        return;
    }

    try {
        setReplayPlaybackActive(true);
        const { outputActive } = await obs.call('GetReplayBufferStatus');
        if (outputActive) {
            try {
                await obs.call('StopReplayBuffer');
                await new Promise(r => setTimeout(r, 150)); // small delay
            } catch (err) {
                console.error('Failed to stop replay buffer:', err);
            }
        }
        // Always update state and button text when playing a replay, regardless of buffer state
        isMonitoringActive = false;
        setStorageItem('isMonitoringActive', 'false');
        setMonitorButtonText();
    } catch (err) {
        console.error('Failed to stop replay buffer:', err);
        // Still update state even if check failed
        isMonitoringActive = false;
        setStorageItem('isMonitoringActive', 'false');
        setMonitorButtonText();
    }

	const { videoSource, indicatorSource } = getReplaySettings();
	let sceneName;
	try {
		sceneName = await getActiveSceneName();
	} catch (err) {
		console.error('Unable to determine active scene for replay playback:', err);
		alert('Unable to determine the active OBS scene. Please ensure OBS is connected and streaming.');
		setReplayPlaybackActive(false);
		return;
	}
	await showSource(sceneName, videoSource);
	if (indicatorSource) await showSource(sceneName, indicatorSource);

    try {
        const { inputSettings } = await obs.call('GetInputSettings', {
            inputName: videoSource
        });

        await obs.call('SetInputSettings', {
            inputName: videoSource,
            inputSettings: { ...inputSettings, local_file: filePath },
            overlay: false
        });

        await obs.call('TriggerMediaInputAction', {
            inputName: videoSource,
            mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'
        });

        console.log('Replaying historic clip:', filePath);
    } catch (err) {
		console.error('Failed to play previous replay:', err);
		const message = err?.message || err?.toString() || '';
		if (message.includes('Unable to determine active OBS scene')) {
			alert('Unable to determine the active OBS scene when playing a replay. Please ensure OBS is connected and a program scene is active.');
		}
		setReplayPlaybackActive(false);
    }
    setReplayButtonText();
}



function deleteClip(index, event, options) {
    // Prevent the event from bubbling up to the play button
    if (event) {
        event.stopPropagation();
        event.preventDefault();
    }

    replayHistory = loadReplayHistory();

    // Validate index
    if (index < 0 || index >= replayHistory.length) {
        console.warn('Invalid clip index for deletion');
        return;
    }

    const skipConfirm = !!(options && options.skipConfirm);
    if (!skipConfirm) {
        const displayName = getReplayClipDisplayLabel(replayHistory[index], index);
        const confirmed = confirm(`Are you sure you want to delete ${displayName}?`);
        if (!confirmed) {
            return;
        }
    }

    // Remove the clip from the array (label travels with remaining entries)
    replayHistory.splice(index, 1);
    replayHistory = saveReplayHistory(replayHistory);

    console.log('Clip deleted. Updated Replay History:', replayHistory);

    // Update button visibility and labels
    updateReplayButtonsVisibility();
    toggleReplayClipsVisibility();

    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
}

/**
 * Rename a clip label. When labelArg is omitted, prompts interactively (dock UI).
 * Empty/whitespace clears the custom name so the slot shows "Clip N".
 */
function renameClip(index, labelArg, event) {
    if (event) {
        event.stopPropagation();
        event.preventDefault();
    }

    replayHistory = loadReplayHistory();
    if (index < 0 || index >= replayHistory.length) {
        console.warn('Invalid clip index for rename');
        return;
    }

    let nextLabel = labelArg;
    if (typeof nextLabel === 'undefined') {
        const current = getReplayClipDisplayLabel(replayHistory[index], index);
        const input = prompt(
            `Rename clip label (${REPLAY_CLIP_LABEL_MAX} character maximum)`,
            current
        );
        if (input === null) return;
        nextLabel = input;
    }

    replayHistory[index].label = sanitizeReplayClipLabel(nextLabel);
    replayHistory = saveReplayHistory(replayHistory);
    updateReplayButtonsVisibility();
    toggleReplayClipsVisibility();

    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
}

function updateReplayButtonsVisibility() {
    replayHistory = loadReplayHistory();

    for (let i = 0; i < 5; i++) {
        const buttonId = `prvReplayClip${i + 1}`;
        const button = document.getElementById(buttonId);
        const wrapperId = `clipWrapper${i + 1}`;
        const wrapper = document.getElementById(wrapperId);
        const clipLabel = button ? button.querySelector('.clip-label') : null;
        const deleteBtn = wrapper ? wrapper.querySelector('.clip-delete-btn') : null;
        const editBtn = wrapper ? wrapper.querySelector('.clip-edit-btn') : null;
        
        if (!button || !wrapper) continue;

        // Show button only if replayHistory has a clip at index i
        if (replayHistory[i]) {
            button.style.display = 'inline-block';
            wrapper.style.display = 'inline-block';
            button.disabled = false;

            const displayName = getReplayClipDisplayLabel(replayHistory[i], i);
            
            // Update button label (textContent — labels are user-editable)
            if (clipLabel) {
                clipLabel.textContent = displayName;
            } else {
                button.textContent = '';
                const span = document.createElement('span');
                span.className = 'clip-label';
                span.textContent = displayName;
                button.appendChild(span);
            }
            
            // Update onclick to use correct index
            button.setAttribute('onclick', `playPreviousReplay(${i})`);
            
            // Update delete / edit button onclick
            if (deleteBtn) {
                deleteBtn.setAttribute('onclick', `deleteClip(${i}, event)`);
            }
            if (editBtn) {
                editBtn.setAttribute('onclick', `renameClip(${i}, undefined, event)`);
                editBtn.title = `Rename ${displayName}`;
            }
        } else {
            button.style.display = 'none';
            wrapper.style.display = 'none';
            button.disabled = true;
        }
    }

    toggleReplayClipsVisibility();
    const clipsVisible = !document.getElementById("replayClips").classList.contains("noShow");
    document.getElementById("savedPathNote").classList.toggle("noShow", !clipsVisible);
    if (window.cloudRelay && typeof window.cloudRelay.pushDockStateSoon === 'function') {
        window.cloudRelay.pushDockStateSoon(0);
    }
}


// Monitor toggle
async function toggleReplayMonitoring() {
    if (isReplayPlaybackActive) {
        return;
    }
    //Reconnect to OBS if not connected
    if(!isConnected){
        const reconnected = await obsReConnect();
        if (!reconnected) {
			alert('Replay monitoring requires an active OBS WebSocket connection. Please configure a websocket connection in OBS under Tools, as well as connection settings on the Settings tab before toggling monitoring.');
            return;
        }
        toggleReplayClipsVisibility();
        updateReplayButtonsVisibility();
    }
    const { videoSource } = getReplaySettings();

	if (!videoSource) {
		alert('Replay monitoring requires a configured OBS media source. Please set the Replay Video Source on the Settings tab before toggling monitoring.');
        return;
    }
    try {
        const { mediaState } = await obs.call('GetMediaInputStatus', { inputName: videoSource });
        // Stop playback if the media source is already running
        if (mediaState === 'playing') {
            await obs.call('TriggerMediaInputAction', { inputName: videoSource, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP' });
            await new Promise(r => setTimeout(r, 150));
        }
    } catch (error) {
        console.error('Failed to get media input status:', error);
        alert(`Error: Media source "${videoSource}" not found or inaccessible. Please check your source name.`);
        return;  // Stop execution since the source is not valid
    }
        
    if (!isObsReady) {
        alert('Failed to initiate monitoring: OBS connection is not ready, most likely the websocket connection has not been setup.');
        return;
    }

    try {
        if (getStorageItem("isMonitoringActive") === "false" || getStorageItem("isMonitoringActive") === null) {
            console.log('Monitoring is not active, starting replay buffer...');
            
            // Check actual OBS state first
            let outputActive = false;
            try {
                const statusResult = await obs.call('GetReplayBufferStatus');
                outputActive = statusResult.outputActive;
            } catch (statusError) {
                console.warn('Could not check replay buffer status:', statusError);
            }
            
            if (outputActive) {
                console.log('Replay buffer is already running, syncing state...');
                isMonitoringActive = true;
                setStorageItem('isMonitoringActive', 'true');
                markReplayControlsEnabled();
                btnReplayClip.classList.remove('noShow');
                setReplayButtonText();
                setMonitorButtonText();
                return;
            }
            
            // Try to start the replay buffer
            try {
                await obs.call('StartReplayBuffer');
                isMonitoringActive = true;
                setStorageItem('isMonitoringActive', 'true');
                markReplayControlsEnabled();
                btnReplayClip.classList.remove('noShow');
                setReplayButtonText();
                setMonitorButtonText();
                console.log('Replay buffer started successfully');
            } catch (startError) {
                // Handle the "k" error - likely means already running
                const errorMessage = startError?.message || startError?.code || startError?.toString() || 'Unknown error';
                console.error('StartReplayBuffer failed:', errorMessage, startError);
                
                // If it's the "k" error or "already" error, verify actual state
                if (errorMessage === 'k' || errorMessage.includes('already')) {
                    try {
                        const { outputActive: verifyActive } = await obs.call('GetReplayBufferStatus');
                        if (verifyActive) {
                            console.log('Replay buffer was already running despite error, syncing state');
                            isMonitoringActive = true;
                            setStorageItem('isMonitoringActive', 'true');
                            markReplayControlsEnabled();
                            btnReplayClip.classList.remove('noShow');
                            setReplayButtonText();
                            setMonitorButtonText();
                            return; // Success - buffer is running
                        }
                    } catch (verifyError) {
                        console.error('Could not verify replay buffer status:', verifyError);
                    }
                }
                
                // If we get here, it's a real error
                alert(`Failed to start replay buffer.\n\nError: ${errorMessage}\n\nPossible causes:\n- Replay Buffer not enabled in OBS Settings > Output\n- Replay Buffer encoder not configured\n- Insufficient disk space\n- Output encoder is busy`);
                setMonitorButtonText();
                return;
            }
        } else {
            // Check actual OBS state before assuming it's active
            let outputActive = false;
            try {
                const statusResult = await obs.call('GetReplayBufferStatus');
                outputActive = statusResult.outputActive;
            } catch (statusError) {
                console.warn('Could not check replay buffer status:', statusError);
            }
            
            if (outputActive) {
                console.log('Monitoring is active, stopping replay buffer...');
                try {
                    await obs.call('StopReplayBuffer');
                    isMonitoringActive = false;
                    setStorageItem('isMonitoringActive', 'false');
                    await new Promise(r => setTimeout(r, 150)); // small delay
                    console.log('Replay buffer stopped successfully');
                } catch (err) {
                    console.error('Failed to stop replay buffer:', err);
                    const errorMessage = err?.message || err?.code || err?.toString() || 'Unknown error';
                    alert(`Failed to stop replay buffer: ${errorMessage}`);
                }
            } else {
                console.log('Stored state says monitoring is active, but replay buffer is not running. Syncing state...');
            }
            
            // Always update local state regardless of OBS state
            isMonitoringActive = false;
            setStorageItem('isMonitoringActive', 'false');
            btnReplayClip.classList.add('noShow');
            setMonitorButtonText();
        }
    } catch (error) {
        const errorMessage = error?.message || error?.code || error?.toString() || 'Unknown error';
        console.error('Replay buffer toggle failed:', errorMessage, error);
        alert(`Replay buffer operation failed: ${errorMessage}`);
        setMonitorButtonText();
    }
}