/**
 * Slack Events API webhook (mounted at /api/v1/webhooks/slack): one Request URL for every Slack app,
 * with the channel found from the app id in the body. No TrueForge auth: the Slack request signature
 * authenticates. Not part of the OpenAPI document.
 */
import type { Sessions } from '@truefoundry/trueforge-core/agent-session';
import { extractErrorLogFields } from '@truefoundry/trueforge-core/core';
import { Hono } from 'hono';
import { z } from 'zod';
import { requestContextFromCreatedBySubject } from '../auth/identity';
import { channelAgentRejection } from '../channels/agentValidation';
import { channelTurnSubject, startChannelTurn } from '../channels/channelTurns';
import { decideInbound } from '../channels/slack/gate';
import type { HandleInboundMessage, HandleSlackWebhook } from '../channels/slack/slackBot';
import type { IChannelStore } from '../db/channelStore';
import { updateLogContext } from '../logger';
import { serverTurnExecutionDeps, type ServerTurnExecutionDeps } from './serverTurns';

export const SLACK_WEBHOOK_PATH = '/api/v1/webhooks/slack';

/** Slack's retry reason when it got no response in time: we most likely already took the original. */
const SLACK_RETRY_REASON_TIMEOUT = 'http_timeout';

const SlackEnvelopeSchema = z.looseObject({
  type: z.string(),
  challenge: z.string().optional(),
  api_app_id: z.string().optional(),
});

export interface SlackWebhookRouterDeps<TTransaction> extends ServerTurnExecutionDeps<TTransaction> {
  channelStore: IChannelStore<TTransaction>;
  handleSlackWebhook: HandleSlackWebhook;
  sessions: Sessions<TTransaction>;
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

    const agent = await deps.agentStore.getAgent({ tenant_id: channel.tenant_id, id: channel.agent_id });
    if (agent === undefined) {
      logger.warn('Slack webhook: channel agent not found', eventLog);
      return c.body(null, 200);
    }
    // Resolved before the SDK answers Slack, so a turn never reads this request after it ends.
    c.set(
      'request_context',
      requestContextFromCreatedBySubject({
        tenant_id: channel.tenant_id,
        created_by_subject: channelTurnSubject(agent),
        user_credential: null,
      }),
    );
    const execution = serverTurnExecutionDeps({ c, agent, deps });

    const onMessage: HandleInboundMessage = async ({ message, messageId, threadRef, speaker, text, client }) => {
      const messageLog = { ...eventLog, message_id: messageId, thread_ref: threadRef };
      const followed = await channelStore.getChannelThread({ channel_id: channel.id, thread_ref: threadRef });
      const decision = decideInbound({
        message,
        respondTo: channel.manifest.respond_to,
        followedThread: followed !== undefined,
      });
      logger.info('Slack webhook: message classified', { ...messageLog, route: message.route, ...decision });
      if (decision.action !== 'respond') {
        return;
      }
      // The agent may have changed since the channel was saved.
      const rejection = channelAgentRejection({ agentName: agent.name, spec: agent.manifest });
      if (rejection !== undefined) {
        logger.warn('Slack webhook: agent cannot run from a channel', { ...messageLog, reason: rejection });
        return;
      }
      try {
        const started = await startChannelTurn({
          channel,
          agent,
          threadRef,
          followed,
          content: `${speaker} - ${text}`,
          client,
          messageId,
          mustAnswer: decision.reason !== 'thread_reply',
          sessions: deps.sessions,
          channelStore,
          execution,
        });
        logger.info('Slack webhook: turn started', { ...messageLog, ...started });
      } catch (error) {
        logger.error('Slack webhook: turn could not start', { ...messageLog, ...extractErrorLogFields(error) });
      }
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
