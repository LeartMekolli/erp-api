import { loadEnv } from './env';

const valid = {
  DATABASE_URL: 'postgresql://erp_app:pw@localhost:5432/erp',
  REDIS_URL: 'redis://localhost:6379',
  APP_SECRET: 'a'.repeat(32),
  JWT_SECRET: 'j'.repeat(32),
  SMTP_URL: 'smtp://localhost:1025',
  MAIL_FROM: 'ERP <no-reply@example.test>',
  WEB_URL_TEMPLATE: 'http://{tenant}.localhost:5173',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'erp-files',
  S3_ACCESS_KEY_ID: 'minio',
  S3_SECRET_ACCESS_KEY: 'minio-password',
} as NodeJS.ProcessEnv;

describe('loadEnv', () => {
  it('returns defaults for optional values', () => {
    const env = loadEnv({ ...valid });

    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  it('coerces PORT to a number', () => {
    expect(loadEnv({ ...valid, PORT: '8080' }).PORT).toBe(8080);
  });

  it('names every missing variable in one error', () => {
    let message = '';
    try {
      loadEnv({});
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('DATABASE_MIGRATE_URL');
    expect(message).toContain('REDIS_URL');
    expect(message).toContain('APP_SECRET');
  });

  it('does not read DATABASE_MIGRATE_URL: only the Prisma CLI does', () => {
    const env = loadEnv({ ...valid, DATABASE_MIGRATE_URL: 'postgresql://erp_owner:pw@localhost:5432/erp' });

    expect('DATABASE_MIGRATE_URL' in env).toBe(false);
  });

  it('defaults TRUST_PROXY_HOPS to 0 and accepts 0 to 5', () => {
    expect(loadEnv({ ...valid }).TRUST_PROXY_HOPS).toBe(0);
    expect(loadEnv({ ...valid, TRUST_PROXY_HOPS: '5' }).TRUST_PROXY_HOPS).toBe(5);
  });

  it.each(['-1', '6', '1.5', 'many'])('rejects TRUST_PROXY_HOPS=%s', (value) => {
    expect(() => loadEnv({ ...valid, TRUST_PROXY_HOPS: value })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it('defaults CORS_ORIGINS to an empty list', () => {
    expect(loadEnv({ ...valid }).CORS_ORIGINS).toEqual([]);
  });

  it('parses CORS_ORIGINS, trimming spaces and dropping empty entries', () => {
    const env = loadEnv({ ...valid, CORS_ORIGINS: ' https://app.example.test , http://localhost:5173,, ' });

    expect(env.CORS_ORIGINS).toEqual(['https://app.example.test', 'http://localhost:5173']);
  });

  it.each(['*', 'https://app.example.test/app', 'https://app.example.test/', 'app.example.test', 'localhost:5173'])(
    'rejects CORS_ORIGINS=%s',
    (value) => {
      expect(() => loadEnv({ ...valid, CORS_ORIGINS: value })).toThrow(/CORS_ORIGINS/);
    },
  );

  it('defaults WORKER_IN_PROCESS to false and reads true and false', () => {
    expect(loadEnv({ ...valid }).WORKER_IN_PROCESS).toBe(false);
    expect(loadEnv({ ...valid, WORKER_IN_PROCESS: 'true' }).WORKER_IN_PROCESS).toBe(true);
    expect(loadEnv({ ...valid, WORKER_IN_PROCESS: 'false' }).WORKER_IN_PROCESS).toBe(false);
  });

  it.each(['1', 'yes', 'TRUE', ''])('rejects WORKER_IN_PROCESS=%j', (value) => {
    expect(() => loadEnv({ ...valid, WORKER_IN_PROCESS: value })).toThrow(/WORKER_IN_PROCESS/);
  });

  it('defaults the metal price feed to the fake provider, 3 currencies and 48 hours', () => {
    expect(loadEnv({ ...valid })).toMatchObject({
      METAL_PRICE_PROVIDER: 'fake',
      METAL_PRICE_MAX_CURRENCIES: 3,
      METAL_PRICE_STALE_HOURS: 48,
    });
    expect(loadEnv({ ...valid }).METAL_PRICE_API_KEY).toBeUndefined();
  });

  it('requires an API key for the metals.dev provider', () => {
    expect(() => loadEnv({ ...valid, METAL_PRICE_PROVIDER: 'metalsdev' })).toThrow(/METAL_PRICE_API_KEY/);
    expect(loadEnv({ ...valid, METAL_PRICE_PROVIDER: 'metalsdev', METAL_PRICE_API_KEY: 'k' }).METAL_PRICE_API_KEY).toBe('k');
  });

  it.each([
    ['METAL_PRICE_PROVIDER', 'other'],
    ['METAL_PRICE_MAX_CURRENCIES', '0'],
    ['METAL_PRICE_MAX_CURRENCIES', '11'],
    ['METAL_PRICE_STALE_HOURS', '0'],
    ['METAL_PRICE_STALE_HOURS', '721'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadEnv({ ...valid, [name]: value })).toThrow(new RegExp(name));
  });

  it('defaults PAYMENT_PROVIDER to fake and reads stripe', () => {
    expect(loadEnv({ ...valid }).PAYMENT_PROVIDER).toBe('fake');
    expect(loadEnv({ ...valid, PAYMENT_PROVIDER: 'stripe' }).PAYMENT_PROVIDER).toBe('stripe');
  });

  it('rejects PAYMENT_PROVIDER=other', () => {
    expect(() => loadEnv({ ...valid, PAYMENT_PROVIDER: 'other' })).toThrow(/PAYMENT_PROVIDER/);
  });

  it('defaults AI_PROVIDER to fake and AI_MODEL to Haiku 4.5, with no Anthropic key', () => {
    expect(loadEnv({ ...valid })).toMatchObject({ AI_PROVIDER: 'fake', AI_MODEL: 'claude-haiku-4-5' });
    expect(loadEnv({ ...valid }).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('requires ANTHROPIC_API_KEY for the claude provider', () => {
    expect(() => loadEnv({ ...valid, AI_PROVIDER: 'claude' })).toThrow(
      /ANTHROPIC_API_KEY: required when AI_PROVIDER is claude/,
    );
    expect(loadEnv({ ...valid, AI_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'sk-ant-test' }).ANTHROPIC_API_KEY).toBe(
      'sk-ant-test',
    );
  });

  it('accepts an AI_MODEL from the model table', () => {
    expect(loadEnv({ ...valid, AI_MODEL: 'claude-sonnet-5-5' }).AI_MODEL).toBe('claude-sonnet-5-5');
  });

  it('defaults COURIER_PROVIDER to fake and reads easypost', () => {
    expect(loadEnv({ ...valid }).COURIER_PROVIDER).toBe('fake');
    expect(loadEnv({ ...valid, COURIER_PROVIDER: 'easypost' }).COURIER_PROVIDER).toBe('easypost');
    expect(() => loadEnv({ ...valid, COURIER_PROVIDER: 'other' })).toThrow(/COURIER_PROVIDER/);
  });

  it('declares the scheduled jobs unless JOB_SCHEDULES is false', () => {
    expect(loadEnv({ ...valid }).JOB_SCHEDULES).toBe(true);
    expect(loadEnv({ ...valid, JOB_SCHEDULES: 'false' }).JOB_SCHEDULES).toBe(false);
    expect(() => loadEnv({ ...valid, JOB_SCHEDULES: 'yes' })).toThrow(/JOB_SCHEDULES/);
  });

  it('runs the scheduled briefing unless AI_BRIEFINGS is false', () => {
    expect(loadEnv({ ...valid }).AI_BRIEFINGS).toBe(true);
    expect(loadEnv({ ...valid, AI_BRIEFINGS: 'false' }).AI_BRIEFINGS).toBe(false);
  });

  it.each([
    ['AI_PROVIDER', 'other'],
    ['AI_MODEL', 'some-other-model'],
    ['AI_BRIEFINGS', 'yes'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadEnv({ ...valid, [name]: value })).toThrow(new RegExp(name));
  });

  it('defaults IMAGE_PROVIDER to fake and IMAGE_MODEL to gpt-image-2.5-flare, with no OpenAI key', () => {
    expect(loadEnv({ ...valid })).toMatchObject({ IMAGE_PROVIDER: 'fake', IMAGE_MODEL: 'gpt-image-2.5-flare' });
    expect(loadEnv({ ...valid }).OPENAI_API_KEY).toBeUndefined();
  });

  it('requires OPENAI_API_KEY for the openai image provider', () => {
    expect(() => loadEnv({ ...valid, IMAGE_PROVIDER: 'openai' })).toThrow(/OPENAI_API_KEY: required when IMAGE_PROVIDER is openai/);
    expect(loadEnv({ ...valid, IMAGE_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test' }).OPENAI_API_KEY).toBe('sk-test');
  });

  it.each([
    ['IMAGE_PROVIDER', 'other'],
    ['IMAGE_MODEL', 'some-other-model'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadEnv({ ...valid, [name]: value })).toThrow(new RegExp(name));
  });

  it('defaults VECTOR_STORE to fake, and needs a Pinecone key and index for pinecone', () => {
    expect(loadEnv({ ...valid }).VECTOR_STORE).toBe('fake');
    expect(() => loadEnv({ ...valid, VECTOR_STORE: 'pinecone' })).toThrow(/PINECONE_API_KEY[\s\S]*PINECONE_INDEX/);
    expect(loadEnv({ ...valid, VECTOR_STORE: 'pinecone', PINECONE_API_KEY: 'pk', PINECONE_INDEX: 'knowledge' })).toMatchObject({
      VECTOR_STORE: 'pinecone',
      PINECONE_INDEX: 'knowledge',
    });
    expect(() => loadEnv({ ...valid, VECTOR_STORE: 'other' })).toThrow(/VECTOR_STORE/);
  });

  it('defaults API_DOCS to false and reads true', () => {
    expect(loadEnv({ ...valid }).API_DOCS).toBe(false);
    expect(loadEnv({ ...valid, API_DOCS: 'true' }).API_DOCS).toBe(true);
  });

  it.each(['1', 'yes', ''])('rejects API_DOCS=%j', (value) => {
    expect(() => loadEnv({ ...valid, API_DOCS: value })).toThrow(/API_DOCS/);
  });

  it('rejects a DEMO_PASSWORD shorter than 12 characters', () => {
    expect(() => loadEnv({ ...valid, DEMO_PASSWORD: 'short' })).toThrow(/DEMO_PASSWORD/);
    expect(loadEnv({ ...valid, DEMO_PASSWORD: 'x'.repeat(12) }).DEMO_PASSWORD).toBe('x'.repeat(12));
  });

  it('requires DEMO_PASSWORD with ALLOW_DEMO_SEED=true', () => {
    expect(() => loadEnv({ ...valid, ALLOW_DEMO_SEED: 'true' })).toThrow(
      /DEMO_PASSWORD: is required with ALLOW_DEMO_SEED=true/,
    );
    expect(loadEnv({ ...valid, ALLOW_DEMO_SEED: 'true', DEMO_PASSWORD: 'x'.repeat(12) }).ALLOW_DEMO_SEED).toBe(true);
  });

  it('defaults ALLOW_DEMO_SEED to false', () => {
    expect(loadEnv({ ...valid }).ALLOW_DEMO_SEED).toBe(false);
  });

  it('parses MAIL_ALLOWED_RECIPIENTS into trimmed, lowercased addresses', () => {
    const env = loadEnv({ ...valid, MAIL_ALLOWED_RECIPIENTS: ' Me@Example.com , ops@example.com' });

    expect(env.MAIL_ALLOWED_RECIPIENTS).toEqual(['me@example.com', 'ops@example.com']);
  });

  it('gives MAIL_ALLOWED_RECIPIENTS null when unset or empty', () => {
    expect(loadEnv({ ...valid }).MAIL_ALLOWED_RECIPIENTS).toBeNull();
    expect(loadEnv({ ...valid, MAIL_ALLOWED_RECIPIENTS: '' }).MAIL_ALLOWED_RECIPIENTS).toBeNull();
  });

  it('gives MAIL_ALLOWED_RECIPIENTS null when it is only whitespace', () => {
    expect(loadEnv({ ...valid, MAIL_ALLOWED_RECIPIENTS: '  ' }).MAIL_ALLOWED_RECIPIENTS).toBeNull();
  });

  it('rejects a MAIL_ALLOWED_RECIPIENTS that is set but lists no address', () => {
    expect(() => loadEnv({ ...valid, MAIL_ALLOWED_RECIPIENTS: ',' })).toThrow(/MAIL_ALLOWED_RECIPIENTS.*at least one/);
    expect(() => loadEnv({ ...valid, MAIL_ALLOWED_RECIPIENTS: ' , ' })).toThrow(/MAIL_ALLOWED_RECIPIENTS/);
  });

  it('rejects a MAIL_ALLOWED_RECIPIENTS entry that is not an email address', () => {
    expect(() => loadEnv({ ...valid, MAIL_ALLOWED_RECIPIENTS: 'not-an-email' })).toThrow(/MAIL_ALLOWED_RECIPIENTS/);
  });

  it('rejects a non-numeric PORT', () => {
    expect(() => loadEnv({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects an APP_SECRET shorter than 32 characters', () => {
    expect(() => loadEnv({ ...valid, APP_SECRET: 'short' })).toThrow(/APP_SECRET/);
  });

  it('rejects a JWT_SECRET shorter than 32 characters', () => {
    expect(() => loadEnv({ ...valid, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('rejects a JWT_SECRET equal to APP_SECRET', () => {
    expect(() => loadEnv({ ...valid, JWT_SECRET: valid.APP_SECRET })).toThrow(
      /JWT_SECRET: must differ from APP_SECRET/,
    );
  });

  it('defaults APP_BASE_DOMAIN and LOG_LEVEL', () => {
    expect(loadEnv({ ...valid })).toMatchObject({ APP_BASE_DOMAIN: 'localhost', LOG_LEVEL: 'info' });
  });

  it('rejects an unknown NODE_ENV', () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });

  it('leaves SENTRY_ENVIRONMENT unset by default', () => {
    expect(loadEnv({ ...valid }).SENTRY_ENVIRONMENT).toBeUndefined();
    expect(loadEnv({ ...valid, SENTRY_ENVIRONMENT: 'staging' }).SENTRY_ENVIRONMENT).toBe('staging');
  });

  it('rejects a SENTRY_DSN that is not a URL', () => {
    expect(() => loadEnv({ ...valid, SENTRY_DSN: 'nonsense' })).toThrow(/SENTRY_DSN/);
  });

  it('defaults API_PUBLIC_URL to the local port outside production, and requires it in production', () => {
    expect(loadEnv({ ...valid, PORT: '3005' }).API_PUBLIC_URL).toBe('http://localhost:3005');
    expect(loadEnv({ ...valid, API_PUBLIC_URL: 'https://api.example.test' }).API_PUBLIC_URL).toBe('https://api.example.test');
    expect(() => loadEnv({ ...valid, NODE_ENV: 'production' })).toThrow(/API_PUBLIC_URL: required in production/);
    expect(() => loadEnv({ ...valid, API_PUBLIC_URL: 'nonsense' })).toThrow(/API_PUBLIC_URL/);
  });
});
