// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  agentDeviceSkillSet,
  type DeviceGatewayService,
  type DeviceSkillManifest,
  MANIFEST_FILE_NAME,
  parseDeviceSkillManifest,
  relativeSkillFilePath,
  skillDirectoryName,
  syncAgentSkillsToDevice,
  syncAgentsUsingSkill,
} from './index';

const mocks = vi.hoisted(() => ({
  findAllSkills: vi.fn(),
  findSkillsByIds: vi.fn(),
  findVersion: vi.fn(),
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
const STAGING_DIR = `${SKILLS_DIR}/.lobehub-staging`;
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
  apiName: string;
  args: Record<string, unknown>;
}

const createGatewayRecorder = (options?: {
  existingEntries?: string[];
  manifest?: DeviceSkillManifest | null;
  offlineError?: string;
}) => {
  const calls: RecordedCall[] = [];
  const writtenFiles = new Map<string, string>();
  const commands: string[] = [];

  const executeToolCall = vi.fn(
    async (_params: unknown, toolCall: { apiName: string; arguments: string }) => {
      const args = JSON.parse(toolCall.arguments) as Record<string, unknown>;
      calls.push({ apiName: toolCall.apiName, args });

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
        commands.push(String(args.command));
        return { content: '', state: { exitCode: 0, success: true }, success: true };
      }

      return { content: '', error: `Unexpected tool ${toolCall.apiName}`, success: false };
    },
  );

  const deviceGateway: DeviceGatewayService = {
    executeToolCall: executeToolCall as unknown as DeviceGatewayService['executeToolCall'],
  };

  return { calls, commands, deviceGateway, executeToolCall, writtenFiles };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findAllSkills.mockResolvedValue({ data: [], total: 0 });
  mocks.findSkillsByIds.mockResolvedValue([]);
  mocks.listBindings.mockResolvedValue([]);
  mocks.findVersion.mockResolvedValue(undefined);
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
  it('first sync stages skill files, decodes binary resources, swaps atomically, and writes manifest last', async () => {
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
    expect(gateway.writtenFiles.get(`${STAGING_DIR}/pptx/SKILL.md`)).toContain('name: pptx');
    expect(gateway.writtenFiles.get(`${STAGING_DIR}/pptx/SKILL.md`)).toContain('# PPTX Guide');
    expect(gateway.writtenFiles.get(`${STAGING_DIR}/pptx/scripts/build.sh`)).toBe(
      '#!/bin/sh\necho hi\n',
    );
    expect(gateway.writtenFiles.get(`${STAGING_DIR}/pptx/assets/logo.png.lobehub-b64`)).toBe(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
    );

    const stagedManifestRaw = gateway.writtenFiles.get(`${STAGING_DIR}/${MANIFEST_FILE_NAME}`);
    expect(stagedManifestRaw).toBeDefined();
    const stagedManifest = JSON.parse(stagedManifestRaw!) as DeviceSkillManifest;
    expect(stagedManifest.agentId).toBe('agt-1');
    expect(Object.keys(stagedManifest.skills)).toEqual(['pptx']);

    // Binary decode command runs before commit swap, never inlining file bytes.
    expect(gateway.commands).toHaveLength(2);
    expect(gateway.commands[0]).toContain('base64 -d');
    expect(gateway.commands[0]).not.toContain('iVBORw==');

    // Commit command swaps staged dir into place, moves manifest after swap, then cleans staging.
    const commitCmd = gateway.commands[1];
    const swapIdx = commitCmd.indexOf(`mv '${STAGING_DIR}/pptx' '${SKILLS_DIR}/pptx'`);
    const manifestMoveIdx = commitCmd.indexOf(
      `mv -f '${STAGING_DIR}/${MANIFEST_FILE_NAME}' '${MANIFEST_PATH}'`,
    );
    const cleanupIdx = commitCmd.indexOf(`rm -rf '${STAGING_DIR}'`);
    expect(swapIdx).toBeGreaterThan(-1);
    expect(manifestMoveIdx).toBeGreaterThan(swapIdx);
    expect(cleanupIdx).toBeGreaterThan(manifestMoveIdx);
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
    // `skill-a` digest is unchanged and exists on disk → not re-written.
    expect([...gateway.writtenFiles.keys()]).toEqual([`${STAGING_DIR}/${MANIFEST_FILE_NAME}`]);

    const commitCmd = gateway.commands[0];
    expect(commitCmd).toContain(`rm -rf '${SKILLS_DIR}/skill-b'`);
    expect(commitCmd).not.toContain('hand-placed-skill');
    expect(commitCmd).not.toContain(`rm -rf '${SKILLS_DIR}/skill-a'`);

    const nextManifest = JSON.parse(
      gateway.writtenFiles.get(`${STAGING_DIR}/${MANIFEST_FILE_NAME}`)!,
    ) as DeviceSkillManifest;
    expect(nextManifest.skills).toEqual({ 'skill-a': currentSet.skills[0].digest });
  });

  it('leaves a hand-placed same-name directory untouched and does not record it as managed', async () => {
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

    const gateway = createGatewayRecorder({
      existingEntries: ['pptx'],
      manifest: null,
    });

    const outcome = await syncAgentSkillsToDevice(
      { db: {} as any, deviceGateway: gateway.deviceGateway },
      { agentId: 'agt-1', deviceId: 'dev-1', userId: 'user-1', workingDirectory: WORKING_DIR },
    );

    expect(outcome).toBe('synced');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('hand-placed'),
      expect.objectContaining({ name: 'pptx' }),
    );
    expect([...gateway.writtenFiles.keys()]).not.toContain(`${STAGING_DIR}/pptx/SKILL.md`);
    expect([...gateway.writtenFiles.keys()]).toContain(`${STAGING_DIR}/docx/SKILL.md`);

    const nextManifest = JSON.parse(
      gateway.writtenFiles.get(`${STAGING_DIR}/${MANIFEST_FILE_NAME}`)!,
    ) as DeviceSkillManifest;
    expect(Object.keys(nextManifest.skills)).toEqual(['docx']);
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
      expect(writtenPath.startsWith(`${STAGING_DIR}/`)).toBe(true);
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
  it('syncs only bound Claude Code agents using the skill and never throws on error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const skill = makeSkillRow();
    const claudeAgentRow = {
      agencyConfig: {
        boundDeviceId: 'dev-1',
        heterogeneousProvider: { type: 'claude-code' },
        workingDirByDevice: { 'dev-1': WORKING_DIR },
      },
      id: 'agt-cc',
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
            where: vi.fn().mockResolvedValue([claudeAgentRow, disabledAgentRow]),
          };
        }),
      })),
    };

    mocks.getAgentToolPolicy.mockResolvedValue(
      claudeCodePolicy([{ identifier: 'pptx', mode: 'pinned' }]),
    );
    mocks.findAllSkills.mockResolvedValue({ data: [skill], total: 1 });
    mocks.findSkillsByIds.mockResolvedValue([skill]);

    const gateway = createGatewayRecorder();
    await expect(
      syncAgentsUsingSkill(
        { db: fakeDb as any, deviceGateway: gateway.deviceGateway },
        'user-1',
        'pptx',
      ),
    ).resolves.toBeUndefined();

    expect(gateway.writtenFiles.has(`${STAGING_DIR}/pptx/SKILL.md`)).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
