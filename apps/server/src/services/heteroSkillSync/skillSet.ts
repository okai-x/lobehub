import type { LobeChatDatabase } from '@lobechat/database';
import { agents, agentSkillBindings, agentSkills } from '@lobechat/database/schemas';
import {
  type AgentPluginEntry,
  getLibrarySkillMode,
  getOptedInPluginIds,
  getPluginMode,
  getWorkingDirSessionPath,
  type LobeAgentAgencyConfig,
  type SkillItem,
  type SkillResourceMeta,
} from '@lobechat/types';
import debug from 'debug';
import { and, eq, inArray, sql } from 'drizzle-orm';
import pMap from 'p-map';

import { AgentModel } from '@/database/models/agent';
import { AgentSkillModel } from '@/database/models/agentSkill';
import { AgentSkillRegistryModel } from '@/database/models/agentSkillRegistry';
import { buildWorkspaceWhere } from '@/database/utils/workspace';
import { resolveDeviceWorkingDirectoryConfig } from '@/server/services/aiAgent/resolveDeviceWorkingDirectory';
import { SkillResourceService } from '@/server/services/skill/resource';
import { isUserSkillIdentifier, UserSkillService } from '@/server/services/userSkill';

import {
  digestSkillFiles,
  digestSkillSet,
  relativeSkillFilePath,
  renderSkillMarkdown,
  skillDirectoryName,
} from './paths';
import type { DeviceSkill, DeviceSkillFile, DeviceSkillSet } from './types';

const log = debug('lobe-server:hetero-skill-sync');

const RESOURCE_READ_CONCURRENCY = 8;

export interface AgentSyncRoute {
  agentId: string;
  deviceId: string;
  workingDirectory: string;
}

export interface AgentSyncEligibility {
  agencyConfig: LobeAgentAgencyConfig | null | undefined;
  plugins: AgentPluginEntry[] | null | undefined;
  visibility?: 'private' | 'public' | null;
}

export const isClaudeCodeAgent = (
  agencyConfig: LobeAgentAgencyConfig | null | undefined,
): boolean => agencyConfig?.heterogeneousProvider?.type === 'claude-code';

/**
 * Resolve the bound device and per-device working directory for a Claude Code
 * agent. Returns `null` for non-Claude-Code agents or agents missing a bound
 * device / working directory for that device.
 */
export const resolveAgentSyncRoute = (
  agentId: string,
  agencyConfig: LobeAgentAgencyConfig | null | undefined,
): AgentSyncRoute | null => {
  if (!isClaudeCodeAgent(agencyConfig)) return null;
  const deviceId = agencyConfig?.boundDeviceId;
  if (!deviceId) return null;

  const dirConfig = resolveDeviceWorkingDirectoryConfig({
    deviceId,
    workingDirByDevice: agencyConfig?.workingDirByDevice,
  });
  const workingDirectory = getWorkingDirSessionPath(dirConfig);
  if (!workingDirectory) return null;

  return { agentId, deviceId, workingDirectory };
};

const readSkillResourceFiles = async (
  resourceService: SkillResourceService,
  skillIdentifier: string,
  resources: Record<string, SkillResourceMeta> | null | undefined,
): Promise<DeviceSkillFile[]> => {
  const entries = Object.entries(resources ?? {});
  if (entries.length === 0) return [];

  const validEntries: Array<{
    meta: SkillResourceMeta;
    normalizedPath: string;
    rawPath: string;
  }> = [];

  for (const [rawPath, meta] of entries) {
    const normalizedPath = relativeSkillFilePath(rawPath);
    if (!normalizedPath || normalizedPath.toLowerCase() === 'skill.md') {
      console.warn('[HeteroSkillSync] Rejected unsafe skill resource path', {
        path: rawPath,
        skillIdentifier,
      });
      continue;
    }
    validEntries.push({ meta, normalizedPath, rawPath });
  }

  return pMap(
    validEntries,
    async ({ meta, normalizedPath, rawPath }): Promise<DeviceSkillFile> => {
      if (typeof meta.content === 'string') {
        return { content: meta.content, encoding: 'utf8', path: normalizedPath };
      }
      const loaded = await resourceService.readResource(resources!, rawPath);
      return { content: loaded.content, encoding: loaded.encoding, path: normalizedPath };
    },
    { concurrency: RESOURCE_READ_CONCURRENCY },
  );
};

const buildDbDeviceSkill = async (params: {
  binding?: { pinnedVersion: number | null; versionPolicy: 'latest' | 'pinned' };
  registryModel: AgentSkillRegistryModel;
  resourceService: SkillResourceService;
  skill: SkillItem;
}): Promise<DeviceSkill | null> => {
  const { binding, registryModel, resourceService, skill } = params;
  const dirName = skillDirectoryName(skill.identifier);
  if (!dirName) {
    console.warn('[HeteroSkillSync] Rejected unsafe skill identifier', {
      identifier: skill.identifier,
      skillId: skill.id,
    });
    return null;
  }

  const pinnedVersion =
    binding?.versionPolicy === 'pinned' && binding.pinnedVersion !== null
      ? await registryModel.findVersion(skill.id, binding.pinnedVersion)
      : undefined;

  const content = pinnedVersion?.content ?? skill.content ?? '';
  const manifest = pinnedVersion?.manifest ?? skill.manifest;
  const resources = pinnedVersion?.resources ?? skill.resources;

  const skillMarkdown = renderSkillMarkdown({
    content,
    description: skill.description ?? '',
    manifest,
    name: skill.name,
  });

  const resourceFiles = await readSkillResourceFiles(resourceService, skill.identifier, resources);
  const files: DeviceSkillFile[] = [
    { content: skillMarkdown, encoding: 'utf8' as const, path: 'SKILL.md' },
    ...resourceFiles,
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    digest: digestSkillFiles(files),
    files,
    name: dirName,
  };
};

/**
 * Resolve all enabled skills for an already-fetched agent policy row.
 * Shared by {@link agentDeviceSkillSet} and {@link syncAgentSkillsToDevice} so
 * the agent row is read only once.
 */
export const buildAgentDeviceSkillSet = async (
  db: LobeChatDatabase,
  userId: string,
  agentId: string,
  policy: AgentSyncEligibility,
  workspaceId?: string,
): Promise<DeviceSkillSet> => {
  const plugins = (policy.plugins ?? undefined) as AgentPluginEntry[] | undefined;
  const skillModel = new AgentSkillModel(db, userId, workspaceId, agentId);
  const registryModel = new AgentSkillRegistryModel(db, userId, workspaceId);
  const resourceService = new SkillResourceService(db, userId, workspaceId);

  const [{ data: listedSkills }, bindings] = await Promise.all([
    skillModel.findAll(),
    registryModel.listBindings(agentId),
  ]);

  const bindingsBySkillId = new Map(bindings.map((binding) => [binding.skillId, binding]));

  // Match builtin runtime precedence (`operationSkillSet.ts`): agent-owned skills
  // are active unless explicitly disabled, and override same-named library skills.
  // Library skills are opt-in via `getLibrarySkillMode !== 'disabled'` or an
  // active `agentSkillBindings` row (unless explicitly disabled).
  const ownedSkills = listedSkills.filter(
    (skill) =>
      skill.ownerAgentId === agentId && getPluginMode(plugins, skill.identifier) !== 'disabled',
  );
  const ownedNames = new Set(ownedSkills.map((skill) => skill.name.toLowerCase()));

  const enabledLibrarySkills = listedSkills.filter((skill) => {
    if (skill.ownerAgentId) return false;
    if (ownedNames.has(skill.name.toLowerCase())) return false;
    if (getLibrarySkillMode(plugins, skill.identifier) !== 'disabled') return true;
    return (
      bindingsBySkillId.has(skill.id) && getPluginMode(plugins, skill.identifier) !== 'disabled'
    );
  });

  const selectedIds = [...ownedSkills, ...enabledLibrarySkills].map((skill) => skill.id);
  const fullSkills = selectedIds.length > 0 ? await skillModel.findByIds(selectedIds) : [];
  const fullById = new Map(fullSkills.map((skill) => [skill.id, skill]));

  const orderedDbSkills = selectedIds
    .map((id) => fullById.get(id))
    .filter((skill): skill is SkillItem => !!skill);

  const skillsByName = new Map<string, DeviceSkill>();

  for (const skill of orderedDbSkills) {
    const built = await buildDbDeviceSkill({
      binding: bindingsBySkillId.get(skill.id),
      registryModel,
      resourceService,
      skill,
    });
    if (!built) continue;
    if (skillsByName.has(built.name)) {
      log(
        'Duplicate skill directory name %s for agent %s; keeping earlier entry',
        built.name,
        agentId,
      );
      continue;
    }
    skillsByName.set(built.name, built);
  }

  // Opted-in user skills (`user-skills:<name>`) follow the same `getLibrarySkillMode` rule.
  const optedInUserSkillIds = getOptedInPluginIds(plugins).filter(isUserSkillIdentifier);
  if (optedInUserSkillIds.length > 0) {
    const userSkills = new UserSkillService(
      db,
      userId,
      workspaceId,
      workspaceId ? (policy.visibility ?? undefined) : undefined,
    );
    const loadedUserSkills = await userSkills.loadRuntimeSkills(optedInUserSkillIds);
    for (const userSkill of loadedUserSkills) {
      const dirName = skillDirectoryName(userSkill.identifier);
      if (!dirName) {
        console.warn('[HeteroSkillSync] Rejected unsafe user skill identifier', {
          identifier: userSkill.identifier,
        });
        continue;
      }
      if (skillsByName.has(dirName)) {
        log(
          'Duplicate skill directory name %s for agent %s; keeping earlier entry',
          dirName,
          agentId,
        );
        continue;
      }

      const resourceFiles = await readSkillResourceFiles(
        resourceService,
        userSkill.identifier,
        userSkill.resources,
      );
      const files: DeviceSkillFile[] = [
        { content: userSkill.body, encoding: 'utf8' as const, path: 'SKILL.md' },
        ...resourceFiles,
      ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      skillsByName.set(dirName, {
        digest: digestSkillFiles(files),
        files,
        name: dirName,
      });
    }
  }

  const skills = [...skillsByName.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  return {
    agentId,
    digest: digestSkillSet(skills),
    skills,
  };
};

/**
 * Compute the deterministic skill set enabled for an agent.
 */
export const agentDeviceSkillSet = async (
  db: LobeChatDatabase,
  userId: string,
  agentId: string,
  workspaceId?: string,
): Promise<DeviceSkillSet> => {
  const agentModel = new AgentModel(db, userId, workspaceId);
  const policy = await agentModel.getAgentToolPolicy(agentId);
  if (!policy) {
    return { agentId, digest: digestSkillSet([]), skills: [] };
  }

  return buildAgentDeviceSkillSet(db, userId, agentId, policy, workspaceId);
};

/**
 * Find Claude Code agents bound to a device (with a working dir) that carry
 * `skillIdentifier` in `plugins`, have an `agentSkillBindings` row for it, or
 * appear in `extraAgentIds` (for skills deleted before sync runs).
 */
export const findSyncRoutesUsingSkill = async (
  db: LobeChatDatabase,
  userId: string,
  skillIdentifier: string,
  workspaceId?: string,
  extraAgentIds: string[] = [],
): Promise<AgentSyncRoute[]> => {
  const scope = { userId, workspaceId };

  const [boundRows, claudeCodeAgents] = await Promise.all([
    db
      .select({ agentId: agentSkillBindings.agentId })
      .from(agentSkillBindings)
      .innerJoin(agentSkills, eq(agentSkills.id, agentSkillBindings.skillId))
      .where(
        and(
          eq(agentSkills.identifier, skillIdentifier),
          buildWorkspaceWhere(scope, agentSkillBindings),
        ),
      ),
    db
      .select({
        agencyConfig: agents.agencyConfig,
        id: agents.id,
        plugins: agents.plugins,
      })
      .from(agents)
      .where(
        and(
          buildWorkspaceWhere(scope, agents),
          sql`${agents.agencyConfig}->'heterogeneousProvider'->>'type' = 'claude-code'`,
          sql`COALESCE(${agents.agencyConfig}->>'boundDeviceId', '') <> ''`,
        ),
      ),
  ]);

  const boundAgentIds = new Set([...boundRows.map((row) => row.agentId), ...extraAgentIds]);
  const routes: AgentSyncRoute[] = [];

  for (const row of claudeCodeAgents) {
    const plugins = (row.plugins ?? undefined) as AgentPluginEntry[] | undefined;
    const enabledByPlugin = getLibrarySkillMode(plugins, skillIdentifier) !== 'disabled';
    const enabledByBinding =
      boundAgentIds.has(row.id) && getPluginMode(plugins, skillIdentifier) !== 'disabled';

    if (!enabledByPlugin && !enabledByBinding) continue;

    const route = resolveAgentSyncRoute(row.id, row.agencyConfig);
    if (route) routes.push(route);
  }

  return routes;
};

/**
 * Find sync routes for a specific list of agent IDs (e.g. after `setPluginMode`).
 */
export const findSyncRoutesByAgentIds = async (
  db: LobeChatDatabase,
  userId: string,
  agentIds: string[],
  workspaceId?: string,
): Promise<AgentSyncRoute[]> => {
  if (agentIds.length === 0) return [];

  const rows = await db
    .select({
      agencyConfig: agents.agencyConfig,
      id: agents.id,
    })
    .from(agents)
    .where(
      and(
        buildWorkspaceWhere({ userId, workspaceId }, agents),
        inArray(agents.id, agentIds),
        sql`${agents.agencyConfig}->'heterogeneousProvider'->>'type' = 'claude-code'`,
        sql`COALESCE(${agents.agencyConfig}->>'boundDeviceId', '') <> ''`,
      ),
    );

  return rows
    .map((row) => resolveAgentSyncRoute(row.id, row.agencyConfig))
    .filter((route): route is AgentSyncRoute => !!route);
};
