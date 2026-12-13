'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// NovaDigital 3-gang ZCL switch. All logic lives in lib/ZclMultiGangSwitch.js.
class NovaDigitalSwitch3Gang extends ZclMultiGangSwitch {

  static config = { gangs: 3, indicatorMode: true };

}

module.exports = NovaDigitalSwitch3Gang;
