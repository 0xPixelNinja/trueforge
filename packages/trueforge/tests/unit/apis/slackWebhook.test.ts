import { AgentSpecSchema, Sessions, type TurnStreamingEvent } from '@truefoundry/trueforge-core/agent-session';
import type { Context } from 'hono';
import { createLogger } from 'winston';
import { createSlackWebhookRouter } from '../../../src/apis/slackWebhook';
import { createdBySubjectFromRequestContext, STANDALONE_REQUEST_CONTEXT } from '../../../src/auth/identity';
import { startChannelTurn, type ChannelTurnClient } from '../../../src/channels/channelTurns';
import type { InboundMessage } from '../../../src/channels/slack/gate';
import type { HandleInboundMessage, HandleSlackWebhook } from '../../../src/channels/slack/slackBot';
import type { AgentRecord } from '../../../src/db/agentStore';
import { McpServerWithAuthStore } from '../../../src/db/McpServerWithAuthStore';
import { migrateSqliteToLatest } from '../../../src/db/migrateSqlite';
import { SqliteAgentStore } from '../../../src/db/sqlite/agent-store/SqliteAgentStore';
import { SqliteChannelStore } from '../../../src/db/sqlite/channel-store/SqliteChannelStore';
import { createSqliteDb } from '../../../src/db/sqlite/client';
import { SqliteConfigurationStore } from '../../../src/db/sqlite/configuration-store/SqliteConfigurationStore';
import { SqliteMcpServerStore } from '../../../src/db/sqlite/mcp-server-store/SqliteMcpServerStore';
import { SqliteModelProviderStore } from '../../../src/db/sqlite/model-provider-store/SqliteModelProviderStore';
import { SqliteSandboxEnvironmentStore } from '../../../src/db/sqlite/sandbox-environment-store/SqliteSandboxEnvironmentStore';
import { SqliteSandboxProviderStore } from '../../../src/db/sqlite/sandbox-provider-store/SqliteSandboxProviderStore';
import { SqliteSessionStore } from '../../../src/db/sqlite/session-store/SqliteSessionStore';
import { SqliteSkillStore } from '../../../src/db/sqlite/skill-store/SqliteSkillStore';
import { SqliteOAuthTokenStore } from '../../../src/db/sqlite/token-store/SqliteOAuthTokenStore';
import { SqliteWebSearchProviderStore } from '../../../src/db/sqlite/web-search-provider-store/SqliteWebSearchProviderStore';
import { ActiveTurnRegistry } from '../../../src/runtime/activeTurns';
import { EventSubscriptionRegistry } from '../../../src/runtime/event-subscription/index.js';
import { noModelRouting } from '../modelRoutingHelpers';

jest.mock('../../../src/channels/channelTurns', () => {
  const actual = jest.requireActual<typeof import('../../../src/channels/channelTurns')>(
    '../../../src/channels/channelTurns',
  );
  return { ...actual, startChannelTurn: jest.fn() };
});

const mockedStartChannelTurn = jest.mocked(startChannelTurn);

const APP_ID = 'A0SLACKAPP';
const THREAD_REF = 'slack:T0TEAM:C0ENG:1765371234.000100';
const MESSAGE_ID = '1765371300.000100';
const CHANNEL_READY_SPEC = {
  model: { type: 'fixed', name: 'anthropic/claude-sonnet-4-6' },
  config: { generative_ui: { enabled: false }, ask_user_questions: { enabled: false } },
};

const appMention: InboundMessage = {
  route: 'mention',
  isMention: true,
  fromBot: false,
  event: { type: 'app_mention', ts: '1765371234.000100' },
};
const threadReply: InboundMessage = {
  route: 'other',
  isMention: false,
  fromBot: false,
  event: { type: 'message', ts: '1765371300.000100', thread_ts: '1765371234.000100' },
};

function post({ body, headers = {} }: { body: unknown; headers?: Record<string, string> }): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

function eventCallback(appId = APP_ID) {
  return { type: 'event_callback', api_app_id: appId, team_id: 'T0TEAM', event: { type: 'app_mention' } };
}

async function setup({
  status = 'active',
  spec = CHANNEL_READY_SPEC,
  inbound = appMention,
}: { status?: 'active' | 'paused'; spec?: unknown; inbound?: InboundMessage } = {}) {
  const db = createSqliteDb(':memory:');
  await migrateSqliteToLatest(db);
  const agentStore = new SqliteAgentStore(db);
  const agent = await agentStore.createAgent({
    tenant_id: STANDALONE_REQUEST_CONTEXT.tenant_id,
    created_by_subject: createdBySubjectFromRequestContext(STANDALONE_REQUEST_CONTEXT),
    name: 'support',
    description: 'Test agent.',
    manifest: AgentSpecSchema.parse(spec),
    external_id: null,
  });
  const channelStore = new SqliteChannelStore(db);
  const channel = await channelStore.createChannel({
    tenant_id: STANDALONE_REQUEST_CONTEXT.tenant_id,
    agent_id: agent.id,
    agent_name: agent.name,
    name: 'slack',
    manifest: {
      type: 'slack',
      app_id: APP_ID,
      signing_secret: 'test-signing-secret',
      bot_token: 'xoxb-test',
      respond_to: ['mention', 'dm'],
      status,
      team_id: 'T0TEAM',
    },
    created_by_subject: createdBySubjectFromRequestContext(STANDALONE_REQUEST_CONTEXT),
  });
  const sessionStore = new SqliteSessionStore(db);
  const logger = createLogger({ silent: true });
  const info = jest.spyOn(logger, 'info');
  const warn = jest.spyOn(logger, 'warn');
  const modelProviderStore = new SqliteModelProviderStore(db);
  const mcpServerStore = new McpServerWithAuthStore({
    store: new SqliteMcpServerStore(db),
    tokenStore: new SqliteOAuthTokenStore(db),
    clientName: 'test-client',
  });
  const client: ChannelTurnClient = {
    name: 'slack',
    postInThread: () => Promise.resolve(),
    postedIn: () => false,
    react: () => Promise.resolve(),
    setStatus: () => Promise.resolve(),
    fetchThread: () => Promise.resolve({ messages: [] }),
  };
  const deliver = (onMessage: HandleInboundMessage) =>
    onMessage({
      message: inbound,
      messageId: MESSAGE_ID,
      threadRef: THREAD_REF,
      speaker: 'hary',
      text: 'hi',
      client,
    });
  /** Stands in for the Chat SDK: acknowledges Slack, then delivers one message. */
  const handleSlackWebhook = jest.fn<ReturnType<HandleSlackWebhook>, Parameters<HandleSlackWebhook>>(
    async ({ onMessage }) => {
      await deliver(onMessage);
      return new Response(null, { status: 200 });
    },
  );
  const resolveModelProviderStore = jest.fn((_input: { c: Context; runAsAgent?: AgentRecord }) => modelProviderStore);
  const router = createSlackWebhookRouter({
    activeTurns: new ActiveTurnRegistry({ logger }),
    agentStore,
    resolveModelRouting: noModelRouting,
    eventSubscriptions: new EventSubscriptionRegistry<TurnStreamingEvent>(undefined),
    logger,
    resolveMcpServerStore: () => mcpServerStore,
    resolveModelProviderStore,
    resolveTurnSkillsStore: () => new SqliteSkillStore(db),
    sandboxEnvironmentStore: new SqliteSandboxEnvironmentStore(db),
    sandboxProviderStore: new SqliteSandboxProviderStore(db),
    sessionStore,
    webSearchProviderStore: new SqliteWebSearchProviderStore(db),
    configurationStore: new SqliteConfigurationStore(db),
    channelStore,
    handleSlackWebhook,
    sessions: new Sessions({ sessionStore }),
  });
  return {
    router,
    agent,
    channel,
    client,
    channelStore,
    sessionStore,
    handleSlackWebhook,
    resolveModelProviderStore,
    info,
    warn,
  };
}

beforeEach(() => {
  mockedStartChannelTurn.mockReset();
  mockedStartChannelTurn.mockResolvedValue({ session_id: 'session-1', turn_id: 'turn-1' });
});

describe('slack webhook', () => {
  it('echoes the url_verification challenge', async () => {
    const { router, handleSlackWebhook } = await setup();
    const response = await router.request('/', post({ body: { type: 'url_verification', challenge: 'c-123' } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: 'c-123' });
    expect(handleSlackWebhook).not.toHaveBeenCalled();
  });

  it('starts a turn for a mention, running as the agent', async () => {
    const { router, agent, channel, client, resolveModelProviderStore, info } = await setup();
    const response = await router.request('/', post({ body: eventCallback() }));

    expect(response.status).toBe(200);
    expect(resolveModelProviderStore).toHaveBeenCalledWith(expect.objectContaining({ runAsAgent: agent }));
    const [call] = resolveModelProviderStore.mock.calls;
    expect(call?.[0].c.get('request_context')?.subject).toEqual({
      id: agent.id,
      type: 'agent',
      display_name: 'support',
    });
    expect(mockedStartChannelTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        threadRef: THREAD_REF,
        followed: undefined,
        content: 'hary - hi',
        client,
        messageId: MESSAGE_ID,
        mustAnswer: true,
      }),
    );
    expect(mockedStartChannelTurn.mock.calls[0]?.[0].channel.id).toBe(channel.id);
    expect(info).toHaveBeenCalledWith('Slack webhook: turn started', expect.objectContaining({ turn_id: 'turn-1' }));
  });

  it('continues a followed thread on a plain reply and ignores replies elsewhere', async () => {
    const unfollowed = await setup({ inbound: threadReply });
    await unfollowed.router.request('/', post({ body: eventCallback() }));
    expect(mockedStartChannelTurn).not.toHaveBeenCalled();

    const followed = await setup({ inbound: threadReply });
    await followed.sessionStore.createSession({
      tenant_id: followed.channel.tenant_id,
      session_id: 'session-1',
      external_id: null,
      agent: { type: 'reference', id: followed.agent.id, name: followed.agent.name },
      created_by_subject: createdBySubjectFromRequestContext(STANDALONE_REQUEST_CONTEXT),
      custom: null,
      metadata: {},
      source: null,
    });
    await followed.channelStore.followChannelThread({
      channel_id: followed.channel.id,
      thread_ref: THREAD_REF,
      session_id: 'session-1',
    });
    await followed.router.request('/', post({ body: eventCallback() }));
    expect(mockedStartChannelTurn).toHaveBeenCalledWith(
      expect.objectContaining({ followed: expect.objectContaining({ session_id: 'session-1' }), mustAnswer: false }),
    );
  });

  it('does not start a turn when the agent cannot run from a channel', async () => {
    const { router, warn } = await setup({ spec: { model: { type: 'fixed', name: 'anthropic/claude-sonnet-4-6' } } });
    await router.request('/', post({ body: eventCallback() }));
    expect(mockedStartChannelTurn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Slack webhook: agent cannot run from a channel', expect.anything());
  });

  it('acknowledges unknown apps, paused channels, timed-out retries and app-less payloads without handling them', async () => {
    const active = await setup();
    expect((await active.router.request('/', post({ body: eventCallback('A0UNKNOWN') }))).status).toBe(200);
    expect((await active.router.request('/', post({ body: { type: 'app_rate_limited' } }))).status).toBe(200);
    const retry = post({
      body: eventCallback(),
      headers: { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' },
    });
    expect((await active.router.request('/', retry)).status).toBe(200);
    expect(active.handleSlackWebhook).not.toHaveBeenCalled();

    const paused = await setup({ status: 'paused' });
    expect((await paused.router.request('/', post({ body: eventCallback() }))).status).toBe(200);
    expect(paused.handleSlackWebhook).not.toHaveBeenCalled();
  });

  it('rejects a body that is not a Slack JSON payload', async () => {
    const { router } = await setup();
    expect((await router.request('/', post({ body: 'not json' }))).status).toBe(400);
  });

  it('answers 500 when the Slack bot fails unexpectedly', async () => {
    const { router, handleSlackWebhook } = await setup();
    handleSlackWebhook.mockRejectedValueOnce(new Error('boom'));
    expect((await router.request('/', post({ body: eventCallback() }))).status).toBe(500);
  });
});
