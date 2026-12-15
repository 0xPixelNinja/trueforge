import type { ChannelThreadPage } from '@truefoundry/trueforge-core/core';
import type { Adapter } from 'chat';
import type { ChannelTurnClient } from '../channelTurns';
import { slackSdkThreadId } from './slackThreadRef';

/** The Chat SDK adapter calls a channel turn makes. */
export type SlackTurnAdapter = Pick<Adapter, 'postMessage' | 'addReaction' | 'startTyping' | 'fetchMessages'>;

/** A Slack channel acting through the adapter that received the turn's message, so it reuses that adapter's user cache. */
export class SlackChannelClient implements ChannelTurnClient {
  readonly name: string;
  readonly #adapter: SlackTurnAdapter;
  readonly #postedThreads = new Set<string>();

  constructor({ name, adapter }: { name: string; adapter: SlackTurnAdapter }) {
    this.name = name;
    this.#adapter = adapter;
  }

  async postInThread({ thread_ref, markdown }: { thread_ref: string; markdown: string }): Promise<void> {
    await this.#adapter.postMessage(slackSdkThreadId(thread_ref), { markdown });
    this.#postedThreads.add(thread_ref);
  }

  postedIn(threadRef: string): boolean {
    return this.#postedThreads.has(threadRef);
  }

  react({ thread_ref, message_id, emoji }: { thread_ref: string; message_id: string; emoji: string }): Promise<void> {
    return this.#adapter.addReaction(slackSdkThreadId(thread_ref), message_id, emoji);
  }

  /** Slack clears the status when the bot posts in the thread. */
  setStatus({ thread_ref, text }: { thread_ref: string; text: string }): Promise<void> {
    return this.#adapter.startTyping(slackSdkThreadId(thread_ref), text);
  }

  async fetchThread({
    thread_ref,
    before,
    limit,
  }: {
    thread_ref: string;
    before?: string | undefined;
    limit: number;
  }): Promise<ChannelThreadPage> {
    const page = await this.#adapter.fetchMessages(slackSdkThreadId(thread_ref), {
      limit,
      ...(before === undefined ? {} : { cursor: before }),
    });
    return {
      messages: page.messages.map(message => ({
        id: message.id,
        author: message.author.userName || message.author.userId,
        text: message.text,
        from_agent: message.author.isMe,
      })),
      before: page.nextCursor,
    };
  }
}
