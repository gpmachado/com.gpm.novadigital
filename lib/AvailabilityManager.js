'use strict';

/**
 * @file AvailabilityManager.js
 * @description Zigbee device availability, kept deliberately small. Three signals:
 *  1. Seen:        any inbound frame marks the device available and resets the failure count.
 *  2. Silent:      no frame for `timeout` marks it unavailable ("No activity for Nmin").
 *  3. No response: `failuresToOffline` failed sends in a row, with no frame in between, mark it
 *                  unavailable ("No response to commands").
 * Homey does not mark a Zigbee device unavailable on silence, and does not mark it available
 * again when it talks (verified on a ZBMINIR2 in com.gpm.sonoff), so both directions are done here.
 *
 * Everything is in memory. Nothing is written to the Store, and nothing is restored after an
 * app restart: every device restarts as "seen now" and gets a boot grace before the watchdog
 * and the send-failure counter are allowed to act. Homey runs for long periods, so restarts are
 * rare and not worth code. RejoinManager is separate (see ./RejoinManager.js).
 *
 * Nova Digital only has mains-powered switches and smart plugs, so there is no battery-sensor
 * (Callback) manager here, unlike the Sonoff reference. Reference implementation:
 * ~/HomeyApp/homey.gpm.sonoff/lib/AvailabilityManager.js; model: ~/HomeyApp/MODELO_DISPONIBILIDADE_LEVE.md.
 *
 * ## AvailabilityManagerPassive - mains-powered devices
 * Hooks node.handleFrame (through FrameMiddleware) to see ANY inbound frame with no extra
 * traffic, and wraps zclNode.sendFrame to count failed sends. It is the only manager (Nova
 * Digital has no battery devices), so there is no base class.
 * ```js
 * const { installAvailability } = require('../../lib/AvailabilityManager');
 * // main device only (one per Zigbee node). Resolves to null when the install failed: the
 * // device keeps working without availability instead of failing its init.
 * this._availability = await installAvailability(this);
 * // in onDeleted/onUninit:
 * this._availability?.uninstall().catch(() => {});
 * ```
 *
 * ## Effects of a transition
 * markAvailable()/markUnavailable() are the only ways to change state. Besides setAvailable /
 * setUnavailable on every sibling gang (getNodeDevices) they keep what the Nova drivers rely on:
 * the is_availability capability (false BEFORE setUnavailable so Homey fires the capability
 * flow, true after setAvailable) and the device's onBecameAvailable/onBecameUnavailable hooks,
 * once per transition. The capability flow is the only availability flow: the device flow cards
 * "Became available / Became unavailable" were removed (nobody used them).
 *
 * is_availability is also the marker of the MAIN device (EP1): only the main device lists it,
 * the sub-device gangs do not, and the ten backlight flow cards filter on
 * `driver_id=<driver>&capabilities=is_availability` so they appear only on gang 1, next to the
 * backlight_enabled setting that only gang 1 has. Do not remove the capability without another
 * way to tell the main device apart (main and sub-devices otherwise share class and onoff).
 *
 * ## Global on/off switch
 * The homey.settings key `availability_enabled` (settings page, api.js getAvailabilitySetting /
 * setAvailabilitySetting). When off, nothing is marked unavailable. The check lives inside
 * markUnavailable(), the single way to go unavailable, so no caller can bypass it. Activity
 * tracking and statistics keep running, and switching off restores every device that is
 * currently unavailable.
 *
 * Statistics (Traffic tab): hourly buckets in memory (HourlyMessageStats). Passive counts raw
 * inbound frames. They never influence availability decisions.
 */

const { AVAILABILITY_ENABLED_SETTING_KEY, HEARTBEAT_FAST_MS, ZCL_DEBUG } = require('./constants');
const { HourlyMessageStats } = require('./HourlyMessageStats');
const { FrameMiddleware, FRAME_PRIORITY } = require('./FrameMiddleware');
const { isDeviceUnreachable } = require('./errorUtils');
const { logBasicFrameNeedingResponse } = require('./zclDebug');

const CHECK_INTERVAL_MS = 60 * 1000;
const BOOT_GRACE_MS = 5 * 60 * 1000;
// Failed sends in a row (no frame in between) before a device is marked unavailable. No minimum
// gap between failures: a user pressing "on" five times in a row is five commands.
const FAILURES_TO_OFFLINE = 5;

class AvailabilityManagerPassive {

  static STATS_MODE = 'frames';

  /**
   * @param {import('homey-zigbeedriver').ZigBeeDevice} device
   * @param {object} options
   * @param {number} options.timeout - Silence before "unavailable", in ms
   */
  constructor(device, { timeout } = {}) {
    if (!device) throw new Error('[Availability] device is required');
    if (!timeout || timeout <= 0) throw new Error('[Availability] timeout must be positive');

    this.device = device;
    this.timeout = timeout;
    this._installed = false;
    this._installedAt = 0;
    this._lastSeen = 0;              // in memory only
    this._failures = 0;              // failed sends in a row, reset by any frame
    this._watchdogStart = null;
    this._watchdogInterval = null;
    this._zigbeeNode = null;         // kept for cleanup (unregister from FrameMiddleware)
    this._markingAvailable = false;  // reentrancy guards: one onBecame* call per transition
    this._markingUnavailable = false;
    this._messageStats = new HourlyMessageStats();
  }

  // -- Lifecycle --------------------------------------------------------------

  async install() {
    if (this._installed) { this.device.error('[Availability] Already installed'); return; }

    try {
      await this._installFrameHook();
      this._installSendHook();
    } catch (err) {
      // Roll back a partial install (e.g. frame hook in place, send hook failed).
      this._removeHooks();
      this.device.error('[Availability] Installation failed:', err.message);
      throw err;
    }

    this._lastSeen = Date.now();   // baseline; the boot grace covers the rest
    this._installedAt = Date.now();
    // Seed is_availability only when it has never been set (fresh pairing, or capability just
    // added). Homey persists capability values across restarts, so an existing false stays.
    if (this.device.hasCapability('is_availability')) {
      const current = this.device.getCapabilityValue('is_availability');
      if (current === null || current === undefined) {
        this.device.setCapabilityValue('is_availability', true).catch(() => {});
      }
    }
    this._startWatchdog();
    this._installed = true;
    this.device.log('[Availability] Passive monitoring enabled');
  }

  async uninstall() {
    if (!this._installed) return;
    // Set synchronously, before any await: onUninit and onDeleted both call _teardown().
    this._installed = false;
    this._stopWatchdog();
    this._removeHooks();
    this._lastSeen = 0;
    this._installedAt = 0;
    this.device.log('[Availability] Uninstalled');
  }

  // -- Signal 1: seen ---------------------------------------------------------

  /**
   * Any sign of life: remember it, forget earlier send failures, restore availability.
   * @param {string} source - Log label (e.g. 'ep1 cl:0x0006', 'reporting')
   */
  async _markAlive(source) {
    this._lastSeen = Date.now();
    this._failures = 0;
    if (!this.device.getAvailable()) {
      this.device.log(`[Availability] Restoring (${source})`);
      await this.markAvailable();
    }
  }

  // -- Signal 2: silent -------------------------------------------------------

  /** True when this manager is allowed to mark the device unavailable right now. */
  _canMarkUnavailable() {
    return this._installed
      && this._isGloballyEnabled()
      && this.device.getAvailable()
      && Date.now() - this._installedAt >= BOOT_GRACE_MS;
  }

  _startWatchdog() {
    this._stopWatchdog();
    this.device.log('[Availability] Watchdog starting...');

    const tick = () => {
      if (!this._canMarkUnavailable()) return;
      const idle = Date.now() - this._lastSeen;
      if (idle > this.timeout) {
        this.markUnavailable(`No activity for ${Math.round(idle / 60000)}min`)
          .catch(err => this.device.error('[Availability] Watchdog error:', err.message));
      }
    };

    // Random phase within one interval: otherwise every watchdog started at boot ticks on the
    // same second.
    this._watchdogStart = this.device.homey.setTimeout(() => {
      this._watchdogStart = null;
      this._watchdogInterval = this.device.homey.setInterval(tick, CHECK_INTERVAL_MS);
    }, Math.floor(Math.random() * CHECK_INTERVAL_MS));
  }

  _stopWatchdog() {
    if (this._watchdogStart) {
      this.device.homey.clearTimeout(this._watchdogStart);
      this._watchdogStart = null;
    }
    if (this._watchdogInterval) {
      this.device.homey.clearInterval(this._watchdogInterval);
      this._watchdogInterval = null;
      this.device.log('[Availability] Watchdog stopped');
    }
  }

  // -- Signal 3: no response --------------------------------------------------

  /**
   * Called by the zclNode.sendFrame wrapper for every failed send. Homey's send error carries no
   * code, only text; isDeviceUnreachable() matches "Could not reach device" and "Timeout" (a
   * command that times out is evidence the device is not answering, too).
   */
  _onSendFailure(err) {
    if (!isDeviceUnreachable(err)) return;
    if (!this._canMarkUnavailable()) return;

    this._failures += 1;
    this.device.log(`[Availability] Send failed (${this._failures}/${FAILURES_TO_OFFLINE}): ${err.message}`);
    if (this._failures >= FAILURES_TO_OFFLINE) {
      this.markUnavailable('No response to commands')
        .catch(e => this.device.error('[Availability] Send-failure error:', e.message));
    }
  }

  // -- Hooks ------------------------------------------------------------------

  async _installFrameHook() {
    const node = await this.device.homey.zigbee.getNode(this.device);
    if (!node) throw new Error('[Availability] Failed to get ZigBee node');

    if (node._availabilityHookInstalled) {
      // Must be installed on exactly one device per Zigbee node (the main/EP1 device; siblings
      // get availability through the _getSiblings() cascade). A second instance would run its
      // own watchdog against a node it never receives frames from, silently going stale while
      // the physical device stays online. Fail loudly instead.
      throw new Error(
        '[Availability] node.handleFrame already hooked - install AvailabilityManagerPassive '
        + 'on the main/EP1 device only; siblings get availability via _getSiblings() cascade.',
      );
    }

    this._zigbeeNode = node;
    // Runs at FRAME_PRIORITY.AVAILABILITY, the lowest number (dispatched first): it sees every
    // frame before any later layer can swallow one (see the priority table in FrameMiddleware.js)
    // and never returns false itself.
    FrameMiddleware.for(node).register('availability', FRAME_PRIORITY.AVAILABILITY,
      (endpointId, clusterId, frame) => {
        if (ZCL_DEBUG) {
          // One line per inbound frame counted as activity, so the debug log shows exactly which
          // frames feed the heartbeat.
          logBasicFrameNeedingResponse(this.device, endpointId, clusterId, frame);
          const hex = Buffer.isBuffer(frame) ? frame.toString('hex') : '';
          this.device.log(`[Availability] frame ep${endpointId} cl:0x${clusterId.toString(16)} ${hex}`);
        }
        this._messageStats.record();
        // Fire-and-forget: the sibling cascade must not serialize the frame path, which other
        // consumers rely on for precise inter-frame rejoin/burst timing.
        this._markAlive(`ep${endpointId} cl:0x${clusterId.toString(16)}`)
          .catch(e => this.device.error('[Availability] handleFrame hook error:', e.message));
      });

    node._availabilityHookInstalled = true;
    this.device.log('[Availability] handleFrame hook installed');
  }

  /**
   * Outbound evidence, the counterpart of the passive inbound hook: wraps zclNode.sendFrame - the
   * function every cluster call goes through - and hands failures to _onSendFailure().
   */
  _installSendHook() {
    const zclNode = this.device.zclNode;
    if (!zclNode || typeof zclNode.sendFrame !== 'function') return;

    const original = zclNode.sendFrame;
    const wrapped = async (...args) => {
      if (!this._sendObserved) {
        // Proof that the hook really sees outbound traffic (a zigbee-clusters change that binds
        // sendFrame earlier would silently disable it - no line, no hook).
        this._sendObserved = true;
        if (ZCL_DEBUG) this.device.log('[Availability] Send-failure hook observed its first outbound frame');
      }
      try {
        return await original(...args);
      } catch (err) {
        this._onSendFailure(err);
        throw err;
      }
    };
    this._zclNodeForSend = zclNode;
    this._originalZclSendFrame = original;
    this._wrappedZclSendFrame = wrapped;
    zclNode.sendFrame = wrapped;
  }

  /**
   * Restore what the install methods replaced. The frame hook is only removed by the layer that
   * installed it, and the send hook only when it is still the current sendFrame, so a wrapper
   * added by someone else after us is never overwritten.
   */
  _removeHooks() {
    if (this._zclNodeForSend) {
      if (this._zclNodeForSend.sendFrame === this._wrappedZclSendFrame) {
        this._zclNodeForSend.sendFrame = this._originalZclSendFrame;
      }
      this._zclNodeForSend = null;
      this._originalZclSendFrame = null;
      this._wrappedZclSendFrame = null;
    }
    if (this._zigbeeNode) {
      FrameMiddleware.unregister(this._zigbeeNode, 'availability');
      this._zigbeeNode._availabilityHookInstalled = false;
      this._zigbeeNode = null;
      this.device.log('[Availability] handleFrame hook restored');
    }
    this._sendObserved = false;
  }

  // -- Global switch ----------------------------------------------------------

  /**
   * The app-wide availability_enabled setting. Read fresh every time (homey.settings.get is an
   * in-memory read); it is the authoritative check inside markUnavailable().
   */
  _isGloballyEnabled() {
    return this.device.homey.settings.get(AVAILABILITY_ENABLED_SETTING_KEY) !== false;
  }

  // -- Transitions and sibling cascade ----------------------------------------

  /**
   * Mark all sibling devices (gangs of one Zigbee node) available. Use instead of
   * device.setAvailable(). Sets is_availability=true AFTER setAvailable() so Homey fires the
   * capability-based flow trigger ("is_availability turns on") on an already-available device.
   */
  async markAvailable() {
    if (!this._installed) return;    // a frame still in flight after uninstall
    if (this._markingAvailable) return;
    this._markingAvailable = true;
    try {
      // A caller (API, announce) can restore a device that has been silent past the timeout;
      // without a fresh baseline the next watchdog tick would mark it unavailable again.
      this._lastSeen = Date.now();
      const wasUnavailable = !this.device.getAvailable();
      const changed = this._getSiblings().filter(s => !s.getAvailable());

      await Promise.allSettled(
        changed.map(s => {
          s.log('[Availability] Available');
          return s.setAvailable().catch(() => {});
        }),
      );
      this._failures = 0;

      // Main device only; the other gangs show the state through setAvailable/setUnavailable.
      if (this.device.hasCapability('is_availability')) {
        await this.device.setCapabilityValue('is_availability', true).catch(() => {});
      }

      if (wasUnavailable && typeof this.device.onBecameAvailable === 'function') {
        try {
          await this.device.onBecameAvailable();
        } catch (err) {
          this.device.error('[Availability] onBecameAvailable error:', err.message);
        }
      }
    } finally {
      this._markingAvailable = false;
    }
  }

  /**
   * The only way a device goes unavailable (watchdog, failed sends, or a caller; use it instead
   * of device.setUnavailable()). The global switch is checked here, right before the state
   * change. Sets is_availability=false BEFORE setUnavailable() so Homey fires the
   * capability-based flow trigger while the device is still available.
   * @param {string} reason
   */
  async markUnavailable(reason) {
    if (!this._installed) return;
    if (!this._isGloballyEnabled()) return;
    if (this._markingUnavailable) return;
    this._markingUnavailable = true;
    try {
      const wasAvailable = this.device.getAvailable();
      const changed = this._getSiblings().filter(s => s.getAvailable());

      if (this.device.hasCapability('is_availability')) {
        await this.device.setCapabilityValue('is_availability', false).catch(() => {});
      }

      await Promise.allSettled(
        changed.map(s => {
          s.log(`[Availability] Unavailable: ${reason}`);
          return s.setUnavailable(reason).catch(() => {});
        }),
      );
      this._failures = 0;

      if (wasAvailable && typeof this.device.onBecameUnavailable === 'function') {
        try {
          await this.device.onBecameUnavailable(reason);
        } catch (err) {
          this.device.error('[Availability] onBecameUnavailable error:', err.message);
        }
      }
    } finally {
      this._markingUnavailable = false;
    }
  }

  /** All Homey device instances sharing this physical Zigbee node. */
  _getSiblings() {
    try {
      const { getNodeDevices } = require('./connectedDevices');
      const siblings = getNodeDevices(this.device);
      return siblings.length ? siblings : [this.device];
    } catch (err) {
      this.device.error('[Availability] _getSiblings error:', err.message);
      return [this.device];
    }
  }

  // -- Public API -------------------------------------------------------------

  /**
   * Signal device activity from an explicit caller (e.g. report parser, poll response).
   * Not counted in the statistics: they count raw frames, which the frame hook already records,
   * so a parser calling this as a fallback must not count the same message twice.
   * @param {string} [source]
   */
  async notifyActivity(source = 'activity') {
    return this._markAlive(source);
  }

  getMessageStats() {
    return {
      mode: AvailabilityManagerPassive.STATS_MODE,
      ...this._messageStats.summary(),
    };
  }

  async resetMessageStats() {
    this._messageStats.reset();
    return this.getMessageStats();
  }
}

/**
 * Create and install the availability manager for a main/EP1 device. Availability is an
 * accessory: if the install fails, the device keeps working without it (null is returned and
 * the device is left out of the availability API) instead of failing its init.
 * @param {import('homey-zigbeedriver').ZigBeeDevice} device
 * @returns {Promise<AvailabilityManagerPassive|null>}
 */
async function installAvailability(device) {
  const manager = new AvailabilityManagerPassive(device, { timeout: HEARTBEAT_FAST_MS });
  try {
    await manager.install();
    return manager;
  } catch (err) {
    device.error('[Availability] disabled for this device:', err.message);
    return null;
  }
}

module.exports = {
  AvailabilityManagerPassive,
  installAvailability,
  HourlyMessageStats,
};
