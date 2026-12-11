import { describeAccounts, seedGuard } from './seed-settings';

describe('describeAccounts', () => {
  const emails = ['a@demo.example.test', 'b@demo.example.test'];

  it('prints the generated password when DEMO_PASSWORD is unset', () => {
    expect(describeAccounts(emails, 'generated-pw', undefined)).toBe(' with password generated-pw (a@demo.example.test, b@demo.example.test)');
    expect(describeAccounts(emails, 'generated-pw', undefined, 'for ')).toBe(
      ' with password generated-pw (for a@demo.example.test, b@demo.example.test)',
    );
  });

  it('names DEMO_PASSWORD and never the password when it is set', () => {
    const line = describeAccounts(emails, 'shared-demo-password', 'shared-demo-password', 'for ');

    expect(line).toBe(' (for a@demo.example.test, b@demo.example.test), signing in with DEMO_PASSWORD');
    expect(line).not.toContain('shared-demo-password');
  });

  it('is empty when no account was created', () => {
    expect(describeAccounts(emails, null, undefined)).toBe('');
    expect(describeAccounts(emails, null, 'shared-demo-password')).toBe('');
  });
});

describe('seedGuard', () => {
  it('refuses production unless ALLOW_DEMO_SEED is true', () => {
    expect(() => seedGuard({ NODE_ENV: 'production', ALLOW_DEMO_SEED: false })).toThrow(/ALLOW_DEMO_SEED=true/);
  });

  it('allows production with ALLOW_DEMO_SEED true', () => {
    expect(() => seedGuard({ NODE_ENV: 'production', ALLOW_DEMO_SEED: true })).not.toThrow();
  });

  it.each(['development', 'test'])('allows %s without the opt-in', (nodeEnv) => {
    expect(() => seedGuard({ NODE_ENV: nodeEnv, ALLOW_DEMO_SEED: false })).not.toThrow();
  });
});
