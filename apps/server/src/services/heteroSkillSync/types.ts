import type { LobeChatDatabase } from '@lobechat/database';

import type { DeviceGateway } from '@/server/services/deviceGateway';

export type DeviceGatewayService = Pick<DeviceGateway, 'executeToolCall'>;

export interface DeviceSkillFile {
  content: string;
  encoding: 'utf8' | 'base64';
  path: string;
}

export interface DeviceSkill {
  digest: string;
  files: DeviceSkillFile[];
  name: string;
}

export interface DeviceSkillSet {
  agentId: string;
  digest: string;
  skills: DeviceSkill[];
}

export interface DeviceSkillManifest {
  agentId: string;
  digest: string;
  skills: Record<string, string>;
}

export interface HeteroSkillSyncDeps {
  db: LobeChatDatabase;
  deviceGateway: DeviceGatewayService;
}

export interface DeviceSkillSyncTarget {
  agentId: string;
  deviceId: string;
  deviceWorkspaceId?: string;
  userId: string;
  workingDirectory: string;
  workspaceId?: string;
}

export type DeviceSkillSyncOutcome = 'unchanged' | 'synced' | 'device-offline';
