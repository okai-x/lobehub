import { LarkApiClient } from '@lobechat/chat-adapter-feishu';
import { describe, expect, it, vi } from 'vitest';

import { FeishuMessageService } from './service';

describe('FeishuMessageService — doc-comment thread guards', () => {
  const docThreadId = 'feishu:doc:docx:doxcn123:comment:c_99';

  const makeService = () => {
    const api = new LarkApiClient('cli_app', 'sec', 'feishu');
    const spies = {
      getChatInfo: vi.spyOn(api, 'getChatInfo'),
      listMessages: vi.spyOn(api, 'listMessages'),
      replyMessage: vi.spyOn(api, 'replyMessage'),
      sendMessage: vi.spyOn(api, 'sendMessage'),
    };
    const service = new FeishuMessageService(api, 'feishu', {
      boundPlatformThreadId: docThreadId,
    });
    return { service, spies };
  };

  it('rejects sendMessage, readMessages, getChannelInfo, and replyToThread targeting a doc-comment thread without calling IM APIs', async () => {
    const { service, spies } = makeService();

    await expect(service.sendMessage({ channelId: docThreadId, content: 'hi' })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.sendMessage({ channelId: 'doxcn123', content: 'hi' })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.readMessages({ channelId: docThreadId })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.getChannelInfo({ channelId: docThreadId })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.replyToThread({ content: 'hi', threadId: docThreadId })).rejects.toThrow(
      /document comment thread/i,
    );

    expect(spies.sendMessage).not.toHaveBeenCalled();
    expect(spies.replyMessage).not.toHaveBeenCalled();
    expect(spies.listMessages).not.toHaveBeenCalled();
    expect(spies.getChatInfo).not.toHaveBeenCalled();
  });
});
