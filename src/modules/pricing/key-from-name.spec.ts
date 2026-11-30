import { keySchema } from './decimals';
import { firstFreeKey, keyFromName } from './key-from-name';

describe('keyFromName', () => {
  it.each([
    ['Casting', 'casting'],
    ['Lost-wax casting', 'lost_wax_casting'],
    ['  Polishing & plating  ', 'polishing_plating'],
    ['Ätzen über Nacht', 'atzen_uber_nacht'],
    ['3D print', 'step_3d_print'],
    ['', 'step'],
    ['!!!', 'step'],
  ])('makes %j into %j', (name, key) => {
    expect(keyFromName(name, 'step')).toBe(key);
  });

  it('always fits the key schema, with room for a suffix', () => {
    const key = keyFromName(`${'a'.repeat(100)} b`, 'step');
    expect(key.length).toBeLessThanOrEqual(58);
    expect(keySchema.safeParse(`${key}_999`).success).toBe(true);
    expect(keyFromName(`${'a'.repeat(57)} b`, 'step')).toBe('a'.repeat(57));
  });
});

describe('firstFreeKey', () => {
  it('keeps the key when free, else numbers it from 2', () => {
    expect(firstFreeKey('casting', new Set(['polishing']))).toBe('casting');
    expect(firstFreeKey('casting', new Set(['casting']))).toBe('casting_2');
    expect(firstFreeKey('casting', new Set(['casting', 'casting_2', 'casting_3']))).toBe('casting_4');
  });
});
