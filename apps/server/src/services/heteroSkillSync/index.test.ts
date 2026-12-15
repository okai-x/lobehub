// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  agentDeviceSkillSet,
  type DeviceGatewayService,
  type DeviceSkillManifest,
  digestSkillSet,
  MANIFEST_FILE_NAME,
  parseDeviceSkillManifest,
  relativeSkillFilePath,
  skillDirectoryName,
  STAGING_DIR_PREFIX,
  syncAgentSkillsToDevice,
  syncAgentsUsingSkill,
} from './index';

const mocks = vi.hoisted(() => ({
  findAllSkills: vi.fn(),
  findSkillsByIds: vi.fn(),
  findVersion: vi.fn(),
  findWorkspaceDeviceById: vi.fn(),
  getAgentToolPolicy: vi.fn(),
  listBindings: vi.fn(),
  loadUserRuntimeSkills: vi.fn(),
  readResource: vi.fn(),
}));

vi.mock('@/database/models/agent', () => ({
  AgentModel: vi.fn().mockImplementation(function () {
    return {
      getAgentToolPolicy: mocks.getAgentToolPolicy,
    };
  }),
}));

vi.mock('@/database/models/device', () => ({
  DeviceModel: vi.fn().mockImplementation(function () {
    return {
      findWorkspaceDeviceById: mocks.findWorkspaceDeviceById,
    };
  }),
}));

vi.mock('@/database/models/agentSkill', () => ({
  AgentSkillModel: vi.fn().mockImplementation(function () {
    return {
      findAll: mocks.findAllSkills,
      findByIds: mocks.findSkillsByIds,
    };
  }),
}));

vi.mock('@/database/models/agentSkillRegistry', () => ({
  AgentSkillRegistryModel: vi.fn().mockImplementation(function () {
    return {
      findVersion: mocks.findVersion,
      listBindings: mocks.listBindings,
    };
  }),
}));

vi.mock('@/server/services/skill/resource', () => ({
  SkillResourceService: vi.fn().mockImplementation(function () {
    return {
      readResource: mocks.readResource,
    };
  }),
}));

vi.mock('@/server/services/userSkill', () => ({
  isUserSkillIdentifier: (id: string) => id.startsWith('user-skills:'),
  UserSkillService: vi.fn().mockImplementation(function () {
    return {
      loadRuntimeSkills: mocks.loadUserRuntimeSkills,
    };
  }),
}));

const WORKING_DIR = '/home/user/agents/bot-a';
const SKILLS_DIR = `${WORKING_DIR}/.claude/skills`;
const MANIFEST_PATH = `${SKILLS_DIR}/${MANIFEST_FILE_NAME}`;

const claudeCodePolicy = (plugins: unknown[] = []) => ({
  agencyConfig: {
    boundDeviceId: 'dev-1',
    executionTarget: 'device',
    heterogeneousProvider: { type: 'claude-code' },
    workingDirByDevice: { 'dev-1': WORKING_DIR },
  },
  chatConfig: null,
  createdAt: new Date(),
  plugins,
  slug: 'bot-a',
  userId: 'user-1',
  visibility: 'private',
  workspaceId: null,
});

const makeSkillRow = (overrides: Record<string, unknown> = {}) => ({
  content: '# PPTX Guide\nUse slides carefully.',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  description: 'Create presentations',
  id: 'skl-1',
  identifier: 'pptx',
  latestVersion: 1,
  manifest: { description: 'Create presentations', name: 'pptx' },
  name: 'pptx',
  ownerAgentId: null,
  resources: {},
  source: 'market',
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  userId: 'user-1',
  visibility: 'public',
  zipFileHash: null,
  ...overrides,
});

interface RecordedCall {
  address: Record<string, unknown>;
  apiName: string;
  args: Record<string, unknown>;
}

const createGatewayRecorder = (options?: {
  existingEntries?: string[];
  manifest?: DeviceSkillManifest | null;
  midSyncAppearedSkills?: string[];
  offlineError?: string;
}) => {
  const calls: RecordedCall[] = [];
  const writtenFiles = new Map<string, string>();
  const commands: string[] = [];

  const executeToolCall = vi.fn(
    async (params: Record<string, unknown>, toolCall: { apiName: string; arguments: string }) => {
      const args = JSON.parse(toolCall.arguments) as Record<string, unknown>;
      calls.push({ address: params, apiName: toolCall.apiName, args });

      if (options?.offlineError) {
        return { content: 'Device offline', error: options.offlineError, success: false };
      }

      if (toolCall.apiName === 'readFile') {
        if (options?.manifest && args.path === MANIFEST_PATH) {
          const json = JSON.stringify(options.manifest);
          return { content: `1| ${json}`, state: { content: json }, success: true };
        }
        return {
          content: 'Error accessing or processing file: ENOENT',
          state: { content: '', path: args.path },
          success: false,
        };
      }

      if (toolCall.apiName === 'listFiles') {
        const files = (options?.existingEntries ?? []).map((name) => ({
          isDirectory: true,
          name,
        }));
        return { content: '', state: { files, totalCount: files.length }, success: true };
      }

      if (toolCall.apiName === 'writeFile') {
        writtenFiles.set(String(args.path), String(args.content));
        return { content: 'ok', state: { path: args.path, success: true }, success: true };
      }

      if (toolCall.apiName === 'runCommand') {
        const command = String(args.command);
        commands.push(command);
        const stdoutLines: string[] = [];
        for (const name of options?.midSyncAppearedSkills ?? []) {
          if (command.includes(`LOBEHUB_SKIPPED:%s\\n' '${name}'`)) {
            stdoutLines.push(`LOBEHUB_SKIPPED:${name}`);
          }
        }
        const stdout = stdoutLines.join('\n');
        return { content: stdout, state: { exitCode: 0, stdout, success: true }, success: true };
      }

      return { content: '', error: `Unexpected tool ${toolCall.apiName}`, success: false };
    },
  );

  const deviceGateway: DeviceGatewayService = {
    executeToolCall: executeToolCall as unknown as DeviceGatewayService['executeToolCall'],
  };

  return { calls, commands, deviceGateway, executeToolCall, writtenFiles };
};

const findStagedPath = (writtenFiles: Map<string, string>, suffix: string): string | undefined =>
  [...writtenFiles.keys()].find(
    (p) => p.startsWith(`${SKILLS_DIR}/${STAGING_DIR_PREFIX}`) && p.endsWith(suffix),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findAllSkills.mockResolvedValue({ data: [], total: 0 });
  mocks.findSkillsByIds.mockResolvedValue([]);
  mocks.listBindings.mockResolvedValue([]);
  mocks.findVersion.mockResolvedValue(undefined);
  mocks.findWorkspaceDeviceById.mockResolvedValue(undefined);
  mocks.loadUserRuntimeSkills.mockResolvedValue([]);
  mocks.readResource.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('heteroSkillSync path & directory validation', () => {
  it('derives valid skill directory names and rejects traversal or invalid characters', () => {
    expect(skillDirectoryName('pptx')).toBe('pptx');
    expect(skillDirectoryName('User.My_Skill-1')).toBe('user.my_skill-1');
    expect(skillDirectoryName('user-skills:daily-plan')).toBe('user-skills-daily-plan');

    for (const bad of [
      '',
      '.',
      '..',
      '../escape',
      'foo/bar',
      'foo\\bar',
      'foo\0bar',
      'skill;rm -rf /',
      '.lobehub-staging',
      '.lobehub-staging-abc123',
      '.lobehub-skills.json',
    ]) {
      expect(skillDirectoryName(bad)).toBeNull();
    }
  });

  it('validates relative resource paths and rejects traversal, absolute, and NUL paths', () => {
    expect(relativeSkillFilePath('scripts/run.py')).toBe('scripts/run.py');
    expect(relativeSkillFilePath('./docs/guide.md')).toBe('docs/guide.md');

    for (const bad of [
      '',
      '.',
      '..',
      '../secret.txt',
      'scripts/../../etc/passwd',
      'scripts/../other.py',
      '/etc/passwd',
      'C:/windows/win.ini',
      'scripts\\run.py',
      'scripts/run.py\0.txt',
    ]) {
      expect(relativeSkillFilePath(bad)).toBeNull();
    }
  });

  it('drops tampered traversal keys when parsing a device manifest', () => {
    const parsed = parseDeviceSkillManifest(
      JSON.stringify({
        agentId: 'agt-1',
        digest: 'abc',
        skills: {
          '../escape': 'deadbeef',
          'valid-skill': '1234',
        },
      }),
    );

    expect(parsed).toEqual({
      agentId: 'agt-1',
      digest: 'abc',
      skills: { 'valid-skill': '1234' },
    });
  });
});

describe('syncAgentSkillsToDevice', () => {
  it('first sync stages into a unique staging dir, decodes binaries, swaps, cleans staging, and writes manifest last', async () => {
    const skill = makeSkillRow({
      resources: {
        'assets/logo.png': { fileHash: 'hash-bin', size: 4 },
        'scripts/build.sh': { fileHash: 'hash-txt', size: 12 },
      },
    });
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);
    mocks.readResource.mockImplementation(async (_res, virtualPath: string) => {
      if (virtualPath === 'scripts/build.sh') {
        return {
          content: '#!/bin/sh\necho hi\n',
          encoding: 'utf8',
          fileHash: 'hash-txt',
          fileType: 'application/x-sh',
          path: virtualPath,
          size: 18,
        };
      }
      return {
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
        encoding: 'base64',
        fileHash: 'hash-bin',
        fileType: 'image/png',
        path: virtualPath,
        size: 4,
      };
    });

    const gateway = createGatewayRecorder();
    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('synced');

    const skillMdPath = findStagedPath(gateway.writtenFiles, '/pptx/SKILL.md');
    const scriptPath = findStagedPath(gateway.writtenFiles, '/pptx/scripts/build.sh');
    const binPath = findStagedPath(gateway.writtenFiles, '/pptx/assets/logo.png.lobehub-b64');
    expect(skillMdPath).toBeDefined();
    expect(scriptPath).toBeDefined();
    expect(binPath).toBeDefined();

    const stagingDir = skillMdPath!.slice(0, skillMdPath!.indexOf('/pptx/SKILL.md'));
    expect(stagingDir).toMatch(new RegExp(`^${SKILLS_DIR}/${STAGING_DIR_PREFIX}[0-9a-f]{12}$`));

    expect(gateway.writtenFiles.get(skillMdPath!)).toContain('name: pptx');
    expect(gateway.writtenFiles.get(skillMdPath!)).toContain('# PPTX Guide');
    expect(gateway.writtenFiles.get(scriptPath!)).toBe('#!/bin/sh\necho hi\n');
    expect(gateway.writtenFiles.get(binPath!)).toBe(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
    );

    const manifestRaw = gateway.writtenFiles.get(MANIFEST_PATH);
    expect(manifestRaw).toBeDefined();
    const manifest = JSON.parse(manifestRaw!) as DeviceSkillManifest;
    expect(manifest.agentId).toBe('agt-1');
    expect(Object.keys(manifest.skills)).toEqual(['pptx']);

    // Binary decode runs before commit swap, never inlining file bytes.
    expect(gateway.commands).toHaveLength(2);
    expect(gateway.commands[0]).toContain('base64 -d');
    expect(gateway.commands[0]).not.toContain('iVBORw==');

    // Commit command swaps staged dir into place and deletes only our own staging dir.
    const commitCmd = gateway.commands[1];
    expect(commitCmd).toContain(`mv '${stagingDir}/pptx' '${SKILLS_DIR}/pptx'`);
    expect(commitCmd).toContain(`rm -rf '${stagingDir}'`);

    // Manifest write happens strictly LAST, after the swap command completes.
    const lastCall = gateway.calls.at(-1);
    expect(lastCall?.apiName).toBe('writeFile');
    expect(lastCall?.args.path).toBe(MANIFEST_PATH);
  });

  it('returns unchanged with zero writes when the device manifest digest matches', async () => {
    const skill = makeSkillRow();
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'auto' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);

    const expectedSet = await agentDeviceSkillSet({} as any, 'user-1', 'agt-1');
    const gateway = createGatewayRecorder({
      manifest: {
        agentId: 'agt-1',
        digest: expectedSet.digest,
        skills: { pptx: expectedSet.skills[0].digest },
      },
    });

    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('unchanged');
    expect(gateway.calls.map((c) => c.apiName)).toEqual(['readFile']);
    expect(gateway.writtenFiles.size).toBe(0);
    expect(gateway.commands).toHaveLength(0);
  });

  it('disabling a skill removes only its managed directory and leaves other dirs untouched', async () => {
    const skillKeep = makeSkillRow({ id: 'skl-a', identifier: 'skill-a', name: 'skill-a' });
    const skillDisabled = makeSkillRow({ id: 'skl-b', identifier: 'skill-b', name: 'skill-b' });

    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([
        { identifier: 'skill-a', mode: 'pinned' },
        { identifier: 'skill-b', mode: 'disabled' },
      ]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skillKeep, skillDisabled], total: 2 });
    mocks.findSkillsByIds.mockResolvedValue([skillKeep]);

    const currentSet = await agentDeviceSkillSet({} as any, 'user-1', 'agt-1');
    const gateway = createGatewayRecorder({
      existingEntries: ['skill-a', 'skill-b', 'hand-placed-skill', MANIFEST_FILE_NAME],
      manifest: {
        agentId: 'agt-1',
        digest: 'outdated-digest',
        skills: {
          'skill-a': currentSet.skills[0].digest,
          'skill-b': 'old-digest-b',
        },
      },
    });

    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('synced');
    // `skill-a` digest is unchanged and exists on disk → only the manifest is written.
    expect([...gateway.writtenFiles.keys()]).toEqual([MANIFEST_PATH]);

    const commitCmd = gateway.commands[0];
    expect(commitCmd).toContain(`rm -rf '${SKILLS_DIR}/skill-b'`);
    expect(commitCmd).not.toContain('hand-placed-skill');
    expect(commitCmd).not.toContain(`rm -rf '${SKILLS_DIR}/skill-a'`);

    const nextManifest = JSON.parse(
      gateway.writtenFiles.get(MANIFEST_PATH)!,
    ) as DeviceSkillManifest;
    expect(nextManifest.skills).toEqual({ 'skill-a': currentSet.skills[0].digest });
    expect(nextManifest.digest).toBe(currentSet.digest);
  });

  it('leaves a hand-placed same-name dir untouched, derives manifest digest from managed skills only, and retries once removed', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handPlaced = makeSkillRow({ id: 'skl-1', identifier: 'pptx', name: 'pptx' });
    const managed = makeSkillRow({ id: 'skl-2', identifier: 'docx', name: 'docx' });

    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([
        { identifier: 'pptx', mode: 'pinned' },
        { identifier: 'docx', mode: 'pinned' },
      ]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [handPlaced, managed], total: 2 });
    mocks.findSkillsByIds.mockResolvedValue([handPlaced, managed]);

    const fullSkillSet = await agentDeviceSkillSet({} as any, 'user-1', 'agt-1');
    const docxDigest = fullSkillSet.skills.find((s) => s.name === 'docx')!.digest;

    const firstGateway = createGatewayRecorder({
      existingEntries: ['pptx'],
      manifest: null,
    });

    const firstOutcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: firstGateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(firstOutcome).toBe('synced');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('hand-placed'),
      expect.objectContaining({ name: 'pptx' }),
    );
    expect(findStagedPath(firstGateway.writtenFiles, '/pptx/SKILL.md')).toBeUndefined();
    expect(findStagedPath(firstGateway.writtenFiles, '/docx/SKILL.md')).toBeDefined();

    const firstManifest = JSON.parse(
      firstGateway.writtenFiles.get(MANIFEST_PATH)!,
    ) as DeviceSkillManifest;
    expect(firstManifest.skills).toEqual({ docx: docxDigest });
    // Manifest digest reflects ONLY actually managed skills, not the skipped hand-placed skill.
    expect(firstManifest.digest).toBe(digestSkillSet([{ digest: docxDigest, name: 'docx' }]));
    expect(firstManifest.digest).not.toBe(fullSkillSet.digest);

    // Once the user deletes their hand-placed `pptx` dir, the next sync installs it!
    const retryGateway = createGatewayRecorder({
      existingEntries: ['docx', MANIFEST_FILE_NAME],
      manifest: firstManifest,
    });
    const retryOutcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: retryGateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(retryOutcome).toBe('synced');
    expect(findStagedPath(retryGateway.writtenFiles, '/pptx/SKILL.md')).toBeDefined();
    expect(findStagedPath(retryGateway.writtenFiles, '/docx/SKILL.md')).toBeUndefined();

    const retryManifest = JSON.parse(
      retryGateway.writtenFiles.get(MANIFEST_PATH)!,
    ) as DeviceSkillManifest;
    expect(Object.keys(retryManifest.skills).sort()).toEqual(['docx', 'pptx']);
    expect(retryManifest.digest).toBe(fullSkillSet.digest);
  });

  it('does not record a skill as managed when its destination appears mid-sync, and never rm -rf it when later disabled', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pptx = makeSkillRow({ id: 'skl-1', identifier: 'pptx', name: 'pptx' });
    const docx = makeSkillRow({ id: 'skl-2', identifier: 'docx', name: 'docx' });

    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([
        { identifier: 'pptx', mode: 'pinned' },
        { identifier: 'docx', mode: 'pinned' },
      ]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [pptx, docx], total: 2 });
    mocks.findSkillsByIds.mockResolvedValue([pptx, docx]);

    const gateway = createGatewayRecorder({
      existingEntries: [],
      manifest: null,
      midSyncAppearedSkills: ['pptx'],
    });

    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('synced');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('appeared mid-sync'),
      expect.objectContaining({ name: 'pptx' }),
    );

    const manifestAfterRace = JSON.parse(
      gateway.writtenFiles.get(MANIFEST_PATH)!,
    ) as DeviceSkillManifest;
    expect(Object.keys(manifestAfterRace.skills)).toEqual(['docx']);
    expect(manifestAfterRace.skills).not.toHaveProperty('pptx');

    // Now disable `pptx`: because it was never recorded as managed, it is NEVER `rm -rf`'d.
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([
        { identifier: 'pptx', mode: 'disabled' },
        { identifier: 'docx', mode: 'pinned' },
      ]),
    );
    mocks.findSkillsByIds.mockResolvedValue([docx]);

    const disableGateway = createGatewayRecorder({
      existingEntries: ['pptx', 'docx', MANIFEST_FILE_NAME],
      manifest: manifestAfterRace,
    });

    const disableOutcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: disableGateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(disableOutcome).toBe('unchanged');
    expect(disableGateway.commands).toHaveLength(0);
  });

  it('uses user scope (workspaceId: undefined) for a workspace agent bound to a personal device', async () => {
    const skill = makeSkillRow();
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);
    mocks.findWorkspaceDeviceById.mockResolvedValue(undefined);

    // 1. Pre-dispatch explicitly supplies `deviceWorkspaceId: undefined` while `workspaceId: 'ws-1'`.
    const preDispatchGateway = createGatewayRecorder();
    await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: preDispatchGateway.deviceGateway },
      {
        agentId: 'agt-1',
        deviceId: 'dev-personal',
        deviceWorkspaceId: undefined,
        userId: 'user-1',
        workingDirectory: WORKING_DIR,
        workspaceId: 'ws-1',
      },
    );

    expect(mocks.findWorkspaceDeviceById).not.toHaveBeenCalled();
    expect(preDispatchGateway.calls.length).toBeGreaterThan(0);
    for (const call of preDispatchGateway.calls) {
      expect(call.address).toEqual({
        deviceId: 'dev-personal',
        userId: 'user-1',
        workspaceId: undefined,
      });
    }

    // 2. Direct caller with only `workspaceId: 'ws-1'` resolves personal device -> `workspaceId: undefined`.
    const bgPersonalGateway = createGatewayRecorder();
    await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: bgPersonalGateway.deviceGateway },
      {
        agentId: 'agt-1',
        deviceId: 'dev-personal',
        userId: 'user-1',
        workingDirectory: WORKING_DIR,
        workspaceId: 'ws-1',
      },
    );

    expect(mocks.findWorkspaceDeviceById).toHaveBeenCalledWith('dev-personal');
    for (const call of bgPersonalGateway.calls) {
      expect(call.address).toEqual({
        deviceId: 'dev-personal',
        userId: 'user-1',
        workspaceId: undefined,
      });
    }

    // 3. Enrolled workspace device resolves to `workspaceId: 'ws-1'`.
    mocks.findWorkspaceDeviceById.mockResolvedValueOnce({ deviceId: 'dev-ws' });
    const bgWorkspaceGateway = createGatewayRecorder();
    await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: bgWorkspaceGateway.deviceGateway },
      {
        agentId: 'agt-1',
        deviceId: 'dev-ws',
        userId: 'user-1',
        workingDirectory: WORKING_DIR,
        workspaceId: 'ws-1',
      },
    );

    for (const call of bgWorkspaceGateway.calls) {
      expect(call.address).toEqual({
        deviceId: 'dev-ws',
        userId: 'user-1',
        workspaceId: 'ws-1',
      });
    }
  });

  it('serializes concurrent syncs for the same (deviceId, workingDirectory) with distinct staging dirs and consistent final manifest', async () => {
    const skillA = makeSkillRow({ id: 'skl-a', identifier: 'skill-a', name: 'skill-a' });
    const skillB = makeSkillRow({ id: 'skl-b', identifier: 'skill-b', name: 'skill-b' });

    // First sync sees `[skill-a]`, second sync sees `[skill-b]`.
    let policyReads = 0;
    mocks.getAgentToolPolicy.mockImplementation(async () => {
      policyReads += 1;
      return policyReads === 1
        ? claudeCodePolicy([{ identifier: 'skill-a', mode: 'pinned' }])
        : claudeCodePolicy([{ identifier: 'skill-b', mode: 'pinned' }]);
    });
    mocks.findAllSkills.mockResolvedValue({ data: [skillA, skillB], total: 2 });
    mocks.findSkillsByIds.mockImplementation(async (ids: string[]) =>
      [skillA, skillB].filter((s) => ids.includes(s.id)),
    );

    // Stateful simulated filesystem on the device to verify zero overlap and final consistency.
    const installedDirs = new Set<string>();
    const stagingDirsUsed = new Set<string>();
    const liveStagingDirs = new Set<string>();
    let manifestJson: string | null = null;
    let activeSyncOps = 0;
    let maxConcurrentSyncOps = 0;

    const executeToolCall = vi.fn(
      async (_params: unknown, toolCall: { apiName: string; arguments: string }) => {
        const args = JSON.parse(toolCall.arguments) as Record<string, unknown>;
        activeSyncOps += 1;
        maxConcurrentSyncOps = Math.max(maxConcurrentSyncOps, activeSyncOps);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeSyncOps -= 1;

        if (toolCall.apiName === 'readFile' && args.path === MANIFEST_PATH) {
          if (!manifestJson) {
            return { content: 'ENOENT', state: { content: '', path: args.path }, success: false };
          }
          return { content: manifestJson, state: { content: manifestJson }, success: true };
        }

        if (toolCall.apiName === 'listFiles') {
          const files = [...installedDirs, ...liveStagingDirs].map((name) => ({
            isDirectory: true,
            name,
          }));
          if (manifestJson) files.push({ isDirectory: false, name: MANIFEST_FILE_NAME });
          return { content: '', state: { files, totalCount: files.length }, success: true };
        }

        if (toolCall.apiName === 'writeFile') {
          const filePath = String(args.path);
          if (filePath === MANIFEST_PATH) {
            manifestJson = String(args.content);
          } else {
            const match = filePath.match(/\.claude\/skills\/(\.lobehub-staging-[0-9a-f]+)\//);
            if (match) {
              stagingDirsUsed.add(match[1]);
              liveStagingDirs.add(match[1]);
            }
          }
          return { content: 'ok', state: { path: filePath, success: true }, success: true };
        }

        if (toolCall.apiName === 'runCommand') {
          const cmd = String(args.command);
          for (const line of cmd.split('\n')) {
            const mvMatch = line.match(/mv '([^']+)' '([^']+)'/);
            if (mvMatch) {
              const destName = mvMatch[2].slice(`${SKILLS_DIR}/`.length);
              if (!destName.startsWith(STAGING_DIR_PREFIX)) installedDirs.add(destName);
            }
            const rmMatch = line.match(/^rm -rf '([^']+)'$/);
            if (rmMatch) {
              const target = rmMatch[1].slice(`${SKILLS_DIR}/`.length);
              if (target.startsWith(STAGING_DIR_PREFIX)) {
                liveStagingDirs.delete(target);
              } else {
                installedDirs.delete(target);
              }
            }
          }
          return { content: '', state: { exitCode: 0, stdout: '', success: true }, success: true };
        }

        return { content: '', error: 'unexpected', success: false };
      },
    );

    const deviceGateway: DeviceGatewayService = {
      executeToolCall: executeToolCall as unknown as DeviceGatewayService['executeToolCall'],
    };

    const [outcome1, outcome2] = await Promise.all([
      syncAgentSkillsToDevice(
        { db: {} as any, deviceGateway },
        { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
      ),
      syncAgentSkillsToDevice(
        { db: {} as any, deviceGateway },
        { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
      ),
    ]);

    expect(outcome1).toBe('synced');
    expect(outcome2).toBe('synced');
    expect(maxConcurrentSyncOps).toBe(1);
    expect(stagingDirsUsed.size).toBe(2);
    expect(liveStagingDirs.size).toBe(0);
    expect([...installedDirs]).toEqual(['skill-b']);

    const finalManifest = JSON.parse(manifestJson!) as DeviceSkillManifest;
    expect(Object.keys(finalManifest.skills)).toEqual(['skill-b']);
  });

  it('returns device-offline without throwing when device gateway is offline or unavailable', async () => {
    const skill = makeSkillRow();
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);

    const gateway = createGatewayRecorder({ offlineError: 'DEVICE_OFFLINE' });

    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('device-offline');
    expect(gateway.writtenFiles.size).toBe(0);
    expect(gateway.commands).toHaveLength(0);
  });

  it('rejects path-traversal resources and never reads or writes outside the skill directory', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const skill = makeSkillRow({
      resources: {
        '../escape.txt': { fileHash: 'hash-evil-1', size: 4 },
        '/etc/passwd': { fileHash: 'hash-evil-2', size: 4 },
        'a/../../escape2.txt': { fileHash: 'hash-evil-3', size: 4 },
        'bad\0name.txt': { fileHash: 'hash-evil-4', size: 4 },
        'scripts/safe.py': { fileHash: 'hash-ok', size: 10 },
      },
    });
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);
    mocks.readResource.mockResolvedValue({
      content: 'print("ok")\n',
      encoding: 'utf8',
      fileHash: 'hash-ok',
      fileType: 'text/x-python',
      path: 'scripts/safe.py',
      size: 12,
    });

    const skillSet = await agentDeviceSkillSet({} as any, 'user-1', 'agt-1');
    expect(skillSet.skills[0].files.map((f) => f.path)).toEqual(['SKILL.md', 'scripts/safe.py']);
    expect(mocks.readResource).toHaveBeenCalledTimes(1);
    expect(mocks.readResource).toHaveBeenCalledWith(skill.resources, 'scripts/safe.py');
    expect(warnSpy).toHaveBeenCalledTimes(4);

    const gateway = createGatewayRecorder();
    await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    for (const writtenPath of gateway.writtenFiles.keys()) {
      expect(
        writtenPath === MANIFEST_PATH ||
          writtenPath.startsWith(`${SKILLS_DIR}/${STAGING_DIR_PREFIX}`),
      ).toBe(true);
      expect(writtenPath).not.toContain('escape');
      expect(writtenPath).not.toContain('/etc/passwd');
    }
  });

  it('skips sync with zero gateway calls for non-claude-code agents', async () => {
    mocks.getAgentToolPolicy.mockResolvedValue({
      agencyConfig: {
        boundDeviceId: 'dev-1',
        executionTarget: 'device',
        heterogeneousProvider: { type: 'codex' },
        workingDirByDevice: { 'dev-1': WORKING_DIR },
      },
      plugins: [{ identifier: 'pptx', mode: 'pinned' }],
    });

    const gateway = createGatewayRecorder();
    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-codex', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('unchanged');
    expect(gateway.executeToolCall).not.toHaveBeenCalled();
  });

  it('respects pinned version bindings from agentSkillBindings and agentSkillVersions', async () => {
    const skill = makeSkillRow({
      content: '# Latest v3 body',
      latestVersion: 3,
      resources: { 'latest.txt': { content: 'v3', fileHash: 'h3', size: 2 } },
    });
    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);
    mocks.listBindings.mockResolvedValue([
      {
        agentId: 'agt-1',
        pinnedVersion: 2,
        skillId: 'skl-1',
        versionPolicy: 'pinned',
      },
    ]);
    mocks.findVersion.mockResolvedValue({
      content: '# Pinned v2 body',
      manifest: { description: 'Pinned description', name: 'pptx' },
      resources: { 'pinned.txt': { content: 'v2-data', fileHash: 'h2', size: 7 } },
      skillId: 'skl-1',
      version: 2,
    });

    const skillSet = await agentDeviceSkillSet({} as any, 'user-1', 'agt-1');

    expect(mocks.findVersion).toHaveBeenCalledWith('skl-1', 2);
    expect(skillSet.skills).toHaveLength(1);
    expect(skillSet.skills[0].files).toEqual([
      expect.objectContaining({
        content: expect.stringContaining('# Pinned v2 body'),
        encoding: 'utf8',
        path: 'SKILL.md',
      }),
      { content: 'v2-data', encoding: 'utf8', path: 'pinned.txt' },
    ]);
  });
});

describe('syncAgentsUsingSkill', () => {
  it('syncs bound Claude Code agents, resolves device workspace scope once per device, and uses user scope for personal devices', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const skill = makeSkillRow();
    const claudeAgentA = {
      agencyConfig: {
        boundDeviceId: 'dev-1',
        heterogeneousProvider: { type: 'claude-code' },
        workingDirByDevice: { 'dev-1': WORKING_DIR },
      },
      id: 'agt-cc-a',
      plugins: [{ identifier: 'pptx', mode: 'pinned' }],
    };
    const claudeAgentB = {
      agencyConfig: {
        boundDeviceId: 'dev-1',
        heterogeneousProvider: { type: 'claude-code' },
        workingDirByDevice: { 'dev-1': '/home/user/agents/bot-b' },
      },
      id: 'agt-cc-b',
      plugins: [{ identifier: 'pptx', mode: 'pinned' }],
    };
    const disabledAgentRow = {
      agencyConfig: {
        boundDeviceId: 'dev-2',
        heterogeneousProvider: { type: 'claude-code' },
        workingDirByDevice: { 'dev-2': '/tmp/other' },
      },
      id: 'agt-disabled',
      plugins: [{ identifier: 'pptx', mode: 'disabled' }],
    };

    let selectCall = 0;
    const fakeDb = {
      select: vi.fn(() => ({
        from: vi.fn(() => {
          selectCall += 1;
          if (selectCall === 1) {
            return {
              innerJoin: vi.fn(() => ({
                where: vi.fn().mockResolvedValue([]),
              })),
            };
          }
          return {
            where: vi.fn().mockResolvedValue([claudeAgentA, claudeAgentB, disabledAgentRow]),
          };
        }),
      })),
    };

    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);
    // Personal device in a workspace context → `findWorkspaceDeviceById` returns undefined.
    mocks.findWorkspaceDeviceById.mockResolvedValue(undefined);

    const gateway = createGatewayRecorder();
    await expect(
      syncAgentsUsingSkill(
        { db: fakeDb as any, deviceGateway: gateway.deviceGateway },
        'user-1',
        'pptx',
        'ws-1',
      ),
    ).resolves.toBeUndefined();

    // Resolved once for shared `dev-1` despite two agents on it.
    expect(mocks.findWorkspaceDeviceById).toHaveBeenCalledTimes(1);
    expect(mocks.findWorkspaceDeviceById).toHaveBeenCalledWith('dev-1');
    expect(findStagedPath(gateway.writtenFiles, '/pptx/SKILL.md')).toBeDefined();
    for (const call of gateway.calls) {
      expect(call.address.workspaceId).toBeUndefined();
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
