import { AgentSpecSchema, type ISessionStore, type Subject } from '@truefoundry/trueforge-core/agent-session';
import type { IAgentStore } from '../../src/db/agentStore';
import {
  ChannelAgentNotFoundError,
  ChannelAgentTypeConflictError,
  ChannelExternalRefConflictError,
  type IChannelStore,
} from '../../src/db/channelStore';
import type { WithTransaction } from '../../src/db/transaction';
import type { StoredChannelManifest } from '../../src/schemas/channel';

const TENANT = 'default';
const USER_SUBJECT: Subject = { subject_id: 'tester', subject_type: 'user', subject_display_name: 'tester' };

function manifest(overrides: Partial<StoredChannelManifest> = {}): StoredChannelManifest {
  return {
    type: 'slack',
    app_id: 'A0APP',
    signing_secret: 'test-signing-secret',
    bot_token: 'xoxb-test',
    respond_to: ['mention', 'dm'],
    status: 'active',
    team_id: 'T0TEAM',
    ...overrides,
  };
}

export function runChannelStoreContractSuite<TTransaction>(deps: {
  getAgentStore: () => IAgentStore<TTransaction>;
  getChannelStore: () => IChannelStore<TTransaction>;
  getSessionStore: () => ISessionStore<TTransaction>;
  withTransaction: WithTransaction<TTransaction>;
}): void {
  async function seedAgent(): Promise<{ id: string; name: string }> {
    const agent = await deps.getAgentStore().createAgent({
      tenant_id: TENANT,
      created_by_subject: USER_SUBJECT,
      name: `agent-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`,
      description: 'Test agent.',
      manifest: AgentSpecSchema.parse({ model: { type: 'fixed', name: 'anthropic/claude-sonnet-4-6' } }),
      external_id: null,
    });
    return { id: agent.id, name: agent.name };
  }

  it('creates a channel and finds it by id and by Slack app id', async () => {
    const store = deps.getChannelStore();
    const agent = await seedAgent();
    const created = await store.createChannel({
      tenant_id: TENANT,
      agent_id: agent.id,
      agent_name: agent.name,
      name: 'slack',
      manifest: manifest(),
      created_by_subject: USER_SUBJECT,
    });

    expect(created).toMatchObject({
      tenant_id: TENANT,
      type: 'slack',
      agent_id: agent.id,
      name: 'slack',
      external_ref: 'A0APP',
      status: 'active',
      manifest: manifest(),
      created_by_subject: USER_SUBJECT,
    });
    expect(await store.getChannel({ tenant_id: TENANT, id: created.id })).toEqual(created);
    expect(await store.getChannel({ tenant_id: TENANT, id: 'missing' })).toBeUndefined();
    expect(await store.getChannelByExternalRef({ type: 'slack', external_ref: 'A0APP' })).toEqual(created);
    expect(await store.getChannelByExternalRef({ type: 'slack', external_ref: 'A0OTHER' })).toBeUndefined();
  });

  it('rejects a second Slack channel for one agent and a second channel for one Slack app', async () => {
    const store = deps.getChannelStore();
    const agent = await seedAgent();
    const other = await seedAgent();
    const base = { tenant_id: TENANT, agent_id: agent.id, agent_name: agent.name, created_by_subject: USER_SUBJECT };
    await store.createChannel({ ...base, name: 'slack', manifest: manifest() });

    await expect(
      store.createChannel({ ...base, name: 'slack-two', manifest: manifest({ app_id: 'A0SECOND' }) }),
    ).rejects.toBeInstanceOf(ChannelAgentTypeConflictError);
    await expect(
      store.createChannel({ ...base, agent_id: other.id, agent_name: other.name, name: 'slack', manifest: manifest() }),
    ).rejects.toBeInstanceOf(ChannelExternalRefConflictError);
  });

  it('updates the name and manifest, and lists by tenant or agent', async () => {
    const store = deps.getChannelStore();
    const agent = await seedAgent();
    const other = await seedAgent();
    const created = await store.createChannel({
      tenant_id: TENANT,
      agent_id: agent.id,
      agent_name: agent.name,
      name: 'slack',
      manifest: manifest(),
      created_by_subject: USER_SUBJECT,
    });

    const paused = await store.updateChannel({
      tenant_id: TENANT,
      id: created.id,
      name: 'slack-bot',
      manifest: manifest({ status: 'paused' }),
    });
    expect(paused).toMatchObject({ agent_id: agent.id, name: 'slack-bot', status: 'paused' });

    const page = (agentId: string) =>
      store.listChannels({ tenant_id: TENANT, agent_id: agentId, limit: 10, page_token: undefined });
    expect((await page(agent.id)).data).toEqual([paused]);
    expect((await page(other.id)).data).toEqual([]);
    expect(await store.listAgentChannels({ tenant_id: TENANT, agent_id: agent.id })).toEqual([paused]);
    expect(await store.listAgentChannels({ tenant_id: TENANT, agent_id: other.id })).toEqual([]);
  });

  it('reads an agent and its channels under locks inside a transaction', async () => {
    const store = deps.getChannelStore();
    const agent = await seedAgent();
    const created = await store.createChannel({
      tenant_id: TENANT,
      agent_id: agent.id,
      agent_name: agent.name,
      name: 'slack',
      manifest: manifest(),
      created_by_subject: USER_SUBJECT,
    });

    const locked = await deps.withTransaction(async transaction => ({
      agent: await deps.getAgentStore().getAgentForUpdate({ tenant_id: TENANT, id: agent.id }, transaction),
      channels: await store.listAgentChannelsForUpdate({ tenant_id: TENANT, agent_id: agent.id }, transaction),
    }));
    expect(locked.agent?.id).toBe(agent.id);
    expect(locked.channels).toEqual([created]);
  });

  it('rejects a channel for an agent that no longer exists', async () => {
    const store = deps.getChannelStore();
    const agent = await seedAgent();
    await deps.getAgentStore().deleteAgent({ tenant_id: TENANT, id: agent.id });

    await expect(
      store.createChannel({
        tenant_id: TENANT,
        agent_id: agent.id,
        agent_name: agent.name,
        name: 'slack',
        manifest: manifest(),
        created_by_subject: USER_SUBJECT,
      }),
    ).rejects.toBeInstanceOf(ChannelAgentNotFoundError);
  });

  it('deletes a channel, freeing the type for that agent, and deleting the agent removes its channel', async () => {
    const store = deps.getChannelStore();
    const agent = await seedAgent();
    const base = { tenant_id: TENANT, agent_id: agent.id, agent_name: agent.name, created_by_subject: USER_SUBJECT };
    const first = await store.createChannel({ ...base, name: 'first', manifest: manifest({ app_id: 'A0FIRST' }) });

    expect(await store.deleteChannel({ tenant_id: TENANT, id: first.id })).toBe(true);
    expect(await store.deleteChannel({ tenant_id: TENANT, id: first.id })).toBe(false);

    const second = await store.createChannel({ ...base, name: 'second', manifest: manifest({ app_id: 'A0SECOND' }) });
    await deps.getAgentStore().deleteAgent({ tenant_id: TENANT, id: agent.id });
    expect(await store.getChannel({ tenant_id: TENANT, id: second.id })).toBeUndefined();
  });

  describe('threads', () => {
    const THREAD_REF = 'slack:T0TEAM:C0ENG:1765371234.000100';

    async function seedSession(agent: { id: string; name: string }): Promise<string> {
      const session_id = `session-${String(Math.random()).slice(2, 12)}`;
      await deps.getSessionStore().createSession({
        tenant_id: TENANT,
        session_id,
        external_id: null,
        agent: { type: 'reference', id: agent.id, name: agent.name },
        created_by_subject: USER_SUBJECT,
        custom: null,
        metadata: {},
        source: null,
      });
      return session_id;
    }

    async function seedChannel() {
      const agent = await seedAgent();
      const channel = await deps.getChannelStore().createChannel({
        tenant_id: TENANT,
        agent_id: agent.id,
        agent_name: agent.name,
        name: 'slack',
        manifest: manifest({ app_id: `A0${String(Math.random()).slice(2, 10)}` }),
        created_by_subject: USER_SUBJECT,
      });
      return { agent, channel };
    }

    it('follows a thread for a session, and keeps the first session when followed again', async () => {
      const store = deps.getChannelStore();
      const { agent, channel } = await seedChannel();
      const first = await seedSession(agent);
      const second = await seedSession(agent);
      const key = { channel_id: channel.id, thread_ref: THREAD_REF };
      expect(await store.getChannelThread(key)).toBeUndefined();

      expect(await store.followChannelThread({ ...key, session_id: first })).toMatchObject({
        ...key,
        session_id: first,
      });
      expect(await store.followChannelThread({ ...key, session_id: second })).toMatchObject({ session_id: first });
      expect(await store.getChannelThread(key)).toMatchObject({ session_id: first });
    });

    it('forgets a channel’s threads when the channel is deleted', async () => {
      const store = deps.getChannelStore();
      const { agent, channel } = await seedChannel();
      const key = { channel_id: channel.id, thread_ref: THREAD_REF };
      await store.followChannelThread({ ...key, session_id: await seedSession(agent) });

      await store.deleteChannel({ tenant_id: TENANT, id: channel.id });
      expect(await store.getChannelThread(key)).toBeUndefined();
    });
  });
}
