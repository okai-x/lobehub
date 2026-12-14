'use client';

import { ICON_DISPLAY_SIZE, ICON_SIZE } from '@lobechat/const/iconSize';
import { formatNumber, formatUsageValue, formatUsd } from '@lobechat/utils';
import { Block, Button, Center, Flexbox, Icon, Input, Tabs, Tag, Text, toast } from '@lobehub/ui';
import { cssVar } from '@lobehub/ui/stylex/cssVar.stylex';
import * as stylex from '@stylexjs/stylex';
import { RefreshCw, Search, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useWorkspaceAwareNavigate } from '@/features/Workspace/useWorkspaceAwareNavigate';
import { useClientDataSWR } from '@/libs/swr';
import { lambdaClient } from '@/libs/trpc/client';
import type {
  OrgAdminDashboard,
  OrgBotRecord,
  OrgUserRecord,
} from '@/server/routers/lambda/orgAdmin';
import { useUserStore } from '@/store/user';
import { authSelectors, userProfileSelectors } from '@/store/user/selectors';

import BotLedger from './BotLedger';
import UserLedger from './UserLedger';

type LedgerTab = 'bots' | 'users';

const styles = stylex.create({
  card: {
    backgroundColor: cssVar.colorBgContainer,
    borderColor: cssVar.colorBorderSecondary,
    borderRadius: cssVar.borderRadiusLG,
    borderStyle: 'solid',
    borderWidth: 1,
    minWidth: 0,
    paddingBlock: 16,
    paddingInline: 18,
  },
  container: {
    height: '100%',
    overflowY: 'auto',
    width: '100%',
  },
  forbiddenBox: {
    maxWidth: 420,
    paddingBlock: 32,
    paddingInline: 24,
    textAlign: 'center',
  },
  header: {
    borderBlockEndColor: cssVar.colorBorderSecondary,
    borderBlockEndStyle: 'solid',
    borderBlockEndWidth: 1,
    paddingBlockEnd: 20,
  },
  inner: {
    marginInline: 'auto',
    maxWidth: 1360,
    paddingBlock: 28,
    paddingInline: 24,
    width: '100%',
  },
  kpiGrid: {
    display: 'grid',
    gap: 12,
    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
    width: '100%',
  },
  kpiValue: {
    fontSize: 24,
    fontWeight: 600,
    lineHeight: 1.25,
  },
  ledgerSurface: {
    backgroundColor: cssVar.colorBgContainer,
    borderColor: cssVar.colorBorderSecondary,
    borderRadius: cssVar.borderRadiusLG,
    borderStyle: 'solid',
    borderWidth: 1,
    overflowX: 'auto',
    paddingBlock: 16,
    paddingInline: 18,
  },
  searchInput: {
    maxWidth: 360,
    minWidth: 240,
    width: '100%',
  },
});

const matchesQuery = (fields: Array<string | null | undefined>, query: string): boolean => {
  if (!query) return true;
  return fields.some((field) => field?.toLowerCase().includes(query));
};

const readErrorMessage = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
};

const AdminConsole = () => {
  const { t } = useTranslation('common');
  const navigate = useWorkspaceAwareNavigate();
  const [isAdmin, isUserStateInit, currentUserId] = useUserStore((s) => [
    authSelectors.isAdmin(s),
    s.isUserStateInit,
    userProfileSelectors.userId(s),
  ]);

  const [activeTab, setActiveTab] = useState<LedgerTab>('bots');
  const [search, setSearch] = useState('');
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const { data, error, isLoading, isValidating, mutate } = useClientDataSWR<OrgAdminDashboard>(
    isUserStateInit && isAdmin ? 'org-admin-dashboard' : null,
    () => lambdaClient.orgAdmin.dashboard.query().then((res) => res.data),
  );

  if (isUserStateInit && !isAdmin) {
    return (
      <Center height={'100%'} width={'100%'}>
        <Flexbox {...stylex.props(styles.forbiddenBox)} align={'center'} gap={14}>
          <Icon color={cssVar.colorWarning} icon={ShieldAlert} size={ICON_DISPLAY_SIZE.md} />
          <Text fontSize={20} weight={600}>
            {t('adminConsole.forbidden.title')}
          </Text>
          <Text type={'secondary'}>{t('adminConsole.forbidden.desc')}</Text>
          <Button type={'primary'} onClick={() => navigate('/', { escape: true })}>
            {t('adminConsole.forbidden.backHome')}
          </Button>
        </Flexbox>
      </Center>
    );
  }

  const query = search.trim().toLowerCase();
  const bots = data?.bots ?? [];
  const users = data?.users ?? [];
  const overview = data?.overview;

  const filteredBots = bots.filter((bot) =>
    matchesQuery(
      [
        bot.agentTitle,
        bot.agentId,
        bot.platform,
        bot.applicationId,
        bot.ownerName,
        bot.ownerEmail,
        bot.model,
        bot.provider,
        bot.runtimeStatus.status,
      ],
      query,
    ),
  );

  const filteredUsers = users.filter((user) =>
    matchesQuery([user.fullName, user.email, user.userId, user.role], query),
  );

  const patchBotCache = async (
    botProviderId: string,
    patch: Partial<Pick<OrgBotRecord, 'enabled' | 'runtimeStatus'>>,
  ) => {
    await mutate(
      (current) => {
        if (!current) return current;
        const nextBots = current.bots.map((item) =>
          item.botProviderId === botProviderId ? { ...item, ...patch } : item,
        );
        return {
          ...current,
          bots: nextBots,
          overview: {
            ...current.overview,
            activeBots: nextBots.filter((item) => item.enabled).length,
            connectedBots: nextBots.filter(
              (item) => item.enabled && item.runtimeStatus.status === 'connected',
            ).length,
          },
        };
      },
      { revalidate: false },
    );
  };

  const toggleBotEnabled = async (bot: OrgBotRecord, enabled: boolean) => {
    setBusyBotId(bot.botProviderId);
    try {
      const res = await lambdaClient.orgAdmin.setBotEnabled.mutate({
        botProviderId: bot.botProviderId,
        enabled,
      });
      await patchBotCache(bot.botProviderId, {
        enabled: res.data.enabled,
        runtimeStatus: res.data.runtimeStatus,
      });
      toast.success(
        t(
          enabled
            ? res.data?.outcome === 'queued'
              ? 'adminConsole.toast.botEnableQueued'
              : 'adminConsole.toast.botEnabled'
            : 'adminConsole.toast.botDisabled',
        ),
      );
    } catch (err) {
      toast.error(t('adminConsole.error.actionFailed', { message: readErrorMessage(err) }));
      await mutate();
    } finally {
      setBusyBotId(null);
    }
  };

  const reconnectBot = async (bot: OrgBotRecord) => {
    setBusyBotId(bot.botProviderId);
    try {
      const res = await lambdaClient.orgAdmin.reconnectBot.mutate({
        botProviderId: bot.botProviderId,
      });
      await patchBotCache(bot.botProviderId, {
        runtimeStatus: res.data.runtimeStatus,
      });
      toast.success(
        t(
          res.data?.outcome === 'queued'
            ? 'adminConsole.toast.botReconnectQueued'
            : 'adminConsole.toast.botReconnected',
        ),
      );
    } catch (err) {
      toast.error(t('adminConsole.error.actionFailed', { message: readErrorMessage(err) }));
      await mutate();
    } finally {
      setBusyBotId(null);
    }
  };

  const setUserRole = async (user: OrgUserRecord, role: 'admin' | 'user') => {
    setBusyUserId(user.userId);
    try {
      await lambdaClient.orgAdmin.setUserRole.mutate({ role, userId: user.userId });
      toast.success(t('adminConsole.toast.roleUpdated'));
    } catch (err) {
      toast.error(t('adminConsole.error.actionFailed', { message: readErrorMessage(err) }));
    } finally {
      await mutate();
      setBusyUserId(null);
    }
  };

  const setUserBanned = async (user: OrgUserRecord, banned: boolean) => {
    setBusyUserId(user.userId);
    try {
      await lambdaClient.orgAdmin.setUserBanned.mutate({ banned, userId: user.userId });
      toast.success(
        t(banned ? 'adminConsole.toast.userBanned' : 'adminConsole.toast.userUnbanned'),
      );
    } catch (err) {
      toast.error(t('adminConsole.error.actionFailed', { message: readErrorMessage(err) }));
    } finally {
      await mutate();
      setBusyUserId(null);
    }
  };

  const totalTokens = (overview?.inputTokens ?? 0) + (overview?.outputTokens ?? 0);

  return (
    <div {...stylex.props(styles.container)}>
      <Flexbox {...stylex.props(styles.inner)} gap={20}>
        <Flexbox
          horizontal
          {...stylex.props(styles.header)}
          align={'flex-start'}
          gap={16}
          justify={'space-between'}
          wrap={'wrap'}
        >
          <Flexbox gap={8}>
            <Flexbox horizontal align={'center'} gap={10}>
              <Icon icon={ShieldCheck} size={ICON_SIZE.xxl} />
              <Text fontSize={22} weight={600}>
                {t('adminConsole.title')}
              </Text>
            </Flexbox>
            <Tag color={'blue'} size={'small'}>
              {t('adminConsole.privacyBadge')}
            </Tag>
          </Flexbox>
          <Button
            icon={RefreshCw}
            loading={isValidating}
            type={'default'}
            onClick={() => void mutate()}
          >
            {t('adminConsole.actions.refresh')}
          </Button>
        </Flexbox>

        {error && (
          <Block gap={8} padding={16} variant={'outlined'}>
            <Text type={'danger'}>{t('adminConsole.error.loadFailed')}</Text>
            <Text fontSize={12} type={'secondary'}>
              {readErrorMessage(error)}
            </Text>
          </Block>
        )}

        <div {...stylex.props(styles.kpiGrid)}>
          <Flexbox {...stylex.props(styles.card)} gap={6}>
            <Text fontSize={13} type={'secondary'}>
              {t('adminConsole.kpi.members')}
            </Text>
            <span {...stylex.props(styles.kpiValue)}>
              {overview ? formatNumber(overview.totalUsers) : '--'}
            </span>
            <Text fontSize={12} type={'secondary'}>
              {t('adminConsole.kpi.membersDetail', {
                banned: formatNumber(overview?.bannedUsers ?? 0),
              })}
            </Text>
          </Flexbox>

          <Flexbox {...stylex.props(styles.card)} gap={6}>
            <Text fontSize={13} type={'secondary'}>
              {t('adminConsole.kpi.bots')}
            </Text>
            <span {...stylex.props(styles.kpiValue)}>
              {overview ? formatNumber(overview.totalBots) : '--'}
            </span>
            <Text fontSize={12} type={'secondary'}>
              {t('adminConsole.kpi.botsDetail', {
                active: formatNumber(overview?.activeBots ?? 0),
                connected: formatNumber(overview?.connectedBots ?? 0),
              })}
            </Text>
          </Flexbox>

          <Flexbox {...stylex.props(styles.card)} gap={6}>
            <Text fontSize={13} type={'secondary'}>
              {t('adminConsole.kpi.topicsMessages')}
            </Text>
            <span {...stylex.props(styles.kpiValue)}>
              {overview ? formatNumber(overview.messageCount) : '--'}
            </span>
            <Text fontSize={12} type={'secondary'}>
              {t('adminConsole.kpi.topicsMessagesDetail', {
                messages: formatNumber(overview?.messageCount ?? 0),
                topics: formatNumber(overview?.topicCount ?? 0),
              })}
            </Text>
          </Flexbox>

          <Flexbox {...stylex.props(styles.card)} gap={6}>
            <Text fontSize={13} type={'secondary'}>
              {t('adminConsole.kpi.tokens')}
            </Text>
            <span {...stylex.props(styles.kpiValue)}>
              {overview ? formatUsageValue(totalTokens) : '--'}
            </span>
            <Text fontSize={12} type={'secondary'}>
              {t('adminConsole.kpi.tokensDetail', {
                input: formatUsageValue(overview?.inputTokens ?? 0),
                output: formatUsageValue(overview?.outputTokens ?? 0),
              })}
            </Text>
          </Flexbox>

          <Flexbox {...stylex.props(styles.card)} gap={6}>
            <Text fontSize={13} type={'secondary'}>
              {t('adminConsole.kpi.cost')}
            </Text>
            <span {...stylex.props(styles.kpiValue)}>
              {overview ? formatUsd(overview.costUsd) : '--'}
            </span>
            <Text fontSize={12} type={'secondary'}>
              {t('adminConsole.kpi.costDetail')}
            </Text>
          </Flexbox>
        </div>

        <Flexbox {...stylex.props(styles.ledgerSurface)} gap={16}>
          <Flexbox horizontal align={'center'} gap={12} justify={'space-between'} wrap={'wrap'}>
            <Tabs
              activeKey={activeTab}
              items={[
                {
                  key: 'bots',
                  label: t('adminConsole.tabs.bots', { count: filteredBots.length }),
                },
                {
                  key: 'users',
                  label: t('adminConsole.tabs.users', { count: filteredUsers.length }),
                },
              ]}
              onChange={(key) => setActiveTab(key as LedgerTab)}
            />
            <div {...stylex.props(styles.searchInput)}>
              <Input
                allowClear
                placeholder={t('adminConsole.searchPlaceholder')}
                prefix={<Icon icon={Search} size={ICON_SIZE.sm} />}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </Flexbox>

          {activeTab === 'bots' ? (
            <BotLedger
              bots={filteredBots}
              busyBotId={busyBotId}
              loading={isLoading || !isUserStateInit}
              onReconnect={reconnectBot}
              onToggleEnabled={toggleBotEnabled}
            />
          ) : (
            <UserLedger
              busyUserId={busyUserId}
              currentUserId={currentUserId}
              loading={isLoading || !isUserStateInit}
              users={filteredUsers}
              onSetBanned={setUserBanned}
              onSetRole={setUserRole}
            />
          )}
        </Flexbox>
      </Flexbox>
    </div>
  );
};

export default AdminConsole;
