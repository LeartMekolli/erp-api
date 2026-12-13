const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const TOKEN = new RegExp(`<@(${UUID})>|<!everyone>|<#order:(${UUID})>`, 'g');

export interface ParsedTokens {
  /** Mentioned user ids, lowercase, each once. */
  users: string[];
  everyone: boolean;
  /** Referenced order ids, lowercase, each once. */
  orders: string[];
  /** Every token as written, with where it starts in the body, in body order. */
  tokens: { raw: string; index: number }[];
}

/**
 * The tokens of a message body: `<@user-uuid>`, `<!everyone>` and `<#order:order-uuid>`. Anything that only looks
 * like a token, such as `<@not-a-uuid>`, is plain text.
 */
export function parseTokens(body: string): ParsedTokens {
  const users = new Set<string>();
  const orders = new Set<string>();
  let everyone = false;
  const tokens: ParsedTokens['tokens'] = [];

  for (const match of body.matchAll(TOKEN)) {
    tokens.push({ raw: match[0], index: match.index ?? 0 });
    if (match[1]) users.add(match[1].toLowerCase());
    else if (match[2]) orders.add(match[2].toLowerCase());
    else everyone = true;
  }
  return { users: [...users], everyone, orders: [...orders], tokens };
}

const PREVIEW_LENGTH = 140;

/** A preview cut to 140 characters (code points, so an emoji is never split). */
export function cutPreview(text: string): string {
  const characters = Array.from(text);
  return characters.length > PREVIEW_LENGTH ? characters.slice(0, PREVIEW_LENGTH).join('') : text;
}

/** A body as one plain line for a preview: tokens become names, a run of whitespace one space. Not cut. */
export function plainBody(body: string, names: ReadonlyMap<string, string>): string {
  return body
    .replace(new RegExp(`<@(${UUID})>`, 'g'), (_, id: string) => `@${names.get(id.toLowerCase()) ?? 'someone'}`)
    .replace(/<!everyone>/g, '@everyone')
    // An order's number is not for every reader (partners never see one), so a preview says only "an order".
    .replace(new RegExp(`<#order:${UUID}>`, 'g'), 'an order')
    .replace(/\s+/g, ' ')
    .trim();
}
