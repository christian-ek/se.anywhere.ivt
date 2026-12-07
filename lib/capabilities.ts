/** A capability whose value is read straight from one gateway endpoint. */
export interface PolledCapability {
  name: string;
  endpoint: string;
  /** Changes rarely (setpoints), so it is read on fewer polls; see SLOW_READ_INTERVAL_MS. */
  slow?: boolean;
}

/** Read every poll; values go through `parseValue` (lib/values.ts). */
const Capabilities: PolledCapability[] = [
  { name: 'measure_temperature', endpoint: '/heatingCircuits/hc1/roomtemperature' },
  { name: 'measure_temperature.supply', endpoint: '/heatSources/actualSupplyTemperature' },
  { name: 'measure_temperature.return', endpoint: '/heatSources/returnTemperature' },
  { name: 'measure_temperature.outdoor', endpoint: '/system/sensors/temperatures/outdoor_t1' },
  { name: 'measure_temperature.water', endpoint: '/dhwCircuits/dhw1/actualTemp' },
  { name: 'pump_modulation', endpoint: '/heatingCircuits/hc1/pumpModulation' },
  { name: 'measure_temperature.water_setpoint', endpoint: '/dhwCircuits/dhw1/currentSetpoint', slow: true },
];

export default Capabilities;
