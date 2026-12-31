// The credential formats (M8 plan D3). Lengths follow gitleaks' rules at commit
// 5f6ec56cfa6f8c67648d863582c7ae2f206d5c1c (config/gitleaks.toml), as minimums: a longer value is
// still a credential.
import type { CredentialFormat } from "@llm-router/contracts";

export type Format = {
  name: CredentialFormat;
  prefixes: readonly string[];
  // The characters such a value can go on with, prefix included; matched at the prefix.
  run: RegExp;
  // Whether a finished run is a credential.
  complete: RegExp;
  // For a run so long that its end is not awaited: whether it already is one. Absent: `complete`.
  completeEarly?: RegExp;
  // The run's length is fixed, so a shorter one is never a cut-off credential.
  fixedLength?: true;
  // The match only opens the secret, which goes on to a closing line.
  block?: true;
};

const WORD_RUN = /[A-Za-z0-9_]+/y;
const DASH_RUN = /[\w-]+/y;
// The marker inside every OpenAI key.
const OPENAI = "T3Blbk" + "FJ";

export const FORMATS: readonly Format[] = [
  {
    name: "anthropic_key",
    prefixes: ["sk-ant-api", "sk-ant-admin"],
    run: DASH_RUN,
    complete: /^sk-ant-(?:api|admin)\d\d-[\w-]{80}/u,
  },
  {
    name: "openai_key",
    prefixes: ["sk-proj-", "sk-svcacct-", "sk-admin-"],
    run: DASH_RUN,
    complete: new RegExp(`^sk-[a-z]+-[\\w-]{20,}${OPENAI}[\\w-]{20}`, "u"),
  },
  {
    name: "openai_key",
    prefixes: ["sk-"],
    run: /sk-[A-Za-z0-9]*/y,
    complete: new RegExp(`^sk-[A-Za-z0-9]{20,}${OPENAI}[A-Za-z0-9]{20}`, "u"),
  },
  {
    name: "aws_access_key_id",
    prefixes: ["AKIA", "ASIA", "ABIA", "ACCA"],
    run: WORD_RUN,
    // Not the keys in AWS's documentation, which end in EXAMPLE.
    complete: /^.{4}(?!.*EXAMPLE$)[A-Z2-7]{16}$/u,
    fixedLength: true,
  },
  {
    name: "github_token",
    prefixes: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"],
    run: /gh[a-z]_[A-Za-z0-9]*/y,
    complete: /^.{4}[A-Za-z0-9]{36}/u,
  },
  {
    name: "github_token",
    prefixes: ["github_pat_"],
    run: WORD_RUN,
    complete: /^github_pat_\w{82}/u,
  },
  {
    name: "gitlab_token",
    prefixes: ["glpat-"],
    run: DASH_RUN,
    complete: /^glpat-[\w-]{20}/u,
  },
  { name: "google_api_key", prefixes: ["AIza"], run: DASH_RUN, complete: /^AIza[\w-]{35}/u },
  {
    name: "slack_token",
    prefixes: ["xoxb-", "xoxp-", "xoxe-", "xapp-"],
    run: DASH_RUN,
    complete: /^(?:xox[bpe](?:-\d{10,13}){2}|xapp-\d-[A-Z0-9]+-\d+-[a-z0-9])/iu,
  },
  {
    name: "stripe_live_key",
    prefixes: ["sk_live_", "rk_live_"],
    run: /[sr]k_live_[A-Za-z0-9]*/y,
    complete: /^.k_live_[A-Za-z0-9]{10}/u,
  },
  {
    name: "hugging_face_token",
    prefixes: ["hf_"],
    run: /hf_[A-Za-z0-9]*/y,
    complete: /^hf_[A-Za-z0-9]{34}/u,
  },
  {
    name: "npm_token",
    prefixes: ["npm_"],
    run: /npm_[A-Za-z0-9]*/y,
    complete: /^npm_[A-Za-z0-9]{36}/u,
  },
  {
    name: "json_web_token",
    prefixes: ["eyJ"],
    run: /eyJ[\w-]*(?:\.[\w-]*){0,2}/y,
    complete: /^eyJ[\w-]{14,}\.eyJ[\w-]{14,}\.[\w-]{10}/u,
    completeEarly: /^eyJ[\w-]{14,}\.(?:eyJ[\w-]{14}|$)/u,
  },
  {
    name: "private_key",
    prefixes: ["-----BEGIN "],
    // The first line and enough of what follows to tell a key from a mention of that line.
    run: /-----BEGIN [A-Z0-9 ]{0,64}(?:----- {0,8}(?:\\[rn]?|[\r\n]|[A-Za-z0-9+/]{1,16})?|-{0,4})/y,
    complete:
      /^-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?----- {0,8}(?:\\[rn]|[\r\n]|[A-Za-z0-9+/]{16})/u,
    block: true,
  },
];

// The closing line of a private key, and how much text may hold the start of one.
export const BLOCK_END = /-----END [A-Z0-9 ]{0,64}-----/gu;
export const BLOCK_END_LENGTH = 9 + 64 + 5;
