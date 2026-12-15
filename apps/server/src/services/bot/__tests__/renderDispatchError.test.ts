import type { ChatErrorDispatchContext } from '@lobechat/types';
import { describe, expect, it } from 'vitest';

import { renderAgentError } from '../replyTemplate';

const OPERATION_ID = 'op_xxx';

const render = (dispatch: ChatErrorDispatchContext | undefined, lng?: 'en-US' | 'zh-CN') =>
  renderAgentError(
    'ServerAgentRuntimeError',
    'Hetero sandbox spawn failed',
    OPERATION_ID,
    lng,
    undefined,
    undefined,
    undefined,
    dispatch,
  );

describe('fail-fast dispatch IM errors', () => {
  /**
   * ROOT CAUSE (T-1195): a sandbox spawn failure reached the bot as a bare
   * `ServerAgentRuntimeError` with no attribution, so the reply fell to the
   * legacy tier — "Agent Execution Failed" plus an Operation ID — while the
   * actual cause (a missing CLAUDE_CODE_OAUTH_TOKEN) sat only on the message row.
   */
  it('explains a device-access fallback into a sandbox without the credential', () => {
    const reply = render(
      {
        agentType: 'claude-code',
        deviceAccessDenied: true,
        missingCredential: 'CLAUDE_CODE_OAUTH_TOKEN',
        stage: 'sandbox_spawn',
      },
      'zh-CN',
    );

    expect(reply).toBe(
      [
        '**Claude Code 未能在云端沙箱启动**',
        '你没有这台设备的操作权限，已转到云端沙箱运行，但沙箱缺少 `CLAUDE_CODE_OAUTH_TOKEN` 凭证。请让 Bot 所有者在频道的「设备权限」中为你授权，或在「设置 → 凭证管理」中添加 `CLAUDE_CODE_OAUTH_TOKEN`。',
        `Operation ID: \`${OPERATION_ID}\``,
      ].join('\n'),
    );
    expect(reply).not.toContain('Agent Execution Failed');
  });

  it('keeps the Operation ID as the last line, after the cause', () => {
    const lines = render({
      agentType: 'claude-code',
      missingCredential: 'CLAUDE_CODE_OAUTH_TOKEN',
      stage: 'sandbox_spawn',
    }).split('\n');

    expect(lines).toEqual([
      '**Claude Code could not start in the cloud sandbox**',
      'The cloud sandbox is missing the `CLAUDE_CODE_OAUTH_TOKEN` credential. Ask the bot owner to add `CLAUDE_CODE_OAUTH_TOKEN` under Settings → Credentials, then try again.',
      `Operation ID: \`${OPERATION_ID}\``,
    ]);
  });

  it.each([
    ['en-US', true, "You don't have access to this bot's device"],
    ['zh-CN', true, '你没有这台设备的操作权限'],
    ['en-US', false, 'The cloud sandbox failed to start.'],
    ['zh-CN', false, '云端沙箱启动失败。'],
  ] as const)(
    'names the sandbox failure when no credential is known (%s, denied=%s)',
    (lng, deviceAccessDenied, expected) => {
      const reply = render(
        {
          agentType: 'codex',
          ...(deviceAccessDenied && { deviceAccessDenied }),
          stage: 'sandbox_spawn',
        },
        lng,
      );

      expect(reply).toContain('Codex');
      expect(reply).toContain(expected);
      expect(reply).not.toContain('Hetero sandbox spawn failed');
    },
  );

  /**
   * A sandbox without Market authorization (self-hosted, owner never connected
   * Market) fails on every retry, so "try again later" sends people in circles.
   */
  it.each([
    [
      'en-US',
      "You don't have access to this bot's device. Ask the bot owner to grant you Device access in the channel settings.",
    ],
    ['zh-CN', '你没有这台设备的操作权限。请让 Bot 所有者在频道的「设备权限」中为你授权。'],
  ] as const)('sends a denied sender to the device grant, not a retry (%s)', (lng, cause) => {
    const reply = render(
      {
        agentType: 'claude-code',
        deviceAccessDenied: true,
        sandboxAuthMissing: true,
        stage: 'sandbox_spawn',
      },
      lng,
    );

    expect(reply.split('\n')[1]).toBe(cause);
  });

  it.each([
    ['en-US', "LobeHub Market account isn't connected", /try again/i],
    ['zh-CN', '尚未连接 LobeHub Market 账号', /重试/],
  ] as const)(
    'names the missing Market connection without retry advice (%s)',
    (lng, cause, retry) => {
      const reply = render(
        { agentType: 'claude-code', sandboxAuthMissing: true, stage: 'sandbox_spawn' },
        lng,
      );

      expect(reply).toContain(cause);
      expect(reply.split('\n')[1]).not.toMatch(retry);
    },
  );

  it('keeps a missing credential ahead of the Market connection', () => {
    const reply = render({
      agentType: 'claude-code',
      missingCredential: 'CLAUDE_CODE_OAUTH_TOKEN',
      sandboxAuthMissing: true,
      stage: 'sandbox_spawn',
    });

    expect(reply).toContain('missing the `CLAUDE_CODE_OAUTH_TOKEN` credential');
  });

  it('falls back to the legacy reply without a dispatch context', () => {
    expect(render(undefined)).toBe(`**Agent Execution Failed**\nOperation ID: \`${OPERATION_ID}\``);
  });
});
