/** Our key adds the workspace to the SDK's thread id: `slack:<team>:<channel>:<thread_ts>` vs `slack:<channel>:<thread_ts>`. */
const THREAD_REF_PATTERN = /^slack:[^:]+:(.*)$/;

export function slackThreadRef({ teamId, threadId }: { teamId: string; threadId: string }): string {
  return threadId.replace(/^slack:/, `slack:${teamId}:`);
}

export function slackSdkThreadId(threadRef: string): string {
  const rest = THREAD_REF_PATTERN.exec(threadRef)?.[1];
  if (rest === undefined) {
    throw new Error(`Not a Slack thread ref: ${threadRef}`);
  }
  return `slack:${rest}`;
}
