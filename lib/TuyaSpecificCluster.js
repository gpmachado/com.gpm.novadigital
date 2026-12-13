'use strict';

/**
 * @file TuyaSpecificCluster.js
 * @description Tuya manufacturer cluster 0xEF00, used by the datapoint switches
 * (lib/NovaDigitalTuyaDpSwitchBase.js).
 *
 * Only what this app uses is handled: it sends `datapoint` and listens to `reporting` and
 * `response`. The other commands a device may send are defined so they are decoded and get a
 * no-op handler: zigbee-clusters answers a command without a handler with an UNSUP_CLUSTER_COMMAND
 * default response.
 *
 * Command ids and names follow zigbee-herdsman (manuSpecificTuya) and zhaquirks (TuyaNewManufCluster).
 */

const { Cluster, ZCLDataTypes } = require('zigbee-clusters');
const { splitDatapoints } = require('./tuyaDatapoints');

/** One datapoint record. A command can carry several: see lib/tuyaDatapoints.js. */
const DATAPOINT_ARGS = {
  status: ZCLDataTypes.uint8,
  transid: ZCLDataTypes.uint8,
  dp: ZCLDataTypes.uint8,
  datatype: ZCLDataTypes.uint8,   // 0=raw, 1=bool, 2=value, 3=string, 4=enum, 5=bitmap
  length: ZCLDataTypes.data16,    // big-endian, like the rest of the Tuya DP frame
  data: ZCLDataTypes.buffer,
};

const COMMANDS = {
  // Coordinator -> device: write a datapoint.
  datapoint: { id: 0x00, args: DATAPOINT_ARGS },
  // Device -> coordinator: datapoint changed on its own.
  reporting: { id: 0x01, args: DATAPOINT_ARGS },
  // Device -> coordinator: answer to `datapoint`.
  response: { id: 0x02, args: DATAPOINT_ARGS },
  // Device -> coordinator: periodic status report, same layout as `reporting`.
  activeStatusReport: { id: 0x06, args: DATAPOINT_ARGS },
  // Device -> coordinator: MCU firmware version (answer to request 0x10, which this app never sends).
  mcuVersionResponse: { id: 0x11, args: { payload: ZCLDataTypes.buffer } },
  // Device -> coordinator: asks for the time. The switches have no clock; nothing answers it.
  mcuSyncTime: { id: 0x24, args: { payload: ZCLDataTypes.buffer } },
};

class TuyaSpecificCluster extends Cluster {

  static get ID() {
    return 0xEF00;
  }

  static get NAME() {
    return 'tuya';
  }

  static get ATTRIBUTES() {
    return {};
  }

  static get COMMANDS() {
    return COMMANDS;
  }

  onReporting(frame) {
    for (const record of splitDatapoints(frame)) this.emit('reporting', record);
  }

  onResponse(frame) {
    for (const record of splitDatapoints(frame)) this.emit('response', record);
  }

  // Decoded only, so they are not answered with UNSUP_CLUSTER_COMMAND.
  onActiveStatusReport() {}
  onMcuVersionResponse() {}
  onMcuSyncTime() {}

}

module.exports = TuyaSpecificCluster;
