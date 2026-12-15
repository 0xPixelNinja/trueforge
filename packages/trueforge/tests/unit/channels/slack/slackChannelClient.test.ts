import { Message } from 'chat';
import { SlackChannelClient, type SlackTurnAdapter } from '../../../../src/channels/slack/slackChannelClient';
import { slackSdkThreadId, slackThreadRef } from '../../../../src/channels/slack/slackThreadRef';

const THREAD_REF = 'slack:T0TEAM:C0ENG:1765371234.000100';
const SDK_THREAD_ID = 'slack:C0ENG:1765371234.000100';

function message({ id, userName, isMe }: { id: string; userName: string; isMe: boolean }): Message {
  return new Message({
    id,
    threadId: SDK_THREAD_ID,
    text: `text ${id}`,
    formatted: { type: 'root', children: [] },
    raw: {},
    author: { userId: `U-${userName}`, userName, fullName: userName, isBot: isMe, isMe },
    metadata: { dateSent: new Date(0), edited: false },
    attachments: [],
    links: [],
  });
}

function fakeAdapter() {
  const adapter = {
    postMessage: jest.fn(() => Promise.resolve({ id: '1765371400.000100', threadId: SDK_THREAD_ID, raw: {} })),
    addReaction: jest.fn(() => Promise.resolve()),
    startTyping: jest.fn(() => Promise.resolve()),
    fetchMessages: jest.fn(() =>
      Promise.resolve({
        messages: [
          message({ id: '1.0', userName: 'hary', isMe: false }),
          message({ id: '2.0', userName: 'support', isMe: true }),
        ],
        nextCursor: 'cursor-1',
      }),
    ),
  } satisfies SlackTurnAdapter;
  return adapter;
}

describe('slackThreadRef', () => {
  it("adds the workspace to the SDK's thread id and takes it back out", () => {
    expect(slackThreadRef({ teamId: 'T0TEAM', threadId: SDK_THREAD_ID })).toBe(THREAD_REF);
    expect(slackSdkThreadId(THREAD_REF)).toBe(SDK_THREAD_ID);
    expect(slackSdkThreadId('slack:T0TEAM:D0DM:')).toBe('slack:D0DM:');
    expect(() => slackSdkThreadId('teams:abc')).toThrow('Not a Slack thread ref');
  });
});

describe('SlackChannelClient', () => {
  it('posts, reacts and sets status on the SDK thread, remembering where it posted', async () => {
    const adapter = fakeAdapter();
    const client = new SlackChannelClient({ name: 'slack', adapter });
    expect(client.postedIn(THREAD_REF)).toBe(false);

    await client.postInThread({ thread_ref: THREAD_REF, markdown: 'Rolled **back**.' });
    await client.react({ thread_ref: THREAD_REF, message_id: '1765371300.000100', emoji: 'eyes' });
    await client.setStatus({ thread_ref: THREAD_REF, text: 'Checking…' });

    expect(adapter.postMessage).toHaveBeenCalledWith(SDK_THREAD_ID, { markdown: 'Rolled **back**.' });
    expect(adapter.addReaction).toHaveBeenCalledWith(SDK_THREAD_ID, '1765371300.000100', 'eyes');
    expect(adapter.startTyping).toHaveBeenCalledWith(SDK_THREAD_ID, 'Checking…');
    expect(client.postedIn(THREAD_REF)).toBe(true);
  });

  it("reads a thread page, marking the bot's own posts", async () => {
    const adapter = fakeAdapter();
    const client = new SlackChannelClient({ name: 'slack', adapter });
    expect(await client.fetchThread({ thread_ref: THREAD_REF, before: 'cursor-0', limit: 30 })).toEqual({
      messages: [
        { id: '1.0', author: 'hary', text: 'text 1.0', from_agent: false },
        { id: '2.0', author: 'support', text: 'text 2.0', from_agent: true },
      ],
      before: 'cursor-1',
    });
    expect(adapter.fetchMessages).toHaveBeenCalledWith(SDK_THREAD_ID, { limit: 30, cursor: 'cursor-0' });
  });
});
