# TODO

## Firmware version in the device settings

Homey's own "Firmware version" field stays empty on the Nova Digital switches and plugs (the Sonoff
devices show it, e.g. 1.0.8). Homey fills it at pairing, apparently from the Basic cluster's
`swBuildId` (0x4000), which these Tuya firmwares do not seem to have. The app cannot write that field.

Option, not decided yet:
- Read Basic `appVersion` (0x0001), `swBuildId` (0x4000) and `dateCode` (0x0006) once at start and log
  the raw values, to learn which attributes these devices answer.
- If one is useful, show it in a read-only label setting like `device_siblings_info`, on every gang
  of the 11 drivers (same value, one physical device).
