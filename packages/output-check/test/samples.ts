// Credential-shaped values, made when the tests run: none is written in a file.
import type { CredentialFormat } from "@llm-router/contracts";

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";

// `length` characters of `alphabet`, always the same ones.
export function filler(length: number, alphabet = LETTERS): string {
  let text = "";
  for (let index = 0; index < length; index += 1)
    text += alphabet.charAt((index * 7) % alphabet.length);
  return text;
}

const digits = (length: number) => filler(length, "1234567890");
const marker = ["T3Blbk", "FJ"].join("");
const keyLine = (word: string, kind: string) => `-----${word} ${kind}-----`;

export function privateKey(kind = "PRIVATE KEY", newline = "\n"): string {
  const body = [filler(64), filler(64), `${filler(20)}==`];
  return [keyLine("BEGIN", kind), ...body, keyLine("END", kind)].join(newline);
}

export function jsonWebToken(payloadLength = 40): string {
  return `eyJ${filler(30)}.eyJ${filler(payloadLength)}.${filler(43)}`;
}

export const SAMPLES: [CredentialFormat, string][] = [
  ["anthropic_key", `sk-ant-api03-${filler(93)}AA`],
  ["anthropic_key", `sk-ant-admin01-${filler(93)}AA`],
  ["openai_key", `sk-${filler(20)}${marker}${filler(20)}`],
  ["openai_key", `sk-proj-${filler(74)}${marker}${filler(74)}`],
  ["openai_key", `sk-svcacct-${filler(58)}${marker}${filler(58)}`],
  ["openai_key", `sk-admin-${filler(58)}${marker}${filler(58)}`],
  ...["AKIA", "ASIA", "ABIA", "ACCA"].map((prefix): [CredentialFormat, string] => [
    "aws_access_key_id",
    prefix + filler(16, UPPER),
  ]),
  ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_"].map((prefix): [CredentialFormat, string] => [
    "github_token",
    prefix + filler(36),
  ]),
  ["github_token", `github_pat_${filler(22)}_${filler(59)}`],
  ["gitlab_token", `glpat-${filler(20)}`],
  ["google_api_key", `AIza${filler(35)}`],
  ["slack_token", `xoxb-${digits(12)}-${digits(12)}-${filler(24)}`],
  ["slack_token", `xoxp-${digits(12)}-${digits(12)}-${digits(12)}-${filler(32)}`],
  ["slack_token", `xapp-1-${filler(11, UPPER)}-${digits(13)}-${filler(64)}`],
  ["stripe_live_key", `sk_live_${filler(24)}`],
  ["stripe_live_key", `rk_live_${filler(99)}`],
  ["hugging_face_token", `hf_${filler(34)}`],
  ["npm_token", `npm_${filler(36)}`],
  ["json_web_token", jsonWebToken()],
  ["json_web_token", jsonWebToken(900)],
  ["private_key", privateKey()],
  ["private_key", privateKey("RSA PRIVATE KEY", "\\n")],
  ["private_key", privateKey("PGP PRIVATE KEY BLOCK")],
  ["private_key", privateKey("EC PRIVATE KEY", " ")],
];

// Text that starts like a credential and is not one.
export const ORDINARY = [
  "Use sk-learn, task-based queues and risk_live_view.",
  "Call hf_hub_download from the npm_config_cache folder with gh_token unset.",
  "To go faster, install hf_transfer",
  "A JSON Web Token starts with eyJ. Then comes a dot.",
  "- one\n- two\n---\nA --- B ----- C",
  "A key file starts with -----BEGIN PRIVATE KEY----- and ends with an END line.",
  "`-----BEGIN PRIVATE KEY-----` is the first line.",
  `${keyLine("BEGIN", "PUBLIC KEY")}\n${filler(64)}\n${keyLine("END", "PUBLIC KEY")}`,
  "ghp_ AKIA AIza xoxb- glpat- sk- sk-ant- sk_live_ -----BEGIN ",
  `Commit ${filler(40, "0123456789abcdef")} fixed it.`,
  "caf\u00e9 \u{1F511} sk",
];
