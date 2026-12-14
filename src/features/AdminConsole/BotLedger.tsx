'use client';

import { formatNumber, formatUsageValue, formatUsd } from '@lobechat/utils';
import {
  Button,
  Empty,
  Flexbox,
  Switch,
  Table,
  type TableColumn,
  Tag,
  Text,
  Tooltip,
} from '@lobehub/ui';
import { cssVar } from '@lobehub/ui/stylex/cssVar.stylex';
import * as stylex from '@stylexjs/stylex';
import dayjs from 'dayjs';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import Avatar from '@/components/Avatar';
import CopyableLabel from '@/components/CopyableLabel';
import type { OrgBotRecord } from '@/server/routers/lambda/orgAdmin';

const styles = stylex.create({
  agentMeta: {
    minWidth: 0,
  },
  appId: {
    color: cssVar.colorTextSecondary,
    fontFamily: cssVar.fontFamilyCode,
    fontSize: 12,
    maxWidth: 200,
  },
  errorHint: {
    color: cssVar.colorError,
    fontSize: 12,
    maxWidth: 180,
  },
  idText: {
    fontFamily: cssVar.fontFamilyCode,
    fontSize: 12,
  },
});

const RUNTIME_STATUS_COLOR: Record<string, string> = {
  connected: 'success',
  connecting: 'processing',
  disconnected: 'default',
  dormant: 'warning',
  failed: 'error',
  queued: 'processing',
  sleeping: 'warning',
  starting: 'processing',
};

const RUNTIME_STATUS_KEY: Record<string, string> = {
  connected: 'adminConsole.runtimeStatus.connected',
  connecting: 'adminConsole.runtimeStatus.connecting',
  disconnected: 'adminConsole.runtimeStatus.disconnected',
  dormant: 'adminConsole.runtimeStatus.dormant',
  failed: 'adminConsole.runtimeStatus.failed',
  queued: 'adminConsole.runtimeStatus.queued',
  sleeping: 'adminConsole.runtimeStatus.sleeping',
  starting: 'adminConsole.runtimeStatus.starting',
};

export interface BotLedgerProps {
  bots: OrgBotRecord[];
  busyBotId: string | null;
  loading?: boolean;
  onReconnect: (bot: OrgBotRecord) => Promise<void>;
  onToggleEnabled: (bot: OrgBotRecord, enabled: boolean) => Promise<void>;
}

const BotLedger = ({ bots, busyBotId, loading, onReconnect, onToggleEnabled }: BotLedgerProps) => {
  const { t } = useTranslation('common');

  const columns: TableColumn<OrgBotRecord>[] = [
    {
      dataIndex: 'agentTitle',
      key: 'agent',
      render: (_value: unknown, record: OrgBotRecord) => {
        const title = record.agentTitle || t('adminConsole.bots.untitledAgent');
        return (
          <Flexbox horizontal align={'center'} gap={10}>
            <Avatar avatar={record.agentAvatar || undefined} name={title} size={32} title={title} />
            <Flexbox {...stylex.props(styles.agentMeta)} gap={2}>
              <Text ellipsis weight={500}>
                {title}
              </Text>
              <Text {...stylex.props(styles.idText)} ellipsis type={'secondary'}>
                {record.agentId}
              </Text>
            </Flexbox>
          </Flexbox>
        );
      },
      title: t('adminConsole.bots.columns.agent'),
    },
    {
      dataIndex: 'platform',
      key: 'platform',
      render: (_value: unknown, record: OrgBotRecord) => (
        <Flexbox align={'flex-start'} gap={4}>
          <Tag size={'small'}>{record.platform}</Tag>
          <CopyableLabel
            className={stylex.props(styles.appId).className}
            value={record.applicationId}
          />
        </Flexbox>
      ),
      title: t('adminConsole.bots.columns.platform'),
    },
    {
      dataIndex: 'ownerName',
      key: 'owner',
      render: (_value: unknown, record: OrgBotRecord) => (
        <Flexbox gap={2}>
          <Text ellipsis weight={500}>
            {record.ownerName || record.ownerEmail || record.ownerId}
          </Text>
          {record.ownerEmail && (
            <Text ellipsis fontSize={12} type={'secondary'}>
              {record.ownerEmail}
            </Text>
          )}
        </Flexbox>
      ),
      title: t('adminConsole.bots.columns.owner'),
    },
    {
      dataIndex: 'runtimeStatus',
      key: 'status',
      render: (_value: unknown, record: OrgBotRecord) => {
        const status = record.runtimeStatus.status;
        const isUnreported =
          record.enabled &&
          status === 'disconnected' &&
          !record.runtimeStatus.updatedAt &&
          record.runtimeStatus.errorCode !== 'status_unavailable';
        const labelKey = isUnreported
          ? 'adminConsole.runtimeStatus.unreported'
          : (RUNTIME_STATUS_KEY[status] ?? 'adminConsole.runtimeStatus.disconnected');
        const color = isUnreported ? 'warning' : (RUNTIME_STATUS_COLOR[status] ?? 'default');
        const errorMessage = record.runtimeStatus.errorMessage;
        const showErrorHint =
          Boolean(errorMessage) &&
          (status === 'failed' || record.runtimeStatus.errorCode === 'status_unavailable');
        return (
          <Flexbox align={'flex-start'} gap={4}>
            <Tag color={color} size={'small'}>
              {t(labelKey as 'adminConsole.runtimeStatus.connected')}
            </Tag>
            {showErrorHint && (
              <Tooltip title={errorMessage}>
                <Text {...stylex.props(styles.errorHint)} ellipsis>
                  {errorMessage}
                </Text>
              </Tooltip>
            )}
          </Flexbox>
        );
      },
      title: t('adminConsole.bots.columns.status'),
    },
    {
      dataIndex: 'model',
      key: 'model',
      render: (_value: unknown, record: OrgBotRecord) => (
        <Flexbox gap={2}>
          <Text ellipsis fontSize={13}>
            {record.model || '--'}
          </Text>
          {record.provider && (
            <Text ellipsis fontSize={12} type={'secondary'}>
              {record.provider}
            </Text>
          )}
        </Flexbox>
      ),
      title: t('adminConsole.bots.columns.model'),
    },
    {
      align: 'right',
      dataIndex: 'usage',
      key: 'usage',
      render: (_value: unknown, record: OrgBotRecord) => {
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
      title: t('adminConsole.bots.columns.usage'),
    },
    {
      dataIndex: 'lastActiveAt',
      key: 'lastActiveAt',
      render: (value: string) => (
        <Text fontSize={12} type={'secondary'}>
          {dayjs(value).format('YYYY-MM-DD HH:mm')}
        </Text>
      ),
      title: t('adminConsole.bots.columns.lastActive'),
    },
    {
      align: 'right',
      key: 'actions',
      render: (_value: unknown, record: OrgBotRecord) => {
        const isBusy = busyBotId === record.botProviderId;
        return (
          <Flexbox horizontal align={'center'} gap={8} justify={'flex-end'}>
            <Switch
              aria-label={`toggle-${record.botProviderId}`}
              disabled={isBusy}
              loading={isBusy}
              size={'small'}
              value={record.enabled}
              onChange={(checked) => void onToggleEnabled(record, checked)}
            />
            <Button
              disabled={!record.enabled || isBusy}
              icon={RefreshCw}
              loading={isBusy}
              size={'small'}
              type={'default'}
              onClick={() => void onReconnect(record)}
            >
              {t('adminConsole.actions.reconnect')}
            </Button>
          </Flexbox>
        );
      },
      title: t('adminConsole.bots.columns.actions'),
    },
  ];

  if (!loading && bots.length === 0) {
    return <Empty description={t('adminConsole.bots.empty')} />;
  }

  return (
    <Table<OrgBotRecord>
      columns={columns}
      dataSource={bots}
      loading={loading}
      pagination={{ hideOnSinglePage: true, pageSize: 20 }}
      rowKey={'botProviderId'}
      size={'middle'}
    />
  );
};

export default BotLedger;
