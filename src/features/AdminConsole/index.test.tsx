// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgAdminDashboard } from '@/server/routers/lambda/orgAdmin';

const {
  mockConfirmModal,
  mockDashboardQuery,
  mockMutate,
  mockNavigate,
  mockReconnectBot,
  mockSetBotEnabled,
  mockSetUserBanned,
  mockSetUserRole,
  mockToastError,
  mockToastSuccess,
  mockUserStoreState,
} = vi.hoisted(() => ({
  mockConfirmModal: vi.fn(),
  mockDashboardQuery: vi.fn(),
  mockMutate: vi.fn(async () => {}),
  mockNavigate: vi.fn(),
  mockReconnectBot: vi.fn(),
  mockSetBotEnabled: vi.fn(),
  mockSetUserBanned: vi.fn(),
  mockSetUserRole: vi.fn(),
  mockToastError: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockUserStoreState: {
    isAdmin: true,
    isUserStateInit: true,
    user: { id: 'admin-1' },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('@/features/Workspace/useWorkspaceAwareNavigate', () => ({
  useWorkspaceAwareNavigate: () => mockNavigate,
}));

vi.mock('@/store/user', () => ({
  useUserStore: (selector: (s: typeof mockUserStoreState) => unknown) =>
    selector(mockUserStoreState),
}));

vi.mock('@/store/user/selectors', () => ({
  authSelectors: {
    isAdmin: (s: typeof mockUserStoreState) => Boolean(s.isAdmin),
  },
  userProfileSelectors: {
    userId: (s: typeof mockUserStoreState) => s.user?.id,
  },
}));

vi.mock('@/libs/trpc/client', () => ({
  lambdaClient: {
    orgAdmin: {
      dashboard: { query: mockDashboardQuery },
      reconnectBot: { mutate: mockReconnectBot },
      setBotEnabled: { mutate: mockSetBotEnabled },
      setUserBanned: { mutate: mockSetUserBanned },
      setUserRole: { mutate: mockSetUserRole },
    },
  },
}));

let mockSwrData: OrgAdminDashboard | undefined;

vi.mock('@/libs/swr', () => ({
  useClientDataSWR: (key: string | null) => ({
    data: key ? mockSwrData : undefined,
    error: undefined,
    isLoading: false,
    isValidating: false,
    mutate: mockMutate,
  }),
}));

vi.mock('@/components/Avatar', () => ({
  default: ({ name }: { name?: string }) => <span data-name={name} data-testid="avatar" />,
}));

vi.mock('@/components/CopyableLabel', () => ({
  default: ({ value }: { value?: string | null }) => <span>{value}</span>,
}));

vi.mock('@lobehub/ui', () => ({
  Block: ({ children }: any) => <div>{children}</div>,
  Button: ({ children, disabled, onClick }: any) => (
    <button disabled={disabled} type="button" onClick={onClick}>
      {children}
    </button>
  ),
  Center: ({ children }: any) => <div>{children}</div>,
  Empty: ({ description }: any) => <div>{description}</div>,
  Flexbox: ({ children }: any) => <div>{children}</div>,
  Icon: () => <span />,
  Input: ({ onChange, placeholder, value }: any) => (
    <input placeholder={placeholder} value={value} onChange={onChange} />
  ),
  Switch: ({ 'aria-label': ariaLabel, disabled, onChange, value }: any) => (
    <input
      aria-label={ariaLabel}
      checked={Boolean(value)}
      disabled={disabled}
      type="checkbox"
      onChange={(e) => onChange?.(e.target.checked)}
    />
  ),
  Table: ({ columns, dataSource, rowKey }: any) => (
    <table>
      <thead>
        <tr>
          {columns.map((col: any) => (
            <th key={col.key}>{col.title}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {dataSource.map((record: any) => (
          <tr key={record[rowKey]}>
            {columns.map((col: any) => (
              <td key={col.key}>
                {col.render ? col.render(record[col.dataIndex], record) : record[col.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
  Tabs: ({ activeKey, items, onChange }: any) => (
    <div role="tablist">
      {items.map((item: any) => (
        <button
          aria-selected={activeKey === item.key}
          key={item.key}
          role="tab"
          type="button"
          onClick={() => onChange(item.key)}
        >
          {item.label}
        </button>
      ))}
    </div>
  ),
  Tag: ({ children }: any) => <span>{children}</span>,
  Text: ({ children }: any) => <span>{children}</span>,
  Tooltip: ({ children, title }: any) => <span title={title}>{children}</span>,
  confirmModal: mockConfirmModal,
  toast: {
    error: mockToastError,
    success: mockToastSuccess,
  },
}));

const { default: AdminConsole } = await import('./index');

const sampleDashboard: OrgAdminDashboard = {
  bots: [
    {
      agentAvatar: null,
      agentId: 'agt-1',
      agentTitle: 'Lark Support',
      applicationId: 'cli_support',
      botProviderId: 'bot-1',
      enabled: true,
      lastActiveAt: '2026-12-10T10:00:00.000Z',
      model: 'claude-3-7-sonnet',
      ownerEmail: 'founder@pranalab.ai',
      ownerId: 'admin-1',
      ownerName: 'Founder',
      platform: 'feishu',
      provider: 'anthropic',
      runtimeStatus: {
        applicationId: 'cli_support',
        platform: 'feishu',
        status: 'connected',
        updatedAt: 100,
      },
      usage: {
        costUsd: 1.25,
        inputTokens: 1200,
        messageCount: 15,
        outputTokens: 800,
        topicCount: 3,
      },
    },
    {
      agentAvatar: null,
      agentId: 'agt-2',
      agentTitle: 'Ops Alert',
      applicationId: 'cli_ops',
      botProviderId: 'bot-2',
      enabled: false,
      lastActiveAt: '2026-12-09T09:00:00.000Z',
      model: 'gpt-4o',
      ownerEmail: 'bob@pranalab.ai',
      ownerId: 'user-2',
      ownerName: 'Bob',
      platform: 'feishu',
      provider: 'openai',
      runtimeStatus: {
        applicationId: 'cli_ops',
        errorMessage: 'WebSocket handshake failed',
        platform: 'feishu',
        status: 'failed',
        updatedAt: 50,
      },
      usage: {
        costUsd: 0.25,
        inputTokens: 300,
        messageCount: 5,
        outputTokens: 200,
        topicCount: 1,
      },
    },
  ],
  overview: {
    activeBots: 1,
    bannedUsers: 0,
    connectedBots: 1,
    costUsd: 1.5,
    inputTokens: 1500,
    messageCount: 20,
    outputTokens: 1000,
    topicCount: 4,
    totalBots: 2,
    totalUsers: 2,
  },
  users: [
    {
      agentCount: 2,
      avatar: null,
      banned: false,
      botCount: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      email: 'founder@pranalab.ai',
      fullName: 'Founder',
      immutableAdmin: true,
      isAdmin: true,
      lastActiveAt: '2026-12-10T10:00:00.000Z',
      nativeAdmin: false,
      role: 'admin',
      usage: {
        costUsd: 1.25,
        inputTokens: 1200,
        messageCount: 15,
        outputTokens: 800,
        topicCount: 3,
      },
      userId: 'admin-1',
    },
    {
      agentCount: 1,
      avatar: null,
      banned: false,
      botCount: 1,
      createdAt: '2026-02-01T00:00:00.000Z',
      email: 'bob@pranalab.ai',
      fullName: 'Bob',
      immutableAdmin: false,
      isAdmin: false,
      lastActiveAt: '2026-12-09T09:00:00.000Z',
      nativeAdmin: false,
      role: 'user',
      usage: {
        costUsd: 0.25,
        inputTokens: 300,
        messageCount: 5,
        outputTokens: 200,
        topicCount: 1,
      },
      userId: 'user-2',
    },
  ],
};

describe('AdminConsole', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserStoreState.isAdmin = true;
    mockUserStoreState.isUserStateInit = true;
    mockUserStoreState.user = { id: 'admin-1' };
    mockSwrData = sampleDashboard;
    mockSetBotEnabled.mockResolvedValue({
      data: {
        enabled: false,
        runtimeStatus: {
          applicationId: 'cli_support',
          platform: 'feishu',
          status: 'disconnected',
          updatedAt: 200,
        },
      },
      success: true,
    });
    mockReconnectBot.mockResolvedValue({
      data: {
        outcome: 'started',
        runtimeStatus: {
          applicationId: 'cli_support',
          platform: 'feishu',
          status: 'connected',
          updatedAt: 300,
        },
      },
      success: true,
    });
    mockSetUserRole.mockResolvedValue({ success: true });
    mockSetUserBanned.mockResolvedValue({ success: true });
    mockConfirmModal.mockImplementation(({ onOk }: { onOk: () => Promise<void> }) => {
      void onOk();
    });
  });

  it('renders 403 fallback for non-admin users and navigates back home', () => {
    mockUserStoreState.isAdmin = false;

    render(<AdminConsole />);

    expect(screen.getByText('adminConsole.forbidden.title')).toBeTruthy();
    fireEvent.click(screen.getByText('adminConsole.forbidden.backHome'));
    expect(mockNavigate).toHaveBeenCalledWith('/', { escape: true });
  });

  it('renders KPI cards, privacy badge, BotLedger, and filters bots by search query', () => {
    render(<AdminConsole />);

    expect(screen.getByText('adminConsole.title')).toBeTruthy();
    expect(screen.getByText('adminConsole.privacyBadge')).toBeTruthy();
    expect(screen.getByText('$1.50')).toBeTruthy();
    expect(screen.getByText('Lark Support')).toBeTruthy();
    expect(screen.getByText('Ops Alert')).toBeTruthy();
    expect(screen.getByText('WebSocket handshake failed')).toBeTruthy();

    const searchInput = screen.getByPlaceholderText('adminConsole.searchPlaceholder');
    fireEvent.change(searchInput, { target: { value: 'cli_ops' } });

    expect(screen.queryByText('Lark Support')).toBeNull();
    expect(screen.getByText('Ops Alert')).toBeTruthy();
  });

  it('toggles bot enabled state and reconnects an enabled bot', async () => {
    render(<AdminConsole />);

    fireEvent.click(screen.getByLabelText('toggle-bot-1'));
    await waitFor(() => {
      expect(mockSetBotEnabled).toHaveBeenCalledWith({ botProviderId: 'bot-1', enabled: false });
      expect(mockMutate).toHaveBeenCalledWith(expect.any(Function), { revalidate: false });
    });

    const reconnectButtons = screen.getAllByText('adminConsole.actions.reconnect');
    fireEvent.click(reconnectButtons[0]);
    await waitFor(() => {
      expect(mockReconnectBot).toHaveBeenCalledWith({ botProviderId: 'bot-1' });
    });
    expect((reconnectButtons[1] as HTMLButtonElement).disabled).toBe(true);
  });

  it('switches to UserLedger, disables protected actions, and confirms role and ban mutations', async () => {
    render(<AdminConsole />);

    fireEvent.click(screen.getByRole('tab', { name: /adminConsole\.tabs\.users/ }));

    expect(screen.getByText('founder@pranalab.ai')).toBeTruthy();
    expect(screen.getByText('bob@pranalab.ai')).toBeTruthy();

    // Self / immutable admin row actions are disabled
    const revokeBtn = screen.getByText('adminConsole.actions.revokeAdmin') as HTMLButtonElement;
    expect(revokeBtn.disabled).toBe(true);

    // Grant admin on non-admin member triggers confirmModal -> setUserRole
    fireEvent.click(screen.getByText('adminConsole.actions.grantAdmin'));
    await waitFor(() => {
      expect(mockConfirmModal).toHaveBeenCalled();
      expect(mockSetUserRole).toHaveBeenCalledWith({ role: 'admin', userId: 'user-2' });
    });

    // Ban member triggers confirmModal -> setUserBanned
    const banButtons = screen.getAllByText('adminConsole.actions.ban') as HTMLButtonElement[];
    expect(banButtons[0].disabled).toBe(true);
    expect(banButtons[1].disabled).toBe(false);

    fireEvent.click(banButtons[1]);
    await waitFor(() => {
      expect(mockSetUserBanned).toHaveBeenCalledWith({ banned: true, userId: 'user-2' });
    });
  });

  it('renders stored admin role and allows revoking admin on a banned DB admin', async () => {
    mockSwrData = {
      ...sampleDashboard,
      users: [
        ...sampleDashboard.users,
        {
          agentCount: 0,
          avatar: null,
          banned: true,
          botCount: 0,
          createdAt: '2026-03-01T00:00:00.000Z',
          email: 'banned-admin@pranalab.ai',
          fullName: 'Banned Admin',
          immutableAdmin: false,
          isAdmin: false,
          lastActiveAt: '2026-12-08T09:00:00.000Z',
          nativeAdmin: false,
          role: 'admin',
          usage: { costUsd: 0, inputTokens: 0, messageCount: 0, outputTokens: 0, topicCount: 0 },
          userId: 'user-3',
        },
        {
          agentCount: 0,
          avatar: null,
          banned: false,
          botCount: 0,
          createdAt: '2026-03-02T00:00:00.000Z',
          email: 'root@pranalab.ai',
          fullName: 'Platform Root',
          immutableAdmin: false,
          isAdmin: true,
          lastActiveAt: '2026-12-08T09:00:00.000Z',
          nativeAdmin: true,
          role: 'admin',
          usage: { costUsd: 0, inputTokens: 0, messageCount: 0, outputTokens: 0, topicCount: 0 },
          userId: 'user-native',
        },
        {
          agentCount: 0,
          avatar: null,
          banned: true,
          botCount: 0,
          createdAt: '2026-03-03T00:00:00.000Z',
          email: 'recovery@pranalab.ai',
          fullName: 'Recovery Admin',
          immutableAdmin: true,
          isAdmin: true,
          lastActiveAt: '2026-12-08T09:00:00.000Z',
          nativeAdmin: false,
          role: 'admin',
          usage: { costUsd: 0, inputTokens: 0, messageCount: 0, outputTokens: 0, topicCount: 0 },
          userId: 'user-recovery',
        },
      ],
    };

    render(<AdminConsole />);
    fireEvent.click(screen.getByRole('tab', { name: /adminConsole\.tabs\.users/ }));

    expect(screen.getByText('adminConsole.users.role.admin')).toBeTruthy();
    expect(screen.getByText('adminConsole.users.role.nativeAdmin')).toBeTruthy();

    // Index 0 = self/immutableAdmin (disabled), 1 = banned DB admin (enabled), 2 = nativeAdmin (disabled), 3 = recovery immutableAdmin (disabled)
    const revokeButtons = screen.getAllByText(
      'adminConsole.actions.revokeAdmin',
    ) as HTMLButtonElement[];
    expect(revokeButtons[0].disabled).toBe(true);
    expect(revokeButtons[1].disabled).toBe(false);
    expect(revokeButtons[2].disabled).toBe(true);
    expect(revokeButtons[3].disabled).toBe(true);

    // Recovery Unban on a banned immutableAdmin is ENABLED!
    const unbanButtons = screen.getAllByText('adminConsole.actions.unban') as HTMLButtonElement[];
    expect(unbanButtons[1].disabled).toBe(false);

    fireEvent.click(revokeButtons[1]);
    await waitFor(() => {
      expect(mockSetUserRole).toHaveBeenCalledWith({ role: 'user', userId: 'user-3' });
    });
  });

  it('revalidates on error, patches cache without full rescan on queued reconnect, and marks unreported bots', async () => {
    mockSwrData = {
      ...sampleDashboard,
      bots: [
        {
          ...sampleDashboard.bots[0],
          runtimeStatus: {
            applicationId: 'cli_support',
            platform: 'feishu',
            status: 'disconnected',
            updatedAt: 0,
          },
        },
        sampleDashboard.bots[1],
      ],
    };
    mockSetBotEnabled.mockRejectedValueOnce(new Error('gateway down'));
    mockReconnectBot.mockResolvedValueOnce({
      data: {
        outcome: 'queued',
        runtimeStatus: {
          applicationId: 'cli_support',
          platform: 'feishu',
          status: 'queued',
          updatedAt: 400,
        },
      },
      success: true,
    });

    render(<AdminConsole />);

    expect(screen.getByText('adminConsole.runtimeStatus.unreported')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('toggle-bot-1'));
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled();
      expect(mockMutate).toHaveBeenCalledWith();
    });

    const reconnectButtons = screen.getAllByText('adminConsole.actions.reconnect');
    fireEvent.click(reconnectButtons[0]);
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith('adminConsole.toast.botReconnectQueued');
      expect(mockMutate).toHaveBeenCalledWith(expect.any(Function), { revalidate: false });
    });
  });
});
