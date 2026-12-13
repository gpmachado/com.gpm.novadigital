'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

/**
 * NovaDigital 4-gang ZCL switch (TS0004 / _TZ3000_lwthnp7j). All logic lives in
 * lib/ZclMultiGangSwitch.js. Main device = endpoint 1; secondSwitch, thirdSwitch and
 * fourthSwitch = endpoints 2-4, which expose only onOff + tuyaPowerOnState.
 */
class NovaDigitalSwitch4GangZcl extends ZclMultiGangSwitch {

  static config = { gangs: 4, indicatorMode: true };

}

module.exports = NovaDigitalSwitch4GangZcl;
