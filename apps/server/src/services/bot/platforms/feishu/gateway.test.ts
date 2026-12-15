import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FeishuWSConnection } from './gateway';

// ---- Mock @larksuiteoapi/node-sdk ----

const mockStart = vi.fn().mockResolvedValue(undefined);
const mockClose = vi.fn();
let capturedEventHandlers: Record<string, (...args: any[]) => any> = {};

vi.mock('@larksuiteoapi/node-sdk', () => {
  class MockEventDispatcher {
    register(handles: Record<string, (...args: any[]) => any>) {
      capturedEventHandlers = { ...capturedEventHandlers, ...handles };
      return this;
    }
  }

  class MockWSClient {
    close = mockClose;
    start = mockStart;
    constructor() {}
  }

  return {
    Domain: { Feishu: 0, Lark: 1 },
    EventDispatcher: MockEventDispatcher,
    LoggerLevel: { info: 3 },
    WSClient: MockWSClient,
  };
});

// ---- Tests ----

describe('FeishuWSConnection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedEventHandlers = {};
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function createConnection() {
    return new FeishuWSConnection({
      appId: 'cli_test',
      appSecret: 'test_secret',
      domain: 'feishu',
      webhookUrl: 'http://localhost:3000/api/agent/webhooks/feishu/test_app',
    });
  }

  describe('start', () => {
    it('should call WSClient.start with EventDispatcher', async () => {
      const conn = createConnection();
      await conn.start();

      expect(mockStart).toHaveBeenCalledWith(
        expect.objectContaining({ eventDispatcher: expect.any(Object) }),
      );
    });

    it('should register im.message.receive_v1 and drive.notice.comment_add_v1 handlers', async () => {
      const conn = createConnection();
      await conn.start();

      expect(capturedEventHandlers['im.message.receive_v1']).toBeTypeOf('function');
      expect(capturedEventHandlers['drive.notice.comment_add_v1']).toBeTypeOf('function');
    });

    it('forwards drive.notice.comment_add_v1 events to the webhook URL', async () => {
      const conn = createConnection();
      await conn.start();

      const commentData = {
        comment_id: 'c_1',
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: { open_id: 'ou_alice' },
          notice_type: 'add_comment',
        },
        reply_id: 'r_1',
      };
      await capturedEventHandlers['drive.notice.comment_add_v1'](commentData);

      expect(fetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/agent/webhooks/feishu/test_app',
        expect.objectContaining({ method: 'POST' }),
      );
      const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
      expect(body).toEqual({
        event: commentData,
        header: { event_type: 'drive.notice.comment_add_v1' },
        schema: '2.0',
      });
    });
  });

  describe('event forwarding', () => {
    const appUrl = 'https://public.example.com';
    it.each([
      {
        destination: 'http://localhost:3210',
        internalUrl: 'http://localhost:3210/',
        platform: 'lark',
      },
      {
        destination: 'http://localhost:3210',
        internalUrl: 'http://localhost:3210',
        platform: 'feishu',
      },
      { destination: appUrl, internalUrl: undefined, platform: 'lark' },
    ])('posts $platform events to $destination', async ({ destination, internalUrl, platform }) => {
      vi.stubEnv('APP_URL', appUrl);
      vi.stubEnv('INTERNAL_APP_URL', internalUrl);
      vi.stubEnv('DISABLE_REDIS', '1');
      // The app environment is read when its module is imported.
      vi.resetModules();
      const { Chat } = await import('chat');
      vi.spyOn(Chat.prototype, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(Chat.prototype, 'shutdown').mockResolvedValue(undefined);
      const { FeishuClientFactory } = await import('./client');
      const client = new FeishuClientFactory().createClient(
        {
          applicationId: 'cli_test',
          credentials: { appSecret: 'test_secret', verificationToken: 'test_token' },
          platform,
          settings: { connectionMode: 'websocket' },
        },
        { appUrl },
      );
      await client.start();

      const eventData = {
        message: {
          chat_id: 'oc_test',
          content: '{"text":"hello"}',
          message_type: 'text',
        },
        sender: { sender_id: { open_id: 'ou_test' } },
      };

      try {
        await capturedEventHandlers['im.message.receive_v1'](eventData);
      } finally {
        await client.stop();
      }

      expect(fetch).toHaveBeenCalledWith(
        `${destination}/api/agent/webhooks/${platform}/cli_test`,
        expect.objectContaining({
          body: expect.any(String),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST',
        }),
      );

      const fetchCall = vi.mocked(fetch).mock.calls[0];
      const body = JSON.parse(fetchCall[1]!.body as string);
      expect(body.schema).toBe('2.0');
      expect(body.header).toEqual({ event_type: 'im.message.receive_v1', token: 'test_token' });
      expect(body.event).toEqual(eventData);
    });
  });

  describe('close', () => {
    it('should call wsClient.close()', async () => {
      const conn = createConnection();
      await conn.start();

      conn.close();
      expect(mockClose).toHaveBeenCalledWith({ force: true });
    });

    it('should be safe to call close() without starting', () => {
      const conn = createConnection();
      conn.close(); // Should not throw
    });
  });
});
