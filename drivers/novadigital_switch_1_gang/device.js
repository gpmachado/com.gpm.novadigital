'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// NovaDigital 1-gang ZCL switch. All logic lives in lib/ZclMultiGangSwitch.js.
class NovaDigitalSwitch1Gang extends ZclMultiGangSwitch {

  static config = { gangs: 1, indicatorMode: false };

}

module.exports = NovaDigitalSwitch1Gang;
