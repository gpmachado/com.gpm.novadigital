'use strict';

const { Cluster, ZCLDataTypes } = require('zigbee-clusters');

/**
 * @file TuyaE000Cluster.js
 * @description Tuya proprietary cluster 0xE000 (57344).
 *
 * Present on EP1 only of all known Tuya switch/plug devices:
 *   TS011F  _TZ3000_88iqnhvd  smart plug (metering)
 *   TS0003  _TZ3000_fawk5xjv  3-gang wall switch
 *   (and other TS000x / TS011x variants)
 *
 * PURPOSE:
 *   Reports inching/countdown configuration via unsolicited reportAttributes
 *   frames sent on reconnect or after countdown changes.
 *   This cluster MUST be registered in clusterRegistry so the SDK routes
 *   incoming frames to a handler - without it every reconnect logs
 *   "cluster_unavailable" for each spontaneous report.
 *
 * ATTRIBUTE MAP (decoded from pcap):
 *   0xD001  inchingTime    - configured countdown duration in seconds (READ-ONLY here)
 *   0xD002  inchingRemain  - remaining countdown time in seconds      (READ-ONLY here)
 *
 * Both attributes use Tuya's non-standard type 0x48:
 *   wire format = [len: uint8 = 2][value: uint16 big-endian]
 *
 * HOW TO CONFIGURE COUNTDOWN (write path):
 *   Write onOff cluster attrs onTime (0x4001) + offWaitTime (0x4002)
 *   to the same value in seconds via ExtendedOnOffCluster - NOT via this cluster.
 *
 * TOPOLOGY:
 *   E000 is always EP1-only (global, not per-gang).
 *   E001 (TuyaPowerOnStateCluster) appears on every endpoint (per-gang).
 *
 * @extends Cluster
 */

/**
 * Tuya non-standard ZCL data type 0x48.
 * Wire format: [len: uint8 = 2][value: uint16 big-endian]
 * Used by Tuya firmware for uint16 values inside E000 attribute reports.
 *
 * `length: 3` (not `size`) is required so zigbee-clusters ZCLAttributeDataRecord
 * takes the fixed-size branch: `res.value = DataType.fromBuffer(buf, i)`.
 */
const tuyaUint16 = {
  id: 0x48,
  length: 3,
  fromBuffer(buf, i) {
    // i points to the data bytes (after the wire dataType byte).
    // Wire: [len=2: uint8][value: uint16BE] - skip len, return the uint16 value.
    return buf.readUInt16BE(i + 1);
  },
  toBuffer(buf, value, i) {
    buf.writeUInt8(2, i);
    buf.writeUInt16BE(value, i + 1);
    return 3; // bytes written
  },
};

class TuyaE000Cluster extends Cluster {

  static get ID() { return 0xE000; }
  static get NAME() { return 'tuyaE000'; }

  static get ATTRIBUTES() {
    return {
      /** Configured inching/countdown duration in seconds (0xD001). READ-ONLY. */
      inchingTime:   { id: 0xD001, type: tuyaUint16 },

      /** Remaining countdown time in seconds (0xD002). READ-ONLY. */
      inchingRemain: { id: 0xD002, type: tuyaUint16 },

      /**
       * Per-gang INCHING list (0xD003). String holding a base64-encoded binary list.
       * Persistent inching (survives power cut), set via the setInching command (0xFB).
       * Decoded format = concatenated 3-byte records: [state, value_uint16_BE_seconds]
       *   state = base(gang) + enabled, base = 0 for gang1, else 2^(gang-1)
       *   (gang1: 0/1, gang2: 2/3, gang3: 4/5, gang4: 8/9, gang5: 16/17, gang6: 32/33)
       *   Same as z2m tuya.valueConverter.inchingSwitch; the two formulas only agree up to gang3.
       * The device echoes this attribute on every reconnect (boot config dump).
       * Use TuyaE000Cluster.decodeInching() / encodeInching() to (de)serialize.
       */
      inchingList: { id: 0xD003, type: ZCLDataTypes.string },
    };
  }

  static get COMMANDS() {
    return {
      /**
       * Set the per-gang inching list (cmd 0xFB, cluster-specific, client->server).
       * Payload = the raw ASCII bytes of the base64 string (no length prefix).
       * Build with encodeInching() then: setInching({ data: Buffer.from(b64, 'ascii') }).
       */
      setInching: {
        id: 0xFB,
        args: { data: ZCLDataTypes.buffer },
      },
    };
  }

  /** State base for a 1-based gang: 0 for gang1, 2^(gang-1) from gang2 on. */
  static _gangBase(gang) {
    return gang === 1 ? 0 : 2 ** (gang - 1);
  }

  /** Inverse of _gangBase (enable bit stripped). Returns null for an invalid state. */
  static _gangFromState(state) {
    const base = state & ~1;
    if (base === 0) return 1;
    const gang = Math.log2(base) + 1;
    return Number.isInteger(gang) ? gang : null;
  }

  /**
   * Encode an inching configuration into the base64 string the device expects.
   * @param {Array<{gang:number, enable:boolean, time:number}>} records
   *   gang 1-based; time in seconds (0-65535).
   * @returns {string} base64 string for setInching / inchingList
   */
  static encodeInching(records) {
    const buf = Buffer.alloc(records.length * 3);
    records.forEach((r, n) => {
      const state = TuyaE000Cluster._gangBase(r.gang) + (r.enable ? 1 : 0);
      buf.writeUInt8(state, n * 3);
      buf.writeUInt16BE(r.time & 0xffff, n * 3 + 1);
    });
    return buf.toString('base64');
  }

  /**
   * Decode the device's base64 inching list back into per-gang records.
   * @param {string} b64
   * @returns {Array<{gang:number, enable:boolean, time:number}>}
   */
  static decodeInching(b64) {
    const buf = Buffer.from(b64 || '', 'base64');
    const out = [];
    for (let i = 0; i + 3 <= buf.length; i += 3) {
      const state = buf.readUInt8(i);
      const gang = TuyaE000Cluster._gangFromState(state);
      if (gang === null) continue; // not a valid base - skip rather than mis-assign
      out.push({
        gang,
        enable: (state & 1) === 1,
        time: buf.readUInt16BE(i + 1),
      });
    }
    return out;
  }
}

module.exports = TuyaE000Cluster;
