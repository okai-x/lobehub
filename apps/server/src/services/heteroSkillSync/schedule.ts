import type { LobeChatDatabase } from '@lobechat/database';
import type { LobeAgentAgencyConfig } from '@lobechat/types';

import { gatewayEnv } from '@/envs/gateway';
import { afterUnscoped } from '@/server/utils/scheduleAfterResponse';

/**
 * Schedule background skill sync for every Claude Code agent using
 * `skillIdentifier`. Keeps router and importer module graphs decoupled from
 * `deviceGateway` and silently skips when the device gateway is unconfigured.
 */
export const scheduleAgentsSyncForSkill = (
  db: LobeChatDatabase,
  userId: string,
  skillIdentifier: string,
  workspaceId?: string,
  extraAgentIds?: string[],
): void => {
  if (!gatewayEnv.DEVICE_GATEWAY_URL) return;

  afterUnscoped(async () => {
    const [{ deviceGateway }, { syncAgentsUsingSkill }] = await Promise.all([
      import('@/server/services/deviceGateway'),
      import('./index'),
    ]);
    await syncAgentsUsingSkill(
      { db, deviceGateway },
      userId,
      skillIdentifier,
      workspaceId,
      extraAgentIds,
    );
  });
};

/**
 * Schedule background skill sync for specific agent IDs (e.g. after
 * `setPluginMode` or agent-owned skill mutations).
 */
export const scheduleAgentsSyncByIds = (
  db: LobeChatDatabase,
  userId: string,
  agentIds: string[],
  workspaceId?: string,
): void => {
  if (agentIds.length === 0 || !gatewayEnv.DEVICE_GATEWAY_URL) return;

  afterUnscoped(async () => {
    const [{ deviceGateway }, { syncAgentsByIds }] = await Promise.all([
      import('@/server/services/deviceGateway'),
      import('./index'),
    ]);
    await syncAgentsByIds({ db, deviceGateway }, userId, agentIds, workspaceId);
  });
};

/**
 * Schedule background skill sync for an updated agent if its updated
 * `agencyConfig` is a Claude Code agent bound to a device with a working dir.
 */
export const scheduleAgentSyncAfterConfigUpdate = (
  db: LobeChatDatabase,
  userId: string,
  agentId: string,
  agencyConfig: LobeAgentAgencyConfig | null | undefined,
  workspaceId?: string,
): void => {
  if (!gatewayEnv.DEVICE_GATEWAY_URL) return;
  if (agencyConfig?.heterogeneousProvider?.type !== 'claude-code' || !agencyConfig.boundDeviceId) {
    return;
  }

  afterUnscoped(async () => {
    const [{ deviceGateway }, { resolveAgentSyncRoute, syncAgentSkillsToDevice }] =
      await Promise.all([import('@/server/services/deviceGateway'), import('./index')]);
    const route = resolveAgentSyncRoute(agentId, agencyConfig);
    if (!route) return;

    try {
      await syncAgentSkillsToDevice(
        { db, deviceGateway },
        {
          agentId: route.agentId,
          deviceId: route.deviceId,
          userId,
          workingDirectory: route.workingDirectory,
          workspaceId,
        },
      );
    } catch (error) {
      console.error('[HeteroSkillSync] Background sync after agent update failed', {
        agentId: route.agentId,
        deviceId: route.deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
};
