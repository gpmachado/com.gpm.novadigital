'use strict';

/**
 * Variant driver for the TS011F / _TZ3210_fgwhjm9j smart plug.
 *
 * This device reports electrical measurements much more frequently than the
 * _TZ3000_okaz9tjs variant, so it configures reduced reporting intervals on
 * top of the shared SmartPlugBase behaviour.
 */

const SmartPlugBase = require('../../lib/SmartPlugBase');

const REDUCED_REPORTING = {
  activePower: { minInterval: 30, maxInterval: 300, minChange: 5 },
  rmsCurrent: { minInterval: 30, maxInterval: 300, minChange: 50 },
  rmsVoltage: { minInterval: 60, maxInterval: 600, minChange: 2 },
  currentSummationDelivered: {
    minInterval: 60,
    maxInterval: 900,
    minChange: 1,
  },
};

class SmartPlug2Device extends SmartPlugBase {

  get logTag() {
    return 'SP2';
  }

  /** Applied by SmartPlugBase._safeSetupAttributeReporting, after the shared onOff reporting. */
  get electricalReporting() {
    return REDUCED_REPORTING;
  }
}

module.exports = SmartPlug2Device;
