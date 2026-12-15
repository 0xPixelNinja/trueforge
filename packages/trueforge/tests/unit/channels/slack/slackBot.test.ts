import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger } from 'winston';
import type { ChannelTurnClient } from '../../../../src/channels/channelTurns';
import type { InboundMessage } from '../../../../src/channels/slack/gate';
import { handleSlackWebhook } from '../../../../src/channels/slack/slackBot';
import type { ChannelRecord } from '../../../../src/db/channelStore';

const SIGNING_SECRET = 'test-signing-secret';
const BOT_USER_ID = 'U0BOT';
/** Long enough for the SDK to finish handling a message after it has answered Slack. */
const SETTLE_MS = 300;

const channel: ChannelRecord = {
  id: 'ch_1',
  tenant_id: 'default',
  type: 'slack',
  agent_id: 'agent_1',
  agent_name: 'support',
  name: 'slack',
  external_ref: 'A0APP',
  manifest: {
    type: 'slack',
    app_id: 'A0APP',
    signing_secret: SIGNING_SECRET,
    bot_token: 'xoxb-test',
    respond_to: ['mention', 'dm'],
    status: 'active',
    team_id: 'T0TEAM',
  },
  status: 'active',
  created_by_subject: { subject_id: 'tester', subject_type: 'user', subject_display_name: 'tester' },
  created_at: '2026-12-15T00:00:00.000Z',
  updated_at: '2026-12-15T00:00:00.000Z',
};

interface SlackApiCall {
  method: string;
  params: URLSearchParams;
}

/** Stands in for the Slack Web API: answers auth.test for the bot, records every call, and treats the rest as no-ops. */
function fakeSlackApi(): Promise<{ server: Server; url: string; calls: SlackApiCall[] }> {
  const calls: SlackApiCall[] = [];
  const server = createServer((request, response) => {
    const method = request.url?.split('/').pop() ?? '';
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    request.on('end', () => {
      calls.push({ method, params: new URLSearchParams(raw) });
      const body =
        method === 'auth.test'
          ? { ok: true, user_id: BOT_USER_ID, bot_id: 'B0BOT', team_id: 'T0TEAM', user: 'support' }
          : method === 'users.info'
            ? { ok: true, user: { id: 'U0HUMAN', name: 'hary', real_name: 'Hary', profile: { display_name: 'hary' } } }
            : method === 'chat.postMessage'
              ? { ok: true, channel: 'C0ENG', ts: '1765371400.000100', message: { text: 'posted' } }
              : { ok: true };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${String(port)}/api/`, calls });
    });
  });
}

function signedRequest({ event, secret = SIGNING_SECRET }: { event: Record<string, unknown>; secret?: string }) {
  const body = JSON.stringify({
    type: 'event_callback',
    api_app_id: 'A0APP',
    team_id: 'T0TEAM',
    event_id: 'Ev0001',
    event_time: Math.floor(Date.now() / 1000),
    event: { ts: '1765371234.000100', channel: 'C0ENG', user: 'U0HUMAN', ...event },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  return new Request('http://localhost/api/v1/webhooks/slack', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': signature,
    },
    body,
  });
}

async function deliver(request: Request) {
  const received: InboundMessage[] = [];
  const details: { threadRef: string; speaker: string; text: string }[] = [];
  const clients: { client: ChannelTurnClient; threadRef: string; messageId: string }[] = [];
  const response = await handleSlackWebhook({
    request,
    channel,
    onMessage: ({ message, messageId, threadRef, speaker, text, client }) => {
      received.push(message);
      details.push({ threadRef, speaker, text });
      clients.push({ client, threadRef, messageId });
      return Promise.resolve();
    },
    logger: createLogger({ silent: true }),
  });
  await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
  return { status: response.status, received, details, clients };
}

describe('handleSlackWebhook', () => {
  let slackApi: { server: Server; url: string; calls: SlackApiCall[] };
  const previousApiUrl = process.env['SLACK_API_URL'];

  beforeAll(async () => {
    slackApi = await fakeSlackApi();
    process.env['SLACK_API_URL'] = slackApi.url;
  });

  afterAll(async () => {
    process.env['SLACK_API_URL'] = previousApiUrl;
    await new Promise(resolve => slackApi.server.close(resolve));
  });

  it('dispatches an app mention on the mention route, keyed by its thread in the workspace', async () => {
    const { status, received, details } = await deliver(
      signedRequest({ event: { type: 'app_mention', text: `<@${BOT_USER_ID}> why is the deploy failing?` } }),
    );
    expect(status).toBe(200);
    expect(received).toEqual([expect.objectContaining({ route: 'mention', isMention: true, fromBot: false })]);
    expect(received[0]?.event).toMatchObject({ type: 'app_mention' });
    expect(details).toEqual([
      expect.objectContaining({ threadRef: 'slack:T0TEAM:C0ENG:1765371234.000100', speaker: 'hary' }),
    ]);
    expect(details[0]?.text).toContain('why is the deploy failing?');
  });

  it("hands the turn a client that acts in the message's thread", async () => {
    const { clients } = await deliver(
      signedRequest({ event: { type: 'app_mention', text: `<@${BOT_USER_ID}> why is the deploy failing?` } }),
    );
    const [delivered] = clients;
    if (delivered === undefined) {
      throw new Error('expected a delivered message');
    }
    const { client, threadRef, messageId } = delivered;

    await client.postInThread({ thread_ref: threadRef, markdown: 'It failed on **migrations**.' });
    await client.react({ thread_ref: threadRef, message_id: messageId, emoji: 'eyes' });

    const posted = slackApi.calls.find(call => call.method === 'chat.postMessage');
    expect(posted?.params.get('channel')).toBe('C0ENG');
    expect(posted?.params.get('thread_ts')).toBe('1765371234.000100');
    expect(posted?.params.get('markdown_text')).toBe('It failed on **migrations**.');
    const reacted = slackApi.calls.find(call => call.method === 'reactions.add');
    expect(reacted?.params.get('name')).toBe('eyes');
    expect(reacted?.params.get('timestamp')).toBe(messageId);
    expect(client.postedIn(threadRef)).toBe(true);
  });

  it('dispatches a direct message on the DM route, the whole DM being one thread', async () => {
    const { received, details } = await deliver(
      signedRequest({ event: { type: 'message', channel: 'D0DM', channel_type: 'im', text: 'hi' } }),
    );
    expect(received).toEqual([expect.objectContaining({ route: 'direct_message' })]);
    expect(details).toEqual([{ threadRef: 'slack:T0TEAM:D0DM:', speaker: 'hary', text: 'hi' }]);
  });

  it('dispatches a plain thread reply on the other route', async () => {
    const { received } = await deliver(
      signedRequest({
        event: {
          type: 'message',
          channel_type: 'channel',
          text: 'and the 2pm deploy?',
          ts: '1765371300.000100',
          thread_ts: '1765371234.000100',
        },
      }),
    );
    expect(received).toEqual([expect.objectContaining({ route: 'other', isMention: false })]);
  });

  it("drops the bot's own messages", async () => {
    const { received } = await deliver(
      signedRequest({
        event: { type: 'message', channel_type: 'im', channel: 'D0DM', user: BOT_USER_ID, text: 'done' },
      }),
    );
    expect(received).toEqual([]);
  });

  it('rejects a bad signature with 401', async () => {
    const { status, received } = await deliver(
      signedRequest({ event: { type: 'app_mention', text: `<@${BOT_USER_ID}> hi` }, secret: 'wrong-secret' }),
    );
    expect(status).toBe(401);
    expect(received).toEqual([]);
  });
});
