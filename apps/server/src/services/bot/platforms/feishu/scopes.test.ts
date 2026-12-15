import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AGENT_BOT_APP_ADDONS } from './registration';
import { FEISHU_SCOPE_CATALOG } from './scopeCatalog.gen';
import {
  FEISHU_BOT_SCOPES,
  parseExtraScopes,
  readFeishuScopes,
  scopeApplyUrl,
  scopeWarnings,
} from './scopes';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const tokenResponse = () =>
  jsonResponse({ code: 0, expire: 7200, msg: 'ok', tenant_access_token: 't-abc' });

const REQUIRED = FEISHU_BOT_SCOPES.map((item) => item.scope);

/** Every required scope granted, except the ones named. */
const declaredScopes = (overrides: Record<string, { grant_status: number } | null> = {}) =>
  [...REQUIRED, ...Object.keys(overrides)]
    .filter((scope, i, all) => all.indexOf(scope) === i)
    .flatMap((scope) => {
      const override = overrides[scope];
      if (override === null) return [];
      return [
        { grant_status: override?.grant_status ?? 1, scope_name: scope, scope_type: 'tenant' },
      ];
    });

const stubScopes = (scopes: unknown[]) => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(jsonResponse({ code: 0, data: { scopes }, msg: 'ok' }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

describe('FEISHU_BOT_SCOPES', () => {
  it('lists each scope once, with the calls that need it', () => {
    expect(new Set(REQUIRED).size).toBe(REQUIRED.length);
    for (const item of FEISHU_BOT_SCOPES) expect(item.reason.length).toBeGreaterThan(0);
  });

  it('covers sender names, the app-owner lookup, and document comments', () => {
    expect(REQUIRED).toEqual(
      expect.arrayContaining([
        'contact:user.base:readonly',
        'contact:contact.base:readonly',
        'application:application:self_manage',
        'docs:document.comment:read',
        'docs:document.comment:create',
        'docs:document.comment:update',
        'drive:drive.metadata:readonly',
      ]),
    );
  });

  it('names only scopes in the official catalog', () => {
    expect(REQUIRED.filter((scope) => !FEISHU_SCOPE_CATALOG.has(scope))).toEqual([]);
  });

  it('is what the scan-to-create flow pre-fills', () => {
    expect(AGENT_BOT_APP_ADDONS.scopes.tenant).toEqual(REQUIRED);
  });

  it.each(['feishu.mdx', 'feishu.zh-CN.mdx', 'lark.mdx', 'lark.zh-CN.mdx'])(
    'equals the batch-import JSON in docs/usage/channels/%s',
    (file) => {
      const doc = readFileSync(
        path.resolve(__dirname, '../../../../../../../docs/usage/channels', file),
        'utf8',
      );
      const block = /```json\n([\S\s]*?"scopes"[\S\s]*?)```/.exec(doc)?.[1];
      expect(block).toBeDefined();
      const imported = JSON.parse(block!) as { scopes: { tenant: string[]; user: string[] } };
      expect(imported.scopes.tenant).toEqual([...REQUIRED].sort());
      expect(imported.scopes.user).toEqual([]);
    },
  );

  it.each(['bot-feishu.ts', 'bot-lark.ts'])(
    'stays in sync with builtin skill reference packages/builtin-skills/src/lobehub/references/%s',
    (file) => {
      const refContent = readFileSync(
        path.resolve(
          __dirname,
          '../../../../../../../packages/builtin-skills/src/lobehub/references',
          file,
        ),
        'utf8',
      );
      for (const scope of REQUIRED) {
        expect(refContent).toContain(scope);
      }
      for (const event of AGENT_BOT_APP_ADDONS.events.items.tenant) {
        expect(refContent).toContain(event);
      }
    },
  );
});

describe('scopeApplyUrl', () => {
  it('pre-fills the Feishu console with comma-joined scopes', () => {
    const url = new URL(scopeApplyUrl('feishu', 'cli_a', ['im:message', 'im:resource']));
    expect(url.origin + url.pathname).toBe('https://open.feishu.cn/page/scope-apply');
    expect(url.searchParams.get('clientID')).toBe('cli_a');
    expect(url.searchParams.get('scopes')).toBe('im:message,im:resource');
  });

  it('uses the Lark console for a Lark app', () => {
    expect(scopeApplyUrl('lark', 'cli_b', ['im:message'])).toMatch(
      /^https:\/\/open\.larksuite\.com\/page\/scope-apply\?clientID=cli_b&scopes=im%3Amessage$/,
    );
  });
});

describe('parseExtraScopes', () => {
  it('trims, drops blanks and duplicates', () => {
    expect(parseExtraScopes([' base:app:read', 'base:app:read', '', 'calendar:calendar'])).toEqual([
      'base:app:read',
      'calendar:calendar',
    ]);
  });

  it('reads anything but a list of names as none', () => {
    expect(parseExtraScopes(undefined)).toEqual([]);
    expect(parseExtraScopes('base:app:read')).toEqual([]);
    expect(parseExtraScopes([{ scope: 'x' }])).toEqual([]);
  });
});

describe('readFeishuScopes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const read = (extraScopes: string[] = [], brand: 'feishu' | 'lark' = 'feishu') =>
    readFeishuScopes({ appId: 'cli_app', appSecret: 'secret', brand, extraScopes });

  it('marks granted, pending and missing scopes and links only the missing ones', async () => {
    stubScopes([
      ...declaredScopes({
        'contact:user.base:readonly': null,
        'docx:document:readonly': { grant_status: 2 },
      }),
      // A user-token grant does not serve the bot's tenant token.
      { grant_status: 1, scope_name: 'contact:user.base:readonly', scope_type: 'user' },
    ]);

    const report = await read();

    expect(report.status).toBe('read');
    if (report.status !== 'read') return;
    expect(report.missing).toEqual(['contact:user.base:readonly']);
    expect(report.pending).toEqual(['docx:document:readonly']);
    expect(report.rows.find((row) => row.scope === 'im:message')).toMatchObject({
      source: 'lobehub',
      status: 'granted',
    });
    expect(report.applyUrl).toBe(
      scopeApplyUrl('feishu', 'cli_app', ['contact:user.base:readonly']),
    );
  });

  it('adds the bot owner extra scopes after LobeHub ones, once', async () => {
    stubScopes(declaredScopes({ 'base:app:read': { grant_status: 1 } }));

    const report = await read(['base:app:read', 'base:record:create', 'im:message'], 'lark');

    if (report.status !== 'read') throw new Error('expected a read report');
    expect(report.rows.filter((row) => row.source === 'custom')).toEqual([
      { scope: 'base:app:read', source: 'custom', status: 'granted' },
      { scope: 'base:record:create', source: 'custom', status: 'missing' },
    ]);
    expect(report.rows.filter((row) => row.scope === 'im:message')).toHaveLength(1);
    expect(report.applyUrl).toBe(scopeApplyUrl('lark', 'cli_app', ['base:record:create']));
  });

  it('marks an extra scope Lark has no such name for as unknown, and leaves it out of the link', async () => {
    stubScopes(declaredScopes());

    const report = await read(['sheets:spreadsheets:readonly', 'sheets:spreadsheet:readonly']);

    if (report.status !== 'read') throw new Error('expected a read report');
    expect(report.rows.filter((row) => row.source === 'custom')).toEqual([
      { scope: 'sheets:spreadsheets:readonly', source: 'custom', status: 'unknown' },
      { scope: 'sheets:spreadsheet:readonly', source: 'custom', status: 'missing' },
    ]);
    expect(report.unknown).toEqual(['sheets:spreadsheets:readonly']);
    expect(report.missing).toEqual(['sheets:spreadsheet:readonly']);
    expect(report.applyUrl).toBe(
      scopeApplyUrl('feishu', 'cli_app', ['sheets:spreadsheet:readonly']),
    );
  });

  it('has no link when the only extra scopes Lark does not know', async () => {
    stubScopes(declaredScopes());
    await expect(read(['sheets:spreadsheets:readonly'])).resolves.toMatchObject({
      applyUrl: null,
      missing: [],
      unknown: ['sheets:spreadsheets:readonly'],
    });
  });

  it('trusts a scope the app holds even when the catalog lacks it', async () => {
    stubScopes([
      ...declaredScopes(),
      { grant_status: 1, scope_name: 'newly:added:scope', scope_type: 'tenant' },
      { grant_status: 2, scope_name: 'other:new:scope', scope_type: 'tenant' },
    ]);

    const report = await read(['newly:added:scope', 'other:new:scope']);

    if (report.status !== 'read') throw new Error('expected a read report');
    expect(report.rows.filter((row) => row.source === 'custom').map((row) => row.status)).toEqual([
      'granted',
      'pending',
    ]);
    expect(report.unknown).toEqual([]);
  });

  it('has no link when nothing is missing', async () => {
    stubScopes(declaredScopes());
    await expect(read()).resolves.toMatchObject({ applyUrl: null, missing: [], status: 'read' });
  });

  it('reports credentials that get no token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(jsonResponse({ code: 10_003, msg: 'invalid app_secret' })),
    );

    await expect(read()).resolves.toMatchObject({
      applyUrl: null,
      reason: 'credentials',
      status: 'unreadable',
    });
  });

  it('links the scope Lark names when it refuses the scope read', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          jsonResponse({
            code: 99_991_672,
            error: { permission_violations: [{ subject: 'application:application:self_manage' }] },
            msg: 'Access denied',
          }),
        ),
    );

    await expect(read()).resolves.toMatchObject({
      applyUrl: scopeApplyUrl('feishu', 'cli_app', ['application:application:self_manage']),
      reason: 'permission',
      status: 'unreadable',
    });
  });

  it('reports any other Lark error without a link', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ code: 212_100, msg: 'app not install' })),
    );

    await expect(read()).resolves.toMatchObject({
      applyUrl: null,
      detail: expect.stringContaining('212100'),
      reason: 'platform',
      status: 'unreadable',
    });
  });
});

describe('scopeWarnings', () => {
  it('names missing and not-yet-granted scopes', () => {
    expect(
      scopeWarnings({
        applyUrl: 'x',
        missing: ['im:resource'],
        pending: ['docx:document:readonly'],
        rows: [],
        status: 'read',
        unknown: [],
      }),
    ).toEqual([
      {
        code: 'missing_scopes',
        field: 'scopes',
        message: expect.stringMatching(/im:resource.*docx:document:readonly/),
      },
    ]);
  });

  it('names extra scopes Lark has no such name for, apart from missing ones', () => {
    expect(
      scopeWarnings({
        applyUrl: null,
        missing: [],
        pending: [],
        rows: [],
        status: 'read',
        unknown: ['sheets:spreadsheets:readonly'],
      }),
    ).toEqual([
      {
        code: 'unknown_scopes',
        field: 'scopes',
        message: expect.stringContaining('sheets:spreadsheets:readonly'),
      },
    ]);
  });

  it('is empty when every scope is granted, or the read failed for a non-scope reason', () => {
    expect(
      scopeWarnings({
        applyUrl: null,
        missing: [],
        pending: [],
        rows: [],
        status: 'read',
        unknown: [],
      }),
    ).toEqual([]);
    expect(
      scopeWarnings({ applyUrl: null, detail: 'x', reason: 'platform', status: 'unreadable' }),
    ).toEqual([]);
  });
});
