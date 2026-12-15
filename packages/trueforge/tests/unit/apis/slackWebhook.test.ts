import { AgentSpecSchema } from '@truefoundry/trueforge-core/agent-session';
import { createLogger } from 'winston';
import { createSlackWebhookRouter } from '../../../src/apis/slackWebhook';
import { createdBySubjectFromRequestContext, STANDALONE_REQUEST_CONTEXT } from '../../../src/auth/identity';
import type { InboundMessage } from '../../../src/channels/slack/gate';
import type { HandleSlackWebhook } from '../../../src/channels/slack/slackBot';
import { migrateSqliteToLatest } from '../../../src/db/migrateSqlite';
import { SqliteAgentStore } from '../../../src/db/sqlite/agent-store/SqliteAgentStore';
import { SqliteChannelStore } from '../../../src/db/sqlite/channel-store/SqliteChannelStore';
import { createSqliteDb } from '../../../src/db/sqlite/client';

const APP_ID = 'A0SLACKAPP';

const appMention: InboundMessage = {
  route: 'mention',
  isMention: true,
  fromBot: false,
  event: { type: 'app_mention', ts: '1765371234.000100' },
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

async function setup({ status = 'active' }: { status?: 'active' | 'paused' } = {}) {
  const db = createSqliteDb(':memory:');
  await migrateSqliteToLatest(db);
  const agent = await new SqliteAgentStore(db).createAgent({
    tenant_id: STANDALONE_REQUEST_CONTEXT.tenant_id,
    created_by_subject: createdBySubjectFromRequestContext(STANDALONE_REQUEST_CONTEXT),
    name: 'support',
    description: 'Test agent.',
    manifest: AgentSpecSchema.parse({ model: { type: 'fixed', name: 'anthropic/claude-sonnet-4-6' } }),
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
  const logger = createLogger({ silent: true });
  const info = jest.spyOn(logger, 'info');
  /** Stands in for the Chat SDK: acknowledges and delivers one app mention. */
  const handleSlackWebhook = jest.fn<ReturnType<HandleSlackWebhook>, Parameters<HandleSlackWebhook>>(
    async ({ onMessage }) => {
      await onMessage({
        message: appMention,
        messageId: '1765371234.000100',
        threadId: 'slack:C0ENG:1765371234.000100',
      });
      return new Response(null, { status: 200 });
    },
  );
  const router = createSlackWebhookRouter({ channelStore, handleSlackWebhook, logger });
  return { router, channel, handleSlackWebhook, info };
}

describe('slack webhook', () => {
  it('echoes the url_verification challenge', async () => {
    const { router, handleSlackWebhook } = await setup();
    const response = await router.request('/', post({ body: { type: 'url_verification', challenge: 'c-123' } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: 'c-123' });
    expect(handleSlackWebhook).not.toHaveBeenCalled();
  });

  it('hands an event for a known app to the Slack bot and classifies its message', async () => {
    const { router, channel, handleSlackWebhook, info } = await setup();
    const response = await router.request('/', post({ body: eventCallback() }));
    expect(response.status).toBe(200);
    expect(handleSlackWebhook).toHaveBeenCalledTimes(1);
    expect(handleSlackWebhook.mock.calls[0]?.[0].channel.id).toBe(channel.id);
    expect(info).toHaveBeenCalledWith(
      'Slack webhook: message classified',
      expect.objectContaining({ channel_id: channel.id, action: 'respond', reason: 'mention' }),
    );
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
