import { createModal } from '@lobehub/ui';
import { lazy, Suspense } from 'react';

const AgentSkillDetail = lazy(() => import('@/features/AgentSkillDetail'));

export const openAgentSkillDetailModal = (skillId: string, title: string) =>
  createModal({
    content: (
      <Suspense fallback={<div style={{ height: '100%' }} />}>
        <AgentSkillDetail skillId={skillId} />
      </Suspense>
    ),
    footer: null,
    styles: { content: { height: 'calc(100dvh - 200px)', overflow: 'hidden', padding: 0 } },
    title,
    width: 960,
  });
