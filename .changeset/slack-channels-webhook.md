---
'@truefoundry/trueforge': patch
'@truefoundry/trueforge-sdk': patch
---

Slack channels receive events: `POST /api/v1/webhooks/slack` verifies and classifies @mentions, direct messages and thread replies for the channel's Slack app (no agent turn yet). Channel bot tokens are checked with Slack when saved, and the Slack manifest gains `respond_to` to choose mentions, DMs, or both.
