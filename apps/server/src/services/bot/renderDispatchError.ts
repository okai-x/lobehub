import { getHeterogeneousTypeLabel } from '@lobechat/heterogeneous-agents';
import type { ChatErrorDispatchContext } from '@lobechat/types';

import type { BotReplyLocale } from './platforms/const';

interface DispatchCopy {
  credential: (name: string) => string;
  deniedCredential: (name: string) => string;
  deniedFailed: string;
  deniedNoSandbox: string;
  failed: string;
  sandboxAuthMissing: string;
  title: (agent: string) => string;
}

const COPY: Partial<Record<BotReplyLocale, DispatchCopy>> = {
  'en-US': {
    credential: (name) =>
      `The cloud sandbox is missing the \`${name}\` credential. Ask the bot owner to add \`${name}\` under Settings → Credentials, then try again.`,
    deniedCredential: (name) =>
      `You don't have access to this bot's device, so the run moved to the cloud sandbox — which is missing the \`${name}\` credential. Ask the bot owner to grant you Device access in the channel settings, or to add \`${name}\` under Settings → Credentials.`,
    deniedFailed:
      "You don't have access to this bot's device, so the run moved to the cloud sandbox, which failed to start. Ask the bot owner to grant you Device access in the channel settings, or try again later.",
    deniedNoSandbox:
      "You don't have access to this bot's device. Ask the bot owner to grant you Device access in the channel settings.",
    failed:
      'The cloud sandbox failed to start. Try again; if it keeps happening, share the Operation ID below with the bot owner.',
    sandboxAuthMissing:
      "The cloud sandbox is unavailable: the bot owner's LobeHub Market account isn't connected. Ask the bot owner to connect it under Settings → Credentials.",
    title: (agent) => `**${agent} could not start in the cloud sandbox**`,
  },
  'zh-CN': {
    credential: (name) =>
      `云端沙箱缺少 \`${name}\` 凭证。请让 Bot 所有者在「设置 → 凭证管理」中添加 \`${name}\` 后重试。`,
    deniedCredential: (name) =>
      `你没有这台设备的操作权限，已转到云端沙箱运行，但沙箱缺少 \`${name}\` 凭证。请让 Bot 所有者在频道的「设备权限」中为你授权，或在「设置 → 凭证管理」中添加 \`${name}\`。`,
    deniedFailed:
      '你没有这台设备的操作权限，已转到云端沙箱运行，但沙箱启动失败。请让 Bot 所有者在频道的「设备权限」中为你授权，或稍后重试。',
    deniedNoSandbox: '你没有这台设备的操作权限。请让 Bot 所有者在频道的「设备权限」中为你授权。',
    failed: '云端沙箱启动失败。请稍后重试；如果持续出现，请把下方 Operation ID 提供给 Bot 所有者。',
    sandboxAuthMissing:
      '云端沙箱不可用：Bot 所有者尚未连接 LobeHub Market 账号。请让 Bot 所有者在「设置 → 凭证管理」中完成连接。',
    title: (agent) => `**${agent} 未能在云端沙箱启动**`,
  },
};

/**
 * Render a run that failed before its agent started as one line of cause and
 * one of next step. Built only from the allowlisted dispatch context — the raw
 * dispatch detail never reaches the channel.
 */
export const renderDispatchError = (
  context: ChatErrorDispatchContext | undefined,
  lng: BotReplyLocale = 'en-US',
): string | undefined => {
  if (context?.stage !== 'sandbox_spawn') return;
  const copy = COPY[lng] ?? COPY['en-US']!;
  const agent = getHeterogeneousTypeLabel(context.agentType) ?? 'Agent';
  const { deviceAccessDenied, missingCredential, sandboxAuthMissing } = context;

  // A sandbox without Market authorization fails every retry, so neither copy
  // suggests trying again: the fix is the device grant or the owner's Market link.
  const cause = missingCredential
    ? deviceAccessDenied
      ? copy.deniedCredential(missingCredential)
      : copy.credential(missingCredential)
    : sandboxAuthMissing
      ? deviceAccessDenied
        ? copy.deniedNoSandbox
        : copy.sandboxAuthMissing
      : deviceAccessDenied
        ? copy.deniedFailed
        : copy.failed;

  return `${copy.title(agent)}\n${cause}`;
};
