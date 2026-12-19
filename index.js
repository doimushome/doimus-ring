"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Ring reports device categories as flat string ids; these sets are reused
// across discovery, capability mapping, polling and command handling. The ids
// are ring-client-api's RingDeviceType values, inlined here so the library is
// only required once start() actually needs it.
const CONTACT_SENSOR_TYPES = [
  "sensor.contact",
  "sensor.zone",
  "sensor.tilt",
  "sensor.glassbreak",
];
const MOTION_SENSOR_TYPES = [
  "sensor.motion",
  "motion-sensor.beams",
];
const LEAK_SENSOR_TYPES = [
  "sensor.flood-freeze",
  "sensor.water",
];
const SMOKE_SENSOR_TYPES = [
  "alarm.smoke",
  "alarm.co",
  "listener.smoke-co",
  "comp.bluejay.sensor_bluejay_wsc",
];
const BASE_STATION_TYPES = [
  "hub.redsky",
  "hub.kili",
  "security-keypad",
];
const MULTI_LEVEL_TYPES = [
  "switch.multilevel",
  "switch.multilevel.bulb",
  "switch.beams",
  "switch.multilevel.beams",
];
const SWITCH_TYPES = [
  "switch",
  "switch.transformer.beams",
];

// Ring location mode (as reported by loc.getLocationMode / onLocationMode) →
// the mode string the hub stores on the location-mode device.
const LOCATION_MODE_MAP = {
  home: "armed_home",
  away: "armed_away",
};

let ringApi = null;
let devices = new Map();
let pollTimer = null;
let savedApi = null;
let log = null;
const doorbellTimers = new Map();
const unlockTimers = new Map();
let subscriptions = [];
let cameras = [];
let commandDisposer = null;
let actionDisposer = null;
let resyncTimer = null;
let currentConfig = null;
let tokenSub = null;
let loginState = { step: "idle" };

// Ring rotates the refresh token on every authentication, so the value in
// the saved config goes stale the moment the plugin authenticates once.
// The hub gives plugins no config-write API, so the live token is kept in a
// private file beside the hub data (the same shape the Roborock and Tuya
// plugins use for their sessions) and preferred over the config value.
function dataDir() {
  return process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
}

function tokenPath() {
  return path.join(dataDir(), "doimus-ring-token.json");
}

function loadStoredToken() {
  try {
    const raw = JSON.parse(fs.readFileSync(tokenPath(), "utf8"));
    if (raw && typeof raw.refreshToken === "string" && raw.refreshToken) {
      return raw.refreshToken;
    }
  } catch (_) {
    /* no stored token yet */
  }
  return null;
}

function storeToken(refreshToken) {
  if (!refreshToken) return;
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const tmp = tokenPath() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ refreshToken }), { mode: 0o600 });
    fs.renameSync(tmp, tokenPath());
  } catch (e) {
    if (log) log("error", `Could not persist Ring token: ${e.message}`);
  }
}

function effectiveToken(config) {
  return loadStoredToken() || (config && config.refreshToken) || "";
}

// --- In-app login (the flow ring-auth-cli uses) ---------------------------
// Ring's browser OAuth rejects this WebView, but the password grant never
// needed a browser: POST email/password to the token endpoint, and when
// Ring answers 412, retry with the 2fa-code header. The hardware id must be
// stable per hub or Ring treats every login as a new device, so it derives
// from the hub's stable id (UUID v5, the same derivation the library uses
// for a systemId) instead of a fresh random value per attempt.

function hardwareIdFor(config) {
  const seed =
    (config && typeof config.hub_id === "string" && config.hub_id) ||
    `${os.hostname()}:${os.userInfo().username}`;
  const TOKEN_NS = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");
  const hash = crypto
    .createHash("sha1")
    .update(Buffer.concat([TOKEN_NS, Buffer.from(seed)]))
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function wrapToken(refreshTokenValue, hardwareId) {
  return Buffer.from(
    JSON.stringify({ rt: refreshTokenValue, hid: hardwareId }),
  ).toString("base64");
}

async function requestToken({ email, password, code }, hardwareId) {
  const res = await fetch("https://oauth.ring.com/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "2fa-support": "true",
      "2fa-code": code || "",
      "User-Agent": "android:com.ringapp",
      hardware_id: hardwareId,
    },
    body: JSON.stringify({
      client_id: "ring_official_android",
      scope: "client",
      grant_type: "password",
      username: email,
      password,
    }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function twoFaPrompt(body) {
  if (body && body.tsv_state === "totp") {
    return "Please enter the code from your authenticator app";
  }
  if (body && body.phone) {
    return `Please enter the code sent to ${body.phone} via ${body.tsv_state || "text/email"}`;
  }
  return "Please enter the code sent to your text/email";
}

// Runs the password grant. Resolves { wrapped } on success, or
// { needsCode: true, prompt } when Ring requires a 2FA code (412), so the
// caller can ask for the code and retry with it.
async function loginWithPassword(email, password, code, hardwareId) {
  const { status, body } = await requestToken(
    { email, password, code },
    hardwareId,
  );
  if (status === 412) {
    return { needsCode: true, prompt: twoFaPrompt(body) };
  }
  if (status === 400 && typeof body.error === "string" && body.error.startsWith("Verification Code")) {
    return { needsCode: true, prompt: "Invalid 2fa code entered. Please try again." };
  }
  if (!body.refresh_token) {
    if (body.error_description === "too many requests from dependency service") {
      throw new Error(
        "You have requested too many 2fa codes. Ring limits 2fa to 10 codes within 10 minutes. Please try again in 10 minutes.",
      );
    }
    throw new Error(
      body.error_description ||
        body.error ||
        `Ring sign-in failed (HTTP ${status})`,
    );
  }
  return { wrapped: wrapToken(body.refresh_token, hardwareId) };
}

function scheduleResync() {
  if (!currentConfig) return;
  if (resyncTimer) clearTimeout(resyncTimer);
  resyncTimer = setTimeout(async () => {
    resyncTimer = null;
    try {
      stopPlugin();
      await startPlugin(currentConfig, savedApi);
    } catch (e) {
      if (log) log("error", `Ring resync failed: ${e.message}`);
    }
  }, 500);
  resyncTimer.unref();
}

function stopPlugin() {
  if (commandDisposer) {
    commandDisposer();
    commandDisposer = null;
  }
  if (actionDisposer) {
    actionDisposer();
    actionDisposer = null;
  }
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  if (resyncTimer) {
    clearTimeout(resyncTimer);
    resyncTimer = null;
  }
  for (const sub of subscriptions) {
    try {
      sub.unsubscribe();
    } catch (e) {
      if (log) log("debug", `Unsubscribe error: ${e.message}`);
    }
  }
  subscriptions = [];
  if (tokenSub) {
    try {
      tokenSub.unsubscribe();
    } catch (_) {
      /* already gone */
    }
    tokenSub = null;
  }
  if (ringApi) {
    ringApi.disconnect();
    ringApi = null;
  }
  loginState = { step: "idle" };
  for (const timer of doorbellTimers.values()) clearTimeout(timer);
  doorbellTimers.clear();
  for (const timer of unlockTimers.values()) clearTimeout(timer);
  unlockTimers.clear();
  devices.clear();
  cameras = [];
}

// Battery level and low battery flag, shared by every battery powered device.
function batteryState(data) {
  return {
    battery: data?.batteryLevel ?? 100,
    battery_low: data?.batteryStatus === "low",
  };
}

// Capability tables
//
// One entry per Ring device kind: the device type the host registers, the
// capabilities it exposes and the parser that turns Ring data into the
// matching state. Registration, polling and the per-device onData
// subscription all read the same entry, so a device's declared capabilities
// and its published state can no longer drift apart.
//
// `parse` returns the state published by the poll and by the onData
// subscription. `initial` returns the state a device is seeded with at
// registration only: values driven by events or commands, which the poll
// must not overwrite.
const DEVICE_SPECS = {
  camera: {
    type: "camera",
    caps: (cam, cfg) => {
      const caps = ["video"];
      if (!cfg.hideCameraMotionSensor) caps.push("motion");
      if (cam.hasBattery) caps.push("battery", "battery_low");
      if (cam.hasLight && !cfg.hideCameraLight) caps.push("on");
      if (cam.hasSiren && !cfg.hideCameraSirenSwitch) caps.push("active");
      if (cam.hasInHomeDoorbell) caps.push("active");
      if (cam.isDoorbot) caps.push("doorbell");
      return caps;
    },
    parse: (cam, cfg) => {
      const state = {};
      if (cam.hasBattery) {
        state.battery = cam.batteryLevel ?? 100;
        state.battery_low = cam.hasLowBattery ?? false;
      }
      if (cam.hasLight && !cfg.hideCameraLight) {
        state.on = cam.data?.led_status === "on";
      }
      if (cam.hasSiren && !cfg.hideCameraSirenSwitch) {
        state.active = Boolean(cam.data?.siren_status?.seconds_remaining);
      } else if (cam.hasInHomeDoorbell) {
        state.active = cam.data?.settings?.chime_settings?.enabled ?? false;
      }
      return state;
    },
    // Motion and the doorbell are published by the camera's event
    // subscriptions, never by the poll, so they are only seeded here.
    initial: (cam, cfg) => {
      const state = {};
      if (!cfg.hideCameraMotionSensor) state.motion = false;
      if (cam.isDoorbot) state.doorbell = false;
      return state;
    },
  },
  cameraLight: {
    type: "light",
    caps: ["on"],
    parse: (cam) => ({ on: cam.data?.led_status === "on" }),
  },
  cameraSiren: {
    type: "siren",
    idKind: "switch",
    caps: ["on"],
    parse: (cam) => ({ on: Boolean(cam.data?.siren_status?.seconds_remaining) }),
  },
  chime: {
    type: "switch",
    caps: ["active"],
    parse: (chime) => ({ active: !chime.data?.do_not_disturb?.seconds_left }),
  },
  intercom: {
    type: "doorbell",
    caps: (intercom) => [
      "doorbell",
      "unlock",
      "battery",
      "battery_low",
      ...(intercom.deviceType !== "intercom_handset_audio" ? ["video"] : []),
    ],
    parse: (intercom) => ({
      battery: intercom.batteryLevel ?? 100,
      battery_low: intercom.isOffline,
    }),
    // The ding and unlock events publish these; the poll must not overwrite
    // them.
    initial: () => ({ doorbell: false, locked: true }),
  },
  lock: {
    type: "lock",
    caps: ["locked", "battery", "battery_low"],
    parse: (dev) => ({
      locked: dev.data?.locked === "locked" || dev.data?.locked === true,
      ...batteryState(dev.data),
    }),
  },
  switch: {
    type: "switch",
    caps: ["on"],
    parse: (dev) => ({ on: dev.data?.on === true }),
  },
  waterValve: {
    type: "valve",
    idKind: "switch",
    caps: ["on"],
    parse: (dev) => ({ on: dev.data?.on === true }),
  },
  dimmableLight: {
    type: "light",
    caps: ["on", "brightness"],
    parse: (dev) => ({
      on: dev.data?.on === true,
      brightness: Math.round((dev.data?.level ?? 1) * 100),
    }),
  },
  plainLight: {
    type: "light",
    caps: ["on"],
    parse: (dev) => ({ on: dev.data?.on === true }),
  },
  fan: {
    type: "fan",
    caps: ["on", "rotation_speed"],
    parse: (dev) => ({
      on: dev.data?.on === true,
      rotation_speed: Math.round((dev.data?.level ?? 0) * 100),
    }),
  },
  thermostat: {
    type: "air_conditioner",
    caps: ["temperature", "target_temp", "heating_state", "heating_mode"],
    parse: (dev) => ({
      temperature: dev.data?.temperature ?? dev.data?.celsius ?? 0,
      target_temp: dev.data?.setPoint ?? 20,
    }),
    // Heating state and mode are command driven; the poll must not reset them.
    initial: () => ({ heating_state: 0, heating_mode: 0 }),
  },
  contactSensor: {
    type: "sensor",
    caps: ["contact", "battery", "battery_low"],
    parse: (dev) => ({
      contact: dev.data?.faulted === true,
      ...batteryState(dev.data),
    }),
  },
  motionSensor: {
    type: "sensor",
    caps: ["motion", "battery", "battery_low"],
    parse: (dev) => ({
      motion: dev.data?.faulted === true,
      ...batteryState(dev.data),
    }),
  },
  leakSensor: {
    type: "sensor",
    caps: ["leak", "battery", "battery_low"],
    parse: (dev) => ({
      leak: dev.data?.faulted === true,
      ...batteryState(dev.data),
    }),
  },
  freezeSensor: {
    type: "sensor",
    caps: ["active", "battery", "battery_low"],
    parse: (dev) => ({
      active: dev.data?.faulted === true,
      ...batteryState(dev.data),
    }),
  },
  temperatureSensor: {
    type: "sensor",
    caps: ["temperature", "battery", "battery_low"],
    parse: (dev) => ({
      temperature: dev.data?.celsius ?? 0,
      ...batteryState(dev.data),
    }),
  },
  smokeSensor: {
    type: "sensor",
    caps: ["smoke", "battery", "battery_low"],
    parse: (dev) => ({
      smoke: dev.data?.alarmStatus === "active",
      ...batteryState(dev.data),
    }),
  },
  baseStation: {
    type: "sensor",
    idKind: "sensor",
    caps: ["battery", "battery_low"],
    parse: (dev) => batteryState(dev.data),
  },
  securityPanel: {
    type: "alarm_panel",
    idKind: "sensor",
    caps: (dev, cfg) => (cfg.hideAlarmSirenSwitch ? ["mode"] : ["mode", "active"]),
    parse: (dev, cfg) => {
      const state = { mode: "disarmed" };
      if (dev.data?.mode === "some") state.mode = "armed_home";
      else if (dev.data?.mode === "all") state.mode = "armed_away";
      else if (dev.data?.mode === "night") state.mode = "armed_night";
      if (cfg.hideAlarmSirenSwitch) return state;
      const alarmState = dev.data?.alarmInfo?.state;
      state.active =
        alarmState === "burglar-alarm" || alarmState === "fire-alarm";
      return state;
    },
    initial: (dev, cfg) =>
      cfg.hideAlarmSirenSwitch
        ? { mode: "disarmed" }
        : { mode: "disarmed", active: false },
  },
};

// Ring device type → capability table entry.
function specFor(deviceType) {
  if (CONTACT_SENSOR_TYPES.includes(deviceType)) return DEVICE_SPECS.contactSensor;
  if (MOTION_SENSOR_TYPES.includes(deviceType)) return DEVICE_SPECS.motionSensor;
  if (LEAK_SENSOR_TYPES.includes(deviceType)) return DEVICE_SPECS.leakSensor;
  if (deviceType === "sensor.freeze") return DEVICE_SPECS.freezeSensor;
  if (deviceType === "sensor.temperature") return DEVICE_SPECS.temperatureSensor;
  if (SMOKE_SENSOR_TYPES.includes(deviceType)) return DEVICE_SPECS.smokeSensor;
  if (deviceType === "security-panel") return DEVICE_SPECS.securityPanel;
  if (BASE_STATION_TYPES.includes(deviceType)) return DEVICE_SPECS.baseStation;
  if (/^lock($|\.)/.test(deviceType)) return DEVICE_SPECS.lock;
  if (deviceType === "switch") return DEVICE_SPECS.switch;
  if (deviceType === "valve.water") return DEVICE_SPECS.waterValve;
  if (deviceType === "switch.multilevel") return DEVICE_SPECS.fan;
  if (deviceType === "temperature-control.thermostat")
    return DEVICE_SPECS.thermostat;
  if (MULTI_LEVEL_TYPES.includes(deviceType)) return DEVICE_SPECS.dimmableLight;
  if (
    deviceType === "switch.transformer.beams" ||
    deviceType === "group.light-group.beams"
  )
    return DEVICE_SPECS.plainLight;
  return null;
}

// The capabilities and the registration state of a device.
function specState(spec, dev, cfg) {
  const caps = typeof spec.caps === "function" ? spec.caps(dev, cfg) : spec.caps;
  const state = {
    ...spec.parse(dev, cfg),
    ...(spec.initial ? spec.initial(dev, cfg) : {}),
  };
  return { caps, state };
}

// Pulse a doorbell device: report `doorbell: true`, then reset to false after
// 5s so the hub sees a clean edge for every press.
function pulseDoorbell(did, api) {
  if (doorbellTimers.has(did)) clearTimeout(doorbellTimers.get(did));
  api.updateDeviceState(did, { doorbell: true });
  doorbellTimers.set(
    did,
    setTimeout(() => {
      api.updateDeviceState(did, { doorbell: false });
      doorbellTimers.delete(did);
    }, 5000),
  );
}

// The intercom only reports unlock events, never a resting lock state. Emit
// `locked: false` briefly and restore it, so the hub sees a clean edge to alert
// on ("Door unlocked") and the next unlock is a fresh edge again.
function markUnlocked(did, api) {
  if (unlockTimers.has(did)) clearTimeout(unlockTimers.get(did));
  api.updateDeviceState(did, { locked: false });
  unlockTimers.set(
    did,
    setTimeout(() => {
      if (devices.has(did)) api.updateDeviceState(did, { locked: true });
      unlockTimers.delete(did);
    }, 5000),
  );
}

function makeDeviceId(zid, suffix = "") {
  return `ring-${zid}${suffix ? "-" + suffix : ""}`;
}

// Declarative UI descriptors — rendered generically by the mobile app.
function alarmModeDescriptor() {
  return {
    ui: {
      sections: [
        {
          title: "Alarm",
          rows: [
            {
              type: "segment",
              key: "mode",
              label: "Mode",
              options: [
                { value: "disarmed", label: "Disarmed" },
                { value: "armed_home", label: "Home" },
                { value: "armed_away", label: "Away" },
                { value: "armed_night", label: "Night" },
              ],
            },
          ],
        },
      ],
    },
  };
}

function buildAlarmDescriptor(type, caps) {
  if (type === "air_conditioner") {
    return {
      ui: {
        sections: [
          {
            title: "Air conditioner",
            rows: [
              {
                type: "segment",
                key: "heating_mode",
                label: "Mode",
                options: [
                  { value: 0, label: "Off" },
                  { value: 1, label: "Heat" },
                  { value: 2, label: "Cool" },
                  { value: 3, label: "Aux" },
                ],
              },
              {
                type: "stepper",
                key: "target_temp",
                label: "Target temperature",
                step: 0.5,
                unit: "celsius",
              },
              {
                type: "value",
                key: "temperature",
                label: "Temperature",
                unit: "celsius",
              },
            ],
          },
        ],
      },
    };
  }
  if ((type === "sensor" || type === "alarm_panel") && caps.includes("mode")) {
    return alarmModeDescriptor();
  }
  return undefined;
}

async function syncDevices(cfg, api) {
  try {
    const locations = await ringApi.getLocations();
    cameras = [];
    const seen = new Set();

    for (const loc of locations) {
      if (cfg.locationIds?.length && !cfg.locationIds.includes(loc.id))
        continue;
      log("info", `Syncing: ${loc.name}`);

      for (const cam of loc.cameras) {
        cameras.push(cam);
        if (cfg.hideDeviceIds?.includes(makeDeviceId(cam.id))) continue;
        const { caps, state } = specState(DEVICE_SPECS.camera, cam, cfg);
        const did = makeDeviceId(cam.id, "cam");
        seen.add(did);
        if (!devices.has(did)) {
          api.registerDevice({
            id: did,
            name: `${cam.name}`,
            type: "camera",
            capabilities: caps,
            state,
          });
          log("info", `Registered camera: ${cam.name}`);
        }
        devices.set(did, {
          device: cam,
          type: "camera",
          spec: DEVICE_SPECS.camera,
        });
        if (cam.hasLight && !cfg.hideCameraLight) {
          const ldid = makeDeviceId(cam.id, "light");
          seen.add(ldid);
          if (!devices.has(ldid)) {
            const light = specState(DEVICE_SPECS.cameraLight, cam, cfg);
            api.registerDevice({
              id: ldid,
              name: `${cam.name} Light`,
              type: "light",
              capabilities: light.caps,
              state: light.state,
            });
          }
          devices.set(ldid, {
            device: cam,
            type: "camera-light",
            spec: DEVICE_SPECS.cameraLight,
          });
        }
        if (cam.hasSiren && !cfg.hideCameraSirenSwitch) {
          const sdid = makeDeviceId(cam.id, "siren");
          seen.add(sdid);
          if (!devices.has(sdid)) {
            const siren = specState(DEVICE_SPECS.cameraSiren, cam, cfg);
            api.registerDevice({
              id: sdid,
              name: `${cam.name} Siren`,
              type: "siren",
              capabilities: siren.caps,
              state: siren.state,
            });
          }
          devices.set(sdid, {
            device: cam,
            type: "camera-siren",
            spec: DEVICE_SPECS.cameraSiren,
          });
        }
      }

      for (const chime of loc.chimes) {
        const did = makeDeviceId(chime.id, "chime");
        seen.add(did);
        if (!devices.has(did)) {
          const { caps, state } = specState(DEVICE_SPECS.chime, chime, cfg);
          api.registerDevice({
            id: did,
            name: `${chime.name}`,
            type: "switch",
            capabilities: caps,
            state,
          });
        }
        devices.set(did, {
          device: chime,
          type: "chime",
          spec: DEVICE_SPECS.chime,
        });
      }

      for (const intercom of loc.intercoms) {
        const did = makeDeviceId(intercom.id, "intercom");
        seen.add(did);
        if (!devices.has(did)) {
          const { caps, state } = specState(DEVICE_SPECS.intercom, intercom, cfg);
          api.registerDevice({
            id: did,
            name: `${intercom.name}`,
            type: "doorbell",
            capabilities: caps,
            state,
            metadata: {
              ui: {
                sections: [
                  {
                    title: "Intercom",
                    rows: [
                      { type: "button", key: "unlock", label: "Unlock" },
                      { type: "value", key: "battery", label: "Battery", unit: "%" },
                    ],
                  },
                ],
              },
            },
          });
          log("info", `Registered intercom: ${intercom.name}`);
        }
        devices.set(did, {
          device: intercom,
          type: "intercom",
          spec: DEVICE_SPECS.intercom,
        });
      }

      if (loc.hasHubs) {
        try {
          const alarmDevices = await loc.getDevices();
          for (const dev of alarmDevices) {
            if (cfg.hideDeviceIds?.includes(makeDeviceId(dev.id))) continue;
            const spec = specFor(dev.deviceType);
            if (!spec) continue;
            if (
              (spec.idKind ?? spec.type) === "sensor" &&
              dev.data?.status === "disabled"
            )
              continue;

            const did = makeDeviceId(dev.id, spec.idKind ?? spec.type);
            seen.add(did);
            if (!devices.has(did)) {
              const { caps, state } = specState(spec, dev, cfg);
              api.registerDevice({
                id: did,
                name: dev.name,
                type: spec.type,
                capabilities: caps,
                state,
                metadata: buildAlarmDescriptor(spec.type, caps),
              });
              log("info", `Registered ${spec.type}: ${dev.name}`);
            }
            devices.set(did, {
              device: dev,
              type: spec.type,
              spec,
              location: loc,
            });
          }
        } catch (e) {
          log("error", `Alarm device sync failed: ${e.message}`);
        }
      }

      if (await loc.supportsLocationModeSwitching()) {
        const mdid = makeDeviceId(loc.id, "mode");
        seen.add(mdid);
        if (!devices.has(mdid)) {
          api.registerDevice({
            id: mdid,
            name: `${loc.name} Mode`,
            type: "sensor",
            capabilities: ["mode"],
            state: { mode: "disarmed" },
            metadata: alarmModeDescriptor(),
          });
        }
        devices.set(mdid, { location: loc, type: "location-mode" });
      }
    }

    const staleIds = [...devices.keys()].filter((did) => !seen.has(did));
    for (const did of staleIds) {
      devices.delete(did);
      log("info", `Removed stale: ${did}`);
    }
    return locations;
  } catch (e) {
    log("error", `Sync failed: ${e.message}`);
    return [];
  }
}

// Publish the state of every device from the capability table, so the poll
// and the per-device onData subscription publish identical state.
async function pollStates(cfg, api) {
  for (const [did, info] of devices) {
    try {
      const spec = info.spec;
      if (!spec) continue;
      const updates = spec.parse(info.device, cfg);
      if (Object.keys(updates).length) api.updateDeviceState(did, updates);
    } catch (e) {
      log("debug", `Poll error ${did}: ${e.message}`);
    }
  }
}

async function handleCommand(deviceId, key, value, api) {
  const info = devices.get(deviceId);
  if (!info) return;

  try {
    if (info.type === "camera") {
      const cam = info.device;
      if (key === "on" && cam.hasLight) {
        await cam.setLight(value);
        api.updateDeviceState(deviceId, { on: value });
      } else if (key === "active" && cam.hasSiren) {
        await cam.setSiren(value);
        api.updateDeviceState(deviceId, { active: value });
      }
    } else if (info.type === "camera-light") {
      if (key === "on") {
        await info.device.setLight(value);
        api.updateDeviceState(deviceId, { on: value });
      }
    } else if (info.type === "camera-siren") {
      if (key === "on") {
        await info.device.setSiren(value);
        api.updateDeviceState(deviceId, { on: value });
      }
    } else if (info.type === "chime") {
      if (key === "active") {
        if (value) await info.device.clearSnooze();
        else await info.device.snooze(1440);
        api.updateDeviceState(deviceId, { active: value });
      }
    } else if (info.type === "intercom") {
      if (key === "unlock" && value) {
        await info.device.unlock();
        markUnlocked(deviceId, api);
      }
    } else if (info.type === "location-mode") {
      const map = {
        disarmed: "disarmed",
        armed_home: "home",
        armed_away: "away",
        armed_night: "home",
      };
      await info.location.setLocationMode(map[value] || "disarmed");
      api.updateDeviceState(deviceId, { mode: value });
    } else if (info.device?.deviceType === "security-panel") {
      if (key === "mode") {
        const map = {
          disarmed: "none",
          armed_home: "some",
          armed_away: "all",
          armed_night: "night",
        };
        await info.location.setAlarmMode(map[value] || "none");
        api.updateDeviceState(deviceId, { mode: value });
      } else if (key === "active") {
        if (value) await info.location.soundSiren();
        else await info.location.silenceSiren();
        api.updateDeviceState(deviceId, { active: value });
      }
    } else if (info.type === "lock" && key === "locked") {
      if (value) {
        await info.device.sendCommand("lock.lock");
        api.updateDeviceState(deviceId, { locked: true });
      } else {
        await info.device.sendCommand("lock.unlock");
        api.updateDeviceState(deviceId, { locked: false });
      }
    } else if (
      key === "on" &&
      (SWITCH_TYPES.includes(info.device?.deviceType) || info.type === "valve")
    ) {
      await info.device.sendCommand("switch.on", { value });
      api.updateDeviceState(deviceId, { on: value });
    } else if (MULTI_LEVEL_TYPES.includes(info.device?.deviceType)) {
      if (key === "on") {
        await info.device.sendCommand("switch.on", { value });
        api.updateDeviceState(deviceId, { on: value });
      } else if (key === "brightness") {
        await info.device.sendCommand("switch.level", { level: value / 100 });
        api.updateDeviceState(deviceId, { brightness: value });
      } else if (key === "rotation_speed") {
        await info.device.sendCommand("switch.level", { level: value / 100 });
        api.updateDeviceState(deviceId, { rotation_speed: value });
      }
    } else if (info.device?.deviceType === "temperature-control.thermostat") {
      if (key === "target_temp") {
        await info.device.sendCommand("thermostat.set-point", {
          setPoint: value,
        });
        api.updateDeviceState(deviceId, { target_temp: value });
      } else if (key === "heating_mode") {
        const modeMap = { 0: "off", 1: "heat", 2: "cool", 3: "aux" };
        await info.device.sendCommand("thermostat.mode", {
          mode: modeMap[value] || "off",
        });
        api.updateDeviceState(deviceId, { heating_mode: value });
      }
    }
  } catch (e) {
    log("error", `Command failed ${deviceId}: ${e.message}`);
  }
}

async function startPlugin(config, api) {
  savedApi = api;
  currentConfig = config;
  log = (level, msg) => api.log(level, `[Ring] ${msg}`);
  const { RingApi } = require("ring-client-api");
  // Token only: the email/password used to mint it live in memory during
  // sign-in and are never read back from config, so a saved password can
  // never authenticate anything.
  ringApi = new RingApi({
    refreshToken: effectiveToken(config),
    cameraStatusPollingSeconds: config.cameraStatusPollingSeconds || 20,
    avoidSnapshotBatteryDrain: config.avoidSnapshotBatteryDrain || false,
  });

  tokenSub = ringApi.onRefreshTokenUpdated.subscribe(
    ({ newRefreshToken }) => {
      if (newRefreshToken && newRefreshToken !== loadStoredToken()) {
        storeToken(newRefreshToken);
        log("info", "Ring refresh token updated");
      }
    },
  );

  commandDisposer = api.onCommand((deviceId, key, value) => {
    handleCommand(deviceId, key, value, api).catch((e) =>
      log("error", `Command error: ${e.message}`),
    );
  });

  actionDisposer = api.onAction(async (action, params = {}) => {
    if (action === "ring.login") {
      const email = String(params.email || "").trim();
      const password = String(params.password || "");
      if (!email || !password) {
        return {
          ok: false,
          message: "Enter your Ring email and password, then tap Sign in.",
        };
      }
      try {
        const hardwareId = hardwareIdFor(currentConfig || config);
        const result = await loginWithPassword(
          email,
          password,
          "",
          hardwareId,
        );
        if (result.needsCode) {
          loginState = { step: "awaiting_code", email, password, hardwareId };
          return { ok: false, needsCode: true, message: result.prompt };
        }
        loginState = { step: "idle" };
        storeToken(result.wrapped);
        log("info", "Ring signed in with email and password");
        scheduleResync();
        return {
          ok: true,
          message: "Signed in — Ring devices are connecting.",
        };
      } catch (e) {
        return { ok: false, message: `Ring sign-in failed: ${e.message}` };
      }
    }
    if (action === "ring.status") {
      const hasToken = Boolean(effectiveToken(currentConfig || config));
      if (hasToken && devices.size > 0) {
        return { state: "linked", deviceCount: devices.size };
      }
      return { state: "waiting" };
    }
    if (action === "ring.loginCode") {
      const code = String(params.code || "").trim();
      if (loginState.step !== "awaiting_code") {
        return {
          ok: false,
          message: "Sign in with your email and password first.",
        };
      }
      if (!code) {
        return { ok: false, message: "Enter the 2FA code Ring sent you." };
      }
      try {
        const result = await loginWithPassword(
          loginState.email,
          loginState.password,
          code,
          loginState.hardwareId,
        );
        if (result.needsCode) {
          return { ok: false, needsCode: true, message: result.prompt };
        }
        loginState = { step: "idle" };
        storeToken(result.wrapped);
        log("info", "Ring signed in with email, password and 2FA code");
        scheduleResync();
        return {
          ok: true,
          message: "Signed in — Ring devices are connecting.",
        };
      } catch (e) {
        return { ok: false, message: `Ring sign-in failed: ${e.message}` };
      }
    }
    if (action === "testConfig") {
      const hasToken = Boolean(effectiveToken(currentConfig || config));
      return hasToken
        ? { ok: true, message: "Ring sign-in ready." }
        : {
            ok: false,
            message:
              "No Ring sign-in yet — sign in with your email and password above, or paste a refresh token.",
          };
    }
    throw new Error(`unknown action: ${action}`);
  });

  const locations = await syncDevices(config, api);
  await pollStates(config, api);

  const interval = (config.cameraStatusPollingSeconds || 20) * 1000;
  pollTimer = setInterval(() => {
    pollStates(config, api).catch((e) =>
      log("error", `Poll: ${e.message}`),
    );
  }, interval);
  pollTimer.unref();

  // ring-client-api v14: motion/doorbell events live on RingCamera, and
  // location mode on Location, not on RingApi.
  for (const cam of cameras) {
    if (config.hideDeviceIds?.includes(makeDeviceId(cam.id))) continue;
    if (cam.onMotionDetected && !config.hideCameraMotionSensor) {
      const sub = cam.onMotionDetected.subscribe((detected) => {
        try {
          const did = makeDeviceId(cam.id, "cam");
          if (devices.has(did)) {
            api.updateDeviceState(did, { motion: detected });
          }
        } catch (err) {
          log("error", "Motion detected handler error: " + err.message);
        }
      });
      subscriptions.push(sub);
    }
    if (cam.onDoorbellPressed) {
      const sub = cam.onDoorbellPressed.subscribe(() => {
        try {
          const did = makeDeviceId(cam.id, "cam");
          if (devices.has(did)) pulseDoorbell(did, api);
        } catch (err) {
          log("error", "Doorbell pressed handler error: " + err.message);
        }
      });
      subscriptions.push(sub);
    }
  }

  // Alarm devices (sensors, locks, switches, lights, panel) publish data
  // updates over Ring's socket; subscribe so contact/motion/etc. reflect
  // instantly instead of waiting for the next poll. The poll stays as a
  // fallback and guardUpdate keeps both paths idempotent.
  for (const [did, info] of devices) {
    const dev = info.device;
    if (!info.location || !dev || typeof dev.onData?.subscribe !== "function")
      continue;
    const spec = info.spec;
    const sub = dev.onData.subscribe((data) => {
      try {
        // The event carries a fresh data payload for the device.
        const updates = spec.parse({ data }, config);
        if (updates) api.updateDeviceState(did, updates);
      } catch (err) {
        log("error", `Device data handler error ${did}: ${err.message}`);
      }
    });
    subscriptions.push(sub);
  }

  for (const loc of locations) {
    if (config.locationIds?.length && !config.locationIds.includes(loc.id))
      continue;
    for (const intercom of loc.intercoms) {
      if (intercom.onDing) {
        const sub = intercom.onDing.subscribe(() => {
          try {
            const did = makeDeviceId(intercom.id, "intercom");
            log("info", `Intercom ding event received: ${intercom.name}`);
            if (devices.has(did)) pulseDoorbell(did, api);
          } catch (err) {
            log("error", "Intercom ding handler error: " + err.message);
          }
        });
        subscriptions.push(sub);
      }
      if (intercom.onUnlocked) {
        const sub = intercom.onUnlocked.subscribe(() => {
          try {
            const did = makeDeviceId(intercom.id, "intercom");
            log("info", `Intercom unlock event received: ${intercom.name}`);
            if (devices.has(did)) markUnlocked(did, api);
            else log("warn", `Intercom unlock for unregistered device: ${did}`);
          } catch (err) {
            log("error", "Intercom unlocked handler error: " + err.message);
          }
        });
        subscriptions.push(sub);
      }
      log(
        "info",
        `Intercom push subscriptions active: ${intercom.name} ` +
          `(ding=${Boolean(intercom.onDing)}, unlock=${Boolean(intercom.onUnlocked)})`,
      );
    }
    if (!loc.onLocationMode) continue;
    const sub = loc.onLocationMode.subscribe((mode) => {
      try {
        const did = makeDeviceId(loc.id, "mode");
        if (devices.has(did)) {
          api.updateDeviceState(did, { mode: LOCATION_MODE_MAP[mode] || mode });
        }
      } catch (err) {
        log("error", "Location mode change handler error: " + err.message);
      }
    });
    subscriptions.push(sub);
  }
}

module.exports = {
  start: startPlugin,

  stop: stopPlugin,

  async setConfig(cfg) {
    stopPlugin();
    await startPlugin(cfg, savedApi);
  },
};
