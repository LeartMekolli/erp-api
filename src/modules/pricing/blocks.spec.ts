import { unitsInBlocks } from './blocks';
import type { Block } from './blocks';

describe('unitsInBlocks', () => {
  it('collects the units of a batch loss and a per-measure block', () => {
    const blocks: Block[] = [
      {
        kind: 'batch',
        size: 10,
        cost_per_batch: '5',
        material: { source: { configuration: true }, amount: '12', unit: 'g' },
      },
      { kind: 'per_measure', measure: 'surface_area', unit: 'cm2', rate: '0.5' },
    ];
    expect(unitsInBlocks(blocks)).toEqual(new Set(['g', 'cm2']));
  });

  it('collects the unit of a time block that charges per measure', () => {
    const blocks: Block[] = [
      { kind: 'machine_time', base_minutes: '1', per: { measure: 'volume', unit: 'cm3', minutes: '2' }, hourly_rate: '30' },
      { kind: 'labour', base_minutes: '1', hourly_rate: '20' },
    ];
    expect(unitsInBlocks(blocks)).toEqual(new Set(['cm3']));
  });

  it('has none for blocks that name no unit', () => {
    const blocks: Block[] = [
      { kind: 'material', source: { configuration: true }, basis: 'weight', loss_percent: '5' },
      { kind: 'fixed', amount: '3' },
      { kind: 'setup', amount: '10' },
    ];
    expect(unitsInBlocks(blocks).size).toBe(0);
  });
});
