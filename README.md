# doimus-ring

Doimus native plugin for Ring devices. Supports Ring doorbells, cameras, alarm system, smart lighting, and third-party sensors connected via Ring Alarm.

> **Note:** Video streaming is not supported in Doimus v1. Cameras expose motion detection, light control, siren, and doorbell events only.

## Setup

1. A Ring account.
2. Sign in once: open the plugin config in the app, enter your Ring email and password, and tap **Sign in** under the password field (this is the same flow `ring-auth-cli` uses — no browser). If Ring asks for a two-step code, enter it under **2FA code** and tap **Sign in** again. The plugin exchanges it for a token, keeps rotated tokens on the hub, and your password is stored encrypted on the hub only.
   Alternatively, generate a refresh token with `npx -p ring-client-api ring-auth-cli` and paste it into the Refresh Token field. See [Refresh Tokens Wiki](https://github.com/dgreif/ring/wiki/Refresh-Tokens) for details.

## Config

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `email` / `password` | string | — | Ring account sign-in (password stored encrypted on the hub) |
| `code2fa` | string | — | Two-step code, only when Ring asks for one during sign-in |
| `refreshToken` | string | — | Ring API refresh token (alternative to email/password sign-in) |
| `cameraStatusPollingSeconds` | integer | `20` | Polling interval for camera/chime status |
| `avoidSnapshotBatteryDrain` | boolean | `false` | Minimize battery camera polling |
| `hideCameraLight` | boolean | `false` | Hide light controls for cameras |
| `hideCameraMotionSensor` | boolean | `false` | Hide motion sensors for cameras |
| `hideCameraSirenSwitch` | boolean | `false` | Hide siren switch for cameras |
| `hideAlarmSirenSwitch` | boolean | `false` | Hide alarm siren switch |
| `hideDeviceIds` | string[] | `[]` | Array of device IDs to hide |
| `locationIds` | string[] | `[]` | Only include these locations (empty = all) |

## Devices

| Ring Device | Doimus Type | Capabilities |
|---|---|---|
| Camera / Doorbell | `camera` | `video`, `motion`, `doorbell`, `on` (light), `active` (siren), `battery`, `battery_low` |
| Intercom (video) | `doorbell` | `video`, `doorbell`, `unlock`, `battery`, `battery_low` |
| Intercom (audio) | `doorbell` | `doorbell`, `unlock`, `battery`, `battery_low` |
| Camera Light | `light` | `on` |
| Camera Siren | `siren` | `on` |
| Chime | `switch` | `active` (do not disturb) |
| Security Panel | `alarm_panel` | `mode`, `active` |
| Contact/Motion/Leak/Freeze/Temp Sensor | `sensor` | `contact`/`motion`/`leak`/`active`/`temperature`, `battery`, `battery_low` |
| Smoke/CO Alarm | `sensor` | `smoke`, `battery`, `battery_low` |
| Lock | `lock` | `locked`, `battery`, `battery_low` |
| Switch / Outlet | `switch`/`outlet` | `on` |
| Water Valve | `valve` | `on` |
| Multi-level Switch / Bulb / Beams | `light` | `on`, `brightness` |
| Fan | `fan` | `on`, `rotation_speed` |
| Thermostat | `air_conditioner` | `temperature`, `target_temp`, `heating_state`, `heating_mode` |
| Location Mode | `sensor` | `mode` |

Based on [ring-client-api](https://github.com/dgreif/ring) by Dustin Greif (MIT).

## License

MIT — see [LICENSE.md](./LICENSE.md).
