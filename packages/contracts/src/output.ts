// The credential formats the output check removes from answers (M8, ADR 0030). A log line or a
// metric may name a format; it never carries the text that matched.
export const CREDENTIAL_FORMATS = [
  "anthropic_key",
  "openai_key",
  "aws_access_key_id",
  "github_token",
  "gitlab_token",
  "google_api_key",
  "slack_token",
  "stripe_live_key",
  "hugging_face_token",
  "npm_token",
  "json_web_token",
  "private_key",
] as const;
export type CredentialFormat = (typeof CREDENTIAL_FORMATS)[number];
