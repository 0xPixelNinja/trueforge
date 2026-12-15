import { AgentSpecSchema, EventType, Sessions, type TurnDoneEvent } from '@truefoundry/trueforge-core/agent-session';
import { createLogger } from 'winston';
import { beginTurnExecution, drainTurnEvents, type BeginTurnExecutionDeps } from '../../../src/apis/turns';
import { createdBySubjectFromRequestContext, STANDALONE_REQUEST_CONTEXT } from '../../../src/auth/identity';
import { channelTurnSubject, startChannelTurn, type ChannelTurnClient } from '../../../src/channels/channelTurns';
import { migrateSqliteToLatest } from '../../../src/db/migrateSqlite';
import { SqliteAgentStore } from '../../../src/db/sqlite/agent-store/SqliteAgentStore';
import { SqliteChannelStore } from '../../../src/db/sqlite/channel-store/SqliteChannelStore';
import { createSqliteDb } from '../../../src/db/sqlite/client';
import { SqliteSessionStore } from '../../../src/db/sqlite/session-store/SqliteSessionStore';

jest.mock('../../../src/apis/turns', () => {
  const actual = jest.requireActual<typeof import('../../../src/apis/turns')>('../../../src/apis/turns');
  return { ...actual, beginTurnExecution: jest.fn(), drainTurnEvents: jest.fn() };
});

const mockedBegin = jest.mocked(beginTurnExecution);
const mockedDrain = jest.mocked(drainTurnEvents);

const THREAD_REF = 'slack:T0TEAM:C0ENG:1765371234.000100';
const MESSAGE_ID = '1765371300.000100';
const FAILED_NOTICE = 'Something went wrong. Please try again in a moment.';
/** The turn engine is mocked, so only the logger is read. */
const EXECUTION = { logger: createLogger({ silent: true }) } as BeginTurnExecutionDeps<never>;

function fakeClient({ posted = false }: { posted?: boolean } = {}) {
  const postInThread = jest.fn((_input: { thread_ref: string; markdown: string }) => Promise.resolve());
  const client: ChannelTurnClient = {
    name: 'slack',
    postInThread,
    postedIn: () => posted,
    react: () => Promise.resolve(),
    setStatus: () => Promise.resolve(),
    fetchThread: () => Promise.resolve({ messages: [] }),
  };
  return { client, postInThread };
}

function turnDone(state: Record<string, unknown>): TurnDoneEvent {
  return { type: EventType.TURN_DONE, state } as unknown as TurnDoneEvent;
}

const doneWithAnswer = turnDone({
  status: 'done',
  output: { content: [{ type: 'text', text: 'The 2pm deploy failed on migrations.' }] },
  required_actions: [],
});

async function setup() {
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
      app_id: 'A0APP',
      signing_secret: 'test-signing-secret',
      bot_token: 'xoxb-test',
      respond_to: ['mention', 'dm'],
      status: 'active',
      team_id: 'T0TEAM',
    },
    created_by_subject: createdBySubjectFromRequestContext(STANDALONE_REQUEST_CONTEXT),
  });
  const sessions = new Sessions({ sessionStore: new SqliteSessionStore(db) });
  const start = ({ client = fakeClient().client, mustAnswer = true } = {}) =>
    channelStore.getChannelThread({ channel_id: channel.id, thread_ref: THREAD_REF }).then(followed =>
      startChannelTurn({
        channel,
        agent,
        threadRef: THREAD_REF,
        followed,
        content: 'hary - why is the deploy failing?',
        client,
        messageId: MESSAGE_ID,
        mustAnswer,
        sessions,
        channelStore,
        execution: EXECUTION,
      }),
    );
  return { agent, channel, channelStore, sessions, start };
}

/** Feeds the started turn's drain one event and lets the posts it triggers settle. */
async function emit(event: TurnDoneEvent): Promise<void> {
  await mockedDrain.mock.calls[0]?.[0].onEvent?.(event);
  await new Promise(resolve => setImmediate(resolve));
}

beforeEach(() => {
  mockedBegin.mockReset();
  mockedDrain.mockReset();
  mockedBegin.mockImplementation(params =>
    Promise.resolve({
      turn: { id: `turn-for-${params.session.session_id}` },
      drainInput: {},
    } as unknown as Awaited<ReturnType<typeof beginTurnExecution>>),
  );
  mockedDrain.mockResolvedValue(undefined);
});

describe('startChannelTurn', () => {
  it('starts a new thread on a session owned by the agent and follows the thread', async () => {
    const { agent, channel, channelStore, sessions, start } = await setup();

    const started = await start();

    const session = await sessions.get({ tenant_id: channel.tenant_id, session_id: started.session_id });
    expect(session?.record).toMatchObject({
      created_by_subject: channelTurnSubject(agent),
      agent: { type: 'reference', id: agent.id, name: agent.name },
      source: { type: 'channel', id: channel.id, thread_ref: THREAD_REF },
      metadata: { 'tfg.source': 'channel' },
    });
    expect(await channelStore.getChannelThread({ channel_id: channel.id, thread_ref: THREAD_REF })).toMatchObject({
      session_id: started.session_id,
    });
    expect(mockedBegin).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [{ type: 'user.message', content: 'hary - why is the deploy failing?' }],
        previous_turn_id: 'auto',
        userRef: agent.id,
      }),
    );
  });

  it('gives the turn channel tools for the message it answers', async () => {
    const { start } = await setup();
    const { client } = fakeClient();
    await start({ client });
    expect(mockedBegin.mock.calls[0]?.[0].deps.channelContext).toEqual({
      channels: [client],
      origin: { channel: client, thread_ref: THREAD_REF, message_id: MESSAGE_ID },
    });
  });

  it('continues the session a thread already follows', async () => {
    const { start } = await setup();
    const first = await start();
    const second = await start();
    expect(second.session_id).toBe(first.session_id);
  });

  it('posts the final answer when a mention gets no reply from the agent', async () => {
    const { start } = await setup();
    const { client, postInThread } = fakeClient();
    await start({ client });
    await emit(doneWithAnswer);
    expect(postInThread).toHaveBeenCalledWith({
      thread_ref: THREAD_REF,
      markdown: 'The 2pm deploy failed on migrations.',
    });
  });

  it('posts nothing more once the agent replied, for a cancelled turn, or in a followed thread', async () => {
    const { start } = await setup();
    const replied = fakeClient({ posted: true });
    await start({ client: replied.client });
    await emit(doneWithAnswer);
    expect(replied.postInThread).not.toHaveBeenCalled();

    mockedDrain.mockClear();
    const cancelled = fakeClient();
    await start({ client: cancelled.client });
    await emit(turnDone({ status: 'cancelled', reason: 'user_cancelled' }));
    expect(cancelled.postInThread).not.toHaveBeenCalled();

    mockedDrain.mockClear();
    const threadReply = fakeClient();
    await start({ client: threadReply.client, mustAnswer: false });
    await emit(doneWithAnswer);
    await emit(turnDone({ status: 'error', message: 'model unavailable' }));
    expect(threadReply.postInThread).not.toHaveBeenCalled();
  });

  it('tells a mention when its turn fails or cannot start', async () => {
    const { start } = await setup();
    const failed = fakeClient();
    await start({ client: failed.client });
    await emit(turnDone({ status: 'error', message: 'model unavailable' }));
    expect(failed.postInThread).toHaveBeenCalledWith({ thread_ref: THREAD_REF, markdown: FAILED_NOTICE });

    const notStarted = fakeClient();
    mockedBegin.mockRejectedValueOnce(new Error('model unavailable'));
    await expect(start({ client: notStarted.client })).rejects.toThrow('model unavailable');
    expect(notStarted.postInThread).toHaveBeenCalledWith({ thread_ref: THREAD_REF, markdown: FAILED_NOTICE });
  });
});

describe('channelTurnSubject', () => {
  it('is the agent, by its TrueFoundry id when it has one', async () => {
    const { agent } = await setup();
    expect(channelTurnSubject(agent)).toEqual({
      subject_id: agent.id,
      subject_type: 'agent',
      subject_display_name: 'support',
    });
    expect(channelTurnSubject({ ...agent, external_id: 'tf-agent-1' }).subject_id).toBe('tf-agent-1');
  });
});
