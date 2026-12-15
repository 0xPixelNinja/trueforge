import { createSlackAdapter } from '@chat-adapter/slack';
import { createMemoryState } from '@chat-adapter/state-memory';
import { extractErrorLogFields } from '@truefoundry/trueforge-core/core';
import { Chat, type Logger as ChatLogger, type Message, type Thread } from 'chat';
import type { Logger } from 'winston';
import type { ChannelRecord } from '../../db/channelStore';
import type { ChannelTurnClient } from '../channelTurns';
import type { InboundMessage, InboundRoute } from './gate';
import { SlackChannelClient } from './slackChannelClient';
import { slackThreadRef } from './slackThreadRef';

/** Slack's client retries rate-limited calls for about 30 minutes by default, far longer than a tool call should wait. */
const SLACK_API_RETRIES = 2;

/** Called for each message Slack delivers to a channel, after the webhook has been acknowledged. */
export type HandleInboundMessage = (input: {
  message: InboundMessage;
  messageId: string;
  /** `slack:<team>:<channel>:<thread_ts>`; a DM outside a Slack thread is one thread with an empty ts. */
  threadRef: string;
  /** The author's display name, which is also how a reply mentions them. */
  speaker: string;
  /** The message text, with mentions rendered as names. */
  text: string;
  /** Acts in Slack for the turn this message starts. */
  client: ChannelTurnClient;
}) => Promise<void>;

/** Verifies and parses one Slack webhook request for a channel and dispatches its message. */
export type HandleSlackWebhook = (input: {
  request: Request;
  channel: ChannelRecord;
  onMessage: HandleInboundMessage;
  logger: Logger;
}) => Promise<Response>;

function toChatLogger(logger: Logger): ChatLogger {
  return {
    child: prefix => toChatLogger(logger.child({ module: `chat-sdk:${prefix}` })),
    debug: (message, ...args) => logger.debug(message, { args }),
    info: (message, ...args) => logger.info(message, { args }),
    warn: (message, ...args) => logger.warn(message, { args }),
    error: (message, ...args) => logger.error(message, { args }),
  };
}

function toInboundMessage({ message, route }: { message: Message; route: InboundRoute }): InboundMessage {
  return {
    route,
    isMention: message.isMention ?? false,
    fromBot: message.author.isBot === true,
    event: message.raw,
  };
}

/**
 * Builds a Chat SDK bot for the channel's Slack app and hands it the request. The SDK checks the signature
 * (401 on mismatch), acknowledges Slack, and calls `onMessage` afterwards; it drops the bot's own messages.
 *
 * Note: the adapter is built per request, so `initialize()` calls Slack's `auth.test` on every webhook.
 * TODO: cache it per channel if latency or Slack rate limits become an issue.
 */
export const handleSlackWebhook: HandleSlackWebhook = async ({ request, channel, onMessage, logger }) => {
  const chatLogger = toChatLogger(logger.child({ module: 'chat-sdk' }));
  const bot = new Chat({
    userName: channel.name,
    adapters: {
      slack: createSlackAdapter({
        signingSecret: channel.manifest.signing_secret,
        botToken: channel.manifest.bot_token,
        logger: chatLogger,
        webClientOptions: { retryConfig: { retries: SLACK_API_RETRIES } },
      }),
    },
    state: createMemoryState(),
    logger: chatLogger,
  });
  const dispatch = (route: InboundRoute) => async (thread: Thread, message: Message) => {
    await onMessage({
      message: toInboundMessage({ message, route }),
      messageId: message.id,
      threadRef: slackThreadRef({ teamId: channel.manifest.team_id, threadId: message.threadId }),
      speaker: message.author.userName || message.author.userId,
      text: message.text,
      client: new SlackChannelClient({ name: channel.name, adapter: thread.adapter }),
    });
  };
  bot.onDirectMessage(dispatch('direct_message'));
  bot.onNewMention(dispatch('mention'));
  bot.onNewMessage(dispatch('other'));
  return await bot.webhooks.slack(request, {
    waitUntil: task => {
      task.catch((error: unknown) => {
        logger.error('Slack: message handling failed', { channel_id: channel.id, ...extractErrorLogFields(error) });
      });
    },
  });
};
