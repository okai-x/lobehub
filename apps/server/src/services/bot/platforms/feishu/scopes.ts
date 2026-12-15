import { LarkApiClient, LarkApiError, type LarkAppScope } from '@lobechat/chat-adapter-feishu';
import { z } from 'zod';

import type { ValidationError } from '../types';
import { FEISHU_SCOPE_CATALOG } from './scopeCatalog.gen';

/**
 * The tenant scopes a Feishu / Lark app needs for LobeHub's bot to work, and
 * the one place they are listed: the scan-to-create flow pre-fills them, the
 * channel page compares the app against them, and a test keeps the docs'
 * batch-import JSON equal to them.
 *
 * Each entry is a scope LobeHub's own code needs, with the Open API calls (or
 * events) that need it. Lark documents most calls as "any one of these
 * scopes"; where it does, the entry names the one scope that covers every
 * call listed, so one grant serves them all:
 *
 * - `im:message` is in the accepted set of every message call LobeHub makes
 *   (send, reply, edit, recall, get, list, download resource, add / remove
 *   reaction), which is why the narrower `im:message:send_as_bot`,
 *   `im:message:readonly` and `im:message.reactions:write_only` are not
 *   listed on top of it.
 * - `GET /application/v6/scopes`, the call that reads this list back, needs
 *   no scope at all.
 *
 * `reason` names the calls, not prose: it is shown as-is in the channel page,
 * next to the scope it explains.
 */
export interface FeishuScopeRequirement {
  /** The Open API calls or events that need the scope. */
  reason: string;
  scope: string;
}

export const FEISHU_BOT_SCOPES: readonly FeishuScopeRequirement[] = [
  {
    reason:
      'POST /im/v1/messages, POST /im/v1/messages/:id/reply, PUT · DELETE · GET /im/v1/messages/:id, GET /im/v1/messages, GET /im/v1/messages/:id/resources/:key, POST · DELETE /im/v1/messages/:id/reactions',
    scope: 'im:message',
  },
  { reason: 'event im.message.receive_v1 (direct messages)', scope: 'im:message.p2p_msg:readonly' },
  {
    reason: 'event im.message.receive_v1 (@mentions in groups)',
    scope: 'im:message.group_at_msg:readonly',
  },
  {
    reason:
      'GET /im/v1/messages in groups (history), event im.message.receive_v1 (all group messages)',
    scope: 'im:message.group_msg',
  },
  { reason: 'POST /im/v1/images, POST /im/v1/files', scope: 'im:resource' },
  {
    reason: 'GET /im/v1/chats/:chat_id, GET /im/v1/chats/:chat_id/members',
    scope: 'im:chat:readonly',
  },
  { reason: 'GET /contact/v3/users/:user_id', scope: 'contact:contact.base:readonly' },
  {
    reason: 'GET /contact/v3/users/:user_id (the user name field)',
    scope: 'contact:user.base:readonly',
  },
  {
    reason: 'GET /application/v6/applications/:app_id (app owner)',
    scope: 'application:application:self_manage',
  },
  {
    reason: 'GET /docx/v1/documents/:id, GET /docx/v1/documents/:id/raw_content',
    scope: 'docx:document:readonly',
  },
  {
    reason:
      'event drive.notice.comment_add_v1, POST /drive/v1/files/:file_token/comments/batch_query, GET /drive/v1/files/:file_token/comments/:comment_id/replies',
    scope: 'docs:document.comment:read',
  },
  {
    reason:
      'POST /drive/v1/files/:file_token/comments, POST /drive/v1/files/:file_token/comments/:comment_id/replies',
    scope: 'docs:document.comment:create',
  },
  {
    reason: 'PUT /drive/v1/files/:file_token/comments/:comment_id/replies/:reply_id',
    scope: 'docs:document.comment:update',
  },
  {
    reason: 'POST /drive/v1/metas/batch_query (canonical document URL and title)',
    scope: 'drive:drive.metadata:readonly',
  },
  { reason: 'GET /wiki/v2/spaces/get_node', scope: 'wiki:wiki:readonly' },
];

export type FeishuBrand = 'feishu' | 'lark';

/**
 * - `granted`: the tenant granted it.
 * - `pending`: the app declares it, but it is not granted yet (the version
 *   that adds it is not released, or an admin has not approved it).
 * - `missing`: the app does not declare it.
 * - `unknown`: the app does not declare it, and Lark's official scope list has no
 *   scope by that name, so it is most likely misspelt. The console cannot add it,
 *   so it is not linked. A scope the app declares is never `unknown`, even when
 *   the bundled list (`scopeCatalog.gen.ts`) is older than Lark's.
 */
export type FeishuScopeStatus = 'granted' | 'pending' | 'missing' | 'unknown';

export interface FeishuScopeRow {
  /** Why LobeHub needs it; absent on a scope the bot's owner added. */
  reason?: string;
  scope: string;
  source: 'lobehub' | 'custom';
  status: FeishuScopeStatus;
}

const CONSOLE_ORIGINS: Record<FeishuBrand, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

/**
 * The developer-console page that adds `scopes` to the app, pre-filled: the
 * same link Lark puts in a `99991672` error. Lark has no API that adds a
 * scope, so this is as far as LobeHub can take it; the owner confirms there,
 * and scopes that need review take effect once a new version is released.
 */
export const scopeApplyUrl = (brand: FeishuBrand, appId: string, scopes: string[]): string => {
  const params = new URLSearchParams({ clientID: appId, scopes: scopes.join(',') });
  return `${CONSOLE_ORIGINS[brand]}/page/scope-apply?${params.toString()}`;
};

/**
 * `settings.extraScopes`: scopes the bot's owner wants on the app for tools
 * of their own (for example `lark-cli` running as the bot). LobeHub never
 * calls them; it only compares and links. Stored settings are JSON a person
 * edited, so anything but a list of names reads as none.
 */
const extraScopesSchema = z.array(z.string()).catch([]);

export const parseExtraScopes = (value: unknown): string[] => [
  ...new Set(
    extraScopesSchema
      .parse(value ?? [])
      .map((scope) => scope.trim())
      .filter(Boolean),
  ),
];

const statusOf = (scope: string, declared: LarkAppScope[]): FeishuScopeStatus => {
  const entry = declared.find((item) => item.scopeName === scope && item.scopeType === 'tenant');
  if (!entry) return FEISHU_SCOPE_CATALOG.has(scope) ? 'missing' : 'unknown';
  return entry.grantStatus === 1 ? 'granted' : 'pending';
};

/** LobeHub's scopes first, then the owner's extras that LobeHub does not already need. */
export const scopeRows = (declared: LarkAppScope[], extraScopes: string[]): FeishuScopeRow[] => {
  const own = new Set(FEISHU_BOT_SCOPES.map((item) => item.scope));
  return [
    ...FEISHU_BOT_SCOPES.map(({ reason, scope }): FeishuScopeRow => ({
      reason,
      scope,
      source: 'lobehub',
      status: statusOf(scope, declared),
    })),
    ...extraScopes
      .filter((scope) => !own.has(scope))
      .map((scope): FeishuScopeRow => ({
        scope,
        source: 'custom',
        status: statusOf(scope, declared),
      })),
  ];
};

/**
 * What the channel page shows for an app's scopes.
 *
 * `unreadable` keeps the page usable when the scopes cannot be read:
 * - `credentials`: the app id / secret did not get a tenant token
 * - `permission`: Lark refused the scope read itself; `applyUrl` asks for the
 *   scopes Lark named, or `application:application:self_manage` when it named none
 * - `platform`: any other Lark error
 */
export type FeishuScopeReport =
  | {
      applyUrl: string | null;
      missing: string[];
      pending: string[];
      rows: FeishuScopeRow[];
      status: 'read';
      unknown: string[];
    }
  | {
      applyUrl: string | null;
      detail: string;
      reason: 'credentials' | 'permission' | 'platform';
      status: 'unreadable';
    };

const SCOPE_READ_FALLBACK = 'application:application:self_manage';

// 99991672: the app lacks the scope; 99991679: the user/tenant did not grant it.
const PERMISSION_CODES = new Set([99_991_672, 99_991_679]);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const readFeishuScopes = async ({
  appId,
  appSecret,
  brand,
  extraScopes,
}: {
  appId: string;
  appSecret: string;
  brand: FeishuBrand;
  extraScopes: string[];
}): Promise<FeishuScopeReport> => {
  const api = new LarkApiClient(appId, appSecret, brand);

  try {
    await api.getTenantAccessToken();
  } catch (error) {
    return {
      applyUrl: null,
      detail: messageOf(error),
      reason: 'credentials',
      status: 'unreadable',
    };
  }

  let declared: LarkAppScope[];
  try {
    declared = await api.listAppScopes();
  } catch (error) {
    if (
      error instanceof LarkApiError &&
      ((error.code !== undefined && PERMISSION_CODES.has(error.code)) ||
        !!error.permissionViolations?.length)
    ) {
      return {
        applyUrl: scopeApplyUrl(brand, appId, error.permissionViolations ?? [SCOPE_READ_FALLBACK]),
        detail: error.message,
        reason: 'permission',
        status: 'unreadable',
      };
    }
    return { applyUrl: null, detail: messageOf(error), reason: 'platform', status: 'unreadable' };
  }

  const rows = scopeRows(declared, extraScopes);
  const scopesIn = (status: FeishuScopeStatus) =>
    rows.filter((row) => row.status === status).map((row) => row.scope);
  const missing = scopesIn('missing');
  return {
    applyUrl: missing.length > 0 ? scopeApplyUrl(brand, appId, missing) : null,
    missing,
    pending: scopesIn('pending'),
    rows,
    status: 'read',
    unknown: scopesIn('unknown'),
  };
};

/**
 * What Test Connection reports about an app that authenticated: the scopes it
 * lacks, and those it declares but that are not granted yet, and apart from
 * them the extra scope names Lark does not know. A report that
 * could not be read says so only when Lark refused the read for a scope.
 */
export const scopeWarnings = (report: FeishuScopeReport): ValidationError[] => {
  if (report.status === 'unreadable') {
    return report.reason === 'permission'
      ? [{ code: 'missing_scopes', field: 'scopes', message: report.detail }]
      : [];
  }
  const parts = [
    report.missing.length > 0 && `missing scopes: ${report.missing.join(', ')}`,
    report.pending.length > 0 &&
      `declared but not granted yet (release a new app version): ${report.pending.join(', ')}`,
  ].filter((part): part is string => !!part);
  const warnings: ValidationError[] = [];
  if (parts.length > 0) {
    warnings.push({ code: 'missing_scopes', field: 'scopes', message: parts.join('; ') });
  }
  if (report.unknown.length > 0) {
    warnings.push({
      code: 'unknown_scopes',
      field: 'scopes',
      message: `Lark has no scope with these names, check the spelling: ${report.unknown.join(', ')}`,
    });
  }
  return warnings;
};
