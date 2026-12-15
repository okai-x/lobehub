import debug from 'debug';
import pMap from 'p-map';

import { AgentModel } from '@/database/models/agent';

import { syncSkillSetOverDeviceGateway } from './deviceTransport';
import {
  buildAgentDeviceSkillSet,
  findSyncRoutesByAgentIds,
  findSyncRoutesUsingSkill,
  isClaudeCodeAgent,
} from './skillSet';
import type { DeviceSkillSyncOutcome, DeviceSkillSyncTarget, HeteroSkillSyncDeps } from './types';

const log = debug('lobe-server:hetero-skill-sync');

const AGENT_SYNC_CONCURRENCY = 4;

export {
  digestSkillFiles,
  digestSkillSet,
  MANIFEST_FILE_NAME,
  parseDeviceSkillManifest,
  relativeSkillFilePath,
  renderSkillMarkdown,
  shellQuote,
  skillDirectoryName,
  SKILLS_RELATIVE_DIR,
  STAGING_DIR_NAME,
} from './paths';
export { agentDeviceSkillSet, isClaudeCodeAgent, resolveAgentSyncRoute } from './skillSet';
export type {
  DeviceGatewayService,
  DeviceSkill,
  DeviceSkillFile,
  DeviceSkillManifest,
  DeviceSkillSet,
  DeviceSkillSyncOutcome,
  DeviceSkillSyncTarget,
  HeteroSkillSyncDeps,
} from './types';

/**
 * Mirror a Claude Code agent's enabled LobeHub skills into
 * `<workingDirectory>/.claude/skills/` on its bound device.
 *
 * Non-Claude-Code agents are ignored (`'unchanged'`). Offline devices or
 * unavailable device gateway RPCs return `'device-offline'` without throwing.
 */
export const syncAgentSkillsToDevice = async (
  deps: HeteroSkillSyncDeps,
  target: DeviceSkillSyncTarget,
): Promise<DeviceSkillSyncOutcome> => {
  const agentModel = new AgentModel(deps.db, target.userId, target.workspaceId);
  const policy = await agentModel.getAgentToolPolicy(target.agentId);
  if (!policy || !isClaudeCodeAgent(policy.agencyConfig)) {
    return 'unchanged';
  }

  const skillSet = await buildAgentDeviceSkillSet(
    deps.db,
    target.userId,
    target.agentId,
    policy,
    target.workspaceId,
  );

  const outcome = await syncSkillSetOverDeviceGateway({
    address: {
      deviceId: target.deviceId,
      userId: target.userId,
      workspaceId: target.deviceWorkspaceId ?? target.workspaceId,
    },
    deviceGateway: deps.deviceGateway,
    skillSet,
    workingDirectory: target.workingDirectory,
  });

  log(
    'syncAgentSkillsToDevice: agentId=%s deviceId=%s outcome=%s skills=%d',
    target.agentId,
    target.deviceId,
    outcome,
    skillSet.skills.length,
  );
  return outcome;
};

/**
 * Sync every Claude Code agent (bound to a device with a working dir) that uses
 * `skillIdentifier`. Failures are logged and never propagate to callers.
 */
export const syncAgentsUsingSkill = async (
  deps: HeteroSkillSyncDeps,
  userId: string,
  skillIdentifier: string,
  workspaceId?: string,
  extraAgentIds?: string[],
): Promise<void> => {
  try {
    const routes = await findSyncRoutesUsingSkill(
      deps.db,
      userId,
      skillIdentifier,
      workspaceId,
      extraAgentIds,
    );
    if (routes.length === 0) return;

    await pMap(
      routes,
      async (route) => {
        try {
          await syncAgentSkillsToDevice(deps, {
            agentId: route.agentId,
            deviceId: route.deviceId,
            userId,
            workingDirectory: route.workingDirectory,
            workspaceId,
          });
        } catch (error) {
          console.error('[HeteroSkillSync] Failed to sync skill update to device', {
            agentId: route.agentId,
            deviceId: route.deviceId,
            error: error instanceof Error ? error.message : String(error),
            skillIdentifier,
          });
        }
      },
      { concurrency: AGENT_SYNC_CONCURRENCY },
    );
  } catch (error) {
    console.error('[HeteroSkillSync] Failed to resolve agents for skill sync', {
      error: error instanceof Error ? error.message : String(error),
      skillIdentifier,
      userId,
    });
  }
};

/**
 * Sync specific agents (if they are Claude Code agents bound to a device with a
 * working dir). Failures are logged and never propagate to callers.
 */
export const syncAgentsByIds = async (
  deps: HeteroSkillSyncDeps,
  userId: string,
  agentIds: string[],
  workspaceId?: string,
): Promise<void> => {
  if (agentIds.length === 0) return;

  try {
    const routes = await findSyncRoutesByAgentIds(deps.db, userId, agentIds, workspaceId);
    if (routes.length === 0) return;

    await pMap(
      routes,
      async (route) => {
        try {
          await syncAgentSkillsToDevice(deps, {
            agentId: route.agentId,
            deviceId: route.deviceId,
            userId,
            workingDirectory: route.workingDirectory,
            workspaceId,
          });
        } catch (error) {
          console.error('[HeteroSkillSync] Failed to sync agent skills to device', {
            agentId: route.agentId,
            deviceId: route.deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
      { concurrency: AGENT_SYNC_CONCURRENCY },
    );
  } catch (error) {
    console.error('[HeteroSkillSync] Failed to resolve agents by IDs for skill sync', {
      agentIds,
      error: error instanceof Error ? error.message : String(error),
      userId,
    });
  }
};
