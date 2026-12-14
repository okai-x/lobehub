'use client';

import { formatNumber, formatUsageValue, formatUsd } from '@lobechat/utils';
import {
  Button,
  confirmModal,
  Empty,
  Flexbox,
  Table,
  type TableColumn,
  Tag,
  Text,
} from '@lobehub/ui';
import dayjs from 'dayjs';
import { useTranslation } from 'react-i18next';

import Avatar from '@/components/Avatar';
import type { OrgUserRecord } from '@/server/routers/lambda/orgAdmin';

export interface UserLedgerProps {
  busyUserId: string | null;
  currentUserId?: string;
  loading?: boolean;
  onSetBanned: (user: OrgUserRecord, banned: boolean) => Promise<void>;
  onSetRole: (user: OrgUserRecord, role: 'admin' | 'user') => Promise<void>;
  users: OrgUserRecord[];
}

const UserLedger = ({
  busyUserId,
  currentUserId,
  loading,
  onSetBanned,
  onSetRole,
  users,
}: UserLedgerProps) => {
  const { t } = useTranslation('common');

  const requestRoleChange = (user: OrgUserRecord, nextRole: 'admin' | 'user') => {
    const displayName = user.fullName || user.email || user.userId;
    const isGrant = nextRole === 'admin';
    confirmModal({
      cancelText: t('cancel'),
      content: t(
        isGrant
          ? 'adminConsole.actions.grantAdminConfirmContent'
          : 'adminConsole.actions.revokeAdminConfirmContent',
        { name: displayName },
      ),
      okButtonProps: { danger: !isGrant },
      okText: t(isGrant ? 'adminConsole.actions.grantAdmin' : 'adminConsole.actions.revokeAdmin'),
      onOk: () => onSetRole(user, nextRole),
      title: t(
        isGrant
          ? 'adminConsole.actions.grantAdminConfirmTitle'
          : 'adminConsole.actions.revokeAdminConfirmTitle',
      ),
    });
  };

  const requestBanChange = (user: OrgUserRecord, banned: boolean) => {
    const displayName = user.fullName || user.email || user.userId;
    confirmModal({
      cancelText: t('cancel'),
      content: t(
        banned
          ? 'adminConsole.actions.banConfirmContent'
          : 'adminConsole.actions.unbanConfirmContent',
        { name: displayName },
      ),
      okButtonProps: { danger: banned },
      okText: t(banned ? 'adminConsole.actions.ban' : 'adminConsole.actions.unban'),
      onOk: () => onSetBanned(user, banned),
      title: t(
        banned ? 'adminConsole.actions.banConfirmTitle' : 'adminConsole.actions.unbanConfirmTitle',
      ),
    });
  };

  const columns: TableColumn<OrgUserRecord>[] = [
    {
      dataIndex: 'fullName',
      key: 'member',
      render: (_value: unknown, record: OrgUserRecord) => {
        const displayName = record.fullName || record.email || record.userId;
        return (
          <Flexbox horizontal align={'center'} gap={10}>
            <Avatar
              avatar={record.avatar || undefined}
              name={displayName}
              size={32}
              title={displayName}
            />
            <Flexbox gap={2}>
              <Text ellipsis weight={500}>
                {displayName}
              </Text>
              {record.email && (
                <Text ellipsis fontSize={12} type={'secondary'}>
                  {record.email}
                </Text>
              )}
            </Flexbox>
          </Flexbox>
        );
      },
      title: t('adminConsole.users.columns.member'),
    },
    {
      dataIndex: 'role',
      key: 'role',
      render: (_value: unknown, record: OrgUserRecord) => {
        if (record.immutableAdmin) {
          return (
            <Tag color={'gold'} size={'small'}>
              {t('adminConsole.users.role.immutableAdmin')}
            </Tag>
          );
        }
        if (record.nativeAdmin) {
          return (
            <Tag color={'purple'} size={'small'}>
              {t('adminConsole.users.role.nativeAdmin')}
            </Tag>
          );
        }
        if (record.role === 'admin') {
          return (
            <Tag color={'blue'} size={'small'}>
              {t('adminConsole.users.role.admin')}
            </Tag>
          );
        }
        return <Tag size={'small'}>{t('adminConsole.users.role.user')}</Tag>;
      },
      title: t('adminConsole.users.columns.role'),
    },
    {
      dataIndex: 'banned',
      key: 'status',
      render: (banned: boolean) => (
        <Tag color={banned ? 'error' : 'success'} size={'small'}>
          {t(banned ? 'adminConsole.users.status.banned' : 'adminConsole.users.status.active')}
        </Tag>
      ),
      title: t('adminConsole.users.columns.status'),
    },
    {
      dataIndex: 'agentCount',
      key: 'assets',
      render: (_value: unknown, record: OrgUserRecord) => (
        <Text fontSize={13}>
          {t('adminConsole.users.assets', {
            agents: formatNumber(record.agentCount),
            bots: formatNumber(record.botCount),
          })}
        </Text>
      ),
      title: t('adminConsole.users.columns.assets'),
    },
    {
      align: 'right',
      dataIndex: 'usage',
      key: 'usage',
      render: (_value: unknown, record: OrgUserRecord) => {
        const totalTokens = record.usage.inputTokens + record.usage.outputTokens;
        return (
          <Flexbox align={'flex-end'} gap={2}>
            <Text fontSize={13} weight={500}>
              {formatUsd(record.usage.costUsd)} · {formatUsageValue(totalTokens)}
            </Text>
            <Text fontSize={12} type={'secondary'}>
              {t('adminConsole.usageSummary', {
                messages: formatNumber(record.usage.messageCount),
                topics: formatNumber(record.usage.topicCount),
              })}
            </Text>
          </Flexbox>
        );
      },
      title: t('adminConsole.users.columns.usage'),
    },
    {
      dataIndex: 'lastActiveAt',
      key: 'activity',
      render: (_value: unknown, record: OrgUserRecord) => (
        <Flexbox gap={2}>
          <Text fontSize={12}>{dayjs(record.lastActiveAt).format('YYYY-MM-DD HH:mm')}</Text>
          <Text fontSize={12} type={'secondary'}>
            {t('adminConsole.users.joined', {
              date: dayjs(record.createdAt).format('YYYY-MM-DD'),
            })}
          </Text>
        </Flexbox>
      ),
      title: t('adminConsole.users.columns.activity'),
    },
    {
      align: 'right',
      key: 'actions',
      render: (_value: unknown, record: OrgUserRecord) => {
        const isSelf = Boolean(currentUserId && record.userId === currentUserId);
        const roleLocked = isSelf || record.immutableAdmin || record.nativeAdmin;
        const banLocked = isSelf || (!record.banned && record.immutableAdmin);
        const isBusy = busyUserId === record.userId;
        const hasAdminRole = record.role === 'admin';
        const nextRole: 'admin' | 'user' = hasAdminRole ? 'user' : 'admin';

        return (
          <Flexbox horizontal align={'center'} gap={8} justify={'flex-end'}>
            <Button
              disabled={roleLocked || isBusy || (nextRole === 'admin' && record.banned)}
              size={'small'}
              type={'default'}
              onClick={() => requestRoleChange(record, nextRole)}
            >
              {t(
                hasAdminRole
                  ? 'adminConsole.actions.revokeAdmin'
                  : 'adminConsole.actions.grantAdmin',
              )}
            </Button>
            <Button
              danger={!record.banned}
              disabled={banLocked || isBusy}
              size={'small'}
              type={'default'}
              onClick={() => requestBanChange(record, !record.banned)}
            >
              {t(record.banned ? 'adminConsole.actions.unban' : 'adminConsole.actions.ban')}
            </Button>
          </Flexbox>
        );
      },
      title: t('adminConsole.users.columns.actions'),
    },
  ];

  if (!loading && users.length === 0) {
    return <Empty description={t('adminConsole.users.empty')} />;
  }

  return (
    <Table<OrgUserRecord>
      columns={columns}
      dataSource={users}
      loading={loading}
      pagination={{ hideOnSinglePage: true, pageSize: 20 }}
      rowKey={'userId'}
      size={'middle'}
    />
  );
};

export default UserLedger;
