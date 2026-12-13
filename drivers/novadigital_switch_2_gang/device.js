'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// NovaDigital 2-gang ZCL switch. All logic lives in lib/ZclMultiGangSwitch.js.
class NovaDigitalSwitch2Gang extends ZclMultiGangSwitch {

  static config = { gangs: 2, indicatorMode: false };

}

module.exports = NovaDigitalSwitch2Gang;
