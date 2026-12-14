import { parseTokens, plainBody, readableBody } from './message-tokens';

const USER = '0195f3a2-7c1e-7a10-8b3d-1c2d3e4f5a6b';
const OTHER = '0195f3a2-7c1e-7a10-8b3d-1c2d3e4f5a6c';
const ORDER = '0195f3a2-7c1e-7a10-8b3d-1c2d3e4f5a6d';

describe('parseTokens', () => {
  it('extracts the three token kinds with their positions', () => {
    const body = `Hi <@${USER}>, <!everyone> see <#order:${ORDER}> and <@${OTHER}>`;
    const parsed = parseTokens(body);
    expect(parsed.users).toEqual([USER, OTHER]);
    expect(parsed.everyone).toBe(true);
    expect(parsed.orders).toEqual([ORDER]);
    expect(parsed.tokens.map((token) => token.raw)).toEqual([`<@${USER}>`, '<!everyone>', `<#order:${ORDER}>`, `<@${OTHER}>`]);
    for (const token of parsed.tokens) expect(body.slice(token.index, token.index + token.raw.length)).toBe(token.raw);
  });

  it('lists a repeated user or order once but every token', () => {
    const parsed = parseTokens(`<@${USER}> <@${USER.toUpperCase()}> <#order:${ORDER}> <#order:${ORDER}>`);
    expect(parsed.users).toEqual([USER]);
    expect(parsed.orders).toEqual([ORDER]);
    expect(parsed.tokens).toHaveLength(4);
  });

  it('treats malformed tokens as plain text', () => {
    const parsed = parseTokens('<@not-a-uuid> <@> <!everyone-ish> <#order:123> <#team:abc> @everyone <!Everyone>');
    expect(parsed).toEqual({ users: [], everyone: false, orders: [], tokens: [] });
  });
});

describe('plainBody', () => {
  it('writes names for mentions, "an order" for references and one line', () => {
    const names = new Map([[USER, 'Ana']]);
    expect(plainBody(`Hi  <@${USER}>\n<!everyone> <@${OTHER}> <#order:${ORDER}>`, names)).toBe('Hi @Ana @everyone @someone an order');
  });
});

describe('readableBody', () => {
  const mentions = [{ user_id: USER, name: 'Ana' }];

  it('writes names, @everyone and the order number the reader has, as one line', () => {
    const view = { body: `Hi  <@${USER}>\n<!everyone> <@${OTHER}> see <#order:${ORDER}>`, mentions, references: [{ id: ORDER, number: 1001 }] };
    expect(readableBody(view)).toBe('Hi @Ana @everyone @someone see #1001');
  });

  it('says "an order" when the reader has no number, or only the redacted token', () => {
    expect(readableBody({ body: `see <#order:${ORDER}>`, mentions, references: [{ id: ORDER, number: null }] })).toBe('see an order');
    expect(readableBody({ body: 'see <#order> now', mentions, references: [] })).toBe('see an order now');
  });
});
