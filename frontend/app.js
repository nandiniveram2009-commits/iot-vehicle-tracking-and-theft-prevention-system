/*
 * IoT Vehicle Tracking & Theft Prevention System — Web Dashboard
 * -------------------------------------------------------------------------
 * Connects to HiveMQ public broker over Secure WebSockets (WSS) so it works
 * cleanly on HTTPS hosts such as GitHub Pages.
 *
 * MQTT Topics (<prefix> defaults to "iot_veh_tracker_demo"):
 *  - <prefix>/data    : JSON vehicle data (lat, lon, speed; optional fields)
 *  - <prefix>/control : Remote commands (LOCK, UNLOCK, ALARM)
 *  - <prefix>/status  : Retained status text messages
 *
 * Includes a built-in Browser Hardware Simulator (no physical ESP32 needed):
 *  - Publishes simulated GPS data to <prefix>/data
 *  - Subscribes to <prefix>/control and enforces the <= 5.0 km/h lock safety rule
 *  - Automatically falls back to local dispatch if offline / broker blocked
 */

(() => {
  "use strict";

  // ==================== CONFIGURATION ====================
  const BROKER_WSS_URL = "wss://broker.hivemq.com:8884/mqtt";
  const DEFAULT_BASE = { lat: 12.971598, lon: 77.594566 }; // Bengaluru
  const SAFE_LOCK_SPEED_KMPH = 5.0;

  // ==================== APPLICATION STATE ====================
  let mqttClient = null;
  let mqttConnected = false;
  let topicPrefix = "iot_veh_tracker_demo";

  let baseLocation = { ...DEFAULT_BASE };
  let geofenceRadiusM = 200;
  let soundEnabled = true;

  let mapMode = "osm";       // "osm" | "cad"
  let clickMode = "move";    // "move" | "base"
  let alarmActive = false;
  let alertAcknowledged = false;

  let currentState = {
    device_id: "vehicleNode1",
    lat: DEFAULT_BASE.lat,
    lon: DEFAULT_BASE.lon,
    speed: 0,
    sats: 0,
    locked: false,
    lock_pending: false,
    tamper: false,
    source: "none"
  };

  let geofenceAlertActive = false;
  let movementAlertActive = false;
  let tamperAlertActive = false;
  let routeCoords = [];

  // Active Web Audio nodes so Acknowledge / Silence cuts sound immediately
  let activeAudioCtx = null;
  let activeOscillators = [];

  // Simulator state (emulates ESP32 + NEO-6M + Relay)
  const sim = {
    enabled: false,
    driving: false,
    theftMode: false,
    lat: DEFAULT_BASE.lat,
    lon: DEFAULT_BASE.lon,
    speedTarget: 30,
    currentSpeed: 0,
    headingRad: 0.75,
    locked: false,
    lockPending: false,
    tamper: false,
    timerId: null
  };

  // ==================== DOM ELEMENTS ====================
  const el = {
    mqttStatusBadge: document.getElementById("mqttStatusBadge"),
    topicPrefixInput: document.getElementById("topicPrefixInput"),
    applyTopicBtn: document.getElementById("applyTopicBtn"),
    simModeToggle: document.getElementById("simModeToggle"),
    themeToggleBtn: document.getElementById("themeToggleBtn"),
    lastUpdatedText: document.getElementById("lastUpdatedText"),

    alertBanner: document.getElementById("alertBanner"),
    alertText: document.getElementById("alertText"),
    ackAlertBtn: document.getElementById("ackAlertBtn"),
    soundToggleBtn: document.getElementById("soundToggleBtn"),

    mapEl: document.getElementById("map"),
    mapModeOsmBtn: document.getElementById("mapModeOsmBtn"),
    mapModeCadBtn: document.getElementById("mapModeCadBtn"),
    zoomInBtn: document.getElementById("zoomInBtn"),
    zoomOutBtn: document.getElementById("zoomOutBtn"),
    centerMapBtn: document.getElementById("centerMapBtn"),
    setBaseBtn: document.getElementById("setBaseBtn"),
    clearRouteBtn: document.getElementById("clearRouteBtn"),

    mapFooterCoords: document.getElementById("mapFooterCoords"),
    mapFooterSats: document.getElementById("mapFooterSats"),
    mapFooterDist: document.getElementById("mapFooterDist"),
    clickMoveVehicleBtn: document.getElementById("clickMoveVehicleBtn"),
    clickSetBaseBtn: document.getElementById("clickSetBaseBtn"),

    kpiSpeed: document.getElementById("kpiSpeed"),
    speedBarFill: document.getElementById("speedBarFill"),
    kpiEngineState: document.getElementById("kpiEngineState"),
    kpiStatusSub: document.getElementById("kpiStatusSub"),
    kpiGeofence: document.getElementById("kpiGeofence"),
    kpiGeofenceSub: document.getElementById("kpiGeofenceSub"),
    kpiCoords: document.getElementById("kpiCoords"),
    kpiSource: document.getElementById("kpiSource"),

    btnLock: document.getElementById("btnLock"),
    btnUnlock: document.getElementById("btnUnlock"),
    btnAlarm: document.getElementById("btnAlarm"),
    geofenceRadiusInput: document.getElementById("geofenceRadiusInput"),
    geofenceRadiusVal: document.getElementById("geofenceRadiusVal"),

    simPanel: document.getElementById("simPanel"),
    simDriveBtn: document.getElementById("simDriveBtn"),
    simStopBtn: document.getElementById("simStopBtn"),
    simTheftBtn: document.getElementById("simTheftBtn"),
    simResetBtn: document.getElementById("simResetBtn"),
    simSpeedSlider: document.getElementById("simSpeedSlider"),
    simSpeedVal: document.getElementById("simSpeedVal"),

    eventLog: document.getElementById("eventLog"),
    clearLogBtn: document.getElementById("clearLogBtn")
  };

  // ==================== MAP INITIALIZATION ====================
  const map = L.map("map").setView([DEFAULT_BASE.lat, DEFAULT_BASE.lon], 16);

  const osmTileLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors"
  }).addTo(map);

  // Local canvas CAD Grid layer with lat/lon coordinate labels (zero external tiles)
  const CadGridLayer = L.GridLayer.extend({
    createTile: function (coords) {
      const tile = document.createElement("canvas");
      const size = this.getTileSize();
      tile.width = size.x;
      tile.height = size.y;

      const ctx = tile.getContext("2d");
      const isLight = document.body.classList.contains("theme-light");
      const majorStroke = isLight ? "rgba(37, 99, 235, 0.24)" : "rgba(56, 189, 248, 0.22)";
      const minorStroke = isLight ? "rgba(100, 116, 139, 0.14)" : "rgba(148, 163, 184, 0.1)";
      const labelColor = isLight ? "#334155" : "#94a3b8";

      ctx.strokeStyle = minorStroke;
      ctx.lineWidth = 1;
      for (let i = 64; i < size.x; i += 64) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i, size.y);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(0, i);
        ctx.lineTo(size.x, i);
        ctx.stroke();
      }

      ctx.strokeStyle = majorStroke;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(0, 0, size.x, size.y);

      const nwPoint = L.point(coords.x * size.x, coords.y * size.y);
      const nwLatLng = this._map.unproject(nwPoint, coords.z);
      ctx.fillStyle = labelColor;
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(`${nwLatLng.lat.toFixed(4)}, ${nwLatLng.lng.toFixed(4)}`, 6, 14);

      return tile;
    }
  });

  const cadGridLayer = new CadGridLayer();

  function buildVehicleIcon(stateClass) {
    return L.divIcon({
      className: "",
      html: `<div class="vehicle-pin ${stateClass}">🚗</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15]
    });
  }

  function formatMarkerLabel(deviceId, speed, distM, stateTag) {
    return `${deviceId} · ${speed.toFixed(1)} km/h<br>Δ ${distM} m · ${stateTag}`;
  }

  const vehicleMarker = L.marker([DEFAULT_BASE.lat, DEFAULT_BASE.lon], {
    icon: buildVehicleIcon("pin-unlocked")
  })
    .bindTooltip(formatMarkerLabel("vehicleNode1", 0, 0, "UNLOCKED"), {
      permanent: true,
      direction: "top",
      offset: [0, -16],
      className: "vehicle-label-tooltip"
    })
    .addTo(map);

  const baseMarker = L.circleMarker([baseLocation.lat, baseLocation.lon], {
    radius: 6,
    color: "#3b82f6",
    fillColor: "#60a5fa",
    fillOpacity: 0.9
  })
    .bindTooltip("Parked Safe Zone Center")
    .addTo(map);

  const geofenceCircle = L.circle([baseLocation.lat, baseLocation.lon], {
    radius: geofenceRadiusM,
    color: "#3b82f6",
    fillColor: "#3b82f6",
    fillOpacity: 0.1,
    weight: 2,
    dashArray: "6 6"
  }).addTo(map);

  const routePolyline = L.polyline([], {
    color: "#38bdf8",
    weight: 4,
    opacity: 0.85
  }).addTo(map);

  // ==================== UTILITIES ====================
  function formatTime24(dateObj = new Date()) {
    return dateObj.toLocaleTimeString("en-GB", { hour12: false });
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function addLog(headerText, type = "info", payloadText = "") {
    const li = document.createElement("li");
    const time = formatTime24();

    const headerDiv = document.createElement("div");
    headerDiv.className = "log-header";

    const topicSpan = document.createElement("span");
    topicSpan.className = "log-topic";

    const timeSpan = document.createElement("span");
    timeSpan.className = "log-time";
    timeSpan.textContent = time;

    const payloadDiv = document.createElement("div");
    payloadDiv.className = "log-payload";

    if (payloadText) {
      topicSpan.textContent = headerText;
      payloadDiv.textContent = payloadText;
    } else {
      topicSpan.textContent = type === "alert" ? "SYS · alert" : "SYS · dashboard";
      payloadDiv.textContent = headerText;
    }

    headerDiv.appendChild(topicSpan);
    headerDiv.appendChild(timeSpan);
    li.appendChild(headerDiv);
    li.appendChild(payloadDiv);

    if (type === "alert") li.classList.add("log-alert");
    if (type === "tx") li.classList.add("log-tx");
    if (type === "ok") li.classList.add("log-ok");

    el.eventLog.prepend(li);

    while (el.eventLog.children.length > 80) {
      el.eventLog.removeChild(el.eventLog.lastChild);
    }
  }

  function stopAlarmSound() {
    activeOscillators.forEach((osc) => {
      try {
        osc.stop();
        osc.disconnect();
      } catch (_) {}
    });
    activeOscillators = [];

    if (activeAudioCtx) {
      try {
        activeAudioCtx.close();
      } catch (_) {}
      activeAudioCtx = null;
    }
  }

  function playAlertBeep(beeps = 2) {
    if (!soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      stopAlarmSound();

      const ctx = new AudioCtx();
      activeAudioCtx = ctx;

      for (let i = 0; i < beeps; i++) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.value = 880;
        gain.gain.value = 0.05;
        osc.connect(gain);
        gain.connect(ctx.destination);
        const start = ctx.currentTime + i * 0.22;
        osc.start(start);
        osc.stop(start + 0.14);
        activeOscillators.push(osc);
      }
    } catch (_) {
      // AudioContext blocked prior to user gesture
    }
  }

  function setAlertBanner(level, text) {
    el.alertBanner.classList.remove("alert-normal", "alert-warning", "alert-danger");
    if (level === "danger") el.alertBanner.classList.add("alert-danger");
    else if (level === "warning") el.alertBanner.classList.add("alert-warning");
    else el.alertBanner.classList.add("alert-normal");
    el.alertText.textContent = text;
  }

  function updateAlarmButtonUI() {
    if (alarmActive) {
      el.btnAlarm.textContent = "🔇 SILENCE BUZZER ALARM";
      el.btnAlarm.classList.remove("btn-warning");
      el.btnAlarm.classList.add("btn-danger");
    } else {
      el.btnAlarm.textContent = "🚨 TRIGGER BUZZER ALARM";
      el.btnAlarm.classList.remove("btn-danger");
      el.btnAlarm.classList.add("btn-warning");
    }
  }

  function renderAlertState(distM, speed, locked, lockPending, tamper) {
    const movingWhileLocked = locked && speed > SAFE_LOCK_SPEED_KMPH;
    const outsideZone = distM > geofenceRadiusM;
    const isAlarmOn = alarmActive || tamper;

    // Trigger new alerts only when transitioning into an alert state
    if (movingWhileLocked) {
      if (!movementAlertActive) {
        movementAlertActive = true;
        alertAcknowledged = false;
        playAlertBeep(3);
        addLog(`THEFT ALERT: Movement (${speed.toFixed(1)} km/h) while LOCKED!`, "alert");
      }
    } else {
      movementAlertActive = false;
    }

    if (outsideZone) {
      if (!geofenceAlertActive) {
        geofenceAlertActive = true;
        alertAcknowledged = false;
        playAlertBeep(2);
        addLog(`GEOFENCE BREACH: ${distM} m > ${geofenceRadiusM} m radius`, "alert");
      }
    } else {
      geofenceAlertActive = false;
    }

    if (isAlarmOn) {
      if (!tamperAlertActive) {
        tamperAlertActive = true;
        alertAcknowledged = false;
        alarmActive = true;
        updateAlarmButtonUI();
        playAlertBeep(3);
      }
    } else {
      tamperAlertActive = false;
    }

    const hasActiveDanger = movingWhileLocked || outsideZone || isAlarmOn;

    if (!hasActiveDanger) {
      alertAcknowledged = false;
      el.ackAlertBtn.classList.add("hidden");

      if (lockPending && !locked) {
        setAlertBanner(
          "warning",
          `⏳ LOCK_PENDING: Speed is ${speed.toFixed(1)} km/h (> ${SAFE_LOCK_SPEED_KMPH.toFixed(1)} km/h). Engine will lock once stopped.`
        );
      } else {
        setAlertBanner(
          "normal",
          locked
            ? `🔒 Vehicle Parked & Armed (${distM} m from base)`
            : `✅ System Normal — Live tracking active (${distM} m from base)`
        );
      }
      return;
    }

    if (alertAcknowledged) {
      el.ackAlertBtn.classList.add("hidden");
      if (lockPending && !locked) {
        setAlertBanner(
          "warning",
          `⏳ LOCK_PENDING: Speed is ${speed.toFixed(1)} km/h (> ${SAFE_LOCK_SPEED_KMPH.toFixed(1)} km/h).`
        );
      } else {
        setAlertBanner("normal", "Alert acknowledged — monitoring continues.");
      }
      return;
    }

    el.ackAlertBtn.classList.remove("hidden");

    if (movingWhileLocked) {
      setAlertBanner(
        "danger",
        `🚨 THEFT ALERT: Locked vehicle moving at ${speed.toFixed(1)} km/h (${distM} m from base)!`
      );
    } else if (outsideZone) {
      setAlertBanner(
        "danger",
        `⚠️ GEOFENCE BREACH: Vehicle is ${distM} m outside the ${geofenceRadiusM} m safe zone!`
      );
    } else if (isAlarmOn) {
      setAlertBanner("danger", "🚨 Alarm active — Buzzer alarm triggered!");
    }
  }

  // ==================== DATA PROCESSING ====================
  function processTelemetry(data) {
    if (!data || typeof data !== "object") return;

    const lat = Number(data.lat);
    const lon = Number(data.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const rawSpeed = Number(data.speed);
    const speed = Number.isFinite(rawSpeed) && rawSpeed >= 0 ? rawSpeed : 0;

    const rawSats = Number(data.sats);
    const sats = Number.isFinite(rawSats) && rawSats >= 0 ? Math.round(rawSats) : 0;

    const locked = data.locked === true || data.locked === "true";
    const lockPending = data.lock_pending === true || data.lock_pending === "true";
    const tamper = data.tamper === true || data.tamper === "true";
    const source =
      typeof data.source === "string" && data.source.trim() ? data.source.trim() : "hardware";
    const deviceId =
      typeof data.device_id === "string" && data.device_id.trim()
        ? data.device_id.trim()
        : "vehicleNode1";

    currentState = {
      device_id: deviceId,
      lat,
      lon,
      speed,
      sats,
      locked,
      lock_pending: lockPending,
      tamper,
      source
    };

    // Update header timestamp
    el.lastUpdatedText.textContent = `Updated ${formatTime24()}`;

    // Distance from base
    const distM = Math.round(haversineMeters(baseLocation.lat, baseLocation.lon, lat, lon));
    const stateTag = locked ? "LOCKED" : lockPending ? "LOCK_PENDING" : "UNLOCKED";

    // Update Map Marker, Tooltip Label & Route Trail
    vehicleMarker.setLatLng([lat, lon]);
    if (locked) {
      vehicleMarker.setIcon(buildVehicleIcon("pin-locked"));
    } else if (lockPending) {
      vehicleMarker.setIcon(buildVehicleIcon("pin-pending"));
    } else {
      vehicleMarker.setIcon(buildVehicleIcon("pin-unlocked"));
    }
    vehicleMarker.setTooltipContent(formatMarkerLabel(deviceId, speed, distM, stateTag));

    const lastPt = routeCoords[routeCoords.length - 1];
    if (!lastPt || haversineMeters(lastPt[0], lastPt[1], lat, lon) > 2) {
      routeCoords.push([lat, lon]);
      routePolyline.setLatLngs(routeCoords);
    }

    // Update Map Footer Readouts
    el.mapFooterCoords.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    el.mapFooterSats.textContent = `${sats} Sats`;
    el.mapFooterDist.textContent = `${distM} m`;

    // Update Speed KPI
    el.kpiSpeed.textContent = speed.toFixed(1);
    const pct = Math.min(100, Math.round((speed / 100) * 100));
    el.speedBarFill.style.width = `${pct}%`;

    // Update Engine State KPI
    el.kpiEngineState.classList.remove("state-unlocked", "state-pending", "state-locked");
    if (locked) {
      el.kpiEngineState.textContent = "LOCKED";
      el.kpiEngineState.classList.add("state-locked");
      el.kpiStatusSub.textContent = "Relay open — engine immobilized";
    } else if (lockPending) {
      el.kpiEngineState.textContent = "LOCK_PENDING";
      el.kpiEngineState.classList.add("state-pending");
      el.kpiStatusSub.textContent = "Waiting for speed <= 5.0 km/h";
    } else {
      el.kpiEngineState.textContent = "UNLOCKED";
      el.kpiEngineState.classList.add("state-unlocked");
      el.kpiStatusSub.textContent = "Ignition circuit active";
    }

    // Update Coordinates & Source
    el.kpiCoords.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    if (source === "manual") {
      el.kpiSource.textContent = "Source: Manual Map Click";
    } else if (source === "browser_sim") {
      el.kpiSource.textContent = "Source: Browser Simulator (No Hardware)";
    } else {
      el.kpiSource.textContent = `Source: ESP32 Hardware (${sats} sats)`;
    }

    // Update Geofence KPI
    el.kpiGeofence.innerHTML = `${distM} <small>m</small>`;
    if (distM > geofenceRadiusM) {
      el.kpiGeofenceSub.textContent = `⚠️ Outside ${geofenceRadiusM} m Safe Zone`;
      el.kpiGeofenceSub.style.color = "#f87171";
    } else {
      el.kpiGeofenceSub.textContent = `Inside ${geofenceRadiusM} m Safe Zone`;
      el.kpiGeofenceSub.style.color = "";
    }

    renderAlertState(distM, speed, locked, lockPending, tamper);
  }

  // ==================== MQTT CLIENT (WSS) ====================
  function getTopics() {
    return {
      data: `${topicPrefix}/data`,
      control: `${topicPrefix}/control`,
      status: `${topicPrefix}/status`
    };
  }

  function publishMqtt(topic, payloadStr, options = {}) {
    if (!mqttConnected || !mqttClient) return false;
    mqttClient.publish(topic, payloadStr, options);
    addLog(`PUB · ${topic}`, "tx", payloadStr);
    return true;
  }

  function updateBadge(state, label) {
    el.mqttStatusBadge.classList.remove("badge-connecting", "badge-connected", "badge-offline");
    el.mqttStatusBadge.classList.add(state);
    el.mqttStatusBadge.textContent = label;
  }

  function connectMQTT() {
    if (typeof mqtt === "undefined") {
      updateBadge("badge-offline", "MQTT Lib Offline (Local Sim)");
      addLog("MQTT.js failed to load from CDN. Local simulator mode still works.", "alert");
      return;
    }

    if (mqttClient) {
      try {
        mqttClient.end(true);
      } catch (_) {}
    }

    updateBadge("badge-connecting", "Connecting WSS...");
    const clientId = `WebDash_${Math.random().toString(16).slice(2, 10)}`;
    const topics = getTopics();

    mqttClient = mqtt.connect(BROKER_WS