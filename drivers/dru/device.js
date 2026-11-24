'use strict';

const net = require('net');
const Homey = require('homey');
const Modbus = require('jsmodbus');

// Dru Modbus TCP holding registers (Honeywell gateway, unit id 2)
const UNIT_ID = 2;
const REG_ACTION = 40200; // write-only command register
const REG_FLAME = 40201; // flame height 0..100, reads 254 when off or right after ignition
const REG_STATUS = 40203; // bitmask, see STATUS
const REG_FAULT = 40204;
const REG_RSSI = 40206; // fireplace signal, dBm = -raw / 2
const REG_TEMP = 40207; // room temperature * 10

const ACTION = {
  IGNITE: 101, // verified: starts with both burners
  OFF: 3, // verified: main burner off
  FULL_OFF: 1, // also puts out the pilot flame
  BURNER2_ON: 102,
  BURNER2_OFF: 4,
  ECO_ON: 105,
  ECO_OFF: 7,
};
const STATUS = { PILOT: 2, MAIN: 4, BURNER2: 8, ECO_WAVE: 512 };

const TIMEOUT_MS = 5000;
const RECONNECT_MS = 30000; // doubles per failed attempt up to RECONNECT_MAX_MS, so a struggling gateway is left alone
const RECONNECT_MAX_MS = 300000;
const OFFLINE_FIRST_MS = 5 * 60000; // gateway_unreachable trigger: first after 5 min, then every 30 min
const OFFLINE_REPEAT_MS = 30 * 60000;
const ARM_MS = 15000;
const SETTLE_MS = 3000; // quiet time after a command before reading again

class DruDevice extends Homey.Device {

  async onInit() {
    if (this.hasCapability('ignition_busy')) await this.removeCapability('ignition_busy'); // bit 15 turned out to be set while burning too
    if (this.getCapabilityValue('ignite_armed')) await this.setCapabilityValue('ignite_armed', false);

    this.registerCapabilityListener('onoff', async (on) => {
      if (!on) return this.turnOff();
      if (!this.getCapabilityValue('ignite_armed')) {
        throw new Error(this.homey.__('error.locked'));
      }
      return this.ignite();
    });
    this.registerCapabilityListener('ignite_armed', async (armed) => {
      this.homey.clearTimeout(this.armTimer);
      if (armed) {
        this.armTimer = this.homey.setTimeout(() => {
          this.setCapabilityValue('ignite_armed', false).catch(this.error);
        }, ARM_MS);
      }
    });
    this.registerCapabilityListener('dim', (dim) => this.setFlame(Math.round(dim * 100)));
    this.registerCapabilityListener('burner2', (on) => this.setBurner2(on));
    this.registerCapabilityListener('eco_wave', (on) => this.setEcoWave(on));
    this.registerCapabilityListener('button.full_off', () => this.fullOff());

    this.connect(this.getSettings());
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.some((k) => ['address', 'port', 'polling'].includes(k))) this.connect(newSettings);
  }

  async onUninit() {
    this.homey.clearTimeout(this.armTimer);
    this.homey.clearTimeout(this.offlineTimer);
    this.disconnect();
  }

  async onDeleted() {
    this.onUninit();
  }

  // Commands. ignite() skips the unlock step: the widget slide and Flow cards are their own confirmation.

  async ignite() {
    this.homey.clearTimeout(this.armTimer);
    await this.setCapabilityValue('ignite_armed', false);
    await this.write(REG_ACTION, ACTION.IGNITE);
    this.restoreFlame = true; // the fireplace starts at minimum flame, see poll()
    // Poll every 2 s until the main burner is on, so the flame height is restored right away (max 60 s).
    this.homey.clearInterval(this.fastTimer);
    const until = Date.now() + 60000;
    this.fastTimer = this.homey.setInterval(() => {
      if (!this.restoreFlame || Date.now() > until) return this.homey.clearInterval(this.fastTimer);
      this.poll();
    }, 2000);
  }

  async turnOff() {
    this.restoreFlame = false;
    await this.write(REG_ACTION, ACTION.OFF);
  }

  async fullOff() {
    this.restoreFlame = false;
    await this.write(REG_ACTION, ACTION.FULL_OFF);
  }

  async setFlame(height) {
    if (!this.getCapabilityValue('onoff')) throw new Error(this.homey.__('error.notOn'));
    await this.write(REG_FLAME, height);
  }

  async setBurner2(on) {
    if (on && !this.getCapabilityValue('onoff')) throw new Error(this.homey.__('error.notOn'));
    await this.write(REG_ACTION, on ? ACTION.BURNER2_ON : ACTION.BURNER2_OFF);
  }

  async setEcoWave(on) {
    if (on && !this.getCapabilityValue('onoff')) throw new Error(this.homey.__('error.notOn'));
    await this.write(REG_ACTION, on ? ACTION.ECO_ON : ACTION.ECO_OFF);
  }

  // Discovery: follow the gateway when it gets a new IP address. Older devices were paired by IP, so match that too.

  onDiscoveryResult(result) {
    return result.id === this.getData().id || result.address === this.getSetting('address');
  }

  async onDiscoveryAvailable(result) {
    if (result.address !== this.getSetting('address')) return this.onDiscoveryAddressChanged(result);
    if (!this.getAvailable()) this.connect(this.getSettings()); // back after a power cycle, skip the backoff wait
  }

  async onDiscoveryAddressChanged(result) {
    if (result.address === this.getSetting('address')) return;
    this.log('Gateway moved to', result.address);
    await this.setSettings({ address: result.address });
    this.connect(this.getSettings());
  }

  // Connection

  connect({ address, port, polling }) {
    this.disconnect();
    this.log(`Connecting to ${address}:${port}`);

    const socket = new net.Socket();
    this.socket = socket;
    this.client = new Modbus.client.TCP(socket, UNIT_ID, TIMEOUT_MS);

    socket.on('connect', () => {
      this.log('Connected');
      this.reconnectDelay = RECONNECT_MS;
      this.homey.clearTimeout(this.offlineTimer);
      this.offlineTimer = null;
      this.setAvailable().catch(this.error);
      this.poll();
      this.pollTimer = this.homey.setInterval(() => this.poll(), polling * 1000);
    });
    socket.on('error', (err) => this.error('Socket error:', err.message));
    socket.on('close', () => {
      if (this.socket !== socket) return; // replaced by a newer connection
      this.setUnavailable(this.homey.__('error.unreachable', { address, port })).catch(this.error);
      this.disconnect();
      if (!this.offlineTimer) this.offlineTimer = this.homey.setTimeout(() => this.reportOffline(), OFFLINE_FIRST_MS);
      const delay = this.reconnectDelay || RECONNECT_MS;
      this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS);
      this.reconnectTimer = this.homey.setTimeout(() => this.connect(this.getSettings()), delay);
    });

    socket.connect({ host: address, port });
  }

  reportOffline() {
    this.log('Gateway unreachable, firing trigger');
    this.homey.flow.getDeviceTriggerCard('gateway_unreachable').trigger(this).catch(this.error);
    this.offlineTimer = this.homey.setTimeout(() => this.reportOffline(), OFFLINE_REPEAT_MS);
  }

  disconnect() {
    this.homey.clearInterval(this.pollTimer);
    this.homey.clearInterval(this.fastTimer);
    this.homey.clearTimeout(this.reconnectTimer);
    this.homey.clearTimeout(this.settleTimer);
    this.homey.clearTimeout(this.recheckTimer);
    const { socket } = this;
    this.socket = null;
    this.client = null;
    if (socket) socket.destroy();
  }

  async read(register) {
    const { response } = await this.client.readHoldingRegisters(register, 1);
    return response.body.valuesAsArray[0];
  }

  async write(register, value) {
    if (!this.client) throw new Error(this.homey.__('error.notConnected'));
    this.log('Write', register, value);
    try {
      await this.client.writeSingleRegister(register, value);
    } catch (err) {
      // jsmodbus rejects with plain objects, which Homey would show as "[object Object]".
      this.error('Write failed:', err.message || err.err || err);
      throw new Error(this.homey.__('error.noResponse'));
    }
    // Give the fireplace a moment before reading again, one read after the command.
    this.quietUntil = Date.now() + SETTLE_MS;
    this.homey.clearTimeout(this.settleTimer);
    this.settleTimer = this.homey.setTimeout(() => { this.quietUntil = 0; this.poll(); }, SETTLE_MS);
  }

  async poll() {
    if (!this.client || this.polling || Date.now() < (this.quietUntil || 0)) return;
    this.polling = true;
    try {
      // One register per request: the gateway resets on reads that touch unknown registers.
      const status = await this.read(REG_STATUS);
      const fault = await this.read(REG_FAULT);
      const temp = await this.read(REG_TEMP);
      const flame = await this.read(REG_FLAME);
      const rssi = await this.read(REG_RSSI);

      await this.setCapabilityValue('measure_temperature', temp / 10);
      await this.setCapabilityValue('signal_strength', Math.round(-rssi / 2));

      // The gateway now and then returns a one-off wrong status or fault (seen at night with the fireplace off:
      // eco wave, pilot flame and alarm flipping on and off). Only accept a change once a second read agrees.
      const changed = status !== this.getCapabilityValue('status_raw') || fault !== this.getCapabilityValue('fault_code');
      const seen = `${status}/${fault}`;
      if (changed && seen !== this.unconfirmed) {
        this.log('Status', status, 'fault', fault, 'flame', flame, '(checking again)');
        this.unconfirmed = seen;
        this.homey.clearTimeout(this.recheckTimer);
        this.recheckTimer = this.homey.setTimeout(() => this.poll(), 2000);
        return;
      }
      this.unconfirmed = null;
      if (changed || flame !== this.lastFlame) this.log('Status', status, 'flame', flame, 'fault', fault);
      this.lastFlame = flame;
      const main = Boolean(status & STATUS.MAIN);
      await this.setCapabilityValue('onoff', main);
      await this.setCapabilityValue('burner2', main && Boolean(status & STATUS.BURNER2)); // meaningless while off
      await this.setCapabilityValue('pilot_flame', Boolean(status & STATUS.PILOT));
      await this.setCapabilityValue('eco_wave', main && Boolean(status & STATUS.ECO_WAVE));
      await this.setCapabilityValue('status_raw', status);
      await this.setCapabilityValue('fault_code', fault);
      await this.setCapabilityValue('alarm_generic', fault !== 0);
      if (flame <= 100) await this.setCapabilityValue('dim', flame / 100); // 254 = no height set (e.g. just ignited), keep last value
      if (this.restoreFlame && main) {
        // After ignition the fireplace burns at minimum (reads 254): send the last flame height like the Dru app does.
        this.restoreFlame = false;
        if (flame > 100) await this.write(REG_FLAME, Math.round(this.getCapabilityValue('dim') * 100) || 100);
      }
    } catch (err) {
      const code = err.response && err.response.body && err.response.body.code;
      this.error('Poll failed:', err.message || err.err || err, code !== undefined ? `code ${code}` : '');
      // Modbus exceptions mean the link is fine; anything else (timeout, closed) forces a reconnect.
      if (err.err !== 'ModbusException' && this.socket) this.socket.destroy();
    } finally {
      this.polling = false;
    }
  }

}

module.exports = DruDevice;
