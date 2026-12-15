import { decideInbound, type InboundMessage } from '../../../../src/channels/slack/gate';
import type { ChannelRespondTo } from '../../../../src/schemas/channel';

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    route: 'mention',
    isMention: true,
    fromBot: false,
    event: { type: 'app_mention', ts: '1765371234.000100' },
    ...overrides,
  };
}

function decide({
  inbound,
  respondTo = ['mention', 'dm'],
  followedThread = false,
}: {
  inbound: InboundMessage;
  respondTo?: ChannelRespondTo;
  followedThread?: boolean;
}) {
  return decideInbound({ message: inbound, respondTo, followedThread });
}

const dm = message({ route: 'direct_message', isMention: false, event: { type: 'message', ts: '1765371234.000100' } });
const threadReply = message({
  route: 'other',
  isMention: false,
  event: { type: 'message', ts: '1765371300.000100', thread_ts: '1765371234.000100' },
});

describe('decideInbound', () => {
  it('responds to an app mention unless mentions are off', () => {
    expect(decide({ inbound: message() })).toEqual({ action: 'respond', reason: 'mention' });
    expect(decide({ inbound: message(), respondTo: ['dm'] })).toEqual({
      action: 'ignore',
      reason: 'mentions_disabled',
    });
  });

  it('leaves a mention delivered as a plain message to its app_mention twin', () => {
    expect(decide({ inbound: message({ event: { type: 'message', ts: '1765371234.000100' } }) })).toEqual({
      action: 'ignore',
      reason: 'duplicate_of_app_mention',
    });
  });

  it('responds to a direct message unless DMs are off', () => {
    expect(decide({ inbound: dm })).toEqual({ action: 'respond', reason: 'dm' });
    expect(decide({ inbound: dm, respondTo: ['mention'] })).toEqual({ action: 'ignore', reason: 'dms_disabled' });
  });

  it('ignores other bots unless they mention this bot', () => {
    expect(decide({ inbound: { ...dm, fromBot: true } })).toEqual({ action: 'ignore', reason: 'other_bot' });
    expect(decide({ inbound: message({ fromBot: true }) })).toEqual({ action: 'respond', reason: 'mention' });
  });

  it('continues a thread only when it is followed', () => {
    expect(decide({ inbound: threadReply })).toEqual({ action: 'ignore', reason: 'thread_not_followed' });
    expect(decide({ inbound: threadReply, followedThread: true })).toEqual({
      action: 'respond',
      reason: 'thread_reply',
    });
  });

  it('ignores top-level channel chatter', () => {
    expect(
      decide({
        inbound: message({ route: 'other', isMention: false, event: { type: 'message', ts: '1765371234.000100' } }),
      }),
    ).toEqual({ action: 'ignore', reason: 'not_addressed' });
  });
});
