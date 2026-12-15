import { callSlackApi, SlackApiError } from '@chat-adapter/slack/api';
import { verifySlackBotToken } from '../../../../src/channels/slack/slackApi';

jest.mock('@chat-adapter/slack/api', () => {
  const actual = jest.requireActual<typeof import('@chat-adapter/slack/api')>('@chat-adapter/slack/api');
  return { ...actual, callSlackApi: jest.fn() };
});

const mockedCall = jest.mocked(callSlackApi);

beforeEach(() => {
  mockedCall.mockReset();
});

describe('verifySlackBotToken', () => {
  it('reads the workspace from auth.test and the app from bots.info', async () => {
    mockedCall
      .mockResolvedValueOnce({ ok: true, user_id: 'U0BOT', team_id: 'T0TEAM', bot_id: 'B0BOT' })
      .mockResolvedValueOnce({ ok: true, bot: { id: 'B0BOT', app_id: 'A0APP' } });

    await expect(verifySlackBotToken('xoxb-test')).resolves.toEqual({ app_id: 'A0APP', team_id: 'T0TEAM' });
    expect(mockedCall.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ['auth.test', {}],
      ['bots.info', { bot: 'B0BOT' }],
    ]);
  });

  it("throws Slack's error when the token is refused", async () => {
    mockedCall.mockResolvedValueOnce({ ok: false, error: 'invalid_auth' });

    await expect(verifySlackBotToken('xoxb-test-revoked')).rejects.toBeInstanceOf(SlackApiError);
  });
});
