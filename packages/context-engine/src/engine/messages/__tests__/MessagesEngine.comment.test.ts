import { describe, expect, it } from 'vitest';

import type { UIChatMessage } from '@/types/index';

import { MessagesEngine } from '../MessagesEngine';
import type { MessagesEngineParams } from '../types';

const docCommentContext = {
  canReadHistory: false,
  documentComment: {
    fileToken: 'doxcn123',
    fileType: 'docx' as const,
    fileUrl: 'https://tenant.larksuite.com/docx/doxcn123',
  },
  platformName: 'Lark',
  supportsMarkdown: false,
};

const createParams = (overrides?: Partial<MessagesEngineParams>): MessagesEngineParams => ({
  botPlatformContext: docCommentContext,
  messages: [
    {
      content: 'Can you summarize this section?',
      createdAt: 1_700_000_000_000,
      id: 'msg-1',
      role: 'user',
      updatedAt: 1_700_000_000_000,
    } as UIChatMessage,
  ],
  model: 'claude-sonnet-5-5',
  provider: 'lobehub',
  systemRole: 'You are a helpful assistant.',
  ...overrides,
});

const systemOf = async (params: MessagesEngineParams) => {
  const result = await new MessagesEngine(params).process();
  return result.messages[0].content as string;
};

describe('MessagesEngine document comment readDocument gating', () => {
  it('includes lobe-message readDocument guidance when lobe-message with readDocument is enabled and FC is supported', async () => {
    const system = await systemOf(
      createParams({
        capabilities: { isCanUseFC: () => true },
        toolsConfig: {
          manifests: [
            {
              api: [{ description: 'Read a cloud doc', name: 'readDocument', parameters: {} }],
              identifier: 'lobe-message',
              meta: { title: 'Message' },
              type: 'builtin',
            },
          ],
          tools: ['lobe-message'],
        },
      }),
    );

    expect(system).toContain('<document_comment');
    expect(system).toContain('call `lobe-message` `readDocument` with the file link above');
  });

  it('omits readDocument guidance when lobe-message is not in the enabled tool set', async () => {
    const system = await systemOf(
      createParams({
        capabilities: { isCanUseFC: () => true },
        toolsConfig: { manifests: [], tools: [] },
      }),
    );

    expect(system).toContain('<document_comment');
    expect(system).not.toContain('readDocument');
  });

  it('omits readDocument guidance when lobe-message manifest does not expose readDocument', async () => {
    const system = await systemOf(
      createParams({
        capabilities: { isCanUseFC: () => true },
        toolsConfig: {
          manifests: [
            {
              api: [{ description: 'Read messages', name: 'readMessages', parameters: {} }],
              identifier: 'lobe-message',
              meta: { title: 'Message' },
              type: 'builtin',
            },
          ],
          tools: ['lobe-message'],
        },
      }),
    );

    expect(system).not.toContain('readDocument');
  });

  it('omits readDocument guidance when the model does not support function calling', async () => {
    const system = await systemOf(
      createParams({
        capabilities: { isCanUseFC: () => false },
        toolsConfig: {
          manifests: [
            {
              api: [{ description: 'Read a cloud doc', name: 'readDocument', parameters: {} }],
              identifier: 'lobe-message',
              meta: { title: 'Message' },
              type: 'builtin',
            },
          ],
          tools: ['lobe-message'],
        },
      }),
    );

    expect(system).not.toContain('readDocument');
  });
});
