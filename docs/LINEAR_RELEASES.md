# Linear releases

Metadata Service uses separate continuous pipelines for staging and production.

- **Staging** syncs on pushes to `main`, independently of Cloudflare's staging
  deployment. A Linear entry confirms the merge.
- **Production** syncs after the date-tag deploy succeeds and the GitHub release
  is published. Linear records the tag and the changes since the previous
  successful release. Slack links to the Linear release when sync succeeds.

If Slack reports a Linear sync failure after a successful deploy, rerun the
failed sync job while its notes artifact is available. To retry or backfill, run
**Linear Production Release** in GitHub Actions with a published production
tag. This creates or updates the tag's Linear record without redeploying.
Backfill multiple tags oldest first.
