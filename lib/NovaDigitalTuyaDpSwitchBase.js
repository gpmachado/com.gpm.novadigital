'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const availability = require('./availability');
const { TimeServerBoundCluster, BasicSilentBoundCluster } = require('./TimeCluster');
const { getNodeDevices, updateSiblingNames } = require('./connectedDevices');
const { HEARTBEAT_FAST_MS, REJOIN_BOOT_GUARD_MS, ZCL_DEBUG } = require('./constants');

const TUYA_ENDPOINT = 1;

// Tuya 0xEF00 datatypes used by these switches.
const DATATYPE_BOOL  = 1;
const DATATYPE_VALUE = 2;
const DATATYPE_ENUM  = 4;

/**
 * Base class for the NovaDigital switches driven by Tuya datapoints on cluster 0xEF00
 * (3-gang TS0601, 4-gang, 6-gang). The ZCL switches use ZclMultiGangSwitch instead.
 *
 * Handles:
 *   - _isMain / _gangLabel / _myDp resolution
 *   - availability install (main device only)
 *   - Per-gang Tuya cluster listeners (reporting + response)
 *   - DP writes with retry (writeBool / writeEnum / writeData32) and DP value parsing
 *   - _handleOnOff with _fromDevice echo guard, _onCapabilityOnOff via writeBool
 *   - boot dump detection (_trackDpBurst -> _notifyRejoin)
 *   - listener cleanup, onRenamed -> sibling names
 *
 * Subclasses must implement:
 *   - _getDpMap()    -> { [subDeviceId]: dpNumber, main: dpNumber }
 *   - _getGangLabels() -> { [subDeviceId]: 'Gang N' }
 *
 * Subclasses may override:
 *   - _getMainDpExtras() -> number[]  extra DPs routed to main (default [])
 *   - _handleDatapoint(dp, value)    to handle DPs beyond on/off
 */
class NovaDigitalTuyaDpSwitchBase extends ZigBeeDevice {

  constructor(...args) {
    super(...args);
    // Boot guard for _notifyRejoin: an app restart makes devices re-report their config,
    // which looks like a power-restore dump. Set at construction so every subclass has it.
    this._startedAt = Date.now();
    this._transactionID = 0;
  }

  async onNodeInit({ zclNode }) {
    await super.onNodeInit({ zclNode });

    // Tuya devices send Time (0x000A) and Basic frames as output clusters; without a bound
    // cluster each one logs "binding_unavailable". bind() registers it locally, so always try.
    try {
      const ep = zclNode.endpoints?.[TUYA_ENDPOINT];
      ep?.bind('time',  new TimeServerBoundCluster({ getTimeZone: () => this.homey.clock.getTimezone() }));
      ep?.bind('basic', new BasicSilentBoundCluster());
    } catch { /* best-effort: only silences log spam */ }

    const { subDeviceId } = this.getData();
    const dpMap     = this._getDpMap();
    const labels    = this._getGangLabels();

    this._myDp      = dpMap[subDeviceId] ?? dpMap.main;
    this._isMain    = !subDeviceId;
    this._gangLabel = labels[subDeviceId] || 'Gang 1';
    this._fromDevice = false;

    this.log(`[${this._gangLabel}] init - firstInit:${this.isFirstInit()}`);

    if (this._isMain) {
      this._availability = await availability.install(this, { timeout: HEARTBEAT_FAST_MS, flows: false });
      await updateSiblingNames(this, { mainOnly: true });
    }

    this._setupTuyaListeners(zclNode);
    this.registerCapabilityListener('onoff', v => this._onCapabilityOnOff(v));

    this.log(`[${this._gangLabel}] ready`);
  }

  // Abstract

  /** @returns {{ [subDeviceId]: number, main: number }} */
  _getDpMap() { throw new Error('_getDpMap() not implemented'); }

  /** @returns {{ [subDeviceId]: string }} */
  _getGangLabels() { throw new Error('_getGangLabels() not implemented'); }

  /** Extra DPs owned by the main device beyond its own switch DP. */
  _getMainDpExtras() { return []; }

  // Tuya listeners

  _setupTuyaListeners(zclNode) {
    const tuya = zclNode.endpoints?.[TUYA_ENDPOINT]?.clusters?.tuya;
    if (!tuya) {
      this.error(`[${this._gangLabel}] Tuya cluster not found on EP${TUYA_ENDPOINT}`);
      return;
    }

    // Named references so onDeleted can remove them cleanly.
    // Main device also tracks the DP burst for rejoin detection:
    // on power restore, all gangs dump their state simultaneously (<600ms).
    // In normal use the user toggles one gang at a time - no burst.
    if (this._isMain) {
      this._reportingFn = data => {
        this._trackDpBurst();
        this._processDatapoint(data).catch(e => this.error('DP reporting error:', e));
      };
      this._responseFn = data => {
        this._trackDpBurst();
        this._processDatapoint(data).catch(e => this.error('DP response error:', e));
      };
    } else {
      this._reportingFn = data => this._processDatapoint(data).catch(e => this.error('DP reporting error:', e));
      this._responseFn  = data => this._processDatapoint(data).catch(e => this.error('DP response error:', e));
    }

    tuya.on('reporting', this._reportingFn);
    tuya.on('response',  this._responseFn);

    if (this._isMain) this.log('Tuya listeners attached');
  }

  /**
   * Track DP arrivals on the main device. All gang DPs route through this
   * listener even if _isMyDp() filters them out in _processDatapoint.
   * 3+ DPs within 600ms = rejoin state dump.
   */
  _trackDpBurst() {
    const now = Date.now();
    // Suppress the command echo: a flow toggling 3+ gangs lands 3+ responses in <600ms,
    // identical to a boot dump. A real boot dump is spontaneous - no preceding hub command.
    if (now - (this._lastCommandAt ?? 0) < 2000) return;
    this._burstWindow = (this._burstWindow ?? []).filter(t => now - t < 600);
    this._burstWindow.push(now);
    if (this._burstWindow.length >= 3) this._notifyRejoin();
  }

  async _processDatapoint(data) {
    const dp = data?.dp;
    // ZCL_DEBUG only: log every DP the firmware sends (main device, before the _isMyDp filter)
    // so DPs the driver does not handle yet still show up in the log.
    if (ZCL_DEBUG && this._isMain) {
      const raw = Buffer.from(data?.data ?? []).toString('hex');
      this.log(`[dp-trace] DP${dp} type=${data?.datatype} raw=${raw}${this._isMyDp(dp) ? '' : ' (unhandled)'}`);
    }
    if (!this._isMyDp(dp)) return;
    const value = this._parseDataValue(data);
    await this._handleDatapoint(dp, value);
  }

  /** Override in subclass to handle additional DPs (e.g. POWER_ON). */
  async _handleDatapoint(dp, value) {
    await this._handleOnOff(dp, value);
  }

  /**
   * Parse a Tuya datapoint value into a JavaScript type.
   * @param {{datatype: number, data: Buffer}} dpValue - 0=raw, 1=bool, 2=value, 3=string, 4=enum, 5=bitmap
   * @returns {boolean|number|string|Buffer}
   */
  _parseDataValue(dpValue) {
    const toUint32 = buf => buf.reduce((acc, b) => ((acc << 8) | b) >>> 0, 0); // big-endian
    switch (dpValue.datatype) {
      case 0: return dpValue.data;
      case 1: return dpValue.data[0] === 1;
      case 2: return toUint32(dpValue.data);
      case 3: return String.fromCharCode(...dpValue.data);
      case 4: return dpValue.data[0];
      case 5: return toUint32(dpValue.data);
      default: throw new Error(`Unsupported datatype: ${dpValue.datatype}`);
    }
  }

  /**
   * Signal that this device rejoined after a power cut.
   * Called by _trackDpBurst on a boot state dump. Do not call it from a powerOn DP handler:
   * the 4-gang echoes its powerOn DP on every settings write.
   * Guards: 120s boot window (app restart dump) and 30s cooldown (burst dedup).
   */
  _notifyRejoin() {
    if (!this._isMain) return;  // only main device fires the flow trigger
    const now = Date.now();
    if ((now - (this._lastRejoinTs ?? 0)) < 30_000) return; // burst cooldown
    this._lastRejoinTs = now;
    if (now - (this._startedAt ?? 0) < REJOIN_BOOT_GUARD_MS) {
      this.log(`[${this._gangLabel}] [rejoin] within boot guard - flow trigger suppressed`);
      return;
    }
    this.onDeviceRejoin();
  }

  /**
   * Called by _notifyRejoin - fires the device_rejoined flow trigger.
   * Override in subclass if needed.
   */
  onDeviceRejoin() {
    this.log(`[${this._gangLabel}] Device rejoined`);
    const RejoinManager = require('./RejoinManager');
    RejoinManager.triggerRejoin(this);
  }

  async _handleOnOff(dp, value) {
    this._fromDevice = true;
    await this.setCapabilityValue('onoff', value)
      .catch(err => this.error('setCapabilityValue onoff:', err));
    this._fromDevice = false;
    this.log(`[${this._gangLabel}] DP${dp}: ${value ? 'ON' : 'OFF'}`);
  }

  _isMyDp(dp) {
    if (dp === this._myDp) return true;
    if (this._isMain) return this._getMainDpExtras().includes(dp);
    return false;
  }

  // Capability -> device

  async _onCapabilityOnOff(value) {
    if (this._fromDevice) return;
    // While a write is in flight the capability is not up to date yet: skipping then would lose an
    // OFF sent right after an ON.
    if (this.getCapabilityValue('onoff') === value && !this._onOffWrites) return;
    this.log(`[${this._gangLabel}] command: ${value ? 'ON' : 'OFF'}`);
    // Stamp this hub command on all gang siblings so the main's _trackDpBurst can suppress
    // the response echo. A flow toggling N gangs at once produces the same all-ON DP dump as
    // a power-restore boot - the only difference is this preceding command, so value-based
    // detection is impossible.
    const _cmdNow = Date.now();
    this._lastCommandAt = _cmdNow;
    try {
      for (const d of getNodeDevices(this)) d._lastCommandAt = _cmdNow;
    } catch { /* siblings best-effort; self is stamped */ }
    this._onOffWrites = (this._onOffWrites ?? 0) + 1;
    await this.writeBool(this._myDp, value)
      .catch(err => { this.error(`[${this._gangLabel}] writeBool failed:`, err.message); throw err; })
      .finally(() => { this._onOffWrites -= 1; });
  }

  // Datapoint writes (with exponential backoff retry)

  /** @param {number} dp @param {boolean} value */
  async writeBool(dp, value, maxRetries = 2, baseDelay = 300) {
    if (typeof value !== 'boolean') {
      throw new Error(`writeBool: expected boolean, got ${typeof value}`);
    }
    return this._sendTuyaDatapoint(dp, DATATYPE_BOOL, Buffer.from([value ? 1 : 0]), maxRetries, baseDelay);
  }

  /** @param {number} dp @param {number} value - uint32 */
  async writeData32(dp, value, maxRetries = 2, baseDelay = 300) {
    if (!Number.isInteger(value) || value < 0 || value > 0xFFFFFFFF) {
      throw new Error(`writeData32: invalid uint32: ${value}`);
    }
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value, 0);
    return this._sendTuyaDatapoint(dp, DATATYPE_VALUE, buf, maxRetries, baseDelay);
  }

  /** @param {number} dp @param {number} value - enum 0-255 */
  async writeEnum(dp, value, maxRetries = 2, baseDelay = 300) {
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new Error(`writeEnum: invalid enum: ${value}`);
    }
    return this._sendTuyaDatapoint(dp, DATATYPE_ENUM, Buffer.from([value]), maxRetries, baseDelay);
  }

  /**
   * Send a Tuya datapoint with exponential backoff retry.
   *
   * The send does not wait for a ZCL reply, like zigbee-herdsman: one 4-gang answers with a 0x02
   * response under its own TSN (ours + 1) and no default response, so every write timed out after
   * 10 s and was sent three times (log 2026-12-13, e10768b7). The device's DP report confirms the
   * write; a retry only covers a send that failed.
   *
   * A retry is dropped when the same DP was written again meanwhile: resending the old value then
   * would undo the newer command (seen on the Moes dimmer, 2026-12-10).
   * @param {number} dp
   * @param {number} datatype - 0=raw, 1=bool, 2=value, 3=string, 4=enum
   * @param {Buffer} data
   * @param {number} [maxRetries=2]
   * @param {number} [baseDelay=300] - ms, doubled per attempt
   */
  async _sendTuyaDatapoint(dp, datatype, data, maxRetries = 2, baseDelay = 300) {
    let lastError;
    this._dpWriteCount ??= {};
    const writeCount = this._dpWriteCount[dp] = (this._dpWriteCount[dp] ?? 0) + 1;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const tuya = this.zclNode?.endpoints?.[TUYA_ENDPOINT]?.clusters?.tuya;
        if (!tuya) throw new Error(`tuya cluster not on ep${TUYA_ENDPOINT}`);

        await tuya.datapoint({
          status: 0,
          transid: this._transactionID++ % 256,
          dp,
          datatype,
          length: data.length,
          data,
        }, { waitForResponse: false });

        if (attempt > 0) this.log(`[TuyaDevice] DP${dp} succeeded on attempt ${attempt + 1}`);
        return;
      } catch (err) {
        lastError = err;
        if (attempt < maxRetries) {
          // Exponential backoff with proportional jitter to avoid thundering herd:
          // base: 300ms -> 600ms -> 1200ms, plus random 0..baseDelay to desync retries
          const delay = (baseDelay * 2 ** attempt) + Math.floor(Math.random() * baseDelay);
          this.log(`[TuyaDevice] DP${dp} retry ${attempt + 1}/${maxRetries}, waiting ${delay}ms...`);
          await new Promise(resolve => this.homey.setTimeout(resolve, delay));
          if (this._dpWriteCount[dp] !== writeCount) {
            this.log(`[TuyaDevice] DP${dp} retry dropped: a newer write replaced it`);
            throw lastError;
          }
        }
      }
    }

    this.error(`[TuyaDevice] DP${dp} failed after ${maxRetries + 1} attempts:`, lastError.message);
    throw lastError;
  }

  // Availability hooks, called by lib/availability.js once per transition. The availability flow is
  // the is_availability capability, written by the manager; there is nothing else to fire here.

  async onBecameAvailable() {
    this.log('[TuyaDevice] Device became available');
  }

  async onBecameUnavailable(reason) {
    this.log(`[TuyaDevice] Device became unavailable (${reason})`);
  }

  // Lifecycle

  // onUninit fires on re-init/restart; onDeleted only on user removal.
  // Both must clean up to avoid orphaned listeners/hooks.
  async onUninit() {
    await this._teardown();
  }

  onDeleted() {
    this._teardown();
    this.log(`[${this._gangLabel}] removed`);
  }

  /** Idempotent cleanup - safe to call from both onUninit and onDeleted. */
  async _teardown() {
    const tuya = this.zclNode?.endpoints?.[TUYA_ENDPOINT]?.clusters?.tuya;
    if (tuya) {
      if (this._reportingFn) tuya.removeListener('reporting', this._reportingFn);
      if (this._responseFn)  tuya.removeListener('response',  this._responseFn);
    }
    await this._availability?.uninstall().catch(() => {});
  }

  onRenamed(name) {
    this.log(`Device renamed to: ${name}`);
    updateSiblingNames(this).catch(err => this.error('updateSiblingNames:', err.message));
  }

}

module.exports = NovaDigitalTuyaDpSwitchBase;
