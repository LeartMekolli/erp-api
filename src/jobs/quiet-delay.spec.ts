import { quietDelay } from './quiet-delay';

const MINUTE = 60_000;

describe('quietDelay', () => {
  it('waits the full quiet period while the first event is recent', () => {
    expect(quietDelay(0, 9 * MINUTE, 10 * MINUTE, 30 * MINUTE)).toBe(10 * MINUTE);
  });

  it('is cut so the job runs no later than the longest wait after the first event', () => {
    expect(quietDelay(0, 25 * MINUTE, 10 * MINUTE, 30 * MINUTE)).toBe(5 * MINUTE);
  });

  it('is zero once the longest wait has passed', () => {
    expect(quietDelay(0, 31 * MINUTE, 10 * MINUTE, 30 * MINUTE)).toBe(0);
  });
});
