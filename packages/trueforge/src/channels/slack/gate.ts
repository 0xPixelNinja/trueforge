import { z } from 'zod';
import type { ChannelRespondTo } from '../../schemas/channel';

/** Which Chat SDK handler received the message. */
export type InboundRoute = 'direct_message' | 'mention' | 'other';

/** What the gate needs from one inbound Slack message, as normalized by the Chat SDK. */
export interface InboundMessage {
  route: InboundRoute;
  /** The message @mentions this bot outside code. */
  isMention: boolean;
  /** Sent by a bot or an integration rather than a person. */
  fromBot: boolean;
  /** The raw Slack event. */
  event: unknown;
}

export type InboundDecision =
  | { action: 'respond'; reason: 'mention' | 'dm' | 'thread_reply' }
  | {
      action: 'ignore';
      reason:
        | 'other_bot'
        | 'mentions_disabled'
        | 'dms_disabled'
        | 'duplicate_of_app_mention'
        | 'thread_not_followed'
        | 'not_addressed';
    };

const SlackEventSchema = z.looseObject({
  type: z.string(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
});

/** Decides whether an inbound Slack message should start a conversation turn. */
export function decideInbound({
  message,
  respondTo,
  followedThread,
}: {
  message: InboundMessage;
  respondTo: ChannelRespondTo;
  /** The message is a reply in a thread this channel follows. */
  followedThread: boolean;
}): InboundDecision {
  // Two bots in one thread would otherwise answer each other forever.
  if (message.fromBot && !message.isMention) {
    return { action: 'ignore', reason: 'other_bot' };
  }
  const event = SlackEventSchema.safeParse(message.event);
  switch (message.route) {
    case 'direct_message':
      return respondTo.includes('dm')
        ? { action: 'respond', reason: 'dm' }
        : { action: 'ignore', reason: 'dms_disabled' };
    case 'mention':
      // With channel message events subscribed, Slack sends a mention twice: as `app_mention` and as `message`.
      if (!event.success || event.data.type !== 'app_mention') {
        return { action: 'ignore', reason: 'duplicate_of_app_mention' };
      }
      return respondTo.includes('mention')
        ? { action: 'respond', reason: 'mention' }
        : { action: 'ignore', reason: 'mentions_disabled' };
    case 'other': {
      const threadReply = event.success && event.data.thread_ts !== undefined && event.data.thread_ts !== event.data.ts;
      if (!threadReply) {
        return { action: 'ignore', reason: 'not_addressed' };
      }
      return followedThread
        ? { action: 'respond', reason: 'thread_reply' }
        : { action: 'ignore', reason: 'thread_not_followed' };
    }
  }
}
