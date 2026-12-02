# image-bot-cf

[![Install from GitHub](https://img.shields.io/badge/install-GitHub%20App-2f6f44?logo=github)](https://github.com/apps/image-bot-cf/installations/new)

Install from GitHub — public repositories are free, and no dashboard sign-in is required to start.

An image optimization bot for GitHub, built end-to-end on Cloudflare. Install it as a GitHub App: push images to your default branch and it opens — or updates in place — `imgbot*` pull requests with the lighter versions. Large repositories are split across a few PRs so each one stays inside GitHub's body and payload limits. Existing `.imgbotconfig` files and `[ImgBot] Optimize images` PR conventions keep working — see [Migrating from Imgbot](#migrating-from-imgbot).

Optimized images mean smaller files without sacrificing quality. Lossless compression is the default.

## What it does

- Watches every installed repository for pushes that touch images or `.imgbotconfig`
- Optimizes `.png .jpg .jpeg .gif .svg` (case-insensitive) and commits the results
- Opens `[ImgBot] Optimize images` pull requests — `imgbot`, `imgbot-2`, … — splitting a run that exceeds `maxFilesPerPr` files; repeated runs update the open ones in place
- Honors `.imgbotconfig`: `ignoredFiles`, `minKBReduced`, `aggressiveCompression`, `compressWiki`, `schedule`, `maxFilesPerPr`, `prTitle`, `prBody` (with `{optimization_ratio}` / `{optimization_details}` magic tags)
- Optimizes `<repo>.wiki` alongside the repo when `compressWiki: true`
- Deletes a shard branch on its next run once the PR is merged, and closes/deletes shards that no longer carry content (no leftover branches, no duplicate PRs); aborts politely if a human pushes to one of those branches
- Dashboard (GitHub OAuth) for repo toggles, default-branch override, manual "Request new optimization", and per-repo stats
- Tells you what it could **not** optimize: a folded "Not optimized" section in every PR body, plus one per-repository issue (`ImageBot report: images that could not be optimized`) that updates only when the list changes and closes itself once everything can be optimized

The contract with every optimization: **only strictly smaller files replace the originals**, and every result is decode-validated first. When in doubt, it keeps your original.

## How it works

```
GitHub App webhook (HMAC + dedupe)
  → Queue "router" → RepoLock (Durable Object, per-repo merge/coalesce)
  → Cloudflow Workflow "optimize-run": scan tree → optimize batches
       ├─ wasm codecs in-Worker (mozjpeg/jsquash, gifenc, svgo, …)
       └─ Containers fallback for oversized images (≥8MP / ≥15MB)
  → R2 staging → GraphQL createCommitOnBranch (Verified commit)
  → PR open / in-place update
```

State lives in D1 (runs, PRs, image cache, sessions), bytes live in R2 with TTL cleanup, and a 30-minute cron sweeps for stuck PRs. Everything deploys as one Worker: `npx wrangler deploy` builds the container image and ships the API + dashboard together.

## .imgbotconfig

Place it at the repository root (all fields optional):

```json
{
  "schedule": "daily",
  "ignoredFiles": ["docs/**"],
  "aggressiveCompression": false,
  "compressWiki": true,
  "minKBReduced": 10,
  "maxFilesPerPr": 200,
  "prTitle": "chore: compress images",
  "prBody": "Saved {optimization_ratio}\n{optimization_details}"
}
```

- `schedule`: `daily` | `weekly` | `monthly` — limit PRs to at most one per period, counted from the previous run, the way the original does it. Every automatic trigger is subject to it (push, installation, periodic re-scan); a manual "Request new optimization" from the dashboard is not. Without it, PRs open as images arrive
- `ignoredFiles`: matched with the original Imgbot's semantics, **not** a full glob engine. Case-insensitive, unanchored substring match; `**` crosses `/`; a **leading** `*` is a prefix wildcard; every other regex character keeps its regex meaning (`.` matches any character, `+` is a quantifier). A `*` that follows a `/` only repeats the slash, so `docs/*.png` matches neither `docs/a.png` nor `docs/x/a.png` (upstream quirk, kept for compatibility) — write `docs/**` or `**/*.png` instead
- `minKBReduced`: minimum total KB saved to open/update a PR (default 10; `0` or `null` = no threshold)
- Tip: add anything that is an **input** to something else — test fixtures, benchmark corpora, snapshot images — to `ignoredFiles`. A run rewrites matching files in place, and a fixture that has been "optimized" no longer reproduces whatever it was measuring. This repository ignores `bench/**` and `tests/fixtures/**` for exactly that reason (2026-11-29: its own corpus was optimized through the normal flow and the benchmark numbers stopped reproducing)
- `aggressiveCompression`: switch JPEG/PNG/GIF to lossy variants
- `maxFilesPerPr`: images per pull request (default **200**, clamped to 50–500). A 450-image run with the default opens three PRs (200 / 200 / 50); they can be merged in any order, one at a time
- `prTitle` / `prBody`: replace the PR title and body wholesale; `{optimization_ratio}`, `{optimization_details}` and `{skipped_details}` still expand at runtime — free on every plan. `{skipped_details}` is the "not optimized" block: it is already placed in the built-in body, and a custom body shows it only if you include the tag
- A single run scans at most **2,000 images** (tree order). On a larger repository the rest is recorded as
   `scan_truncated` in the run and is **not** picked up by later runs — narrow `ignoredFiles` or split the repo
   if you need full coverage
- Limits per PR: `maxFilesPerPr` images **and** 20 MB of source bytes (every optimized file is strictly smaller than its original, so this bounds the payload to the same 20 MB that GitHub-signed commits allow). One run opens at most 20 PRs; anything beyond that is **deferred to a later run** rather than squeezed into oversized PRs. Each shard only reports its own files (`*Total` is that shard's total). Every commit is GitHub-signed: PRs stay under 20 MB of optimized bytes (GitHub's own hard limit is a 45 MB request payload). An image that would still exceed 20 MB after optimization is **not delivered** — it is skipped and listed in the PR's "Not optimized" section (it is rare, and unsigned commits are not worth a second delivery path). A file that cannot fit in a single PR even alone is reported through `skipped_payload` with the numbers (narrow it with `ignoredFiles` or raise `minKBReduced`)

## Migrating from Imgbot

If you already run the original [Imgbot](https://github.com/imgbot/Imgbot), most of your setup carries over:

- `.imgbotconfig` at the repository root is read as-is — same field names, same meanings (see above)
- `prTitle` / `prBody` accept the same `{optimization_ratio}` and `{optimization_details}` placeholders, plus `{skipped_details}`
- Pull requests land on the same `imgbot` / `imgbot-N` branch names, and the default title is still `[ImgBot] Optimize images`

The one thing that changes is the installation: remove the Imgbot app before installing **image-bot-cf**, so the two aren't pushing to the same branch names.

## Development

```bash
npm install
npm run typecheck && npm test     # vitest: logic, codecs, ingress, workflow wiring
npm run dev                       # wrangler dev (needs .dev.vars, see .dev.vars.example)
npm run db:local                  # apply db/schema.sql to local D1
```

Benchmarks: `cd bench && node generate-corpus.mjs && node run-corpus.mjs` (20-image corpus, results in `bench/RESULTS.md`).

Real-repo end-to-end verification (maintainers): push a `.imgbotconfig` change or an image to a repo with the App installed, then inspect the run via `wrangler d1 execute image-bot-db --remote` and `wrangler workflows instances describe optimize-run <run_id>`. An empty diff is filtered by design — that is idempotency, not a bug.

## Self-hosting

1. Create a GitHub App: repository permissions **Contents: read & write**, **Pull requests: read & write**, **Issues: read & write**, **Metadata: read**; subscribe to `push`, `pull_request`, `installation`, `installation_repositories`; generate a webhook secret and a PKCS#1 private key; enable OAuth credentials for the dashboard. Permissions live under **Settings → Developer settings → GitHub Apps → your app → Permissions & events**; adding one later (e.g. `Issues` for the report) requires every installation to accept the update.
2. Copy `.dev.vars.example` → `.dev.vars` for local work; set remote secrets with `npx wrangler secret put <NAME>` (`GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`). Set `GITHUB_APP_SLUG` in `wrangler.jsonc` `vars` for the dashboard/PR install link. Optional: `QUOTA_DAILY_RUNS` caps runs started per installation per UTC day (`0` = unlimited).
3. `npx wrangler deploy` — also builds the `container/` Docker image used for oversized images.
4. Point the App's webhook at `https://<your-domain>/api/hook`.

Note: a Workflow instance pins the code version at creation — right after a deploy, wait ~1 minute before triggering runs.

## Documentation map

- [DESIGN.md](DESIGN.md) — full design spec, original-behavior contract, risk register (中文)
- [AGENTS.md](AGENTS.md) — agent/dev guide and hard-won gotchas (中文)
- [docs/todo.md](docs/todo.md) — open tasks, known limits and the decisions not to act (with the date of the last check)
- [LICENSES.md](LICENSES.md) — third-party component licenses
- `bench/RESULTS.md` — compression benchmark vs the original toolchain

## Credits

Behavior and UX parity with [Imgbot](https://github.com/imgbot/Imgbot) by [dabutvin](https://github.com/dabutvin) and contributors (MIT). This is an independent rebuild on Cloudflare, not affiliated with the original.

## License

MIT — see [LICENSE](LICENSE). Third-party components and their full license texts: [LICENSES.md](LICENSES.md) (compliance rationale & decisions) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

This product includes software developed by the Independent JPEG Group (`jpegtran`/MozJPEG lineage via `@jsquash/jpeg`).
