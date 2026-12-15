import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExecRunContext } from '../../types';
import { dispatchToCliDevice } from './device';
import type { PreparedHeteroRun } from './prepare';
import type { HeteroDispatchDeps, HeteroRun } from './types';

const mocks = vi.hoisted(() => ({
  dispatchAgentRun: vi.fn(),
  finalizeHeteroDispatchError: vi.fn(),
  findByDeviceId: vi.fn(),
  mutateWorkspaceDeviceWorkingDirs: vi.fn(),
  readDeviceSystemInfo: vi.fn(),
  resolveDeviceAgentRunCredential: vi.fn(),
  resolveDeviceDispatchAuthorizationFailure: vi.fn(),
  selectCodexDeviceDispatch: vi.fn(),
  syncAgentSkillsToDevice: vi.fn(),
}));

vi.mock('@/business/server/deviceAgentRunCredential', () => ({
  resolveDeviceAgentRunCredential: mocks.resolveDeviceAgentRunCredential,
}));

vi.mock('@/server/services/managedDeviceCredential/run', () => ({
  issueRunCredentialTicket: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/database/models/device', () => ({
  DeviceModel: vi.fn().mockImplementation(function () {
    return {
      findByDeviceId: mocks.findByDeviceId,
      findWorkspaceDeviceById: vi.fn().mockResolvedValue(undefined),
      mutateWorkspaceDeviceWorkingDirs: mocks.mutateWorkspaceDeviceWorkingDirs,
    };
  }),
}));

vi.mock('@/server/services/deviceGateway', () => ({
  deviceGateway: {
    dispatchAgentRun: mocks.dispatchAgentRun,
    executeToolCall: vi.fn(),
    readDeviceSystemInfo: mocks.readDeviceSystemInfo,
  },
}));

vi.mock('@/server/services/deviceGateway/dispatchAuthorization', () => ({
  resolveDeviceDispatchAuthorizationFailure: mocks.resolveDeviceDispatchAuthorizationFailure,
}));

vi.mock('@/server/services/agentQuota', () => ({
  AgentQuotaService: vi.fn(function () {
    return {
      planDeviceRouting: vi.fn().mockResolvedValue(null),
      resolveDeviceRowId: async (id?: string) => id,
    };
  }),
}));

vi.mock('@/server/services/heteroSkillSync', () => ({
  syncAgentSkillsToDevice: mocks.syncAgentSkillsToDevice,
}));

vi.mock('../codexDeviceRuntime', () => ({
  selectCodexDeviceDispatch: mocks.selectCodexDeviceDispatch,
}));

vi.mock('../finalizeHeteroDispatchError', () => ({
  finalizeHeteroDispatchError: mocks.finalizeHeteroDispatchError,
}));

const run: HeteroRun = {
  agentId: 'agent-cc',
  assistantMessageId: 'asst-1',
  operationId: 'op-1',
  topicId: 'topic-1',
  userMessageId: 'user-msg-1',
};

const createDeps = (): HeteroDispatchDeps => ({
  bindTopicWorkingDirectory: vi.fn().mockResolvedValue(undefined),
  db: {} as any,
  getMarketService: vi.fn(),
  messageModel: {} as any,
  resolveDeviceWorkspaceId: vi.fn().mockResolvedValue(undefined),
  topicModel: { patchRunningOperation: vi.fn().mockResolvedValue(true) } as any,
  userId: 'user-1',
  withholdGatewayToken: false,
});

const dispatch = (
  deps: HeteroDispatchDeps,
  heteroType: 'claude-code' | 'codex' = 'claude-code',
  workingDir = '/home/user/agents/bot-a',
) =>
  dispatchToCliDevice(deps, run, {
    agentConfig: {
      agencyConfig: {
        boundDeviceId: 'dev-1',
        heterogeneousProvider: { type: heteroType },
        workingDirByDevice: { 'dev-1': workingDir },
      },
      id: 'agent-cc',
    } as unknown as ExecRunContext['agentConfig'],
    appContext: undefined,
    heteroPlan: { deviceId: 'dev-1', kind: 'device', target: 'device' },
    heteroType,
    heterogeneousProvider: { type: heteroType },
    prepared: {
      heteroParams: {
        agentType: heteroType,
        assistantMessageId: 'asst-1',
        jwt: 'jwt-1',
        operationId: 'op-1',
        prompt: 'hello',
        topicId: 'topic-1',
        userId: 'user-1',
      },
    } as unknown as PreparedHeteroRun,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectCodexDeviceDispatch.mockResolvedValue({ kind: 'legacy' });
  mocks.findByDeviceId.mockResolvedValue({
    defaultCwd: '/home/lobehub/default',
    deviceId: 'dev-1',
    platform: 'linux',
  });
  mocks.resolveDeviceDispatchAuthorizationFailure.mockResolvedValue(undefined);
  mocks.resolveDeviceAgentRunCredential.mockResolvedValue(undefined);
  mocks.dispatchAgentRun.mockResolvedValue({ success: true });
  mocks.syncAgentSkillsToDevice.mockResolvedValue('unchanged');
});

describe('dispatchToCliDevice skill sync hook', () => {
  it('awaits syncAgentSkillsToDevice strictly before dispatchAgentRun for claude-code', async () => {
    const order: string[] = [];
    mocks.syncAgentSkillsToDevice.mockImplementation(async () => {
      order.push('sync');
      return 'synced';
    });
    mocks.dispatchAgentRun.mockImplementation(async () => {
      order.push('dispatch');
      return { success: true };
    });

    const result = await dispatch(createDeps(), 'claude-code');

    expect(result).toBeUndefined();
    expect(order).toEqual(['sync', 'dispatch']);
    expect(mocks.syncAgentSkillsToDevice).toHaveBeenCalledWith(
      expect.objectContaining({ db: expect.anything(), deviceGateway: expect.anything() }),
      expect.objectContaining({
        agentId: 'agent-cc',
        deviceId: 'dev-1',
        userId: 'user-1',
        workingDirectory: '/home/user/agents/bot-a',
      }),
    );
  });

  it('proceeds with dispatchAgentRun when skill sync returns device-offline or throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    mocks.syncAgentSkillsToDevice.mockResolvedValueOnce('device-offline');
    await dispatch(createDeps(), 'claude-code');
    expect(mocks.dispatchAgentRun).toHaveBeenCalledTimes(1);

    mocks.syncAgentSkillsToDevice.mockRejectedValueOnce(new Error('unexpected sync failure'));
    await dispatch(createDeps(), 'claude-code');
    expect(mocks.dispatchAgentRun).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Pre-dispatch skill sync failed'),
      expect.objectContaining({ agentId: 'agent-cc', error: 'unexpected sync failure' }),
    );
    errorSpy.mockRestore();
  });

  it('does not run skill sync for non-claude-code agents (e.g. codex)', async () => {
    await dispatch(createDeps(), 'codex');

    expect(mocks.syncAgentSkillsToDevice).not.toHaveBeenCalled();
    expect(mocks.dispatchAgentRun).toHaveBeenCalledTimes(1);
  });
});
