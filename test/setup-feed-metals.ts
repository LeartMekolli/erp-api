import { unregisterAllMetals } from './feed-metal';

// Runs in every e2e file. This root afterAll runs after the spec's own teardown (including `app.close()`),
// so the registry uses a database client of its own (feed-metal.ts). Fixtures such as `pricedCastPart`
// register their run metal themselves; this removes those rows and closes that client.
afterAll(async () => {
  await unregisterAllMetals();
});
