// @vitest-environment jsdom
// The Nimi settings page omits the local CLI card. Check the workspace
// badge at its shared owner and the old section links at the actual dialog.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsDialog } from '../../src/components/SettingsDialog';
import { I18nProvider } from '../../src/i18n';
import type { AgentInfo, AppConfig } from '../../src/types';
import { resolvePlanTier } from '../../src/collab/team-plan';
import { planBadgeTierForWorkspace } from '../../src/components/PlanWordmark';

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>(
    '../../src/providers/registry',
  );
  return {
    ...actual,
    fetchCodexPets: vi.fn(async () => ({ pets: [], rootDir: '' })),
    syncCommunityPets: vi.fn(async () => []),
    fetchSkills: vi.fn(async () => []),
    fetchDesignSystems: vi.fn(async () => []),
    fetchDesignTemplates: vi.fn(async () => []),
    fetchConnectors: vi.fn(async () => []),
    fetchLatestGithubReleaseInfo: vi.fn(async () => null),
    openExternalUrl: vi.fn(),
  };
});

vi.mock('../../src/analytics/provider', () => ({
  useAnalytics: () => ({
    track: vi.fn(),
    setConsent: () => undefined,
    setIdentity: () => undefined,
    setConfigureGlobals: () => undefined,
    anonymousId: 'test-anonymous',
    sessionId: 'test-session',
    newRequestId: () => 'test-request',
  }),
}));

const originalFetch = globalThis.fetch;

const baseConfig: AppConfig = {
  mode: 'daemon',
  apiKey: '',
  apiProtocol: 'anthropic',
  apiVersion: '',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4-5',
  apiProviderBaseUrl: 'https://api.anthropic.com',
  apiProtocolConfigs: {},
  agentId: 'amr',
  skillId: null,
  designSystemId: null,
  onboardingCompleted: true,
  mediaProviders: {},
  agentModels: {},
  agentCliEnv: {},
};

const amrAgent: AgentInfo = {
  id: 'amr',
  name: 'AMR (vela)',
  bin: 'amr',
  available: true,
  version: '1.0.0',
  models: [{ id: 'default', label: 'Default' }],
  supportsCustomModel: false,
};

const OWNER_PERMISSIONS = {
  canManageMembers: true,
  canManageBilling: true,
  canInviteMembers: true,
  canManageAutoRecharge: true,
  canShareProjects: true,
  canWriteSyncedFiles: true,
  canViewWorkspaceSettings: true,
  canManageSharedResources: true,
};

function workspaceContext(
  overrides: Partial<WorkspaceCollabContext> = {},
): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-1',
    workspaceType: 'team',
    workspaceMemberId: 'wm-1',
    teamId: 'team-1',
    teamName: 'OD Feature Team',
    role: 'owner',
    memberStatus: 'active',
    lifecycleState: 'active',
    billingState: 'active',
    planId: null,
    providerMode: 'workspace_managed',
    seatSummary: { seatLimit: 5, usedSeats: 2, availableSeats: 3, isSeatFull: false },
    permissions: OWNER_PERMISSIONS,
    workspaceSettingsUrl: 'https://web.example.com/console/settings?workspaceId=ws-1',
    ...overrides,
  } as unknown as WorkspaceCollabContext;
}

function planBadge(context: WorkspaceCollabContext, accountPlan: string) {
  return planBadgeTierForWorkspace({
    tier: resolvePlanTier({ context, accountPlan }),
    workspaceType: context.workspaceType,
  });
}

function renderSettings(initialSection: 'execution' | 'media') {
  globalThis.fetch = vi.fn(async () => Response.json({}));
  return render(
    <I18nProvider initial="en">
      <SettingsDialog
        initial={baseConfig}
        agents={[amrAgent]}
        daemonLive
        appVersionInfo={null}
        initialSection={initialSection}
        onPersist={vi.fn()}
        onSilentUpdatePreferenceChange={async () => undefined}
        onPersistComposioKey={vi.fn()}
        onClose={vi.fn()}
        onRefreshAgents={vi.fn()}
      />
    </I18nProvider>,
  );
}

it.each(['execution', 'media'] as const)('opens General for a direct %s settings link without CLI credentials', async (section) => {
  const { container } = renderSettings(section);
  await waitFor(() => expect(container.querySelector('.settings-general-section')).toBeTruthy());
  expect(screen.queryByRole('tab', { name: /Local CLI/i })).toBeNull();
  expect(screen.queryByTestId('settings-agent-card-amr')).toBeNull();
  expect(container.querySelector('input[type="password"]')).toBeNull();
});

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('Workspace plan badge — a team workspace reads `team` at every tier', () => {
  it.each([
    // B's report for a workspace nobody has paid for: no plan id at all, so the
    // account projection's `free` is the only tier in scope.
    { name: 'free (nothing paid for)', planId: null, accountPlan: 'free' },
    { name: 'team_basic', planId: 'team_basic', accountPlan: 'free' },
    { name: 'team_plus', planId: 'team_plus', accountPlan: 'free' },
    { name: 'team_pro', planId: 'team_pro', accountPlan: 'free' },
    { name: 'team_max', planId: 'team_max', accountPlan: 'free' },
    { name: 'team_max_yearly', planId: 'team_max_yearly', accountPlan: 'free' },
  ])('reads team on $name', ({ planId, accountPlan }) => {
    const context = workspaceContext({ billingState: planId ? 'active' : 'free', planId });
    expect(planBadge(context, accountPlan)).toBe('team');
  });
});

describe('Workspace plan badge — the personal ladder is untouched', () => {
  it.each(['free', 'plus', 'pro', 'max'])(
    'keeps %s for a personal workspace on that plan',
    (plan) => {
      const context = workspaceContext({
        workspaceType: 'personal',
        teamId: undefined,
        teamName: undefined,
        billingState: plan === 'free' ? 'free' : 'active',
        planId: null,
      });
      expect(planBadge(context, plan)).toBe(plan);
    },
  );
});
