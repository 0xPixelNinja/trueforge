import { SlackApiError } from '@chat-adapter/slack/api';
import { AgentSpecSchema } from '@truefoundry/trueforge-core/agent-session';
import { createChannelsRouter } from '../../../src/apis/channels';
import { createdBySubjectFromRequestContext, STANDALONE_REQUEST_CONTEXT } from '../../../src/auth/identity';
import type { SlackBotIdentity } from '../../../src/channels/slack/slackApi';
import { migrateSqliteToLatest } from '../../../src/db/migrateSqlite';
import { SqliteAgentStore } from '../../../src/db/sqlite/agent-store/SqliteAgentStore';
import { SqliteChannelStore } from '../../../src/db/sqlite/channel-store/SqliteChannelStore';
import { createSqliteDb } from '../../../src/db/sqlite/client';
import { toRedactedSecretValue } from '../../../src/utils/secretRedaction';
import { mountWithErrorHandler } from '../mountWithErrorHandler';

const TENANT = STANDALONE_REQUEST_CONTEXT.tenant_id;
const APP_ID = 'A0SLACKAPP';
const SIGNING_SECRET = 'test-signing-secret';
const BOT_TOKEN = 'xoxb-test';

/** What Slack reports for each test token; any other token is refused. */
const SLACK_IDENTITIES: Record<string, SlackBotIdentity> = {
  [BOT_TOKEN]: { app_id: APP_ID, team_id: 'T0TEAM' },
  'xoxb-test-rotated': { app_id: APP_ID, team_id: 'T0TEAM' },
  'xoxb-test-second': { app_id: 'A0SECOND', team_id: 'T0OTHER' },
};

const channelReadySpec = {
  model: { type: 'fixed', name: 'anthropic/claude-sonnet-4-6' },
  instructions: 'Be helpful.',
  config: { generative_ui: { enabled: false }, ask_user_questions: { enabled: false } },
};

function slackManifest(overrides: Record<string, unknown> = {}) {
  return {
    type: 'slack',
    app_id: APP_ID,
    signing_secret: SIGNING_SECRET,
    bot_token: BOT_TOKEN,
    ...overrides,
  };
}

function jsonInit({ method, body }: { method: string; body: unknown }): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

type WireChannel = {
  id: string;
  agent_name: string;
  name: string;
  manifest: Record<string, unknown> & { signing_secret: string; bot_token: string };
};

async function setup() {
  const db = createSqliteDb(':memory:');
  await migrateSqliteToLatest(db);
  const agentStore = new SqliteAgentStore(db);
  const channelStore = new SqliteChannelStore(db);
  const verifySlackBotToken = jest.fn((botToken: string) => {
    const identity = SLACK_IDENTITIES[botToken];
    return identity === undefined
      ? Promise.reject(
          new SlackApiError('Slack auth.test failed: invalid_auth', {
            method: 'auth.test',
            response: { ok: false, error: 'invalid_auth' },
          }),
        )
      : Promise.resolve(identity);
  });
  const router = mountWithErrorHandler(
    createChannelsRouter({
      channelStore,
      resolveAgentStore: () => agentStore,
      verifySlackBotToken,
      withTransaction: callback => db.transaction().execute(callback),
      resolveRequestContext: () => STANDALONE_REQUEST_CONTEXT,
    }),
  );
  async function seedAgent({ name, spec = channelReadySpec }: { name: string; spec?: unknown }) {
    return agentStore.createAgent({
      tenant_id: TENANT,
      created_by_subject: createdBySubjectFromRequestContext(STANDALONE_REQUEST_CONTEXT),
      name,
      description: 'Test agent.',
      manifest: AgentSpecSchema.parse(spec),
      external_id: null,
    });
  }
  async function createChannel(body: Record<string, unknown>): Promise<Response> {
    return router.request('/', jsonInit({ method: 'POST', body }));
  }
  return { router, agentStore, channelStore, verifySlackBotToken, seedAgent, createChannel };
}

describe('channels router', () => {
  it('creates a Slack channel: checked with Slack, workspace kept internal, secrets redacted', async () => {
    const { channelStore, verifySlackBotToken, seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });

    const response = await createChannel({ agent_name: 'support', name: 'slack', manifest: slackManifest() });

    expect(response.status).toBe(201);
    expect(verifySlackBotToken).toHaveBeenCalledWith(BOT_TOKEN);
    const { data } = (await response.json()) as { data: WireChannel };
    expect(Object.keys(data).sort()).toEqual([
      'agent_name',
      'created_at',
      'created_by_subject',
      'id',
      'manifest',
      'name',
      'updated_at',
    ]);
    expect(data).toMatchObject({ agent_name: 'support', name: 'slack' });
    expect(data.manifest).toEqual({
      type: 'slack',
      app_id: APP_ID,
      signing_secret: toRedactedSecretValue(SIGNING_SECRET),
      bot_token: toRedactedSecretValue(BOT_TOKEN),
      respond_to: ['mention', 'dm'],
      status: 'active',
    });
    const stored = await channelStore.getChannel({ tenant_id: TENANT, id: data.id });
    expect(stored?.manifest).toEqual({
      ...slackManifest(),
      respond_to: ['mention', 'dm'],
      status: 'active',
      team_id: 'T0TEAM',
    });
  });

  it('rejects redacted secrets on create and unknown manifest fields', async () => {
    const { verifySlackBotToken, seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });
    const redacted = await createChannel({
      agent_name: 'support',
      name: 'slack',
      manifest: slackManifest({ bot_token: toRedactedSecretValue(BOT_TOKEN) }),
    });
    expect(redacted.status).toBe(400);

    const unknownField = await createChannel({
      agent_name: 'support',
      name: 'slack',
      manifest: slackManifest({ team_id: 'T0TEAM' }),
    });
    expect(unknownField.status).toBe(400);
    expect(verifySlackBotToken).not.toHaveBeenCalled();
  });

  it('requires respond_to to list at least one message kind, each once', async () => {
    const { seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });
    for (const respondTo of [[], ['dm', 'dm']]) {
      const response = await createChannel({
        agent_name: 'support',
        name: 'slack',
        manifest: slackManifest({ respond_to: respondTo }),
      });
      expect(response.status).toBe(400);
    }
    const mentionsOnly = await createChannel({
      agent_name: 'support',
      name: 'slack',
      manifest: slackManifest({ respond_to: ['mention'] }),
    });
    expect(mentionsOnly.status).toBe(201);
  });

  it('rejects a token Slack refuses or that belongs to another app', async () => {
    const { seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });

    const refused = await createChannel({
      agent_name: 'support',
      name: 'slack',
      manifest: slackManifest({ bot_token: 'xoxb-test-revoked' }),
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: { message: 'Slack rejected the bot token: invalid_auth' } });

    const otherApp = await createChannel({
      agent_name: 'support',
      name: 'slack',
      manifest: slackManifest({ bot_token: 'xoxb-test-second' }),
    });
    expect(otherApp.status).toBe(400);
    expect(await otherApp.json()).toEqual({
      error: { message: `The bot token belongs to Slack app A0SECOND, not ${APP_ID}` },
    });
  });

  it('rejects agents that need someone in the TrueForge UI', async () => {
    const { seedAgent, createChannel } = await setup();
    await seedAgent({
      name: 'chatty',
      spec: {
        model: { type: 'fixed', name: 'anthropic/claude-sonnet-4-6' },
        mcp_servers: [{ name: 'github' }],
      },
    });
    const response = await createChannel({ agent_name: 'chatty', name: 'slack', manifest: slackManifest() });
    expect(response.status).toBe(422);
    const { error } = (await response.json()) as { error: { message: string } };
    expect(error.message).toContain('Generative UI');
    expect(error.message).toContain('Ask-user questions');
    expect(error.message).toContain('MCP server "github"');
  });

  it('allows one channel per Slack app and one Slack channel per agent', async () => {
    const { seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });
    await seedAgent({ name: 'billing' });
    expect((await createChannel({ agent_name: 'support', name: 'slack', manifest: slackManifest() })).status).toBe(201);

    const sameApp = await createChannel({ agent_name: 'billing', name: 'slack', manifest: slackManifest() });
    expect(sameApp.status).toBe(409);

    const secondSlack = await createChannel({
      agent_name: 'support',
      name: 'slack-two',
      manifest: slackManifest({ app_id: 'A0SECOND', bot_token: 'xoxb-test-second' }),
    });
    expect(secondSlack.status).toBe(409);
    expect(await secondSlack.json()).toEqual({ error: { message: 'Agent already has a slack channel' } });
  });

  it('PUT takes a GET result back unchanged without asking Slack, and re-checks a rotated token', async () => {
    const { router, channelStore, verifySlackBotToken, seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });
    const created = await createChannel({ agent_name: 'support', name: 'slack', manifest: slackManifest() });
    const { data } = (await created.json()) as { data: WireChannel };
    verifySlackBotToken.mockClear();

    const paused = await router.request(
      `/${data.id}`,
      jsonInit({ method: 'PUT', body: { name: 'support-bot', manifest: { ...data.manifest, status: 'paused' } } }),
    );

    expect(paused.status).toBe(200);
    expect(verifySlackBotToken).not.toHaveBeenCalled();
    const stored = await channelStore.getChannel({ tenant_id: TENANT, id: data.id });
    expect(stored).toMatchObject({ agent_name: 'support', name: 'support-bot', status: 'paused' });
    expect(stored?.manifest).toMatchObject({ signing_secret: SIGNING_SECRET, bot_token: BOT_TOKEN, team_id: 'T0TEAM' });

    const rotated = await router.request(
      `/${data.id}`,
      jsonInit({
        method: 'PUT',
        body: { name: 'support-bot', manifest: slackManifest({ bot_token: 'xoxb-test-rotated' }) },
      }),
    );
    expect(rotated.status).toBe(200);
    expect(verifySlackBotToken).toHaveBeenCalledWith('xoxb-test-rotated');
    const afterRotation = await channelStore.getChannel({ tenant_id: TENANT, id: data.id });
    expect(afterRotation?.manifest.bot_token).toBe('xoxb-test-rotated');

    const refused = await router.request(
      `/${data.id}`,
      jsonInit({
        method: 'PUT',
        body: { name: 'support-bot', manifest: slackManifest({ bot_token: 'xoxb-test-revoked' }) },
      }),
    );
    expect(refused.status).toBe(400);
  });

  it('PUT re-checks the agent whenever the channel ends up active', async () => {
    const { router, agentStore, seedAgent, createChannel } = await setup();
    const agent = await seedAgent({ name: 'support' });
    const created = await createChannel({
      agent_name: 'support',
      name: 'slack',
      manifest: slackManifest({ status: 'paused' }),
    });
    const { data } = (await created.json()) as { data: WireChannel };
    await agentStore.updateAgent({
      tenant_id: TENANT,
      id: agent.id,
      manifest: AgentSpecSchema.parse({ ...channelReadySpec, config: { generative_ui: { enabled: true } } }),
    });

    const renamed = await router.request(
      `/${data.id}`,
      jsonInit({ method: 'PUT', body: { name: 'support-bot', manifest: data.manifest } }),
    );
    expect(renamed.status).toBe(200);

    const reactivated = await router.request(
      `/${data.id}`,
      jsonInit({ method: 'PUT', body: { name: 'support-bot', manifest: { ...data.manifest, status: 'active' } } }),
    );
    expect(reactivated.status).toBe(422);
    const { error } = (await reactivated.json()) as { error: { message: string } };
    expect(error.message).toContain('Generative UI');
  });

  it('PUT cannot move a channel to another agent', async () => {
    const { router, seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });
    const created = await createChannel({ agent_name: 'support', name: 'slack', manifest: slackManifest() });
    const { data } = (await created.json()) as { data: WireChannel };

    const moved = await router.request(
      `/${data.id}`,
      jsonInit({ method: 'PUT', body: { agent_name: 'billing', name: 'slack', manifest: slackManifest() } }),
    );
    expect(moved.status).toBe(400);
  });

  it('lists the tenant or one agent, gets, and deletes', async () => {
    const { router, seedAgent, createChannel } = await setup();
    await seedAgent({ name: 'support' });
    await seedAgent({ name: 'billing' });
    const created = await createChannel({ agent_name: 'support', name: 'slack', manifest: slackManifest() });
    const { data } = (await created.json()) as { data: WireChannel };

    const ids = async (path: string) =>
      ((await (await router.request(path)).json()) as { data: WireChannel[] }).data.map(channel => channel.id);
    expect(await ids('/')).toEqual([data.id]);
    expect(await ids('/?agent_name=support')).toEqual([data.id]);
    expect(await ids('/?agent_name=billing')).toEqual([]);
    expect((await router.request('/?agent_name=missing')).status).toBe(404);

    expect((await router.request(`/${data.id}`)).status).toBe(200);
    expect((await router.request(`/${data.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await router.request(`/${data.id}`)).status).toBe(404);
    expect((await router.request(`/${data.id}`, { method: 'DELETE' })).status).toBe(404);
  });
});
