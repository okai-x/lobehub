import type { LobeChatDatabase } from '@lobechat/database';

import { DeviceModel } from '@/database/models/device';

/**
 * If `deviceId` is a device enrolled into the caller's current workspace,
 * return that workspaceId so device-gateway calls route to the
 * `workspace:<id>` principal. Returns undefined for a personal device (or no
 * workspace context), keeping the personal path byte-identical.
 */
export const resolveDeviceWorkspaceId = async (
  db: LobeChatDatabase,
  userId: string,
  workspaceId: string | undefined,
  deviceId: string | undefined,
): Promise<string | undefined> => {
  if (!deviceId || !workspaceId) return undefined;
  const row = await new DeviceModel(db, userId, workspaceId).findWorkspaceDeviceById(deviceId);
  return row ? workspaceId : undefined;
};
