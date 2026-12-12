import { z } from 'zod';
import { AI_MODELS } from '../modules/ai/ai-models';
import { IMAGE_MODELS } from '../modules/ai/extra-costs';
import { emailSchema } from '../modules/identity/email';

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/** Scheme, host and optional port only: no `*`, path or trailing slash. */
function isExactOrigin(entry: string): boolean {
  if (!URL.canParse(entry)) {
    return false;
  }
  const url = new URL(entry);
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === entry;
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    // How many reverse proxies sit in front of the API (Express `trust proxy`).
    // 0 never trusts X-Forwarded-For, which is right for a direct connection.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    // Browser origins allowed to call the API, comma separated, exact. Empty
    // sends no CORS headers at all. Tokens travel in the Authorization header,
    // so credentials stay off.
    CORS_ORIGINS: z
      .string()
      .default('')
      .refine((value) => splitList(value).every(isExactOrigin), {
        message: 'must be exact origins such as https://app.example.com (no *, no path, no trailing slash)',
      })
      .transform(splitList),
    // Also run the job consumers and scheduled jobs in the process that serves
    // HTTP. For hosts with no background workers (staging on Render's free
    // tier); elsewhere run `node dist/worker` separately.
    WORKER_IN_PROCESS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Serve the Swagger docs at /docs (and /docs/openapi.json). Off unless set,
    // so no deployment exposes them by accident.
    API_DOCS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    APP_SECRET: z.string().min(32),
    JWT_SECRET: z.string().min(32),
    // Tenants log in at <slug>.<APP_BASE_DOMAIN> (F5).
    APP_BASE_DOMAIN: z.string().min(1).default('localhost'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    // Namespaces every queue key in Redis, so environments and e2e specs sharing
    // one Redis never see each other's jobs.
    QUEUE_PREFIX: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .default('erp'),
    SENTRY_DSN: z.url().optional(),
    // Tags events in Sentry. Unset, it is NODE_ENV; staging runs with
    // NODE_ENV=production and would otherwise be tagged as production.
    SENTRY_ENVIRONMENT: z.string().min(1).max(64).optional(),
    // Mailpit locally (smtp://localhost:1025), Resend's SMTP endpoint in production (F7).
    SMTP_URL: z.url(),
    // The sender when a tenant has not set notification.sender: an address, or "Name <address>".
    MAIL_FROM: z.string().regex(/@/, 'must contain an email address'),
    // Where links in emails point: the web app, with {tenant} replaced by the tenant's slug (plan N8).
    WEB_URL_TEMPLATE: z
      .string()
      .refine((value) => value.includes('{tenant}'), 'must contain {tenant}')
      .refine((value) => URL.canParse(value.replace('{tenant}', 'tenant')), 'must be a URL'),
    // The API's own public address, where the payment provider sends a customer back to when the
    // workspace has no customer site. Required in production; elsewhere it is http://localhost:<PORT>.
    API_PUBLIC_URL: z.url().optional(),
    // File storage, any S3-compatible service: MinIO locally, Cloudflare R2 in production (plan S1).
    S3_ENDPOINT: z.url(),
    // Where clients reach storage, when that differs from where the API does
    // (in Compose, the API uses minio:9000 and a browser localhost:9000).
    // Signed links name this address; unset, they name S3_ENDPOINT.
    S3_PUBLIC_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().min(1).default('auto'),
    S3_BUCKET: z.string().min(1),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
    // MinIO serves buckets at <endpoint>/<bucket>; R2 accepts either form.
    S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false'),
    // The largest upload accepted, in bytes (plan S4). At most 5 GiB, the
    // largest single PUT that S3 and R2 accept.
    FILE_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(5 * 1024 ** 3)
      .default(104_857_600),
    // Where feed-priced materials get their daily metal prices (Catalog spec C5, C6).
    // `fake` returns fixed prices, for local work and tests.
    METAL_PRICE_PROVIDER: z.enum(['fake', 'metalsdev']).default('fake'),
    // Required with metalsdev. Never logged.
    METAL_PRICE_API_KEY: z.string().min(1).optional(),
    // One provider call per currency per day; the free plan allows 100 a month (spec B5).
    METAL_PRICE_MAX_CURRENCIES: z.coerce.number().int().min(1).max(10).default(3),
    // A feed price older than this is flagged stale and staff are told (spec B6).
    METAL_PRICE_STALE_HOURS: z.coerce.number().int().min(1).max(720).default(48),
    // Where money moves (Payments spec). `fake` is in memory, for local work and tests; no test calls Stripe.
    PAYMENT_PROVIDER: z.enum(['fake', 'stripe']).default('fake'),
    // Where shipping rates and labels come from (Orders 3 spec, goal 21), with each workspace's own key.
    // `fake` is in memory, for local work, tests and the demo; no test calls EasyPost.
    COURIER_PROVIDER: z.enum(['fake', 'easypost']).default('fake'),
    // The demo workspace's Stripe test keys, for the seed only; without them the seed skips payments.
    DEMO_STRIPE_SECRET_KEY: z.string().startsWith('sk_test_').optional(),
    DEMO_STRIPE_PUBLISHABLE_KEY: z.string().startsWith('pk_test_').optional(),
    DEMO_STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
    DEMO_STRIPE_CONNECT_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
    // The password of every demo account the seed creates. Required with ALLOW_DEMO_SEED=true. Never logged.
    DEMO_PASSWORD: z.string().min(12).optional(),
    // Lets the seed run with NODE_ENV=production, for a staging database that is meant to hold a demo.
    ALLOW_DEMO_SEED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // The only addresses mail may go to, comma separated. Unset or empty means no limit; staging sets it
    // so a demo never mails a real person.
    MAIL_ALLOWED_RECIPIENTS: z
      .string()
      .optional()
      .transform((value, ctx): string[] | null => {
        if (value === undefined || value.trim() === '') {
          return null;
        }
        const entries = splitList(value);
        // Set but listing nothing (",") must not silently mean "no limit".
        if (entries.length === 0) {
          ctx.addIssue({ code: 'custom', message: 'must list at least one address' });
          return z.NEVER;
        }
        const addresses: string[] = [];
        for (const entry of entries) {
          const parsed = emailSchema.safeParse(entry);
          if (!parsed.success) {
            ctx.addIssue({ code: 'custom', message: `must be email addresses separated by commas (got "${entry}")` });
            return z.NEVER;
          }
          addresses.push(parsed.data);
        }
        return addresses;
      }),
    // The staff AI's model (AI spec). `fake` answers what a test scripted; no test calls Anthropic.
    AI_PROVIDER: z.enum(['fake', 'claude']).default('fake'),
    // Required with claude. Never logged.
    ANTHROPIC_API_KEY: z.string().min(1).optional(),
    // One of the models priced in AI_MODELS.
    AI_MODEL: z
      .string()
      .default('claude-haiku-4-5')
      .refine((model) => Object.hasOwn(AI_MODELS, model), {
        message: `must be one of ${Object.keys(AI_MODELS).join(', ')}`,
      }),
    // How often the chat socket re-checks each connection's token and user, in seconds. A test sets 1.
    CHAT_RECHECK_SECONDS: z.coerce.number().int().min(1).default(60),
    // Whether a worker declares the scheduled jobs (J3). End-to-end tests turn it off: each spec's worker
    // has a queue prefix of its own, so every scheduled job would start at once in every spec. Specs call
    // the per-workspace methods instead; the two that test the schedulers turn it on.
    JOB_SCHEDULES: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    // The scheduled morning briefing; `false` turns it off in an environment that should not brief anyone.
    AI_BRIEFINGS: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    // Where knowledge passages are searched. `fake` is in memory; no test calls Pinecone.
    VECTOR_STORE: z.enum(['fake', 'pinecone']).default('fake'),
    // Both required with pinecone; the index embeds the field `text` (integrated embedding). The key is never logged.
    PINECONE_API_KEY: z.string().min(1).optional(),
    PINECONE_INDEX: z.string().min(1).optional(),
    // Where customers' AI images are made (AI 2 spec). `fake` returns a sample image; no test calls OpenAI.
    IMAGE_PROVIDER: z.enum(['fake', 'openai']).default('fake'),
    // Required with openai. Never logged.
    OPENAI_API_KEY: z.string().min(1).optional(),
    // One of the models priced in IMAGE_MODELS.
    IMAGE_MODEL: z
      .string()
      .default('gpt-image-2.5-flare')
      .refine((model) => Object.hasOwn(IMAGE_MODELS, model), {
        message: `must be one of ${Object.keys(IMAGE_MODELS).join(', ')}`,
      }),
  })
  .superRefine((env, ctx) => {
    // The demo's Stripe keys are all given, or none.
    const demoKeys = [
      'DEMO_STRIPE_SECRET_KEY',
      'DEMO_STRIPE_PUBLISHABLE_KEY',
      'DEMO_STRIPE_WEBHOOK_SECRET',
      'DEMO_STRIPE_CONNECT_WEBHOOK_SECRET',
    ] as const;
    const given = demoKeys.filter((key) => env[key] !== undefined);
    if (given.length > 0 && given.length < demoKeys.length) {
      for (const key of demoKeys.filter((one) => env[one] === undefined)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'is required with the other DEMO_STRIPE_* keys' });
      }
    }
    if (env.ALLOW_DEMO_SEED && !env.DEMO_PASSWORD) {
      ctx.addIssue({ code: 'custom', path: ['DEMO_PASSWORD'], message: 'is required with ALLOW_DEMO_SEED=true' });
    }
    // One leaked secret must not compromise both cursors and access tokens.
    if (env.JWT_SECRET === env.APP_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'must differ from APP_SECRET',
      });
    }
    if (env.METAL_PRICE_PROVIDER === 'metalsdev' && !env.METAL_PRICE_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['METAL_PRICE_API_KEY'],
        message: 'required when METAL_PRICE_PROVIDER is metalsdev',
      });
    }
    if (env.AI_PROVIDER === 'claude' && !env.ANTHROPIC_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['ANTHROPIC_API_KEY'],
        message: 'required when AI_PROVIDER is claude',
      });
    }
    if (env.IMAGE_PROVIDER === 'openai' && !env.OPENAI_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['OPENAI_API_KEY'], message: 'required when IMAGE_PROVIDER is openai' });
    }
    if (env.VECTOR_STORE === 'pinecone') {
      for (const key of ['PINECONE_API_KEY', 'PINECONE_INDEX'] as const) {
        if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'required when VECTOR_STORE is pinecone' });
      }
    }
    if (env.NODE_ENV === 'production' && !env.API_PUBLIC_URL) {
      ctx.addIssue({ code: 'custom', path: ['API_PUBLIC_URL'], message: 'required in production' });
    }
  })
  .transform((env) => ({ ...env, API_PUBLIC_URL: env.API_PUBLIC_URL ?? `http://localhost:${env.PORT}` }));

export type Env = z.infer<typeof envSchema>;

/**
 * Parses the environment once, at boot. Every missing or malformed variable is
 * reported together, so a misconfigured deployment fails on its first start
 * with the whole list rather than one variable per restart.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (issue) => `  ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
    );
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }

  return parsed.data;
}
