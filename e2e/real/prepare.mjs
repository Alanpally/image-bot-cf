// One-shot setup for the "real Worker + real D1" e2e lane.
//
// Playwright runs this before `wrangler dev` (same shell command). It wipes the
// local persistence dir, applies db/schema.sql, seeds the one session + two
// repos the specs expect, and generates a throwaway App key for the local run.
// Everything is local: no Cloudflare account, no network, no GitHub credentials.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const stateDir = resolve(".wrangler/e2e-state");
const seedFile = resolve(".wrangler/e2e-seed.sql");
const keyFile = resolve(stateDir, "app-key.txt");

rmSync(stateDir, { recursive: true, force: true });
mkdirSync(stateDir, { recursive: true });

// Throwaway RSA key, regenerated every run and never committed. The Playwright
// command passes it to wrangler via `--var GITHUB_PRIVATE_KEY:"$(cat …)"`.
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
writeFileSync(keyFile, privateKey, "utf8");

const env = {
  ...process.env,
  CI: "1",
  WRANGLER_SEND_METRICS: "false",
};

function wrangler(args) {
  execFileSync("npx", ["wrangler", ...args], { stdio: "inherit", env });
}

wrangler([
  "d1",
  "execute",
  "image-bot-e2e",
  "--local",
  "-c",
  "wrangler.e2e.jsonc",
  "--persist-to",
  stateDir,
  "--file",
  "db/schema.sql",
]);

writeFileSync(
  seedFile,
  `INSERT OR REPLACE INTO sessions
  (session_id, user_login, user_id, user_token, refresh_token, token_expires_at, created_at, expires_at)
  VALUES ('e2e-session', 'e2e-user', 777, 'e2e-user-token', NULL,
          '2099-01-01T00:00:00Z', '2026-11-30T00:00:00Z', '2099-01-01T00:00:00Z');

INSERT OR REPLACE INTO repos (installation_id, name, default_branch, enabled, is_private)
  VALUES (1, 'acme/site', 'main', 1, 0);
INSERT OR REPLACE INTO repos (installation_id, name, default_branch, enabled, is_private)
  VALUES (1, 'acme/trigger', 'main', 1, 0);
`,
  "utf8",
);

wrangler([
  "d1",
  "execute",
  "image-bot-e2e",
  "--local",
  "-c",
  "wrangler.e2e.jsonc",
  "--persist-to",
  stateDir,
  "--file",
  seedFile,
]);

console.log("e2e state ready:", stateDir);
