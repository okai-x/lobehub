import path from 'node:path';

import { LocalSystemApiName, LocalSystemIdentifier } from '@lobechat/builtin-tool-local-system';
import type { DeviceToolCallResult } from '@lobechat/device-gateway-client';
import { isRecord } from '@lobechat/utils/object';

import { isDeviceUnreachableResult } from '@/server/services/deviceGateway/managedDeviceWake';

import {
  isPathStrictlyInside,
  MANIFEST_FILE_NAME,
  parseDeviceSkillManifest,
  relativeSkillFilePath,
  shellQuote,
  skillDirectoryName,
  SKILLS_RELATIVE_DIR,
  STAGING_DIR_NAME,
} from './paths';
import type {
  DeviceGatewayService,
  DeviceSkill,
  DeviceSkillManifest,
  DeviceSkillSet,
} from './types';

const RPC_TIMEOUT_MS = 30_000;
const MAX_COMMAND_CHARS = 32_768;

const OFFLINE_ERROR_MARKERS = [
  'GATEWAY_NOT_CONFIGURED',
  'DEVICE_OFFLINE',
  'DEVICE_NOT_FOUND',
  'DEVICE_CHANNEL_UNAVAILABLE',
  'NO_CAPABLE_CONNECTION',
  'TIMEOUT',
  'GATEWAY_ERROR',
  'NETWORK_ERROR',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'HTTP 502',
  'HTTP 503',
  'HTTP 504',
  'fetch failed',
];

export interface DeviceRpcAddress {
  deviceId: string;
  userId: string;
  workspaceId?: string;
}

export const isOfflineToolResult = (result: DeviceToolCallResult): boolean => {
  if (result.success) return false;
  if (isDeviceUnreachableResult(result)) return true;
  if (typeof result.error === 'string') {
    return OFFLINE_ERROR_MARKERS.some((marker) => result.error!.includes(marker));
  }
  return false;
};

type DeviceRpcCallResult = { offline: true } | { offline: false; result: DeviceToolCallResult };

const callDeviceTool = async (
  deviceGateway: DeviceGatewayService,
  address: DeviceRpcAddress,
  apiName: string,
  args: Record<string, unknown>,
): Promise<DeviceRpcCallResult> => {
  if (typeof deviceGateway?.executeToolCall !== 'function') {
    return { offline: true };
  }

  try {
    const result = await deviceGateway.executeToolCall(
      address,
      {
        apiName,
        arguments: JSON.stringify(args),
        identifier: LocalSystemIdentifier,
      },
      RPC_TIMEOUT_MS,
    );
    if (isOfflineToolResult(result)) return { offline: true };
    return { offline: false, result };
  } catch {
    return { offline: true };
  }
};

const readTextFromToolResult = (result: DeviceToolCallResult): string | undefined => {
  if (isRecord(result.state) && typeof result.state.content === 'string') {
    return result.state.content;
  }
  return typeof result.content === 'string' ? result.content : undefined;
};

const readDirectoryEntriesFromToolResult = (result: DeviceToolCallResult): Set<string> => {
  const names = new Set<string>();
  if (isRecord(result.state) && Array.isArray(result.state.files)) {
    for (const item of result.state.files) {
      if (isRecord(item) && typeof item.name === 'string' && item.name) {
        names.add(item.name);
      }
    }
    return names;
  }
  return names;
};

const isCommandSucceeded = (result: DeviceToolCallResult): boolean => {
  if (!result.success) return false;
  if (isRecord(result.state) && result.state.success === false) return false;
  return true;
};

const runChunkedCommands = async (
  deviceGateway: DeviceGatewayService,
  address: DeviceRpcAddress,
  statements: string[],
  cwd: string,
): Promise<'ok' | 'offline'> => {
  if (statements.length === 0) return 'ok';

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLength = 0;

  for (const stmt of statements) {
    const projected = currentLength + stmt.length + 1;
    if (current.length > 0 && projected > MAX_COMMAND_CHARS) {
      chunks.push(current);
      current = [stmt];
      currentLength = stmt.length;
    } else {
      current.push(stmt);
      currentLength = projected;
    }
  }
  if (current.length > 0) chunks.push(current);

  for (const chunk of chunks) {
    const command = ['set -e', ...chunk].join('\n');
    const call = await callDeviceTool(deviceGateway, address, LocalSystemApiName.runCommand, {
      command,
      cwd,
    });
    if (call.offline) return 'offline';
    if (!isCommandSucceeded(call.result)) {
      throw new Error(
        `Device skill sync command failed: ${call.result.error || call.result.content || 'unknown error'}`,
      );
    }
  }

  return 'ok';
};

export const syncSkillSetOverDeviceGateway = async (params: {
  address: DeviceRpcAddress;
  deviceGateway: DeviceGatewayService;
  skillSet: DeviceSkillSet;
  workingDirectory: string;
}): Promise<'unchanged' | 'synced' | 'device-offline'> => {
  const { address, deviceGateway, skillSet, workingDirectory } = params;

  if (!workingDirectory || workingDirectory.includes('\0')) {
    console.warn('[HeteroSkillSync] Invalid workingDirectory; skipping sync', {
      agentId: skillSet.agentId,
    });
    return 'unchanged';
  }

  const skillsDir = path.posix.join(workingDirectory, SKILLS_RELATIVE_DIR);
  const stagingRoot = path.posix.join(skillsDir, STAGING_DIR_NAME);
  const manifestPath = path.posix.join(skillsDir, MANIFEST_FILE_NAME);
  const stagingManifestPath = path.posix.join(stagingRoot, MANIFEST_FILE_NAME);

  // 1. Fast-path digest check against device manifest.
  const manifestCall = await callDeviceTool(deviceGateway, address, LocalSystemApiName.readFile, {
    loc: [0, 5000],
    path: manifestPath,
  });
  if (manifestCall.offline) return 'device-offline';

  const existingManifest = manifestCall.result.success
    ? parseDeviceSkillManifest(readTextFromToolResult(manifestCall.result) ?? '')
    : null;

  if (
    existingManifest &&
    existingManifest.agentId === skillSet.agentId &&
    existingManifest.digest === skillSet.digest
  ) {
    return 'unchanged';
  }

  // Never create `.claude/skills/` when an agent has zero enabled skills and no prior manifest.
  if (!existingManifest && skillSet.skills.length === 0) {
    return 'unchanged';
  }

  // 2. Inspect existing entries in `<workingDir>/.claude/skills/` so hand-placed dirs stay untouched.
  const listCall = await callDeviceTool(deviceGateway, address, LocalSystemApiName.listFiles, {
    limit: 500,
    path: skillsDir,
  });
  if (listCall.offline) return 'device-offline';

  const existingEntries = listCall.result.success
    ? readDirectoryEntriesFromToolResult(listCall.result)
    : new Set<string>();

  const previousManaged: Record<string, string> =
    existingManifest && existingManifest.agentId === skillSet.agentId
      ? existingManifest.skills
      : {};

  const toStage: Array<{ isManagedUpdate: boolean; skill: DeviceSkill }> = [];
  const nextManaged: Record<string, string> = {};
  const desiredNames = new Set<string>();

  for (const skill of skillSet.skills) {
    if (skillDirectoryName(skill.name) !== skill.name) {
      console.warn('[HeteroSkillSync] Skipping skill with unsafe directory name', {
        agentId: skillSet.agentId,
        name: skill.name,
      });
      continue;
    }

    desiredNames.add(skill.name);
    const wasManaged = Object.hasOwn(previousManaged, skill.name);
    const existsOnDisk = existingEntries.has(skill.name);

    if (!wasManaged && existsOnDisk) {
      console.warn('[HeteroSkillSync] Skipping hand-placed skill directory not in manifest', {
        agentId: skillSet.agentId,
        name: skill.name,
        skillsDir,
      });
      continue;
    }

    if (wasManaged && previousManaged[skill.name] === skill.digest && existsOnDisk) {
      nextManaged[skill.name] = skill.digest;
      continue;
    }

    toStage.push({ isManagedUpdate: wasManaged, skill });
    nextManaged[skill.name] = skill.digest;
  }

  const toRemove: string[] = [];
  for (const oldName of Object.keys(previousManaged)) {
    if (desiredNames.has(oldName)) continue;
    if (skillDirectoryName(oldName) !== oldName) continue;
    toRemove.push(oldName);
  }

  // 3. Clean any stale staging directory left by a previously interrupted sync.
  if (existingEntries.has(STAGING_DIR_NAME)) {
    const cleanup = await runChunkedCommands(
      deviceGateway,
      address,
      [`rm -rf ${shellQuote(stagingRoot)}`],
      workingDirectory,
    );
    if (cleanup === 'offline') return 'device-offline';
  }

  // 4. Write staged files using `writeFile` (binary files as base64 text, decoded below).
  const binaryDecodes: Array<{ b64Path: string; targetPath: string }> = [];

  for (const { skill } of toStage) {
    const skillStagingDir = path.posix.join(stagingRoot, skill.name);
    if (!isPathStrictlyInside(stagingRoot, skillStagingDir)) {
      throw new Error(`Unsafe staging directory for skill: ${skill.name}`);
    }

    for (const file of skill.files) {
      const safeRelPath = relativeSkillFilePath(file.path);
      if (!safeRelPath) {
        console.warn('[HeteroSkillSync] Rejected unsafe file path during staging', {
          agentId: skillSet.agentId,
          path: file.path,
          skill: skill.name,
        });
        continue;
      }

      const targetPath = path.posix.join(skillStagingDir, safeRelPath);
      if (!isPathStrictlyInside(skillStagingDir, targetPath)) {
        throw new Error(`Unsafe staged file path for skill ${skill.name}: ${file.path}`);
      }

      const writePath = file.encoding === 'base64' ? `${targetPath}.lobehub-b64` : targetPath;
      const writeCall = await callDeviceTool(deviceGateway, address, LocalSystemApiName.writeFile, {
        content: file.content,
        path: writePath,
      });
      if (writeCall.offline) return 'device-offline';
      if (!writeCall.result.success) {
        throw new Error(
          `Failed to stage skill file ${writePath}: ${writeCall.result.error || writeCall.result.content || 'unknown error'}`,
        );
      }

      if (file.encoding === 'base64') {
        binaryDecodes.push({ b64Path: writePath, targetPath });
      }
    }
  }

  // 5. Decode any base64-staged binary resources via short runCommand(s).
  if (binaryDecodes.length > 0) {
    const decodeStatements = binaryDecodes.map(
      ({ b64Path, targetPath }) =>
        `(base64 -d ${shellQuote(b64Path)} > ${shellQuote(targetPath)} 2>/dev/null || base64 -D ${shellQuote(b64Path)} > ${shellQuote(targetPath)}) && rm -f ${shellQuote(b64Path)}`,
    );
    const decoded = await runChunkedCommands(
      deviceGateway,
      address,
      decodeStatements,
      workingDirectory,
    );
    if (decoded === 'offline') return 'device-offline';
  }

  // 6. Write the manifest into staging so zero JSON content is inlined into `runCommand`.
  const nextManifest: DeviceSkillManifest = {
    agentId: skillSet.agentId,
    digest: skillSet.digest,
    skills: nextManaged,
  };
  const manifestWrite = await callDeviceTool(deviceGateway, address, LocalSystemApiName.writeFile, {
    content: `${JSON.stringify(nextManifest, null, 2)}\n`,
    path: stagingManifestPath,
  });
  if (manifestWrite.offline) return 'device-offline';
  if (!manifestWrite.result.success) {
    throw new Error(
      `Failed to write staged skill manifest: ${manifestWrite.result.error || manifestWrite.result.content || 'unknown error'}`,
    );
  }

  // 7. Atomically swap staged dirs into place, remove de-listed managed dirs, and move manifest last.
  const commitStatements: string[] = [`mkdir -p ${shellQuote(skillsDir)}`];

  for (const { isManagedUpdate, skill } of toStage) {
    const stagedDir = path.posix.join(stagingRoot, skill.name);
    const destDir = path.posix.join(skillsDir, skill.name);
    if (
      !isPathStrictlyInside(skillsDir, destDir) ||
      !isPathStrictlyInside(stagingRoot, stagedDir)
    ) {
      throw new Error(`Unsafe skill swap path: ${skill.name}`);
    }

    if (isManagedUpdate) {
      const backupDir = path.posix.join(stagingRoot, `.bak-${skill.name}`);
      commitStatements.push(
        `rm -rf ${shellQuote(backupDir)} && ( [ ! -e ${shellQuote(destDir)} ] || mv ${shellQuote(destDir)} ${shellQuote(backupDir)} ) && mv ${shellQuote(stagedDir)} ${shellQuote(destDir)} && rm -rf ${shellQuote(backupDir)}`,
      );
    } else {
      // Guard against a hand-placed directory appearing between listFiles and swap.
      commitStatements.push(
        `if [ ! -e ${shellQuote(destDir)} ]; then mv ${shellQuote(stagedDir)} ${shellQuote(destDir)}; fi`,
      );
    }
  }

  for (const oldName of toRemove) {
    const oldDir = path.posix.join(skillsDir, oldName);
    if (!isPathStrictlyInside(skillsDir, oldDir)) {
      throw new Error(`Unsafe skill removal path: ${oldName}`);
    }
    commitStatements.push(`rm -rf ${shellQuote(oldDir)}`);
  }

  commitStatements.push(`mv -f ${shellQuote(stagingManifestPath)} ${shellQuote(manifestPath)}`);
  commitStatements.push(`rm -rf ${shellQuote(stagingRoot)}`);

  const committed = await runChunkedCommands(
    deviceGateway,
    address,
    commitStatements,
    workingDirectory,
  );
  if (committed === 'offline') return 'device-offline';

  return 'synced';
};
