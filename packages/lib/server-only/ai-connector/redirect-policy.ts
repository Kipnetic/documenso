/**
 * Where an approved AI app may be sent back to. The authorization code travels
 * in this redirect, so anything that is not a known app or this computer is refused.
 */
const KNOWN_REDIRECTS: Record<string, string> = {
  'https://claude.ai/api/mcp/auth_callback': 'Claude',
  'https://claude.com/api/mcp/auth_callback': 'Claude',
  'https://chatgpt.com/connector_platform_oauth_redirect': 'ChatGPT',
  'https://grok.com/connectors-oauth-exchange-code/': 'Grok',
  'https://www.cursor.com/agents/mcp/oauth/callback': 'Grok Bot or Cursor',
  'cursor://anysphere.cursor-mcp/oauth/callback': 'Cursor',
};

/** ChatGPT gives each connector its own callback under this path. */
const CHATGPT_CONNECTOR_REGEX = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

const parseLoopback = (uri: string): URL | null => {
  if (!URL.canParse(uri)) {
    return null;
  }

  const url = new URL(uri);

  const isLoopback =
    url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname) && !url.username && !url.password && !url.hash;

  return isLoopback ? url : null;
};

/**
 * A label for the app behind a redirect, or null when the redirect is not allowed.
 */
export const describeRedirect = (uri: string): string | null => {
  if (Object.hasOwn(KNOWN_REDIRECTS, uri)) {
    return KNOWN_REDIRECTS[uri];
  }

  if (CHATGPT_CONNECTOR_REGEX.test(uri)) {
    return 'ChatGPT';
  }

  return parseLoopback(uri) ? 'An app on this computer' : null;
};

/**
 * Exact match, except that apps on this computer pick a new port for every sign in
 * (RFC 8252 section 7.3).
 */
export const redirectMatches = (registered: string, requested: string): boolean => {
  if (registered === requested) {
    return true;
  }

  const a = parseLoopback(registered);
  const b = parseLoopback(requested);

  return Boolean(a && b && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search);
};
