# IVT Anywhere — Homey App

Homey SDK3 app (`se.anywhere.ivt`) that integrates IVT heat pumps with the Homey platform via the Bosch XMPP protocol (the same protocol used by IVT Anywhere / EasyControl gateways).

## Architecture

TypeScript (strict), compiled by `tsc` to `.homeybuild/` — the Homey CLI runs `npm run build` automatically on `homey app run/install/validate`.

```
app.ts                          # Homey App entry point
drivers/heat-pump/
  driver.ts                     # Flow card listeners, pairing (validate_device) and repair (update_credentials)
  device.ts                     # Polling, capability handlers, energy, alarms, credential switching
  pair/pair.html                # Pairing view (plain HTML/JS)
  repair/repair.html            # Repair view: new access key / password without removing the device
lib/
  bosch-xmpp/                   # XMPP client (git submodule, Bosch/IVT protocol) — plain JS, not compiled
  gateway-client.ts             # Wraps bosch-xmpp: strict reply matching, PUT, iq replies, connect timeout
  capabilities.ts               # Capabilities read straight from one endpoint each poll
  energy.ts                     # Pure: recording slots, local time, day folding, COP
  values.ts                     # Pure: numeric parsing, sensor fault markers (-3276.8 / 3276.7)
  alarm.ts                      # Pure: healthStatus → alarm, notification → flow tokens
  credentials.ts                # Pure: normalising input, classifying login errors
  reconnect.ts                  # Pure: reconnect backoff
  errorcodes.ts                 # IVT error code → title/description lookup table
test/                           # node:test unit tests for the pure lib modules
.homeycompose/
  app.json                      # App-level manifest (source of truth)
  capabilities/                 # Custom capability definitions
  flow/triggers/                # Flow trigger card definitions
locales/                        # en/sv strings for pair/repair views and errors (this.homey.__)
docs/
  rawscan.txt                   # Raw YAML dump of all API endpoints on the heat pump
```

`app.json` at root is **generated** — edit `.homeycompose/app.json` instead, then run `homey app compose` to regenerate.

## Communication Protocol

The IVT gateway (iCom NSC) speaks HTTP-over-XMPP. The `bosch-xmpp` submodule handles the XMPP transport; `lib/gateway-client.ts` replaces its `get`/`put` because the library hands a late reply to the *next* request. A 200 GET reply is only accepted when its `id` path (and `interval`, for recordings) matches the requested endpoint. Replies that carry no `id` (non-200 status, XMPP errors, bodies that fail to decrypt) cannot be attributed and go to the request in flight. Messages look like raw HTTP requests/responses tunnelled through XMPP stanzas.

- **GET** `client.get(endpoint)` → returns parsed JSON body
- **PUT** `client.put(endpoint, { value: ... })` → `{ status: 'ok' }` on 2xx; 403 means the endpoint is locked for remote writes (seen on `temperatureLevels/eco`)
- Each request gets 2 attempts with a 10 s timeout; requests are serialized
- When a whole poll gets no replies (or login fails) the session is dropped and the next login backs off: 5, 10, 20, 40, then 60 min (`lib/reconnect.ts`). Repeated logins don't revive a hung gateway and may keep it from recovering
- The gateway silently clamps out-of-range writes to the endpoint's min/max, so validate before writing
- Only one XMPP session per serial works; a second session steals the replies and can hang the gateway until the heat pump is power cycled. Never run a test script against a gateway while Homey is connected to it. If the gateway stops answering entirely (login works, no replies), rebooting the heat pump fixes it
- All communication is authenticated via serial number + access key + password (SCRAM-SHA-1 SASL)
- `isWriting` (a counter of in-flight writes) keeps read polls from colliding with writes
- Temperature endpoints report `-3276.8` (sensor open) / `3276.7` (shorted) when no sensor is connected; `parseValue()` turns these into `null`

## Available API Endpoints

Full reference in [`docs/rawscan.txt`](docs/rawscan.txt). Key endpoints:

### Domestic Hot Water (`/dhwCircuits/dhw1/`)
| Endpoint | Type | Writable | Notes |
|---|---|---|---|
| `operationMode` | stringValue | yes | `low`, `high`, `eco` |
| `actualTemp` | floatValue | no | Current DHW temp (°C) |
| `currentSetpoint` | floatValue | no | Active setpoint (°C) |
| `charge` | stringValue | yes | `start` / `stop` — triggers boost |
| `chargeDuration` | floatValue | yes | 60–2880 min |
| `singleChargeSetpoint` | floatValue | yes | 50–70 °C |
| `temperatureLevels/low` | floatValue | yes | range from the endpoint's `minValue`/`maxValue` (seen 30–46 °C) |
| `temperatureLevels/high` | floatValue | yes | range from the endpoint's `minValue`/`maxValue` (seen 30–48 °C) |
| `temperatureLevels/eco` | floatValue | yes | 30–46 °C |
| `status` | stringValue | no | `ACTIVE` / `INACTIVE` |
| `holidayMode/activated` | stringValue | no | `""`, `hm1`–`hm5` |

### Heating Circuit (`/heatingCircuits/hc1/`)
| Endpoint | Type | Writable | Notes |
|---|---|---|---|
| `temperatureRoomSetpoint` | floatValue | yes | 5–30 °C (used for target temp) |
| `manualRoomSetpoint` | floatValue | yes | 5–30 °C |
| `temporaryRoomSetpoint` | floatValue | yes | 5–30 °C, `-1` = not active |
| `roomtemperature` | floatValue | no | Measured room temp |
| `actualSupplyTemperature` | floatValue | no | Supply temp (°C) |
| `operationMode` | stringValue | yes | `manual` |
| `currentRoomSetpoint` | floatValue | no | Active setpoint |
| `pumpModulation` | floatValue | no | % |
| `status` | stringValue | no | Circuit status |
| `cooling` | refEnum | — | Cooling sub-endpoints |
| `holidayMode` | refEnum | — | Holiday mode sub-endpoints |

### Heat Sources (`/heatSources/`)
| Endpoint | Notes |
|---|---|
| `actualSupplyTemperature` | Supply line temp |
| `returnTemperature` | Return line temp |
| `flameStatus` | Burner on/off |
| `actualModulation` | % modulation |
| `workingTime` | Hours |

### System (`/system/`)
| Endpoint | Notes |
|---|---|
| `sensors/temperatures/outdoor_t1` | Outdoor temp |
| `healthStatus` | `ok` or error string — maps to `alarm_status` |
| `notifications` | Array of active error objects with `ccd` error codes |

### Energy Recordings (`/recordings/heatSources/total/energyMonitoring/`)
Appended with date string `YYYY-MM-DD`. Returns hourly `recording` array.
- `consumedEnergy` → `meter_power.last_hour_total`
- `eheater` → `meter_power.last_hour_eheater`
- `compressor` → `meter_power.last_hour_compressor`
- `outputProduced` → heat produced; `cop` = today's produced ÷ consumed (completed hours). Some units record it as all zeros; `cop` is then left empty

Energy value per slot: `recording[hour].y / recording[hour].c` (skip slots with `c == 0`). Slots are indexed by **local** hour and the date is the local date; Homey apps run in UTC, so use `localTime()` from `lib/energy.ts`. The last full hour is `now - 1h` (previous day's slot 23 just after midnight). Recordings are read once per hour, 5 minutes after the hour. Values have 1 kWh resolution on at least one unit.

`meter_power` is cumulative: completed days are folded into the stored `energy_base_kwh` one day at a time (`energy_last_date` = first day not yet folded), so downtime is caught up (up to 31 days back) and a failure resumes where it stopped. It never decreases.

### Gateway (`/gateway/`)
- `versionFirmware` — used during pairing to validate credentials
- `DateTime` — writable

## Implemented Capabilities

| Homey Capability | Maps to | R/W |
|---|---|---|
| `measure_temperature` | `/heatingCircuits/hc1/roomtemperature` — removed on units without a room sensor, added back if one appears | R |
| `target_temperature` (10–30°C, step 0.5) | `/heatingCircuits/hc1/temperatureRoomSetpoint` | R/W |
| `measure_temperature.supply` | `/heatSources/actualSupplyTemperature` | R |
| `measure_temperature.return` | `/heatSources/returnTemperature` | R |
| `measure_temperature.outdoor` | `/system/sensors/temperatures/outdoor_t1` | R |
| `measure_temperature.water` | `/dhwCircuits/dhw1/actualTemp` | R |
| `ivt_hotwater_mode` (enum: eco/high/low) | `/dhwCircuits/dhw1/operationMode` | R/W |
| `hotwater_boost` (button) | `/dhwCircuits/dhw1/charge` | W |
| `alarm_status` (boolean) | `/system/healthStatus` + `/notifications` | R |
| `meter_power.last_hour_total` | energy recordings | R |
| `meter_power.last_hour_eheater` | energy recordings | R |
| `meter_power.last_hour_compressor` | energy recordings | R |
| `meter_power` (cumulative, Energy dashboard) | energy recordings | R |
| `cop` | `outputProduced` ÷ `consumedEnergy`, today | R |

## Custom Capabilities (in `.homeycompose/capabilities/`)

- `alarm_status` — boolean sensor, not setable
- `hotwater_boost` — boolean button, setable
- `ivt_hotwater_mode` — enum picker (eco/high/low), setable
- `cop` — number sensor (2 decimals), today's coefficient of performance

## Flow Cards

- **Trigger** `alarm_status_error` — fires with tokens `code` (error codes) and `description` (code: title) when an alarm starts and again whenever the set of active codes changes (stored as `alarm_codes`)
- **Trigger** `alarm_status_ok` — fires when all errors clear
- **Condition** `hotwater_mode_is` — compares the cached `ivt_hotwater_mode` value (eco/low/high)
- **Condition** `compressor_is_running` — reads the cached `compressor_active` value
- **Action** `set_hotwater_mode` — sets eco/low/high via the `ivt_hotwater_mode` capability listener
- **Action** `extra_hot_water` — starts a DHW charge via the `hotwater_boost` capability listener
- **Action** `set_hotwater_temperature` — writes `/dhwCircuits/dhw1/temperatureLevels/{low,high}`; the allowed range is read from the endpoint before writing. `eco` is listed as writable in rawscan but the gateway answers 403 to remote writes, so it is not offered.

Device action cards live in `drivers/heat-pump/driver.flow.compose.json` (Compose adds the `device` arg automatically — don't declare it) and their run listeners are registered in `driver.ts` `onInit()`.

## Development

```bash
npm install            # also needs: git submodule update --init
npm run check          # lint + typecheck + unit tests (what CI runs, plus homey app validate)
npm run build          # tsc → .homeybuild/
npm test               # node:test via tsx

homey app validate --level publish
homey app install      # install on Homey (stays installed)
homey app compose      # regenerate app.json from .homeycompose/
```

**Never use `homey app run` against a Homey with real devices.** When the run ends (Ctrl+C or a dropped log stream) the CLI uninstalls the app, and Homey deletes all of its devices — flows, energy history and settings are lost. Use `homey app install` instead.

Settings (configured per device in Homey):
- `serial` — heat pump serial number
- `key` — access key (printed on unit)
- `password` — IVT Anywhere password
- `interval` — polling interval in seconds (10–3600, default 60)

## Homey MCP

The Homey MCP is available in this project for inspecting live device state, testing flows, and reading capability values without deploying code. Use it to verify that capability values are being set correctly.

## Conventions

- Errors from capability writes are thrown with a localized message (`errors.*` in `locales/`); reads log and continue — partial data is better than crashing
- Keep Homey-free logic in `lib/*.ts` as pure functions with tests in `test/`; `device.ts` wires them to Homey
- Homey classes use `export = Class` (Homey expects `module.exports`); device fields use `declare` so no constructor is emitted
- `updateValue()` only calls `setCapabilityValue` when the value has actually changed to avoid unnecessary Homey events
- `alarm_status` needs special handling: the raw API returns `"ok"` (no alarm) vs an error string, which must be converted to a boolean (`isAlarm()`; a missing value is ignored, not an alarm)
- Login details are changed through `device.switchCredentials()`, used by both `onSettings` and the repair flow
- The `bosch-xmpp` directory is a git submodule — do not edit it directly
