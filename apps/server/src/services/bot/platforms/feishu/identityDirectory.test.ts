// @vitest-environment node
import { LarkApiError } from '@lobechat/chat-adapter-feishu';
import { agentBotProviders, agents, users, workspaces } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearFeishuIdentityCaches,
  resolveFeishuMessageAuthors,
  resolveFeishuSenderAuthor,
} from './identityDirectory';

const db = await getTestDB();

describe('identityDirectory — human open_id resolution & per-app isolation', () => {
  beforeEach(() => {
    clearFeishuIdentityCaches();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('strictly isolates open_id caches by (platform, applicationId)', async () => {
    const apiA = {
      getUserInfo: vi.fn().mockResolvedValue({ name: 'AliceInAppA' }),
      listChatMembers: vi.fn().mockResolvedValue({ hasMore: false, items: [] }),
    } as any;
    const apiB = {
      getUserInfo: vi.fn().mockResolvedValue({ name: 'BobInAppB' }),
      listChatMembers: vi.fn().mockResolvedValue({ hasMore: false, items: [] }),
    } as any;

    const authorA = await resolveFeishuSenderAuthor(
      { id: 'ou_collision', id_type: 'open_id', sender_type: 'user' },
      { api: apiA, applicationId: 'cli_app_a', platform: 'feishu' },
    );
    const authorB = await resolveFeishuSenderAuthor(
      { id: 'ou_collision', id_type: 'open_id', sender_type: 'user' },
      { api: apiB, applicationId: 'cli_app_b', platform: 'feishu' },
    );

    expect(authorA).toEqual({
      id: 'ou_collision',
      isBot: false,
      isSelf: false,
      name: 'AliceInAppA',
    });
    expect(authorB).toEqual({
      id: 'ou_collision',
      isBot: false,
      isSelf: false,
      name: 'BobInAppB',
    });
    expect(apiA.getUserInfo).toHaveBeenCalledTimes(1);
    expect(apiB.getUserInfo).toHaveBeenCalledTimes(1);
  });

  it('harvests open_id -> name from mentions[] before making any chat-member or Contact API calls', async () => {
    const listChatMembers = vi.fn();
    const getUserInfo = vi.fn();
    const api = { getUserInfo, listChatMembers } as any;

    const authors = await resolveFeishuMessageAuthors(
      [
        {
          mentions: [{ id: 'ou_kai', id_type: 'open_id', key: '@_user_1', name: 'Kai' }],
          sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
        },
        {
          mentions: [{ id: 'ou_alice', id_type: 'open_id', key: '@_user_1', name: 'Alice' }],
          sender: { id: 'ou_kai', id_type: 'open_id', sender_type: 'user' },
        },
      ],
      { api, applicationId: 'cli_app_1', chatId: 'oc_group_1', platform: 'feishu' },
    );

    expect(authors).toEqual([
      { id: 'ou_alice', isBot: false, isSelf: false, name: 'Alice' },
      { id: 'ou_kai', isBot: false, isSelf: false, name: 'Kai' },
    ]);
    expect(listChatMembers).not.toHaveBeenCalled();
    expect(getUserInfo).not.toHaveBeenCalled();
  });

  it('resolves chat-member roster with early stop, max-2-page pagination, single-flight, and 230027/99991672 negative cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));

    const listChatMembers = vi
      .fn()
      .mockResolvedValueOnce({
        hasMore: true,
        items: [{ member_id: 'ou_page1', name: 'PageOneUser' }],
        pageToken: 'tok_p2',
      })
      .mockResolvedValueOnce({
        hasMore: true,
        items: [{ member_id: 'ou_page2', name: 'PageTwoUser' }],
        pageToken: 'tok_p3',
      });
    const getUserInfo = vi.fn().mockResolvedValue(null);
    const api = { getUserInfo, listChatMembers } as any;

    // Needed open_id is found on page 1 -> stops early without fetching page 2!
    const [first] = await resolveFeishuMessageAuthors(
      [{ sender: { id: 'ou_page1', sender_type: 'user' } }],
      { api, applicationId: 'cli_app', chatId: 'oc_big_group', platform: 'feishu' },
    );
    expect(first.name).toBe('PageOneUser');
    expect(listChatMembers).toHaveBeenCalledTimes(1);
    expect(listChatMembers).toHaveBeenCalledWith('oc_big_group', {
      pageSize: 100,
      pageToken: undefined,
    });

    // Next call needs ou_page2 + ou_page3 -> fetches page 2, stops at max 2 pages
    const secondBatch = await resolveFeishuMessageAuthors(
      [
        { sender: { id: 'ou_page2', sender_type: 'user' } },
        { sender: { id: 'ou_page3', sender_type: 'user' } },
      ],
      { api, applicationId: 'cli_app', chatId: 'oc_big_group', platform: 'feishu' },
    );
    expect(listChatMembers).toHaveBeenCalledTimes(2);
    expect(listChatMembers).toHaveBeenLastCalledWith('oc_big_group', {
      pageSize: 100,
      pageToken: 'tok_p2',
    });
    expect(secondBatch.map((a) => a.name)).toEqual(['PageTwoUser', 'ou_page3']);

    // Denial on another chat (`230027`) caches negative cooldown for 10m
    const deniedList = vi
      .fn()
      .mockRejectedValueOnce(
        new LarkApiError('230027 Permission denied', { code: 230_027, httpStatus: 403 }),
      )
      .mockResolvedValueOnce({
        hasMore: false,
        items: [{ member_id: 'ou_k', name: 'RecoveredMember' }],
      });
    const deniedApi = {
      getUserInfo: vi.fn().mockResolvedValue(null),
      listChatMembers: deniedList,
    } as any;

    await resolveFeishuSenderAuthor(
      { id: 'ou_k', sender_type: 'user' },
      { api: deniedApi, applicationId: 'cli_app2', chatId: 'oc_denied', platform: 'feishu' },
    );
    await resolveFeishuSenderAuthor(
      { id: 'ou_k', sender_type: 'user' },
      { api: deniedApi, applicationId: 'cli_app2', chatId: 'oc_denied', platform: 'feishu' },
    );
    expect(deniedList).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10 * 60_000 + 1000);
    const recovered = await resolveFeishuSenderAuthor(
      { id: 'ou_k', sender_type: 'user' },
      { api: deniedApi, applicationId: 'cli_app2', chatId: 'oc_denied', platform: 'feishu' },
    );
    expect(deniedList).toHaveBeenCalledTimes(2);
    expect(recovered.name).toBe('RecoveredMember');
  });

  it('distinguishes 99991672 app-wide Contact denial from 41050 per-user out-of-scope', async () => {
    const getUserInfo = vi.fn(async (openId: string) => {
      if (openId === 'ou_out_of_scope') {
        throw new LarkApiError('41050 no user authority', { code: 41_050, httpStatus: 400 });
      }
      return { name: `Name(${openId})` };
    });
    const api = { getUserInfo } as any;

    // 41050 for ou_out_of_scope caches negative hit ONLY for ou_out_of_scope
    const first = await resolveFeishuSenderAuthor(
      { id: 'ou_out_of_scope', sender_type: 'user' },
      { api, applicationId: 'cli_scope_test', platform: 'feishu' },
    );
    const secondSame = await resolveFeishuSenderAuthor(
      { id: 'ou_out_of_scope', sender_type: 'user' },
      { api, applicationId: 'cli_scope_test', platform: 'feishu' },
    );
    const otherUser = await resolveFeishuSenderAuthor(
      { id: 'ou_in_scope', sender_type: 'user' },
      { api, applicationId: 'cli_scope_test', platform: 'feishu' },
    );

    expect(first.name).toBe('ou_out_of_scope');
    expect(secondSame.name).toBe('ou_out_of_scope');
    expect(otherUser.name).toBe('Name(ou_in_scope)');
    expect(getUserInfo).toHaveBeenCalledTimes(2);

    // 99991672 disables Contact lookups for that (platform, applicationId) for 10m
    const deniedGetUser = vi
      .fn()
      .mockRejectedValue(
        new LarkApiError('99991672 Access denied', { code: 99_991_672, httpStatus: 403 }),
      );
    await resolveFeishuSenderAuthor(
      { id: 'ou_u1', sender_type: 'user' },
      {
        api: { getUserInfo: deniedGetUser } as any,
        applicationId: 'cli_no_contact',
        platform: 'feishu',
      },
    );
    await resolveFeishuSenderAuthor(
      { id: 'ou_u2', sender_type: 'user' },
      {
        api: { getUserInfo: deniedGetUser } as any,
        applicationId: 'cli_no_contact',
        platform: 'feishu',
      },
    );
    expect(deniedGetUser).toHaveBeenCalledTimes(1);
  });

  it('represents anonymous and unknown senders honestly', async () => {
    const authors = await resolveFeishuMessageAuthors(
      [
        { sender: { id: 'anon_1', sender_type: 'anonymous' } },
        { sender: { id: '', sender_type: 'unknown' } },
      ],
      { api: {} as any, applicationId: 'cli_app', platform: 'feishu' },
    );

    expect(authors).toEqual([
      { id: 'anon_1', isBot: false, isSelf: false, name: 'Anonymous' },
      { id: '', isBot: false, isSelf: false, name: 'Unknown' },
    ]);
  });

  it('probes the first uncached author and stops Contact fan-out after 99991672 (1 call instead of 20)', async () => {
    const listChatMembers = vi.fn().mockRejectedValue(
      new LarkApiError('232033 external group member access denied', {
        code: 232_033,
        httpStatus: 403,
      }),
    );
    const getUserInfo = vi
      .fn()
      .mockRejectedValue(
        new LarkApiError('99991672 Access denied', { code: 99_991_672, httpStatus: 403 }),
      );
    const api = { getUserInfo, listChatMembers } as any;

    const items = Array.from({ length: 20 }, (_, i) => ({
      sender: { id: `ou_cold_${i + 1}`, id_type: 'open_id', sender_type: 'user' },
    }));

    const authors = await resolveFeishuMessageAuthors(items, {
      api,
      applicationId: 'cli_cold_page',
      chatId: 'oc_external_group',
      platform: 'feishu',
    });

    expect(listChatMembers).toHaveBeenCalledTimes(1);
    expect(getUserInfo).toHaveBeenCalledTimes(1);
    expect(authors).toHaveLength(20);
    expect(authors[0].name).toBe('ou_cold_1');
    expect(authors[19].name).toBe('ou_cold_20');
  });

  it('caches external-group roster denial 232033 for 10m while leaving transient errors retryable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));

    const listChatMembers = vi
      .fn()
      .mockRejectedValueOnce(
        new LarkApiError('232033 no permission to get external chat members', {
          code: 232_033,
          httpStatus: 403,
        }),
      )
      .mockResolvedValueOnce({
        hasMore: false,
        items: [{ member_id: 'ou_ext_1', name: 'ExternalRecovered' }],
      });
    const api = { getUserInfo: vi.fn().mockResolvedValue(null), listChatMembers } as any;

    await resolveFeishuSenderAuthor(
      { id: 'ou_ext_1', sender_type: 'user' },
      { api, applicationId: 'cli_ext_cooldown', chatId: 'oc_ext_chat', platform: 'feishu' },
    );
    await resolveFeishuSenderAuthor(
      { id: 'ou_ext_1', sender_type: 'user' },
      { api, applicationId: 'cli_ext_cooldown', chatId: 'oc_ext_chat', platform: 'feishu' },
    );
    expect(listChatMembers).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10 * 60_000 + 1000);
    const recovered = await resolveFeishuSenderAuthor(
      { id: 'ou_ext_1', sender_type: 'user' },
      { api, applicationId: 'cli_ext_cooldown', chatId: 'oc_ext_chat', platform: 'feishu' },
    );
    expect(listChatMembers).toHaveBeenCalledTimes(2);
    expect(recovered.name).toBe('ExternalRecovered');

    // Transient 500 error must NOT enter negative cooldown and must be logged
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const transientList = vi
      .fn()
      .mockRejectedValueOnce(new LarkApiError('500 internal error', { httpStatus: 500 }))
      .mockResolvedValueOnce({
        hasMore: false,
        items: [{ member_id: 'ou_retry_1', name: 'RetryUser' }],
      });
    const transientApi = {
      getUserInfo: vi.fn().mockResolvedValue(null),
      listChatMembers: transientList,
    } as any;

    const firstTry = await resolveFeishuSenderAuthor(
      { id: 'ou_retry_1', sender_type: 'user' },
      { api: transientApi, applicationId: 'cli_transient', chatId: 'oc_retry', platform: 'feishu' },
    );
    const secondTry = await resolveFeishuSenderAuthor(
      { id: 'ou_retry_1', sender_type: 'user' },
      { api: transientApi, applicationId: 'cli_transient', chatId: 'oc_retry', platform: 'feishu' },
    );
    expect(firstTry.name).toBe('ou_retry_1');
    expect(secondTry.name).toBe('RetryUser');
    expect(transientList).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe('identityDirectory — workspace-scoped sibling & self app resolution (real DB)', () => {
  const userA = 'feishu-id-user-a';
  const userB = 'feishu-id-user-b';
  const ws1 = 'feishu-id-ws-1';
  const ws2 = 'feishu-id-ws-2';

  beforeEach(async () => {
    clearFeishuIdentityCaches();
    await db.delete(users);
    await db.insert(users).values([{ id: userA }, { id: userB }]);
    await db.insert(workspaces).values([
      { id: ws1, name: 'Workspace One', primaryOwnerId: userA, slug: 'ws-one' },
      { id: ws2, name: 'Workspace Two', primaryOwnerId: userB, slug: 'ws-two' },
    ]);

    await db.insert(agents).values([
      // Workspace 1 public self agent (`name` preferred over `title`)
      {
        id: 'agt_ws1_pm',
        name: 'Kai PM 测试',
        title: 'Legacy PM Title',
        userId: userA,
        visibility: 'public',
        workspaceId: ws1,
      },
      // Workspace 1 public sibling agent (falls back to `title` when `name` is null)
      {
        id: 'agt_ws1_hr',
        name: null,
        title: 'Kai HR 测试',
        userId: userB,
        visibility: 'public',
        workspaceId: ws1,
      },
      // Workspace 1 private agent owned by userB
      {
        id: 'agt_ws1_b_priv',
        name: 'UserB Private Bot',
        userId: userB,
        visibility: 'private',
        workspaceId: ws1,
      },
      // Workspace 1 private agent owned by userA
      {
        id: 'agt_ws1_a_priv',
        name: 'UserA Private Bot',
        userId: userA,
        visibility: 'private',
        workspaceId: ws1,
      },
      // Workspace 1 trashed agent (isDeleted: true)
      {
        deletedAt: new Date(),
        id: 'agt_ws1_trashed',
        isDeleted: true,
        name: 'Trashed Secret Bot',
        userId: userA,
        visibility: 'public',
        workspaceId: ws1,
      },
      // Workspace 2 agent (must NEVER leak into ws1 or personal mode)
      {
        id: 'agt_ws2_other',
        name: 'WS2 Confidential Bot',
        userId: userB,
        visibility: 'public',
        workspaceId: ws2,
      },
      // UserA personal agent (workspaceId: null — must NOT leak into ws1, only visible in userA personal mode)
      {
        id: 'agt_personal_a',
        name: 'Kai Personal Bot',
        userId: userA,
        visibility: 'public',
        workspaceId: null,
      },
    ]);

    await db.insert(agentBotProviders).values([
      {
        agentId: 'agt_ws1_pm',
        applicationId: 'cli_ws1_pm',
        enabled: true,
        platform: 'feishu',
        userId: userA,
        workspaceId: ws1,
      },
      {
        agentId: 'agt_ws1_hr',
        applicationId: 'cli_ws1_hr',
        enabled: true,
        platform: 'feishu',
        userId: userB,
        workspaceId: ws1,
      },
      {
        agentId: 'agt_ws1_b_priv',
        applicationId: 'cli_ws1_b_priv',
        enabled: true,
        platform: 'feishu',
        userId: userB,
        workspaceId: ws1,
      },
      {
        agentId: 'agt_ws1_a_priv',
        applicationId: 'cli_ws1_a_priv',
        enabled: true,
        platform: 'feishu',
        userId: userA,
        workspaceId: ws1,
      },
      {
        agentId: 'agt_ws1_trashed',
        applicationId: 'cli_ws1_trashed',
        enabled: true,
        platform: 'feishu',
        userId: userA,
        workspaceId: ws1,
      },
      {
        agentId: 'agt_ws2_other',
        applicationId: 'cli_ws2_other',
        enabled: true,
        platform: 'feishu',
        userId: userB,
        workspaceId: ws2,
      },
      {
        agentId: 'agt_personal_a',
        applicationId: 'cli_personal_a',
        enabled: true,
        platform: 'feishu',
        userId: userA,
        workspaceId: null,
      },
    ]);
  });

  it('enforces strict workspace, visibility, callerAgentVisibility, and soft-delete boundaries', async () => {
    const appItems = [
      'cli_ws1_pm',
      'cli_ws1_hr',
      'cli_ws1_b_priv',
      'cli_ws1_a_priv',
      'cli_ws1_trashed',
      'cli_ws2_other',
      'cli_personal_a',
      'cli_external_unknown',
    ].map((id) => ({ sender: { id, id_type: 'app_id', sender_type: 'app' } }));

    // 1. UserA in Workspace 1 with private/default caller visibility:
    //    - sees own self (`cli_ws1_pm` -> 'Kai PM 测试', isSelf: true, prefers `agents.name` over `agents.title`)
    //    - sees public workspace sibling (`cli_ws1_hr` -> 'Kai HR 测试', isSelf: false)
    //    - does NOT see UserB's private bot (`cli_ws1_b_priv` -> 'Bot')
    //    - DOES see UserA's own private bot (`cli_ws1_a_priv` -> 'UserA Private Bot')
    //    - does NOT see trashed agent (`cli_ws1_trashed` -> 'Bot')
    //    - does NOT see Workspace 2 agent (`cli_ws2_other` -> 'Bot')
    //    - does NOT see Personal agent while in Workspace 1 (`cli_personal_a` -> 'Bot')
    //    - external bot -> 'Bot'
    const ws1PrivateCaller = await resolveFeishuMessageAuthors(appItems, {
      api: {} as any,
      applicationId: 'cli_ws1_pm',
      callerAgentVisibility: 'private',
      db,
      platform: 'feishu',
      userId: userA,
      workspaceId: ws1,
    });

    expect(ws1PrivateCaller).toEqual([
      { id: 'cli_ws1_pm', isBot: true, isSelf: true, name: 'Kai PM 测试' },
      { id: 'cli_ws1_hr', isBot: true, isSelf: false, name: 'Kai HR 测试' },
      { id: 'cli_ws1_b_priv', isBot: true, isSelf: false, name: 'Bot' },
      { id: 'cli_ws1_a_priv', isBot: true, isSelf: false, name: 'UserA Private Bot' },
      { id: 'cli_ws1_trashed', isBot: true, isSelf: false, name: 'Bot' },
      { id: 'cli_ws2_other', isBot: true, isSelf: false, name: 'Bot' },
      { id: 'cli_personal_a', isBot: true, isSelf: false, name: 'Bot' },
      { id: 'cli_external_unknown', isBot: true, isSelf: false, name: 'Bot' },
    ]);

    // 2. Public calling agent (`callerAgentVisibility: 'public'`) cannot leak UserA's private agent name!
    const ws1PublicCaller = await resolveFeishuMessageAuthors(
      [{ sender: { id: 'cli_ws1_a_priv', id_type: 'app_id', sender_type: 'app' } }],
      {
        api: {} as any,
        applicationId: 'cli_ws1_pm',
        callerAgentVisibility: 'public',
        db,
        platform: 'feishu',
        userId: userA,
        workspaceId: ws1,
      },
    );
    expect(ws1PublicCaller).toEqual([
      { id: 'cli_ws1_a_priv', isBot: true, isSelf: false, name: 'Bot' },
    ]);

    // 3. Personal mode (`workspaceId: null`) sees ONLY UserA's personal bot, never workspace bots
    const personalResults = await resolveFeishuMessageAuthors(
      [
        { sender: { id: 'cli_personal_a', id_type: 'app_id', sender_type: 'app' } },
        { sender: { id: 'cli_ws1_pm', id_type: 'app_id', sender_type: 'app' } },
      ],
      {
        api: {} as any,
        applicationId: 'cli_personal_a',
        db,
        platform: 'feishu',
        userId: userA,
        workspaceId: null,
      },
    );
    expect(personalResults).toEqual([
      { id: 'cli_personal_a', isBot: true, isSelf: true, name: 'Kai Personal Bot' },
      { id: 'cli_ws1_pm', isBot: true, isSelf: false, name: 'Bot' },
    ]);
  });

  it('resolves callerAgentId visibility from agents and fails closed to public when omitted', async () => {
    const privateSiblingMsg = [
      { sender: { id: 'cli_ws1_a_priv', id_type: 'app_id', sender_type: 'app' } },
      { sender: { id: 'cli_ws1_b_priv', id_type: 'app_id', sender_type: 'app' } },
      { sender: { id: 'cli_ws1_hr', id_type: 'app_id', sender_type: 'app' } },
    ];

    // 1. Omitted callerAgentVisibility AND omitted callerAgentId -> fails closed to 'public'
    const omittedCaller = await resolveFeishuMessageAuthors(privateSiblingMsg, {
      api: {} as any,
      applicationId: 'cli_ws1_pm',
      db,
      platform: 'feishu',
      userId: userA,
      workspaceId: ws1,
    });
    expect(omittedCaller.map((a) => a.name)).toEqual(['Bot', 'Bot', 'Kai HR 测试']);

    // 2. callerAgentId pointing to a public agent ('agt_ws1_pm') -> hides owner's private sibling
    const publicCallerById = await resolveFeishuMessageAuthors(privateSiblingMsg, {
      api: {} as any,
      applicationId: 'cli_ws1_pm',
      callerAgentId: 'agt_ws1_pm',
      db,
      platform: 'feishu',
      userId: userA,
      workspaceId: ws1,
    });
    expect(publicCallerById.map((a) => a.name)).toEqual(['Bot', 'Bot', 'Kai HR 测试']);

    // 3. callerAgentId pointing to userA's private agent ('agt_ws1_a_priv') -> sees own private sibling, still hides userB's
    const privateCallerById = await resolveFeishuMessageAuthors(privateSiblingMsg, {
      api: {} as any,
      applicationId: 'cli_ws1_a_priv',
      callerAgentId: 'agt_ws1_a_priv',
      db,
      platform: 'feishu',
      userId: userA,
      workspaceId: ws1,
    });
    expect(privateCallerById.map((a) => a.name)).toEqual([
      'UserA Private Bot',
      'Bot',
      'Kai HR 测试',
    ]);

    // 4. Explicit `callerAgentVisibility: null` (runtime determined caller is missing/invisible)
    //    must stay fail-closed `'public'` even if `callerAgentId` points to a private agent!
    const explicitNullVisibility = await resolveFeishuMessageAuthors(privateSiblingMsg, {
      api: {} as any,
      applicationId: 'cli_ws1_pm',
      callerAgentId: 'agt_ws1_a_priv',
      callerAgentVisibility: null,
      db,
      platform: 'feishu',
      userId: userA,
      workspaceId: ws1,
    });
    expect(explicitNullVisibility.map((a) => a.name)).toEqual(['Bot', 'Bot', 'Kai HR 测试']);

    // 5. Out-of-scope `callerAgentId` (another user's private agent or personal agent outside ws1)
    //    must fail closed to `'public'` instead of elevating via unscoped ID lookup!
    const outOfScopeCaller = await resolveFeishuMessageAuthors(privateSiblingMsg, {
      api: {} as any,
      applicationId: 'cli_ws1_pm',
      callerAgentId: 'agt_personal_a',
      db,
      platform: 'feishu',
      userId: userA,
      workspaceId: ws1,
    });
    expect(outOfScopeCaller.map((a) => a.name)).toEqual(['Bot', 'Bot', 'Kai HR 测试']);
  });

  it('enforces live visibility and soft-delete changes immediately without stale sibling cache', async () => {
    const items = [{ sender: { id: 'cli_ws1_hr', id_type: 'app_id', sender_type: 'app' } }];
    const ctx = {
      api: {} as any,
      applicationId: 'cli_ws1_pm',
      callerAgentId: 'agt_ws1_pm',
      db,
      platform: 'feishu' as const,
      userId: userA,
      workspaceId: ws1,
    };

    const before = await resolveFeishuMessageAuthors(items, ctx);
    expect(before[0].name).toBe('Kai HR 测试');

    // Flip sibling from public -> private (owned by userB): must hide immediately
    await db.update(agents).set({ visibility: 'private' }).where(eq(agents.id, 'agt_ws1_hr'));
    const afterPrivate = await resolveFeishuMessageAuthors(items, ctx);
    expect(afterPrivate[0].name).toBe('Bot');

    // Flip back to public, then soft-delete: must hide immediately
    await db
      .update(agents)
      .set({ isDeleted: true, visibility: 'public' })
      .where(eq(agents.id, 'agt_ws1_hr'));
    const afterDelete = await resolveFeishuMessageAuthors(items, ctx);
    expect(afterDelete[0].name).toBe('Bot');
  });
});
