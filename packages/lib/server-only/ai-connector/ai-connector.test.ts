import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TicketStore } from './one-time-store';
import { describeRedirect, redirectMatches } from './redirect-policy';
import { deriveClientSecret, openValue, safeEqual, sealValue } from './signed-value';

describe('describeRedirect', () => {
  it.each([
    ['https://claude.ai/api/mcp/auth_callback', 'Claude'],
    ['https://claude.com/api/mcp/auth_callback', 'Claude'],
    ['https://chatgpt.com/connector_platform_oauth_redirect', 'ChatGPT'],
    ['https://chatgpt.com/connector/oauth/abc_DEF-123', 'ChatGPT'],
    ['https://grok.com/connectors-oauth-exchange-code/', 'Grok'],
    ['https://www.cursor.com/agents/mcp/oauth/callback', 'Grok Bot or Cursor'],
    ['http://localhost:53682/callback', 'An app on this computer'],
    ['http://127.0.0.1:1455/auth/callback', 'An app on this computer'],
    ['http://[::1]:8080/callback', 'An app on this computer'],
  ])('allows %s', (uri, label) => {
    expect(describeRedirect(uri)).toBe(label);
  });

  it.each([
    'https://evil.example/api/mcp/auth_callback',
    'https://claude.ai/api/mcp/auth_callback?next=https://evil.example',
    'https://claude.ai.evil.example/api/mcp/auth_callback',
    'https://chatgpt.com/connector/oauth/abc/../../evil',
    'https://chatgpt.com/connector/oauth/abc?x=1',
    'https://chatgpt.com/connector/oauth/',
    'http://localhost.evil.example/callback',
    'http://user@localhost/callback',
    'https://localhost/callback',
    'javascript:alert(1)',
    'constructor',
    'not a url',
    '',
  ])('refuses %s', (uri) => {
    expect(describeRedirect(uri)).toBeNull();
  });
});

describe('redirectMatches', () => {
  it('lets apps on this computer change port but nothing else', () => {
    expect(redirectMatches('http://localhost/callback', 'http://localhost:51234/callback')).toBe(true);
    expect(redirectMatches('http://localhost/callback', 'http://localhost:51234/other')).toBe(false);
    expect(redirectMatches('http://localhost/callback', 'http://127.0.0.1:51234/callback')).toBe(false);
    expect(redirectMatches('http://localhost/callback', 'http://localhost:51234/callback?a=1')).toBe(false);
  });

  it('needs an exact match for web apps', () => {
    const claude = 'https://claude.ai/api/mcp/auth_callback';

    expect(redirectMatches(claude, claude)).toBe(true);
    expect(redirectMatches(claude, 'https://claude.ai:8443/api/mcp/auth_callback')).toBe(false);
  });
});

describe('sealed values', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PRIVATE_ENCRYPTION_KEY', 'test-key-one');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('gives back what was sealed', () => {
    expect(openValue('client', sealValue('client', { name: 'Café' }))).toEqual({ name: 'Café' });
  });

  it('refuses changed, repurposed and foreign values', () => {
    const sealed = sealValue('client', { name: 'A' });
    const [, signature] = sealed.split('.');
    const forged = Buffer.from(JSON.stringify({ name: 'B' })).toString('base64url');

    expect(openValue('client', `${forged}.${signature}`)).toBeNull();
    expect(openValue('request', sealed)).toBeNull();
    expect(openValue('client', `${sealed}.extra`)).toBeNull();
    expect(openValue('client', '')).toBeNull();

    vi.stubEnv('NEXT_PRIVATE_ENCRYPTION_KEY', 'test-key-two');
    expect(openValue('client', sealed)).toBeNull();
  });

  it('refuses to sign without a key', () => {
    vi.stubEnv('NEXT_PRIVATE_ENCRYPTION_KEY', '');
    expect(() => sealValue('client', {})).toThrow('NEXT_PRIVATE_ENCRYPTION_KEY');
  });

  it('gives every app its own secret', () => {
    expect(safeEqual(deriveClientSecret('a'), deriveClientSecret('a'))).toBe(true);
    expect(safeEqual(deriveClientSecret('a'), deriveClientSecret('b'))).toBe(false);
  });
});

describe('TicketStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('spends a ticket once', () => {
    const store = new TicketStore<string>(1000, 5);
    const ticket = store.issue('claude', 'send it');

    expect(store.take(ticket, 'claude')).toBe('send it');
    expect(store.take(ticket, 'claude')).toBeNull();
  });

  it('refuses another app, and leaves the ticket usable', () => {
    const store = new TicketStore<string>(1000, 5);
    const ticket = store.issue('claude', 'send it');

    expect(store.take(ticket, 'chatgpt')).toBeNull();
    expect(store.take(ticket, 'claude')).toBe('send it');
  });

  it('expires tickets', () => {
    const store = new TicketStore<string>(1000, 5);
    const ticket = store.issue('claude', 'send it');

    vi.advanceTimersByTime(1000);

    expect(store.take(ticket, 'claude')).toBeNull();
  });

  it('drops the oldest over the limit without touching other apps', () => {
    const store = new TicketStore<number>(1000, 2);
    const other = store.issue('chatgpt', 0);
    const [first, second, third] = [1, 2, 3].map((value) => store.issue('claude', value));

    expect(store.peek(first)).toBeNull();
    expect(store.peek(second)?.value).toBe(2);
    expect(store.peek(third)?.value).toBe(3);
    expect(store.peek(other)?.value).toBe(0);
  });
});
