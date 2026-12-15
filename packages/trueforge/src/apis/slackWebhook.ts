/**
 * Slack Events API webhook (mounted at /api/v1/webhooks/slack): one Request URL for every Slack app,
 * with the channel found from the app id in the body. No TrueForge auth: the Slack request signature
 * authenticates. Not part of the OpenAPI document.
 */
import { extractErrorLogFields } from '@truefoundry/trueforge-core/core';
import { Hono } from 'hono';
import type { Logger } from 'winston';
import { z } from 'zod';
import { decideInbound } from '../channels/slack/gate';
import type { HandleInboundMessage, HandleSlackWebhook } from '../channels/slack/slackBot';
import type { IChannelStore } from '../db/channelStore';
import { updateLogContext } from '../logger';

export const SLACK_WEBHOOK_PATH = '/api/v1/webhooks/slack';

/** Slack's retry reason when it got no response in time: we most likely already took the original. */
const SLACK_RETRY_REASON_TIMEOUT = 'http_timeout';

const SlackEnvelopeSchema = z.looseObject({
  type: z.string(),
  challenge: z.string().optional(),
  api_app_id: z.string().optional(),
});

export interface SlackWebhookRouterDeps<TTransaction> {
  channelStore: IChannelStore<TTransaction>;
  handleSlackWebhook: HandleSlackWebhook;
  logger: Logger;
}

function parseEnvelope(body: string): z.infer<typeof SlackEnvelopeSchema> | undefined {
  try {
    const parsed = SlackEnvelopeSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Anything Slack cannot act on gets 200: a 4xx/5xx makes Slack retry and eventually disable the app's
 * event subscription. A bad signature gets 401 from the Chat SDK.
 */
export function createSlackWebhookRouter<TTransaction>(deps: SlackWebhookRouterDeps<TTransaction>) {
  const { channelStore, logger } = deps;
  const router = new Hono();
  router.post('/', async c => {
    // Read from a copy: the Chat SDK verifies the signature over the original body.
    const envelope = parseEnvelope(await c.req.raw.clone().text());
    if (envelope === undefined) {
      return c.body(null, 400);
    }
    if (envelope.type === 'url_verification') {
      // Carries no app id, so it cannot be matched to a signing secret; echoing the challenge reveals nothing.
      return envelope.challenge === undefined ? c.body(null, 400) : c.json({ challenge: envelope.challenge }, 200);
    }
    if (envelope.api_app_id === undefined) {
      logger.debug('Slack webhook: payload without an app id ignored', { type: envelope.type });
      return c.body(null, 200);
    }
    const channel = await channelStore.getChannelByExternalRef({ type: 'slack', external_ref: envelope.api_app_id });
    if (channel === undefined) {
      logger.info('Slack webhook: no channel for app', { api_app_id: envelope.api_app_id });
      return c.body(null, 200);
    }
    updateLogContext({ tenant_id: channel.tenant_id });
    const eventLog = { channel_id: channel.id, agent_id: channel.agent_id };
    if (channel.status !== 'active') {
      logger.info('Slack webhook: channel paused', eventLog);
      return c.body(null, 200);
    }
    if (c.req.header('x-slack-retry-reason') === SLACK_RETRY_REASON_TIMEOUT) {
      logger.info('Slack webhook: timed-out retry ignored', eventLog);
      return c.body(null, 200);
    }

    const onMessage: HandleInboundMessage = ({ message, messageId, threadId }) => {
      // No thread is followed yet, so plain replies in threads are ignored.
      const decision = decideInbound({ message, respondTo: channel.manifest.respond_to, followedThread: false });
      logger.info('Slack webhook: message classified', {
        ...eventLog,
        message_id: messageId,
        thread_id: threadId,
        route: message.route,
        ...decision,
      });
      return Promise.resolve();
    };
    try {
      return await deps.handleSlackWebhook({ request: c.req.raw, channel, onMessage, logger });
    } catch (error) {
      logger.error('Slack webhook: handling failed', { ...eventLog, ...extractErrorLogFields(error) });
      return c.body(null, 500);
    }
  });
  return router;
}
