'use strict';

/**
 * Base smart plug driver: TS011F _TZ3000_88iqnhvd and _TZ3000_okaz9tjs.
 *
 * Both measure real power in activePower (verified 2026-12-05): okaz9tjs 1854 W microwave and
 * 126 W freezer compressor; 88iqnhvd 351-438 W pump at 2.0-2.3 A / 226 V, power factor ~0.8.
 * V x A would show volt-amperes instead (~162 for that freezer, ~500 for the pump), so this
 * driver has no calcPower setting - the same choice as z2m.
 *
 * _TZ3000_88iqnhvd gets attribute reporting for current/power/voltage/energy (z2m
 * TS011F_plug_1): changes show within ~10 s and SmartPlugBase skips its polls while reports
 * keep arriving. _TZ3000_okaz9tjs (appVersion 100) is z2m's TS011F_plug_3, "power monitoring by
 * polling": it refuses reporting (UNREPORTABLE_ATTRIBUTE; z2m issue #29034), so it is polled.
 */

const SmartPlugBase = require('../../lib/SmartPlugBase');

// minChange units: rmsCurrent mA, activePower W, rmsVoltage V, currentSummationDelivered 0.01 kWh.
const REPORTING = {
  rmsCurrent: { minInterval: 10, maxInterval: 300, minChange: 50 },
  activePower: { minInterval: 10, maxInterval: 300, minChange: 10 },
  rmsVoltage: { minInterval: 60, maxInterval: 600, minChange: 5 },
  currentSummationDelivered: { minInterval: 60, maxInterval: 900, minChange: 1 },
};

const POLLING_ONLY = ['_TZ3000_okaz9tjs'];

class SmartPlugDevice extends SmartPlugBase {

  get electricalReporting() {
    return POLLING_ONLY.includes(this._manufacturerName) ? null : REPORTING;
  }

  get usesActivePower() {
    return true;
  }

}

module.exports = SmartPlugDevice;
