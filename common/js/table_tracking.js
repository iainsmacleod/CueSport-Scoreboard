/* Local table tracker. The helper proposes. This dock confirms, then uses the existing scoring paths. */
(function () {
    var HELPER = "ws://127.0.0.1:8770";
    var socket = null;
    var retryTimer = null;
    var proposal = null;
    var lastAccepted = false;
    var lastConfigKey = "";
    var calib = {
        corners: [],
        pockets: [],
        image: null,
        drag: -1,
        pendingCorners: null,
        pendingPockets: null
    };

    function byId(id) {
        return document.getElementById(id);
    }

    function gameType() {
        if (typeof getActiveGameType === "function") {
            return getActiveGameType();
        }
        return getStorageItem("gameType") || "";
    }

    function ballSet() {
        if (typeof getActiveBallSelection === "function") {
            return getActiveBallSelection();
        }
        return getStorageItem("ballSelection") || "american";
    }

    function savedProfile() {
        try {
            return JSON.parse(getStorageItem("tableTrackingProfile") || "null");
        } catch (err) {
            return null;
        }
    }

    function clampFps(value) {
        var n = parseInt(value, 10);
        if (!n || n < 1) {
            return 1;
        }
        if (n > 15) {
            return 15;
        }
        return n;
    }

    function armed() {
        if (getStorageItem("tableTracking") !== "yes") {
            return false;
        }
        if (getStorageItem("enableBallTracker") !== "yes") {
            return false;
        }
        var slot = typeof getRackBreakerSlot === "function" ? getRackBreakerSlot() : null;
        if (slot !== "1" && slot !== "2") {
            return false;
        }
        if (ballSet() !== "american") {
            return false;
        }
        var game = gameType();
        if (game !== "game1" && game !== "game2" && game !== "game3") {
            return false;
        }
        var saved = savedProfile();
        if (!saved || !saved.radius || !saved.corners || saved.corners.length !== 4) {
            return false;
        }
        if (!(getStorageItem("tableTrackingSource") || "").trim()) {
            return false;
        }
        return true;
    }

    function holdingReason() {
        if (getStorageItem("tableTracking") !== "yes") {
            return "Off";
        }
        if (getStorageItem("enableBallTracker") !== "yes") {
            return "Turn on Ball Scoring.";
        }
        if (ballSet() !== "american") {
            return "World Balls required. Other ball sets stay manual.";
        }
        var game = gameType();
        if (game !== "game1" && game !== "game2" && game !== "game3") {
            return "This game is scored by hand.";
        }
        var slot = typeof getRackBreakerSlot === "function" ? getRackBreakerSlot() : null;
        if (slot !== "1" && slot !== "2") {
            return "Choose the breaker.";
        }
        if (!(getStorageItem("tableTrackingSource") || "").trim()) {
            return "Name the OBS camera input.";
        }
        var saved = savedProfile();
        if (!saved || !saved.radius) {
            return "Calibrate the table.";
        }
        return "Holding";
    }

    function setStatus(text) {
        var el = byId("tableTrackingStatus");
        if (el) {
            el.textContent = text;
        }
    }

    function send(message) {
        if (socket && socket.readyState === 1) {
            socket.send(JSON.stringify(message));
        }
    }

    function pushConfig(force) {
        var body = {
            type: "config",
            armed: armed(),
            fps: clampFps(getStorageItem("tableTrackingFps") || "5"),
            obsAddress: getStorageItem("obsAddress") || "ws://127.0.0.1:4455",
            obsPassword: getStorageItem("obsPassword") || "",
            source: getStorageItem("tableTrackingSource") || "",
            game: gameType(),
            profile: savedProfile()
        };
        var key = JSON.stringify(body);
        if (!force && key === lastConfigKey) {
            return;
        }
        lastConfigKey = key;
        send(body);
    }

    function connect() {
        if (getStorageItem("tableTracking") !== "yes") {
            return;
        }
        if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
            return;
        }
        try {
            socket = new WebSocket(HELPER);
        } catch (err) {
            setStatus("Helper not connected. Run python -m tracker from the repo.");
            scheduleReconnect();
            return;
        }
        socket.onopen = function () {
            lastConfigKey = "";
            pushConfig(true);
        };
        socket.onclose = function () {
            socket = null;
            if (getStorageItem("tableTracking") === "yes") {
                setStatus("Helper not connected. Run python -m tracker from the repo.");
                scheduleReconnect();
            }
        };
        socket.onerror = function () {};
        socket.onmessage = function (event) {
            var message;
            try {
                message = JSON.parse(event.data);
            } catch (err) {
                return;
            }
            onMessage(message);
        };
    }

    function scheduleReconnect() {
        if (retryTimer) {
            return;
        }
        retryTimer = setTimeout(function () {
            retryTimer = null;
            connect();
        }, 2000);
    }

    function onMessage(message) {
        if (message.type === "status") {
            if (message.state === "tracking") {
                setStatus(message.detail || "Watching the table");
            } else if (message.state === "drift") {
                setStatus(message.detail || "The table no longer lines up. Calibrate again.");
            } else if (message.state === "obs-error" || message.state === "no-frame") {
                var detail = message.detail || "OBS did not return a frame.";
                setStatus(detail);
                var calibrateHint = byId("tableTrackingCalibrateHint");
                if (calibrateHint && byId("tableTrackingCalibrateModal").style.display === "block") {
                    calibrateHint.textContent = detail;
                }
            } else if (message.state === "connected" || message.state === "holding") {
                setStatus(armed() ? "Watching the table" : holdingReason());
            } else if (message.detail) {
                setStatus(message.detail);
            }
            return;
        }
        if (message.type === "frame") {
            openCalibrate(message);
            return;
        }
        if (message.type === "calibration") {
            showCalibration(message);
            return;
        }
        if (message.type === "proposal") {
            showProposal(message);
        }
    }

    function showProposal(message) {
        proposal = message;
        var text = byId("tableTrackingProposalText");
        var confirmBtn = byId("tableTrackingConfirmBtn");
        var dismissBtn = byId("tableTrackingDismissBtn");
        var name = message.ball ? "Ball " + message.ball : "Cue ball";
        var body = name + " looks pocketed.";
        var confirmLabel = "Mark potted";
        if (message.kind === "respot") {
            body = name + " is back on the table.";
            confirmLabel = "Put back";
        } else if (message.kind === "scratch") {
            body = "The cue ball left the table.";
            confirmLabel = "Mark foul";
        } else if (message.kind === "off_table") {
            body = name + " left away from a pocket.";
            confirmLabel = "Mark foul";
        } else if (message.kind === "uncertain") {
            body = message.detail || "The tracker is not sure what happened.";
            confirmLabel = "";
        }
        if (text) {
            text.textContent = body;
        }
        if (confirmBtn) {
            confirmBtn.textContent = confirmLabel;
            confirmBtn.style.display = message.kind === "uncertain" ? "none" : "";
        }
        if (dismissBtn) {
            dismissBtn.textContent = message.kind === "uncertain" ? "Keep score" : "Dismiss";
        }
        var modal = byId("tableTrackingProposalModal");
        if (modal) {
            modal.style.display = "block";
        }
    }

    function closeProposal() {
        var modal = byId("tableTrackingProposalModal");
        if (modal) {
            modal.style.display = "none";
        }
    }

    function potBall(number, mustBeFaded) {
        var el = document.getElementById("ball " + number);
        if (!el || typeof togglePot !== "function") {
            return false;
        }
        var faded = el.classList.contains("faded");
        if (mustBeFaded !== faded) {
            return false;
        }
        var before = faded;
        togglePot(el);
        return el.classList.contains("faded") !== before;
    }

    function applyProposal(message) {
        if (message.kind === "pot") {
            return potBall(message.ball, false);
        }
        if (message.kind === "respot") {
            return potBall(message.ball, true);
        }
        if (message.kind === "scratch" || message.kind === "off_table") {
            return typeof applyPoolFoul === "function" && applyPoolFoul() !== false;
        }
        return false;
    }

    function confirm() {
        if (!proposal || proposal.kind === "uncertain") {
            dismiss();
            return;
        }
        if (!applyProposal(proposal)) {
            setStatus("That change is not one the dock can apply.");
            dismiss();
            return;
        }
        lastAccepted = true;
        send({ type: "resolve", id: proposal.id, action: "accept" });
        proposal = null;
        closeProposal();
    }

    function dismiss() {
        if (proposal) {
            lastAccepted = false;
            send({ type: "resolve", id: proposal.id, action: "dismiss" });
        }
        proposal = null;
        closeProposal();
    }

    function copyPoint(point) {
        return { x: point.x, y: point.y };
    }

    function defaultPockets(corners) {
        var farLeft = corners[0];
        var farRight = corners[1];
        var nearRight = corners[2];
        var nearLeft = corners[3];
        return [
            farLeft,
            farRight,
            nearRight,
            nearLeft,
            { x: (farLeft.x + farRight.x) / 2, y: (farLeft.y + farRight.y) / 2 },
            { x: (nearLeft.x + nearRight.x) / 2, y: (nearLeft.y + nearRight.y) / 2 }
        ].map(copyPoint);
    }

    function openCalibrate(message) {
        calib.corners = [];
        calib.pockets = [];
        calib.drag = -1;
        calib.pendingCorners = null;
        calib.pendingPockets = null;
        var hint = byId("tableTrackingCalibrateHint");
        var note = byId("tableTrackingCalibrateMessage");
        if (hint) {
            hint.textContent = message.note
                ? message.note + " Then click the cloth corners: far-left, far-right, near-right, near-left."
                : "Click the cloth corners: far-left, far-right, near-right, near-left.";
        }
        if (message.note) {
            setStatus(message.note);
        }
        if (note) {
            note.textContent = "";
        }
        var image = new Image();
        image.onload = function () {
            calib.image = image;
            var canvas = byId("tableTrackingCanvas");
            if (canvas) {
                canvas.width = image.naturalWidth || image.width;
                canvas.height = image.naturalHeight || image.height;
            }
            drawCalib();
        };
        image.src = "data:image/jpeg;base64," + message.jpeg;
        var modal = byId("tableTrackingCalibrateModal");
        if (modal) {
            modal.style.display = "block";
        }
    }

    function showCalibration(message) {
        var note = byId("tableTrackingCalibrateMessage");
        if (note) {
            note.textContent = message.message || "";
        }
        if (message.ok && calib.pendingCorners) {
            setStorageItem("tableTrackingProfile", JSON.stringify({
                corners: calib.pendingCorners,
                pockets: calib.pendingPockets,
                cloth: message.cloth,
                radius: message.radius,
                game: gameType()
            }));
            setStatus(message.message || "Calibrated");
            lastConfigKey = "";
            pushConfig(true);
        }
        var hint = byId("tableTrackingCalibrateHint");
        if (hint) {
            hint.textContent = message.ok
                ? "Saved. The circles are the balls it sees. Close this when you are done."
                : "No balls found. Move the corners onto the cloth and press Save again.";
        }
        if (!message.jpeg) {
            return;
        }
        var corners = calib.corners.map(copyPoint);
        var pockets = calib.pockets.map(copyPoint);
        var image = new Image();
        image.onload = function () {
            calib.image = image;
            calib.corners = corners;
            calib.pockets = pockets;
            var canvas = byId("tableTrackingCanvas");
            if (canvas) {
                canvas.width = image.naturalWidth || image.width;
                canvas.height = image.naturalHeight || image.height;
            }
            drawCalib();
        };
        image.src = "data:image/jpeg;base64," + message.jpeg;
    }

    function closeCalibrate() {
        calib.drag = -1;
        var modal = byId("tableTrackingCalibrateModal");
        if (modal) {
            modal.style.display = "none";
        }
    }

    function saveProfile() {
        var note = byId("tableTrackingCalibrateMessage");
        if (calib.corners.length !== 4) {
            if (note) {
                note.textContent = "Click all four cloth corners first.";
            }
            return;
        }
        calib.pendingCorners = calib.corners.map(copyPoint);
        calib.pendingPockets = (calib.pockets.length === 6 ? calib.pockets : defaultPockets(calib.corners)).map(copyPoint);
        send({
            type: "profile",
            corners: calib.pendingCorners,
            pockets: calib.pendingPockets,
            game: gameType()
        });
    }

    function drawCalib() {
        var canvas = byId("tableTrackingCanvas");
        if (!canvas || !calib.image) {
            return;
        }
        var ctx = canvas.getContext("2d");
        ctx.drawImage(calib.image, 0, 0, canvas.width, canvas.height);
        if (calib.corners.length === 4) {
            ctx.beginPath();
            calib.corners.forEach(function (point, index) {
                var at = pixel(point, canvas);
                if (index === 0) {
                    ctx.moveTo(at.x, at.y);
                } else {
                    ctx.lineTo(at.x, at.y);
                }
            });
            ctx.closePath();
            ctx.strokeStyle = "#ffd24a";
            ctx.lineWidth = 2;
            ctx.stroke();
        }
        calib.corners.forEach(function (point, index) {
            mark(ctx, canvas, point, "#ffd24a", String(index + 1));
        });
        calib.pockets.forEach(function (point) {
            mark(ctx, canvas, point, "#7CFF6B", "");
        });
    }

    function pixel(point, canvas) {
        return { x: point.x * canvas.width, y: point.y * canvas.height };
    }

    function mark(ctx, canvas, point, color, label) {
        var at = pixel(point, canvas);
        ctx.beginPath();
        ctx.arc(at.x, at.y, 8, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        if (label) {
            ctx.fillStyle = "#111";
            ctx.font = "bold 12px sans-serif";
            ctx.fillText(label, at.x - 4, at.y + 4);
        }
    }

    function eventPoint(event) {
        var canvas = byId("tableTrackingCanvas");
        var rect = canvas.getBoundingClientRect();
        var source = event.touches ? event.touches[0] : event;
        return {
            x: (source.clientX - rect.left) / rect.width,
            y: (source.clientY - rect.top) / rect.height
        };
    }

    function nearestPocket(point) {
        var best = -1;
        var bestDist = 0.04;
        calib.pockets.forEach(function (pocket, index) {
            var dist = Math.hypot(pocket.x - point.x, pocket.y - point.y);
            if (dist < bestDist) {
                best = index;
                bestDist = dist;
            }
        });
        return best;
    }

    function onPointerDown(event) {
        if (!calib.image) {
            return;
        }
        var point = eventPoint(event);
        if (calib.corners.length < 4) {
            calib.corners.push(point);
            if (calib.corners.length === 4) {
                calib.pockets = defaultPockets(calib.corners);
                var hint = byId("tableTrackingCalibrateHint");
                if (hint) {
                    hint.textContent = "Drag a pocket if it is off the hole, then save.";
                }
            }
            drawCalib();
            return;
        }
        calib.drag = nearestPocket(point);
    }

    function onPointerMove(event) {
        if (calib.drag < 0) {
            return;
        }
        calib.pockets[calib.drag] = eventPoint(event);
        drawCalib();
        if (event.cancelable) {
            event.preventDefault();
        }
    }

    function onPointerUp() {
        calib.drag = -1;
    }

    function bindCanvas() {
        var canvas = byId("tableTrackingCanvas");
        if (!canvas || canvas.dataset.bound === "1") {
            return;
        }
        canvas.dataset.bound = "1";
        canvas.addEventListener("mousedown", onPointerDown);
        canvas.addEventListener("mousemove", onPointerMove);
        window.addEventListener("mouseup", onPointerUp);
        canvas.addEventListener("touchstart", onPointerDown, { passive: true });
        canvas.addEventListener("touchmove", onPointerMove, { passive: false });
        canvas.addEventListener("touchend", onPointerUp);
    }

    function syncForm() {
        var toggle = byId("tableTrackingToggle");
        if (toggle) {
            toggle.checked = getStorageItem("tableTracking") === "yes";
        }
        var source = byId("tableTrackingSource");
        if (source && document.activeElement !== source) {
            source.value = getStorageItem("tableTrackingSource") || "";
        }
        var fps = byId("tableTrackingFps");
        if (fps && document.activeElement !== fps) {
            fps.value = String(clampFps(getStorageItem("tableTrackingFps") || "5"));
        }
    }

    function sync() {
        syncForm();
        if (getStorageItem("tableTracking") !== "yes") {
            if (!proposal) {
                setStatus("Off");
            }
            return;
        }
        connect();
        if (socket && socket.readyState === 1) {
            pushConfig(false);
            if (!proposal) {
                setStatus(armed() ? "Watching the table" : holdingReason());
            }
        } else if (!socket) {
            setStatus("Helper not connected. Run python -m tracker from the repo.");
        }
    }

    function onToggle(checked) {
        setStorageItem("tableTracking", checked ? "yes" : "no");
        if (!checked) {
            if (socket) {
                try {
                    socket.close();
                } catch (err) {
                    /* already closed */
                }
                socket = null;
            }
            setStatus("Off");
            return;
        }
        setStatus(holdingReason());
        connect();
    }

    function onSource(value) {
        setStorageItem("tableTrackingSource", value || "");
        sync();
    }

    function onFps(value) {
        setStorageItem("tableTrackingFps", String(clampFps(value)));
        sync();
    }

    function clearSnapshot() {
        calib.image = null;
        calib.corners = [];
        calib.pockets = [];
        calib.drag = -1;
        var canvas = byId("tableTrackingCanvas");
        if (canvas) {
            canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
        }
        var note = byId("tableTrackingCalibrateMessage");
        if (note) {
            note.textContent = "";
        }
    }

    function calibrate() {
        var sourceInput = byId("tableTrackingSource");
        if (sourceInput) {
            setStorageItem("tableTrackingSource", sourceInput.value || "");
        }
        var sourceName = (getStorageItem("tableTrackingSource") || "").trim();
        if (!sourceName) {
            setStatus("Name the OBS camera input.");
            return;
        }
        if (!socket || socket.readyState !== 1) {
            setStatus("Helper not connected. Run python -m tracker from the repo.");
            connect();
            return;
        }
        clearSnapshot();
        pushConfig(true);
        send({ type: "calibrate" });
        setStatus("Taking a new snapshot of " + sourceName + ".");
        var modal = byId("tableTrackingCalibrateModal");
        if (modal) {
            modal.style.display = "block";
        }
        var hint = byId("tableTrackingCalibrateHint");
        if (hint) {
            hint.textContent = "Taking a new snapshot of " + sourceName + ".";
        }
    }

    if (typeof undoLastScoringAction === "function") {
        var originalUndo = undoLastScoringAction;
        window.undoLastScoringAction = async function () {
            var accepted = lastAccepted;
            var result = await originalUndo.apply(this, arguments);
            if (accepted) {
                lastAccepted = false;
                send({ type: "undo" });
            }
            return result;
        };
    }

    window.tableTracking = {
        sync: sync,
        onToggle: onToggle,
        onFps: onFps,
        onSource: onSource,
        calibrate: calibrate,
        confirm: confirm,
        dismiss: dismiss,
        closeCalibrate: closeCalibrate,
        saveProfile: saveProfile
    };

    document.addEventListener("DOMContentLoaded", function () {
        bindCanvas();
        sync();
        setInterval(function () {
            if (getStorageItem("tableTracking") === "yes" && socket && socket.readyState === 1) {
                pushConfig(false);
            }
        }, 500);
    });
})();
