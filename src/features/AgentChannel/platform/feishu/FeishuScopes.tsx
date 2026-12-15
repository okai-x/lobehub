'use client';

import { Alert, Button, Flexbox, Table, type TableColumn, Tag, Text } from '@lobehub/ui';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import type { PlatformSettingsFieldExtrasProps } from '@/features/AgentSetting/AgentChannel/types';
import type {
  FeishuScopeRow,
  FeishuScopeStatus,
} from '@/server/services/bot/platforms/feishu/scopes';
import { useAgentStore } from '@/store/agent';
import { feishuScopeReportKey } from '@/store/agent/slices/bot/projection';

const STATUS_COLOR: Record<FeishuScopeStatus, string> = {
  granted: 'success',
  missing: 'error',
  pending: 'warning',
  unknown: 'warning',
};

/**
 * The app's scopes, under the "Extra scopes" setting of a saved Feishu / Lark bot: each scope
 * LobeHub calls with and each extra one the owner listed, with whether the app holds it, and a
 * link to the developer console with the missing ones filled in. Lark has no API that adds a
 * scope, so the link is as far as the page can take it.
 *
 * It reads what is saved, so the check follows the saved extras and runs again after a save.
 * The report lives in the agent store's bot slice (`useFetchFeishuScopeReport`).
 */
export const FeishuScopes = memo<PlatformSettingsFieldExtrasProps>(
  ({ botId, platformId, savedValue }) => {
    const { t: _t } = useTranslation('agent');
    const t = _t as (key: string, options?: Record<string, unknown>) => string;

    const params = botId
      ? { botId, extraScopes: Array.isArray(savedValue) ? savedValue.join(',') : '' }
      : null;
    const { error, isValidating, revalidate } = useAgentStore((s) => s.useFetchFeishuScopeReport)(
      params,
    );
    const data = useAgentStore((s) =>
      params ? s.feishuScopeReportMap[feishuScopeReportKey(params)] : undefined,
    );

    // A bot that is not saved yet has nothing to read with.
    if (!botId) return null;

    const columns: TableColumn<FeishuScopeRow>[] = [
      {
        dataIndex: 'scope',
        key: 'scope',
        render: (_, row) => <Text code>{row.scope}</Text>,
        title: t('channel.feishu.scopes.column.scope'),
      },
      {
        key: 'source',
        render: (_, row) => (
          <Text style={{ whiteSpace: 'nowrap' }}>
            {t(`channel.feishu.scopes.source.${row.source}`)}
          </Text>
        ),
        title: t('channel.feishu.scopes.column.source'),
        width: 96,
      },
      {
        key: 'status',
        render: (_, row) => (
          <Tag color={STATUS_COLOR[row.status]} size={'small'}>
            {t(`channel.feishu.scopes.status.${row.status}`)}
          </Tag>
        ),
        title: t('channel.feishu.scopes.column.status'),
        width: 112,
      },
      {
        key: 'reason',
        render: (_, row) => (
          <Text fontSize={12} type={'secondary'}>
            {row.reason ??
              t(
                row.status === 'unknown'
                  ? 'channel.feishu.scopes.unknownReason'
                  : 'channel.feishu.scopes.customReason',
              )}
          </Text>
        ),
        title: t('channel.feishu.scopes.column.reason'),
      },
    ];

    const applyUrl = data?.applyUrl;
    const applyCount = data?.status === 'read' ? data.missing.length : undefined;

    return (
      <Flexbox gap={12} style={{ marginBlockEnd: 12 }}>
        <Flexbox horizontal align={'center'} gap={8} justify={'space-between'} wrap={'wrap'}>
          <Flexbox gap={2}>
            <Text weight={500}>{t('channel.feishu.scopes.title')}</Text>
            <Text fontSize={12} type={'secondary'}>
              {t('channel.feishu.scopes.desc')}
            </Text>
          </Flexbox>
          <Flexbox horizontal gap={8}>
            {applyUrl && (
              <Button
                href={applyUrl}
                icon={<ExternalLink size={'1em'} />}
                rel={'noopener noreferrer'}
                target={'_blank'}
                type={'primary'}
              >
                {t(
                  platformId === 'lark'
                    ? 'channel.feishu.scopes.applyLark'
                    : 'channel.feishu.scopes.applyFeishu',
                  { count: applyCount ?? 1 },
                )}
              </Button>
            )}
            <Button
              icon={<RefreshCw size={'1em'} />}
              loading={isValidating}
              onClick={() => void revalidate()}
            >
              {t('channel.feishu.scopes.refresh')}
            </Button>
          </Flexbox>
        </Flexbox>

        {!!error && (
          <Alert
            showIcon
            description={error instanceof Error ? error.message : String(error)}
            title={t('channel.feishu.scopes.loadFailed')}
            type={'error'}
          />
        )}

        {data?.status === 'unreadable' && (
          <Alert
            showIcon
            description={data.detail}
            title={t(`channel.feishu.scopes.unreadable.${data.reason}`)}
            type={data.reason === 'platform' ? 'error' : 'warning'}
          />
        )}

        {data?.status === 'read' && data.pending.length > 0 && (
          <Alert
            showIcon
            title={t('channel.feishu.scopes.pendingHint', { count: data.pending.length })}
            type={'warning'}
          />
        )}

        {data?.status === 'read' && data.unknown.length > 0 && (
          <Alert
            showIcon
            title={t('channel.feishu.scopes.unknownHint', { count: data.unknown.length })}
            type={'warning'}
          />
        )}

        {data?.status === 'read' &&
          data.missing.length === 0 &&
          data.pending.length === 0 &&
          data.unknown.length === 0 && (
            <Alert showIcon title={t('channel.feishu.scopes.allGranted')} type={'success'} />
          )}

        {(data?.status === 'read' || (!data && !error)) && (
          <Table<FeishuScopeRow>
            columns={columns}
            dataSource={data?.status === 'read' ? data.rows : []}
            loading={!data && !error}
            pagination={false}
            rowKey={'scope'}
            size={'small'}
          />
        )}
      </Flexbox>
    );
  },
);

FeishuScopes.displayName = 'FeishuScopes';
