import Homey from 'homey';
import {
  loginErrorKey, missingCredential, normalizeCredentials,
} from '../../lib/credentials';
import { connectAndVerify } from '../../lib/gateway-client';
import type HeatPumpDevice from './device';

const DEFAULT_INTERVAL = 60;

class HeatPumpDriver extends Homey.Driver {

  override async onInit() {
    const { flow } = this.homey;

    flow.getConditionCard('hotwater_mode_is')
      .registerRunListener(({ device, mode }: { device: HeatPumpDevice; mode: string }) => (
        device.getCapabilityValue('ivt_hotwater_mode') === mode
      ));

    flow.getConditionCard('compressor_is_running')
      .registerRunListener(({ device }: { device: HeatPumpDevice }) => (
        device.getCapabilityValue('compressor_active') === true
      ));

    flow.getActionCard('set_hotwater_mode')
      .registerRunListener(({ device, mode }: { device: HeatPumpDevice; mode: string }) => (
        device.triggerCapabilityListener('ivt_hotwater_mode', mode)
      ));

    flow.getActionCard('extra_hot_water')
      .registerRunListener(({ device }: { device: HeatPumpDevice }) => (
        device.triggerCapabilityListener('hotwater_boost', true)
      ));

    flow.getActionCard('set_hotwater_temperature')
      .registerRunListener(({ device, level, temperature }: { device: HeatPumpDevice; level: string; temperature: number }) => (
        device.setHotWaterTemperature(level, temperature)
      ));
  }

  override async onPair(session: Homey.Driver.PairSession) {
    session.setHandler('validate_device', async (input: Record<string, unknown>) => {
      const credentials = normalizeCredentials(input);
      if (missingCredential(credentials)) throw new Error(this.homey.__('errors.missing_credentials'));

      // Check before logging in: the gateway allows one session per serial,
      // so logging in again would cut off the device that already exists.
      const exists = this.getDevices()
        .some((device) => String(device.getData().id).replace(/\s+/g, '') === credentials.serial);
      if (exists) throw new Error(this.homey.__('errors.already_added'));

      await this.verify(credentials);

      const interval = Math.min(Math.max(Math.round(Number(input.interval)) || DEFAULT_INTERVAL, 10), 3600);
      return {
        name: this.homey.__('device.default_name'),
        data: { id: credentials.serial },
        settings: { ...credentials, interval },
      };
    });
  }

  /** Lets the user enter a new access key or password without removing the device. */
  override async onRepair(session: Homey.Driver.PairSession, device: HeatPumpDevice) {
    session.setHandler('get_serial', async () => device.getSetting('serial'));

    session.setHandler('update_credentials', async (input: Record<string, unknown>) => {
      const credentials = normalizeCredentials({ ...input, serial: device.getSetting('serial') });
      await device.switchCredentials(credentials);
      await device.setSettings({ key: credentials.key, password: credentials.password });
      return true;
    });
  }

  private async verify(credentials: ReturnType<typeof normalizeCredentials>) {
    try {
      const client = await connectAndVerify(credentials, {
        onError: (err) => this.error('XMPP client error during pairing:', err.message),
      });
      client.end();
    } catch (err) {
      this.log('Login failed during pairing:', (err as Error).message);
      throw new Error(this.homey.__(`errors.${loginErrorKey(err)}`));
    }
  }

}

export = HeatPumpDriver;
