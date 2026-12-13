'use strict';

/**
 * @file SmartPlugBase.js
 * @description Smart Plug with Energy Metering (TS011F / TS0121)
 * Manufacturers: _TZ3000_88iqnhvd, _TZ3000_okaz9tjs
 */

const { CLUSTER } = require('zigbee-clusters');
const { TuyaZclBase } = require('./TuyaZclBase');
const { FrameMiddleware, FRAME_PRIORITY } = require('./FrameMiddleware');
const { isDeviceUnreachable } = require('./errorUtils');
const { isOwnWriteEcho } = require('./ownWrites');
const {
  normalizePowerOnState, normalizeIndicatorMode,
  powerOnSettingsPatch, indicatorSettingsPatch,
} = require('./ZclOnOffSettings');
const {
  SMART_PLUG_POLL_MIN_MS,
  SMART_PLUG_POLL_MAX_MS,
  SMART_PLUG_VOLTAGE_POLL_EVERY,
  SMART_PLUG_ENERGY_POLL_EVERY,
  ONOFF_REPORT_MAX_INTERVAL_S,
  APP_VERSION,
} = require('./constants');

const ENDPOINT_ID = 1;
const METERING_DIVISOR = 100.0;
const CURRENT_DIVISOR  = 1000;
const DEBOUNCE_TIME    = 500;
const POLL_MIN           = SMART_PLUG_POLL_MIN_MS;   // default poll period (ms)
const POLL_INTERVAL_RANGE = { min: 60, max: 3600, fallback: POLL_MIN / 1000 }; // seconds

/** Parse `value` as an integer clamped to [min, max]; `fallback` when it is not a number. */
function clampNumber(value, { min, max, fallback }) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
const POLL_MAX           = SMART_PLUG_POLL_MAX_MS;   // offline backoff cap (ms)
const VOLTAGE_POLL_DIVISOR = SMART_PLUG_VOLTAGE_POLL_EVERY;
const ENERGY_POLL_DIVISOR  = SMART_PLUG_ENERGY_POLL_EVERY;
// A poll is skipped while an electrical report arrived within this window. Sized for the base
// smartplug driver (activePower/rmsCurrent maxInterval 300 s): a plug that reports never needs
// the poll, and one that stops reporting falls back to polling within one window. smartplug_3
// reports at most every 1800 s, so it keeps polling between its reports - which is intended.
const REPORT_FRESH_MS = 330 * 1000;
// Even while reports keep polls skipped, run one full poll at least this often: only power and
// current mark reports as fresh, so this re-reads onOff (a lost onOff report would otherwise
// freeze the relay state) and rmsVoltage (smartplug_2 computes V x A with it).
const FULL_POLL_MAX_AGE_MS = 30 * 60 * 1000;
// activePower vs V x A sanity check for drivers that trust activePower. Seen once on okaz9tjs
// (2026-12-06 22:12:24, Cafeteira): activePower=3 W with rmsCurrent=3.202 A at 129 V, while every
// other loaded reading had a power factor of 0.75-0.93 - the two registers were sampled at
// different moments of a load change. Such a read is not shown; power is read again shortly.
const IMPLAUSIBLE_MIN_CURRENT_A = 0.3;
const IMPLAUSIBLE_MAX_RATIO = 0.2;
const IMPLAUSIBLE_REREAD_MS = 2000;
// While polls are skipped, the kWh is still read when no metering report came for this long
// (a plug can keep reporting power after its metering configure failed or was dropped).
const METER_FRESH_MS = 30 * 60 * 1000;
// After an "on" command: let the load start, then read power instead of waiting for the next
// poll (up to 2 min on polling-only plugs) or for a report (a small load is below minChange).
const POWER_REFRESH_AFTER_ON_MS = 3000;
// A plug that does not report power still sends currentSummationDelivered on each 0.01 kWh step
// (okaz9tjs: a ~1 min coffee machine heat-up fell between two 2-min polls and showed as 3 W,
// while the kWh rose twice). Each step means a real load right now, so it triggers one power
// read - at most once per this interval, and only while no electrical reports are arriving.
const METER_TRIGGERED_READ_MIN_MS = 30 * 1000;
// A relay_status write is echoed as an E001 report too (log 2026-12-13, okaz9tjs, ~70 ms later).
const E001_WRITE_ECHO_MS = 5 * 1000;

const TUYA_CONTROL_SETTINGS = [
  { key: 'relay_status',   attribute: 'powerOnStateGlobal' },
  { key: 'indicator_mode', attribute: 'indicatorMode'      },
  { key: 'child_lock',     attribute: 'childLock'          },
];

class SmartPlugBase extends TuyaZclBase {

  constructor(...args) {
    super(...args);
    this._lastReportTime  = {};
    this._lastReportValue = {};
    this._lastVoltage     = 0;
    this._lastCurrent     = 0;
    this._currentKnown    = false;   // true after the first current reading (report or poll)
    this._pollTimer       = null;
    this._isPolling       = false;
    this._pollCycleCount  = 0;
    this._pollerActive    = false;
    this._pollFailCount   = 0;
    this._pollInterval    = POLL_MIN;   // base poll period (ms), overridden by settings
    this._pollBackoff     = POLL_MIN;   // current poll delay (ms), grows when offline
    this._meterOffsetRaw  = 0;          // raw currentSummationDelivered subtracted by a software meter reset
  }

  // Init

  async onNodeInit({ zclNode }) {

    this._gangLabel = 'Smart Plug';
    this._endpoint  = ENDPOINT_ID;

    // Before _loadSettings: drivers choose per firmware (reporting, V x A). The
    // zb_manufacturer_name setting came back empty on these plugs (an okaz9tjs got the
    // reporting configure it should skip); the Zigbee node carries the name reliably.
    const zigbeeNode = await this.homey.zigbee.getNode(this).catch(() => null);
    this._manufacturerName = zigbeeNode?.manufacturerName || this.getSetting('zb_manufacturer_name') || '';
    this.log(`Smart Plug v${APP_VERSION} - Init: ${this.getName()} (${this._manufacturerName || 'manufacturer unknown'})`);

    await this._loadSettings();
    this._meterOffsetRaw = this.getStoreValue('meterOffsetRaw') || 0;
    await this._addMissingCapabilities();
    this._registerCapabilities();

    await this._installAvailability();

    const startupJitter = 2000 + Math.random() * 6000;
    await new Promise(r => this.homey.setTimeout(r, startupJitter));

    const reachable = await this._safeReadAndSyncTuyaSettings();
    await this._safeSetupAttributeReporting();
    await this._readBasicAttributes(zclNode);
    this._attachOnOffListeners(zclNode);
    this._attachReportFreshnessListeners(zclNode);

    // Rejoin detection: the TS011F sends a spontaneous E001 (tuyaPowerOnState)
    // reportAttributes (cmd 0x0A) on the power-restore boot, never in steady state (verified on
    // the sniffer). A relay_status write sends one too, so a report right after that write is
    // ignored (E001_WRITE_ECHO_MS). The E001 cluster is NOT on this endpoint's cluster list, so the report
    // only surfaces at the raw-frame level - so we watch raw frames through the node's FrameMiddleware.
    // _notifyRejoin's guards (120s boot / 30s cooldown) handle the app-restart dump and
    // burst dedup. This replaces the 3-source boot-burst path, which the plug's sparse
    // boot dump (childLock alone) can never reach.
    // Register on the SAME node's FrameMiddleware that lib/availability.js uses -
    // inbound frames flow through homey.zigbee.getNode(this), NOT this.node (which never
    // sees them). At FRAME_PRIORITY.REJOIN it runs right after the availability observer
    // and never swallows a frame, so a device teardown removes only its own handler and
    // the order the two hooks are removed in no longer matters.
    {
      const node = await this.homey.zigbee.getNode(this);
      this._e001Node = node;
      FrameMiddleware.for(node).register('rejoin-e001', FRAME_PRIORITY.REJOIN,
        (endpointId, clusterId, frame) => {
          if (clusterId === 0xE001 && Buffer.isBuffer(frame) && frame.length >= 3) {
            const mfrSpecific = frame[0] & 0x04;
            const cmdId = mfrSpecific ? (frame.length >= 5 ? frame[4] : -1) : frame[2];
            if (cmdId === 0x0A) {
              if (Date.now() - (this._relayStatusWriteAt ?? 0) < E001_WRITE_ECHO_MS) {
                this.log('[rejoin] E001 report: echo of our relay_status write, ignored');
                return;
              }
              this.log('[rejoin] E001 boot report - power restored');
              this._notifyRejoin();
            }
          }
        });
      this.log('[rejoin] E001 boot-frame hook installed');
    }

    this._bindTimeServerCluster(zclNode);

    // tuyaE000 boot listener: inchingTime (0xD001) fires on reconnect/power-restore.
    // Since countdown is not implemented in Homey, this is a reliable zero-FP rejoin signal.
    this._attachTuyaBootListener(zclNode);

    // Always start polling regardless of boot reachability.
    // If the device was unreachable at init (Zigbee mesh still stabilising after app restart),
    // marking unavailable + stopping polling creates a deadlock: no polls go out, reporting
    // was never configured, so no frames arrive and the device stays stuck as unavailable.
    // The watchdog will mark it unavailable after HEARTBEAT_FAST_MS if truly offline.
    if (!reachable) {
      this.log('[Init] Device not reachable at boot - polling will confirm state');
    }
    this._pollBackoff = this._pollInterval;
    this._startPolling();

    this.log('Smart Plug initialized');
  }

  // Availability callbacks

  async onBecameAvailable() {
    this.log('[Polling] Device back online - resume base polling');
    await this._safeSetupAttributeReporting();
    this._resumeFastPolling();
  }

  async onBecameUnavailable(reason) {
    // Keep the poll loop alive so it can probe (with backoff) for the device's
    // return. The handleFrame hook / E001 boot frame are the primary recovery
    // signals; the backed-off poll is the fallback.
    this.log(`[Polling] Device offline (${reason}) - poll backing off`);
    this._startPolling(); // idempotent - ensure the loop is running
  }

  // Settings

  /**
   * Load the settings this class keeps in fields.
   * @param {object} [settings] - newSettings from onSettings: Homey stores them only after
   *   onSettings resolves, so getSetting() there still returns the old values.
   */
  async _loadSettings(settings) {
    const get = key => (settings ? settings[key] : this.getSetting(key));
    this._energyFactor = parseFloat(get('energyFactor')) || 1;
    this._powerFactor  = parseFloat(get('powerFactor'))  || 1;
    // A driver whose firmware measures real watts ignores V x A (which shows volt-amperes);
    // the calcPower setting exists only where activePower is not trusted.
    this._trustActivePower = this.usesActivePower;
    this._calcPower        = !this.usesActivePower && get('calcPower') === true;

    // A new value from onSettings was already validated by Homey, so it is only clamped.
    const pollS = settings
      ? clampNumber(settings.pollInterval, POLL_INTERVAL_RANGE)
      : await this._readStoredPollInterval();
    this._pollInterval = pollS * 1000; // seconds -> ms
  }

  /**
   * Read the stored pollInterval clamped to its range, and save the corrected value when the
   * stored one is missing or out of bounds (e.g. kept from an older version with other limits).
   */
  async _readStoredPollInterval() {
    let raw;
    try {
      raw = this.getSetting('pollInterval');
    } catch {
      this.log('[Settings] pollInterval out of bounds in Homey store - using default');
    }
    const value = clampNumber(raw, POLL_INTERVAL_RANGE);
    if (String(raw) !== String(value)) {
      await this.setSettings({ pollInterval: value }).catch(err => {
        this.log(`[Settings] Could not save pollInterval ${value}: ${err.message}`);
      });
    }
    return value;
  }

  async onSettings({ newSettings, changedKeys }) {
    await this._loadSettings(newSettings);

    const onOff = this.zclNode.endpoints[ENDPOINT_ID].clusters.onOff;
    for (const { key } of TUYA_CONTROL_SETTINGS) {
      if (!changedKeys.includes(key)) continue;
      try {
        const val = newSettings[key];
        if (key === 'relay_status') {
          this._relayStatusWriteAt = Date.now(); // before the write: the echo can beat the response
          await onOff.setGlobalPowerOnState(val);
        } else if (key === 'indicator_mode') {
          await onOff.setIndicatorMode(val);
        } else if (key === 'child_lock') {
          await onOff.setChildLock(val);
        }
        this.log(`Setting written: ${key} = ${val}`);
      } catch (err) {
        this.error(`Failed to write ${key}:`, err.message);
        throw err;
      }
    }

    if (changedKeys.includes('pollInterval')) {
      this.log(`[Settings] Polling interval -> ${this._pollInterval / 1000}s`);
      this._resumeFastPolling(); // apply the new base period immediately
    }
  }

  // Capabilities

  async _addMissingCapabilities() {
    for (const cap of ['measure_current', 'measure_voltage', 'button.reset_meter']) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch(err => this.error(`addCapability ${cap}:`, err));
      }
    }
  }

  _registerCapabilities() {
    // Command path (Homey -> device) goes through our availability-aware handler,
    // NOT the framework's default ZCL setter - so a failed write retries, marks the
    // plug unavailable, and stays quiet instead of throwing a raw frame stack.
    // The report path (device -> Homey) is the attr.onOff listener in
    // _attachOnOffListeners, using the same debounce as before.
    this.registerCapabilityListener('onoff', v => this._onCapabilityOnOff(v));

    this.registerCapability('meter_power', CLUSTER.METERING, {
      reportParser: raw => this._parseMeter(raw),
      getParser:    raw => this._parseMeter(raw),
      getOpts: { getOnStart: true },
    });

    this.registerCapability('measure_power', CLUSTER.ELECTRICAL_MEASUREMENT, {
      reportParser: raw => this._parsePower(raw),
      getOpts: { getOnStart: true },
    });

    this.registerCapability('measure_current', CLUSTER.ELECTRICAL_MEASUREMENT, {
      reportParser: raw => {
        // Relay open: the plug still reads ~16 mA of noise (Geladeira, _TZ3000_okaz9tjs).
        this._lastCurrent = this._relayIsOff() ? 0 : raw / CURRENT_DIVISOR;
        this._currentKnown = true;
        this._updateCalculatedPower();
        // Signal activity via zclNode path - guards against stale handleFrame hook
        // (Homey may replace the raw node object on rejoin, making the hook invisible).
        this._availability?.notifyActivity('measure_current').catch(() => {});
        return this._lastCurrent;
      },
      getOpts: { getOnStart: true },
    });

    this.registerCapability('measure_voltage', CLUSTER.ELECTRICAL_MEASUREMENT, {
      reportParser: raw => {
        this._lastVoltage = raw;
        this._updateCalculatedPower();
        this._availability?.notifyActivity('measure_voltage').catch(() => {});
        return raw;
      },
      getOpts: { getOnStart: true },
    });

    if (this.hasCapability('button.reset_meter')) {
      this.registerCapabilityListener('button.reset_meter', () => this._onResetMeter());
    }
  }

  /**
   * Maintenance-action handler for button.reset_meter.
   *
   * Deliberately does NOT send Basic.factoryReset() (ZCL cmd 0x00). It's a
   * no-op on this device via Homey's zigbee-clusters (verified live), but a
   * live test of the same command through Zigbee2MQTT DID zero the meter -
   * and also knocked the device off the network, requiring remove + re-pair.
   * So "factory reset" on this hardware is a real factory reset, not a
   * metering-only one, whenever the stack actually gets it to execute.
   * Never send it from a maintenance button real users can click.
   *
   * Instead this is a pure software offset: store the current raw
   * currentSummationDelivered in the device store, and _parseMeter subtracts
   * it from every future reading. Nothing on the device itself changes -
   * meter_power just reads as if it started counting from here.
   */
  async _onResetMeter() {
    const ep = this.zclNode.endpoints[ENDPOINT_ID];

    const raw = await ep.clusters.metering.readAttributes(['currentSummationDelivered'])
      .then(r => r.currentSummationDelivered);

    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new Error('The plug did not return its energy reading - meter not reset');
    }
    this._meterOffsetRaw = raw;
    await this.setStoreValue('meterOffsetRaw', raw);
    await this.setCapabilityValue('meter_power', this._parseMeter(raw)).catch(this.error);
    this.log(`[Reset meter] software offset set to raw=${raw} - meter_power now 0`);
  }

  // Parsers

  _parseMeter(raw) {
    const adjustedRaw = Math.max(0, raw - this._meterOffsetRaw);
    const kWh = (adjustedRaw / METERING_DIVISOR) * this._energyFactor;
    return Math.round(kWh * 1000) / 1000;
  }

  /**
   * True only when the relay is known to be open. The plug still reads a residual rmsCurrent
   * (~16 mA) with the relay open, which V x A turns into 3-5 W; nothing can draw power then.
   */
  _relayIsOff() {
    return this._relayState() === false;
  }

  /** true / false, or null before the first onOff read or report on a newly paired plug. */
  _relayState() {
    return this._relayOn ?? this.getCapabilityValue('onoff') ?? null;
  }

  /** Record the relay state; on a switch to off, show 0 W / 0 A right away. */
  _setRelayState(on) {
    const wasOn = this._relayOn;
    this._relayOn = on;
    if (on || wasOn === false) return;
    this._lastCurrent = 0;
    this.setCapabilityValue('measure_power', 0).catch(this.error);
    if (this.hasCapability('measure_current')) this.setCapabilityValue('measure_current', 0).catch(this.error);
  }

  _parsePower(raw) {
    const relay = this._relayState();
    if (relay === false) return 0;
    if (this._calcPower) {
      // Relay state unknown (first boot after pairing): the residual current would show 3-5 W.
      if (relay === null) return null;
      // Power is computed from V x I (these firmwares report activePower
      // unreliably - that's why calcPower exists). Zero current = zero power,
      // so once voltage is known we report a genuine 0 W instead of suppressing it.
      if (this._lastVoltage > 0) {
        return Math.round(this._lastVoltage * this._lastCurrent * this._powerFactor * 100) / 100;
      }
      // No voltage reading yet (early boot): suppress a spurious 0 W while the
      // device is ON until V/A populate; otherwise report 0.
      return (raw === 0 && this.getCapabilityValue('onoff') === true) ? null : 0;
    }
    return raw * this._powerFactor;
  }

  _updateCalculatedPower() {
    if (!this._calcPower) return;
    // Zero current is a real reading (load switched off): it must bring power to 0 W, not
    // leave the last non-zero value on screen until the next poll. _currentKnown only guards
    // the boot window before the first current reading.
    if (this._relayIsOff()) {
      this.setCapabilityValue('measure_power', 0).catch(this.error);
    } else if (this._relayState() === true && this._lastVoltage > 0 && this._currentKnown) {
      const power = Math.round(this._lastVoltage * this._lastCurrent * this._powerFactor * 100) / 100;
      this.setCapabilityValue('measure_power', power).catch(this.error);
    }
  }

  // Capability -> device (availability-aware)

  /**
   * Send the on/off command with availability-aware retry.
   *  - Online:  up to 3 attempts; persistent "unreachable" -> mark unavailable.
   *  - Offline: a single attempt (no retry), mirrors the poll backoff.
   * A command that fails is rethrown, offline too, so Homey keeps the old value and a flow sees
   * the failure. The cost is one [err] stack from the SDK per failed command.
   */
  async _onCapabilityOnOff(value) {
    const onOff = this.zclNode.endpoints[ENDPOINT_ID].clusters.onOff;
    const offline = !this.getAvailable();
    const attempts = offline ? 1 : 3;
    const command = this._onOffCommand = { value };
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        if (value) await onOff.setOn();
        else       await onOff.setOff();
        this._setRelayState(Boolean(value));
        if (value) this._schedulePowerRefresh();
        if (i > 0) this.log(`[Smart Plug] command retry succeeded (attempt ${i + 1})`);
        return;
      } catch (err) {
        lastErr = err;
        if (i < attempts - 1) await new Promise(r => this.homey.setTimeout(r, 350));
        if (this._isReplacedOnOff(command)) return;
      }
    }
    if (isDeviceUnreachable(lastErr)) {
      this.log(`[Smart Plug] command ${value ? 'ON' : 'OFF'} failed - device unreachable`);
      if (!offline) this._availability?.markUnavailable('Device unreachable').catch(() => {});
    } else {
      this.error('[Smart Plug] command failed:', lastErr.message);
    }
    // Homey stores the value of a command that resolves, and a flow would go on as if it worked.
    throw lastErr;
  }

  // Manual polling engine

  _startPolling() {
    if (this._pollerActive) return;
    this._pollerActive = true;
    this.log(`[Polling] Starting @ ${this._pollBackoff / 1000}s`);
    this._armPoll(this._pollBackoff);
  }

  /** (Re)arm a single poll timer after `delay` ms. Clears any pending timer first. */
  _armPoll(delay) {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    this._pollTimer = this.homey.setTimeout(() => this._runPoll(), delay);
  }

  async _runPoll() {
    this._pollTimer = null;
    if (!this._pollerActive) return;
    await this._pollCycle();
    if (this._pollerActive) this._armPoll(this._pollBackoff);
  }

  _stopPolling() {
    if (!this._pollerActive && !this._pollTimer) return;
    this._pollerActive = false;
    if (this._pollTimer) {
      this.homey.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    this.log('[Polling] Stopped');
  }

  /** Jump back to the base poll cadence now (recovery / settings change). */
  _resumeFastPolling() {
    this._pollFailCount = 0;
    this._pollBackoff = this._pollInterval;
    if (this._pollerActive) this._armPoll(this._pollBackoff);
    else this._startPolling();
  }

  async _pollCycle() {
    if (this._isPolling) return;
    // The plug is pushing reports (and is therefore reachable): nothing to poll this turn.
    const now = Date.now();
    if (this.getAvailable()
      && now - (this._lastElectricalReportAt ?? 0) < REPORT_FRESH_MS
      && now - (this._lastFullPollAt ?? 0) < FULL_POLL_MAX_AGE_MS) {
      // Fresh reports prove the plug is reachable: an old poll failure must not count toward
      // marking it offline once the reports stop.
      this._pollFailCount = 0;
      this._pollBackoff = this._pollInterval;
      this._skippedPolls = (this._skippedPolls ?? 0) + 1;
      if (this._skippedPolls === 1) this.log('[Polling] Reports are arriving - polls skipped while they keep coming');
      // Attempt time, not success time: a plug that fails this read is retried once per window,
      // not on every skipped poll.
      if (now - Math.max(this._lastMeterAt ?? 0, this._meterAttemptAt ?? 0) > METER_FRESH_MS) {
        this._meterAttemptAt = now;
        await this._readMeter().catch(() => {});
      }
      return;
    }
    if (this._skippedPolls) {
      this.log(`[Polling] No electrical report for ${Math.round(REPORT_FRESH_MS / 1000)}s - polling again (${this._skippedPolls} polls skipped)`);
      this._skippedPolls = 0;
    }
    this._isPolling = true;
    try {
      const timeout = new Promise((_, reject) =>
        this.homey.setTimeout(() => reject(new Error('Poll timeout')), 20000));
      await Promise.race([this._pollMeasurements(), timeout]);
      this._lastFullPollAt = Date.now();

      // Reachable -> reset to base cadence. The read responses also feed the
      // handleFrame hook, which restores availability if it was offline.
      this._pollFailCount = 0;
      this._pollBackoff = this._pollInterval;
      if (!this.getAvailable()) await this._availability?.notifyActivity('poll-recovery');
    } catch (err) {
      this._pollFailCount += 1;
      if (this.getAvailable()) {
        // Still online: keep base cadence, log quietly. After a couple of consecutive
        // misses (outside the boot-grace window, so mesh startup timing doesn't
        // false-trip), mark unavailable and begin backing off.
        this.log(`[Polling] Error (${this._pollFailCount}x): ${err.message}`);
        const pastBoot = Date.now() - (this._startedAt ?? 0) > 5 * 60 * 1000;
        if (this._pollFailCount >= 2 && pastBoot) {
          await this._availability?.markUnavailable('No response to polls').catch(() => {});
        }
      } else {
        // Already offline: exponential backoff up to the cap - quiet probing that
        // eases mesh congestion while the plug stays unreachable.
        const cap = Math.max(POLL_MAX, this._pollInterval);
        this._pollBackoff = Math.min(this._pollBackoff * 2, cap);
        this.log(`[Polling] Offline - next probe in ${Math.round(this._pollBackoff / 1000)}s`);
      }
    } finally {
      this._isPolling = false;
    }
  }

  async _pollMeasurements() {
    const ep = this.zclNode.endpoints[ENDPOINT_ID];

    this._pollCycleCount = (this._pollCycleCount + 1) % ENERGY_POLL_DIVISOR;

    await ep.clusters.onOff.readAttributes(['onOff'])
      .then(r => {
        if (r.onOff !== undefined) {
          this._setRelayState(Boolean(r.onOff));
          this.setCapabilityValue('onoff', Boolean(r.onOff)).catch(this.error);
        }
      })
      .catch(err => { throw err; });

    const elAttrNames = ['activePower', 'rmsCurrent'];
    // Voltage changes slowly, so every 5th cycle - but also until the first reading arrives:
    // with V x A on, no voltage means no power value at all ("- W") for the first ~10 min.
    if (this._pollCycleCount % VOLTAGE_POLL_DIVISOR === 0 || !(this._lastVoltage > 0)) elAttrNames.push('rmsVoltage');

    const em = await ep.clusters.electricalMeasurement.readAttributes(elAttrNames);

    // Take this read's V and A first: with calcPower, _parsePower computes V x A, and using the
    // previous cycle's current showed the old load (e.g. 508 W next to 0.755 A) for a whole cycle.
    if (em.rmsCurrent !== undefined) {
      this._lastCurrent = this._relayIsOff() ? 0 : em.rmsCurrent / CURRENT_DIVISOR;
      this._currentKnown = true;
    }
    if (em.rmsVoltage !== undefined) this._lastVoltage = em.rmsVoltage;

    if (em.activePower !== undefined) {
      let w = this._parsePower(em.activePower);
      // Estimate from V x A only for firmwares whose activePower stays 0 under load; a driver
      // that trusts its activePower (okaz9tjs) sets _trustActivePower and shows its 0 W as is.
      if (w === 0 && !this._trustActivePower && !this._relayIsOff() && em.rmsCurrent !== undefined && em.rmsCurrent > 20 && this._lastVoltage > 0) {
        w = Math.round(this._lastVoltage * (em.rmsCurrent / CURRENT_DIVISOR) * 10) / 10;
      }
      if (this._isImplausiblePower(w, em.rmsCurrent)) {
        this.log(`[Poll] activePower ${w}W does not match ${this._lastCurrent}A x ${this._lastVoltage}V - not shown, reading again in ${IMPLAUSIBLE_REREAD_MS / 1000}s`);
        this._implausibleRetry = true;
        this._schedulePowerRefresh(IMPLAUSIBLE_REREAD_MS);
        w = null;
      } else {
        this._implausibleRetry = false;
      }
      if (w > 0) this.log(`[Poll] power=${w}W current=${em.rmsCurrent !== undefined ? em.rmsCurrent / CURRENT_DIVISOR : '-'}A${em.rmsVoltage !== undefined ? ` voltage=${em.rmsVoltage}V` : ''}`);
      // null = "no value yet" (V x A without a voltage): keep what is shown instead of
      // blanking it to "- W".
      if (w !== null) await this.setCapabilityValue('measure_power', w).catch(this.error);
    }
    if (em.rmsCurrent !== undefined) {
      await this.setCapabilityValue('measure_current', this._lastCurrent).catch(this.error);
    }
    if (em.rmsVoltage !== undefined) {
      await this.setCapabilityValue('measure_voltage', this._lastVoltage).catch(this.error);
    }
    if (em.activePower === undefined) this._updateCalculatedPower();

    if (this._pollCycleCount === 0) await this._readMeter();
  }

  /**
   * True when a trusted activePower is far below V x A under a real load, and this is not
   * already the re-read of such a value (a second mismatch is shown as is, so a load with a
   * genuinely tiny power factor never gets stuck without a value).
   */
  _isImplausiblePower(w, rawCurrent) {
    if (!this._trustActivePower || this._implausibleRetry || typeof w !== 'number') return false;
    if (rawCurrent === undefined || !(this._lastVoltage > 0)) return false;
    const amps = rawCurrent / CURRENT_DIVISOR;
    if (amps < IMPLAUSIBLE_MIN_CURRENT_A) return false;
    return w < IMPLAUSIBLE_MAX_RATIO * this._lastVoltage * amps;
  }

  async _readMeter() {
    const mt = await this.zclNode.endpoints[ENDPOINT_ID].clusters.metering.readAttributes(['currentSummationDelivered']);
    if (mt.currentSummationDelivered !== undefined) {
      this._lastMeterAt = Date.now();
      await this.setCapabilityValue('meter_power', this._parseMeter(mt.currentSummationDelivered)).catch(this.error);
    }
  }

  /** One read of the measurements shortly after the relay is switched on (see POWER_REFRESH_AFTER_ON_MS). */
  _schedulePowerRefresh(delay = POWER_REFRESH_AFTER_ON_MS) {
    if (this._powerRefreshTimer) this.homey.clearTimeout(this._powerRefreshTimer);
    this._powerRefreshTimer = this.homey.setTimeout(async () => {
      this._powerRefreshTimer = null;
      // A poll in flight may have read power before the switch: try again shortly, a few times.
      if (this._isPolling) {
        this._powerRefreshRetries = (this._powerRefreshRetries ?? 0) + 1;
        if (this._powerRefreshRetries <= 3) this._schedulePowerRefresh(1000);
        else this._powerRefreshRetries = 0;
        return;
      }
      this._powerRefreshRetries = 0;
      this._isPolling = true;
      await this._pollMeasurements()
        .catch(err => this.log(`[Smart Plug] power refresh after on failed: ${err.message}`))
        .finally(() => { this._isPolling = false; });
    }, delay);
  }

  _onMeterReport() {
    const now = Date.now();
    this._lastMeterAt = now;
    if (now - (this._lastElectricalReportAt ?? 0) < REPORT_FRESH_MS) return;
    if (this._relayIsOff() || !this.getAvailable()) return;
    if (now - (this._meterTriggeredReadAt ?? 0) < METER_TRIGGERED_READ_MIN_MS) return;
    this._meterTriggeredReadAt = now;
    this._schedulePowerRefresh(0);
  }

  // Live attribute listeners

  _attachOnOffListeners(zclNode) {
    const onOff = zclNode.endpoints[1].clusters.onOff;

    // Stable references so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.

    // Report path (device -> Homey): same debounce the old reportParser used.
    this._onOnOffAttr ??= value => {
      const v = this._debouncedParser('onoff', value);
      if (v === null) return;
      // Switched on at the plug's own button: same power read as for an app command.
      if (v && this._relayIsOff()) this._schedulePowerRefresh();
      this._setRelayState(Boolean(v));
      this.setCapabilityValue('onoff', v).catch(this.error);
    };

    this._onChildLock ??= value => {
      if (!isOwnWriteEcho(onOff, 'childLock', Boolean(value))) this._trackBootBurst('childLock');
      this.setSettings({ child_lock: Boolean(value) }).catch(() => {});
    };

    this._onIndicatorMode ??= value => {
      if (!isOwnWriteEcho(onOff, 'indicatorMode', normalizeIndicatorMode(value))) this._trackBootBurst('indicatorMode');
      this.setSettings(indicatorSettingsPatch('indicator_mode', 'indicator_mode_current', value)).catch(() => {});
    };

    this._onPowerOnStateGlobal ??= value => {
      if (!isOwnWriteEcho(onOff, 'powerOnStateGlobal', normalizePowerOnState(value))) this._trackBootBurst('powerOnGlobal');
      this.setSettings(powerOnSettingsPatch('relay_status', 'relay_status_current', value)).catch(() => {});
      // Note: rejoin no longer fires on a single attribute. _trackBootBurst requires
      // 3+ DISTINCT config attributes within ~2s (a reboot dump), so a lone periodic
      // powerOnStateGlobal report from TS011F firmware does not trigger device_rejoined.
    };

    onOff.removeListener('attr.onOff', this._onOnOffAttr);
    onOff.on('attr.onOff', this._onOnOffAttr);
    onOff.removeListener('attr.childLock', this._onChildLock);
    onOff.on('attr.childLock', this._onChildLock);
    onOff.removeListener('attr.indicatorMode', this._onIndicatorMode);
    onOff.on('attr.indicatorMode', this._onIndicatorMode);
    onOff.removeListener('attr.powerOnStateGlobal', this._onPowerOnStateGlobal);
    onOff.on('attr.powerOnStateGlobal', this._onPowerOnStateGlobal);
  }

  // Tuya attribute read / configure

  async _safeReadAndSyncTuyaSettings() {
    try {
      const attrs = await this.zclNode.endpoints[ENDPOINT_ID].clusters.onOff
        .readAttributes(['powerOnStateGlobal', 'indicatorMode', 'childLock']);

      const update = {};
      if (attrs.powerOnStateGlobal !== undefined)
        Object.assign(update, powerOnSettingsPatch('relay_status', 'relay_status_current', attrs.powerOnStateGlobal));
      if (attrs.indicatorMode !== undefined)
        Object.assign(update, indicatorSettingsPatch('indicator_mode', 'indicator_mode_current', attrs.indicatorMode));
      if (attrs.childLock !== undefined) update.child_lock = Boolean(attrs.childLock);

      if (Object.keys(update).length > 0) await this.setSettings(update);
      return true;
    } catch (err) {
      if (err.message && err.message.includes('Could not reach device')) {
        this.log('Device not reachable at init (not powered)');
        return false;
      }
      this.log('Could not read device settings (device may not support it):', err.message);
      return true;
    }
  }

  async _safeSetupAttributeReporting() {
    try {
      await this.zclNode.endpoints[ENDPOINT_ID].clusters.onOff.configureReporting({
        onOff: { minInterval: 0, maxInterval: ONOFF_REPORT_MAX_INTERVAL_S, minChange: 1 },
      });
    } catch (err) {
      this.log('Could not configure onOff reporting:', err.message);
    }

    const config = this.electricalReporting;
    if (!config) {
      this.log('ElectricalMeasurement uses polling/backoff; passive reports will still be handled');
      return;
    }

    const endpoint = this.zclNode.endpoints[ENDPOINT_ID];
    const { currentSummationDelivered, ...electrical } = config;
    try {
      await endpoint.clusters.electricalMeasurement.configureReporting(electrical);
      this.log(`[${this.logTag} reporting] electricalMeasurement configure accepted: ${JSON.stringify(electrical)}`);
    } catch (err) {
      this.log(`[${this.logTag} reporting] electricalMeasurement configure failed (${err.message}) - polling only`);
    }
    if (currentSummationDelivered) {
      try {
        await endpoint.clusters.metering.configureReporting({ currentSummationDelivered });
        this.log(`[${this.logTag} reporting] metering configure accepted: ${JSON.stringify({ currentSummationDelivered })}`);
      } catch (err) {
        this.log(`[${this.logTag} reporting] metering configure failed (${err.message})`);
      }
    }
  }

  /**
   * Attribute reporting for electricalMeasurement (+ optional metering currentSummationDelivered),
   * or null to rely on polling only. Overridden per driver/firmware.
   * @returns {object|null}
   */
  get electricalReporting() {
    return null;
  }

  /**
   * True when the firmware's activePower is real power (verified per model): measure_power
   * then shows it as is, with no V x A and no calcPower setting. Overridden per driver.
   * @returns {boolean}
   */
  get usesActivePower() {
    return false;
  }

  /** Log prefix of the variant drivers (SP2/SP3); the base driver uses 'SP'. */
  get logTag() {
    return 'SP';
  }

  /**
   * Remember when the plug last pushed an electrical report on its own (attr.* events fire for
   * reports, not for our read responses). _pollCycle skips its turn while that is fresh.
   */
  _attachReportFreshnessListeners(zclNode) {
    const em = zclNode.endpoints[ENDPOINT_ID].clusters.electricalMeasurement;
    if (!em) return;
    this._onElectricalReport ??= () => { this._lastElectricalReportAt = Date.now(); };
    for (const attr of ['activePower', 'rmsCurrent']) {
      em.removeListener(`attr.${attr}`, this._onElectricalReport);
      em.on(`attr.${attr}`, this._onElectricalReport);
    }
    const metering = zclNode.endpoints[ENDPOINT_ID].clusters.metering;
    if (!metering) return;
    this._onMeterReportBound ??= () => this._onMeterReport();
    metering.removeListener('attr.currentSummationDelivered', this._onMeterReportBound);
    metering.on('attr.currentSummationDelivered', this._onMeterReportBound);
  }

  // Debounce

  _debouncedParser(capability, value) {
    const now       = Date.now();
    const lastTime  = this._lastReportTime[capability]  || 0;
    const lastValue = this._lastReportValue[capability];

    if (lastValue === value && (now - lastTime) < DEBOUNCE_TIME) return null;

    this._lastReportTime[capability]  = now;
    this._lastReportValue[capability] = value;
    return value;
  }

  // Lifecycle

  // _teardown is invoked by both onUninit (re-init/restart) and onDeleted
  // (user removal) via TuyaZclBase. Stopping polling here prevents a leaked
  // interval + orphaned availability hook on app restart. Unregistering the E001
  // handler here prevents it from stacking on the shared node across an
  // onNodeInit re-run.
  async _teardown() {
    this._stopPolling();
    if (this._powerRefreshTimer) {
      this.homey.clearTimeout(this._powerRefreshTimer);
      this._powerRefreshTimer = null;
    }
    if (this._e001Node) {
      FrameMiddleware.unregister(this._e001Node, 'rejoin-e001');
      this._e001Node = null;
    }
    await super._teardown();
  }

  onDeleted() {
    super.onDeleted();
    this.log(`Smart Plug v${APP_VERSION} removed`);
  }
}

module.exports = SmartPlugBase;
