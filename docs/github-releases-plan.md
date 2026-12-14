# Plan: releases on GitHub, the website on GitHub Pages

<!-- help: none -->

Status: done, kept as the record of why releases work as they do. Written
2026-12-12 from `origin/next` at `aff23be` and the 6.4.0 client as it shipped
(`0a05503`); phases P1 to P6 (section 6.1) have landed, and the old host and
the scripts section 5.1 deletes are gone. What is still open is P7. How
releases work now is in docs/maintaining.md and site/README.md: where this
plan and those disagree, they are right. It ships with releases while it is
in docs/.

## Owner decisions this plan builds on (2026-12-12)

- The repository is public. Releases are GitHub Releases on it.
- Managed and government PCs reach github.com and objects.githubusercontent.com.
  Section 7 explains why release-assets.githubusercontent.com must be checked
  too.
- GitHub Actions builds and publishes releases: nightly betas from `next`,
  stable from `master`.
- The website (`site/public`) moves to GitHub Pages. The release server
  (`scripts/release-server/`, `wingman-release`, FTP upload to `/content/`) is
  retired.
- These do not change:
  - one release, 27.1.0;
  - Electron stays frozen at 44.4.5 at its approved path and is never re-signed;
  - every install checks the Ed25519-signed manifest and every file's SHA-256;
  - stable's PowerShell scripts are Authenticode-signed with Azure Artifact
    Signing (account `wingmansigning`, profile `WingmanPublic`).
- The hard constraint (#826): every installed 6.4 copy updates to 27.1 with its
  own, unchanged update code.

## Summary

1. **Bridge.** GitHub Pages cannot answer with HTTP redirects, and 6.4 builds
   every download address as `https://agent.ascii.computer/content/` plus a
   relative path. So the bridge serves copies, not redirects. The custom
   domain `agent.ascii.computer` points at Pages. The Pages build puts a
   format-2 `/content/` tree into the site: the signed channel manifests, the
   source archive, the per-file objects and the win32-x64 dependencies archive
   of at most two releases, plus the signed Electron archive at its current
   address. The Pages job downloads each of these from a GitHub Release and
   checks it against the signed manifest. The dictation model (654 MB) is not
   copied.
2. **27.1 reads something else.** It reads a single-file signed envelope at
   `https://agent.ascii.computer/releases/<channel>.json`. Its files come from
   GitHub Release assets under one address prefix that is fixed in the code.
   If the new address is missing, it falls back to `/content/`, so readers can
   land before any writer.
3. **State.** A protected orphan branch, `release-state`, holds the live signed
   manifests and their history. It replaces `/var/lib/wingman-release/manifests`
   with the same folder layout, so `scripts/release-manifests.js` keeps working
   for publish, renew, pause and rollback.
4. **Workflows.** One release workflow: plan, test, build on Windows, sign the
   scripts with Artifact Signing through OIDC, sign the manifest in a protected
   environment, upload a draft release, install the candidate, publish, then
   deploy Pages. A management workflow handles renew, pause, rollback and the
   bridge target. A Pages workflow builds the site.

---

## 1. The bridge for 6.4

### 1.1 What the 6.4 client does (evidence at `0a05503`)

| Question | Answer | Code |
| --- | --- | --- |
| Which URL does it poll? | `https://agent.ascii.computer/content/channels/<channel>.json`, then the same address plus `.sig`. `EDITH_UPDATE_URL` overrides the base; installed copies do not set it. Stable reads `stable.json` only. Beta reads `stable.json` and `beta.json` and takes the one released later. A 404 for either file means "not published" (`null`). | `src/update/updater.js:25`, `:31-34`, `:182-189`, `:195-208`, `:217-237` |
| May a manifest name another host? | **No.** Every file address is `${baseUrl}${file}`. The source archive must be exactly `source/<sha256>.zip`, and dependency archives must match `modules/<name>.zip`. Copies that predate the source archive fetch `objects/<sha256>`. | `updater.js:77`, `:332`, `:380`; `src/update/release.js:51`, `:73-76` |
| How does it follow redirects? | It follows up to 5 hops to **any host**, never from HTTPS to HTTP. On Windows, every update download goes through `curl.exe` from System32 (`--location --max-redirs 5 --proto-redir =https`). Elsewhere it uses fetch with manual redirects. The desktop passes Electron's `net.fetch`, which follows redirects itself, and only the final address is checked. | `src/desktop/updates.js:35-42`; `src/update/curl.js:12-16`, `:20-33`; `src/update/transport.js:5`, `:27-48` |
| Timeouts | fetch: the download stops if nothing arrives for 30 s. curl: 30 s to connect, and the transfer fails below 1 byte/s for 60 s. curl tries 5 times, resuming with `--continue-at -` after errors 7, 16, 18, 28, 52, 55, 56 and 92, and starting over after error 33. | `transport.js:4`, `:11-22`; `curl.js:23-25`, `:40-43`, `:75-96` |
| Size limits | Manifest up to 4,000,000 bytes; signature up to 512 characters; each listed file up to 200 MB; the source archive and each dependencies archive up to 1 GB; 20,000 files at most. | `release.js:9`, `:44-46`; `src/update/signing.js:8` |
| Manifest rules | `format: 2`, `name: "EDITH"`, the requested `channel`, a three-part version, a commit, `releasedAt`, an `expires` later than `releasedAt`, and notes of 8,000 characters at most. Fields it does not know are ignored. An expired manifest is refused. "Newer" means a different commit with a later `releasedAt`. | `release.js:11`, `:102-117`, `:121-135`; `updater.js:204-206` |
| Dependencies | It takes the prebuilt `modules.builds["win32-x64"]` archive when `modules.fingerprint` matches the new lockfile. Otherwise it runs `npm ci`, which needs npm next to `node`. The desktop runtime has no npm, so on a typical Windows PC **the bridge must serve the win32-x64 archive**. | `updater.js:167-178`, `:405-423` |
| Electron runtime | Read from the **staged release's** `src/desktop/electron-runtime.json`. The runtime already in Program Files or the cache is used when version and SHA-256 match, so 6.4 copies download nothing. When a download is needed, `url` may be any `https://` address that ends in `/<archive>`. The folder name comes from the version and the SHA-256 only, so changing `url` alone does not move the approved path. | `updater.js:495-500`; `src/desktop/launch.js:65-83`, `:111-117`, `:202-204`, `:287-296`, `:335-342` |
| Dictation model | `${base}models/<id>/<file>`, so `/content/models/parakeet-unified-en-0.6b-int8/`. The encoder alone is 654,040,552 bytes. | `src/dictation/model.js:41`, `:72-97`; `src/dictation/parakeet-model.json:15` |

The live 6.4.0 stable manifest lists 504 files (7.3 MB unpacked), a 2.5 MB
source archive and one dependencies archive:
`modules/d8af2e22…-win32-x64-29d1f36bbe446b05.zip`, 255,159,700 bytes. The
Electron archive is 158,141,617 bytes.

### 1.2 Why copies on Pages, not redirects

GitHub Pages has no server configuration (no `.htaccess`, `_redirects` or
headers). It cannot send a 301 or 302 for a path
([GitHub Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits);
[redirects on GitHub Pages](https://docs.github.com/enterprise/2.4/user/articles/redirects-on-github-pages)).
6.4 cannot be told to use another host (table above). With
`agent.ascii.computer` on Pages, every file 6.4 asks for must therefore be a
real file in the Pages site.

That fits. Pages allows a published site of at most 1 GB and a deploy artifact
under 10 GB. GitHub documents no per-file limit for sites deployed by Actions:
the 100 MB file limit is git's, and site files are not committed
([upload-pages-artifact](https://github.com/actions/upload-pages-artifact)).
Phase 3 proves this with the real 255 MB file on `cobysmckinney.github.io`
before DNS moves.

**Budget** (bytes are from the live manifests):

| Content | Size |
| --- | --- |
| Website (`site/public`) | about 1 MB |
| One bridge release: source + objects + win32-x64 modules | 2.5 + 7.3 + ≤255 ≈ 265 MB |
| A second bridge release (the rollback target, or beta) | ≈ 265 MB, or 10 MB when it shares the modules archive |
| Signed Electron 44.4.5 archive, at its current address | 158 MB |
| **Total, worst case** | **≈ 690 MB** |

The rule: at most two releases' files under `/content/`, and the Pages build
fails above 900 MB. The dictation model would bring the total over 1 GB, so it
stays off Pages (1.5).

### 1.3 Pages copies or release assets: the choice

The choice is **copies on Pages**, with each one taken from a release asset:

- 6.4 accepts only same-host relative paths (`release.js:51`, `:73-76`;
  `updater.js:77`), and Pages cannot redirect. Without a second host in front,
  pointing 6.4 at release assets is impossible.
- The files are not committed to git. The Pages job downloads them from the
  GitHub Releases that hold them, checks each one's size and SHA-256 against
  the signed manifest, and refuses the deploy if anything differs.

**Fallback B, used only if Phase 3 shows that Pages refuses the large files:**
keep a redirect-only front for `agent.ascii.computer`. That could be the
existing Caddy host with redirects only, or a CDN redirect rule. It answers
`/content/source|modules|objects|electron/*` with a 302 to
`https://github.com/cobysmckinney/EDITH/releases/download/<tag>/<asset>`.
6.4 follows that: two hops (front → github.com → release-assets) is within
its 5. The site itself would still be on Pages under another name. This
keeps a server, which the owner wants retired, so it is the fallback only.

### 1.4 Which manifests `/content/` serves

- `/content/channels/stable.json` (+ `.sig`): a **format-2** manifest with
  `name: "EDITH"` and relative paths, signed with the release key. It names
  the **bridge target**: a release the owner chooses, which 6.4 is proven to
  update to (Phase 3 and the release workflow's bridge test). It starts as
  6.4.0, re-served byte for byte, then becomes 27.1.0. It moves later only on
  purpose (`release-manage.yml bridge-target`) and only after the bridge test
  passes for the new target.
- `/content/channels/beta.json`: until 27.1.0, the newest nightly, so 6.4 beta
  copies exercise the 6.4 → 27.x update before stable does. After 27.1.0 it
  names the bridge target or is removed: a 404 is "not published", and beta
  then takes stable (`updater.js:200`, `:233-236`).
- `releasedAt` is the signing time, as today (`scripts/release-manifests.js`,
  #725), so 27.1.0 is newer than 6.4.0 under `isNewer` (`release.js:132-135`).
- Files: `source/<sha>.zip`, `objects/<sha>` (taken from the same source
  archive, so 6.0–6.3 copies have the per-file path their code uses),
  `modules/<file>.zip` (win32-x64), and
  `electron/signed-8ea7670d94e5/electron-v44.4.5-win32-x64.zip` (unchanged
  bytes, same address, for 6.4 launchers that lost their runtime and for a
  fallback to 6.4).
- The 6.4.0 files stay as the rollback target for 30 days after 27.1.0, then
  leave. That needs one release's worth of room.

### 1.5 What does not carry over

- **Dictation model on 6.4.** After cut-over, a 6.4 copy that has not
  downloaded the model gets "not found on the update server". Models already
  downloaded keep working. 27.1 downloads the model from a fixed release
  (`model-parakeet-unified-en-0.6b-int8`), and a 6.4 copy reaches 27.1 at its
  next update check. Hosting 654 MB on Pages would break the 1 GB budget.
- **Security headers.** Pages cannot set the headers Caddy sends today (CSP,
  Permissions-Policy, `frame-ancestors`, `no-cache` on manifests, `text/plain`
  for the installers). See 4.4.

### 1.6 How long `/content/` must stay

- **At least 12 months after 27.1.0 ships.** Without telemetry, how many 6.4
  copies remain is unknown. A copy that is rarely started may come back months
  later. The space is small (≈ 430 MB once 6.4.0's files leave).
- The scheduled workflow renews the bridge manifests within 45 days of expiry
  (`renewChannels`, `RENEW_WITHIN_DAYS`; lifetime 180 days). If renewal stops,
  the bridge ends by itself within 180 days: copies see "the release
  information … expired" (`updater.js:204-206`).
- Taking `/content/` away later is a recorded owner decision, not a cleanup.

### 1.7 What the first 27.1 client reads instead

- The manifest is `https://agent.ascii.computer/releases/<channel>.json`, a
  **format-3 envelope** in one file:
  `{ "format": 3, "manifest": "<manifest JSON as signed>", "signature": "<base64>" }`.
  Manifest and signature arrive in one response, so Pages' CDN cache (about
  10 minutes) cannot pair a new manifest with an old signature. Inside, the
  manifest keeps every format-2 field and adds
  `assets: { tag, files: { "<role or path>": "<asset name>" } }`.
- Files come from
  `https://github.com/cobysmckinney/EDITH/releases/download/<tag>/<asset>`.
  The prefix is fixed in `src/update`. The manifest supplies only `tag` and the
  asset names, checked by pattern, so even a validly signed manifest cannot
  send clients to another host. `EDITH_UPDATE_URL` still overrides everything
  (mirrors, tests, the localhost candidate check in 3.3).
- **Fallback while the change rolls out:** when the envelope gives
  `notFound`, the 27.x client reads `/content/channels/<channel>.json` with its
  current format-2 code. Readers can then land on `next` before anything
  publishes format 3. Remove the fallback in the first release after the
  cut-over is complete (27.2).
- Model: `model.js` builds its address from the model release's tag.
  Electron: see owner decision E in 6.3.
- `install.mjs` (fresh installs and `install.ps1`'s second step) gets the same
  reader and fallback. A test keeps its parser and `src/update` in agreement,
  as one already does for the keys.

---

## 2. Release layout

### 2.1 Tags and assets

| Kind | Tag | Marked | Assets |
| --- | --- | --- | --- |
| Stable | `v27.1.0` (`v<version>`, as `release-plan.js` `tagChannel` expects) | Latest | `source-<sha256>.zip`, `objects-<sha12>.zip` (bridge only, see below), `stable.release.json` (format-3 envelope), `stable.json` + `stable.json.sig` (format 2), `SHA256SUMS` |
| Beta (nightly) | `nightly-YYYYMMDD[-<sha7>]`; version `<line>-beta.YYYYMMDD[.k]` from `scripts/release-version.js` (#732) | Pre-release | the same, for `beta` |
| Dependencies | `deps-<fingerprint12>` | Pre-release, never latest | `modules-<platform>-<sha16>.zip` for win32-x64, then linux-x64 and darwin-arm64 (#738) |
| Runtime | `runtime-electron-v44.4.5-signed-8ea7670d94e5` | Pre-release, never latest | `electron-v44.4.5-win32-x64.zip`: the same signed bytes as today, uploaded once |
| Model | `model-parakeet-unified-en-0.6b-int8` | Pre-release, never latest | the four files of `parakeet-model.json` |

- The dependencies archive is uploaded once for each lockfile fingerprint,
  not with every nightly. This is today's `publishedModules` reuse, moved to a
  release. Format-3 manifests name it by tag and asset.
- Per-file objects are not uploaded as about 500 separate assets. A release's
  Pages job unpacks them from the source archive it already has and checks
  each against the manifest's per-file SHA-256. `objects-<sha12>.zip` is
  needed only if that turns out to be awkward.
- Limits: 1,000 assets per release; each file under 2 GiB; no total limit
  ([About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)).
- **Immutable releases:** turn them on. Assets and tags are fixed once a
  release is published, and only a draft can change, so the workflow uploads
  everything to a draft and publishes last
  ([immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)).
  Renew, pause and rollback change only manifests in `release-state` and on
  Pages, never a release.

### 2.2 How a client finds "current stable" and "current beta"

It reads the **signed manifest at a fixed URL on Pages**, not `releases/latest`:

- `GET /repos/{owner}/{repo}/releases/latest` is the REST API: 60 requests an
  hour per IP without a token
  ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
  A government network behind one NAT address would hit that at once.
- "Latest" is not signed and cannot express beta, pause, rollback or expiry.
  The expiry is what stops a frozen server from hiding newer releases.
- `github.com/<repo>/releases/latest/download/<asset>` is not rate-limited the
  same way, but it has the same problems. It can be a convenience link on the
  website, never what the updater relies on.

### 2.3 Release state: the `release-state` branch

An orphan branch, `release-state`, protected by a ruleset. Only the release
workflows push to it, through a deploy key that the ruleset lets past
(`RELEASE_STATE_DEPLOY_KEY`, in the `release` environment):

```
live/stable.json, live/stable.json.sig          format 2, what /content/ serves
live/beta.json,   live/beta.json.sig
live/stable.release.json, live/beta.release.json   format-3 envelopes, what /releases/ serves
bridge.json                                    the bridge target(s) and kept rollback target
history/<channel>/<time>-<action>-<commit>.json(.sig)   keepManifest's layout, unchanged
```

`scripts/release-manifests.js` already takes hooks (`live`, `sign`,
`publish`, `keep`, `history`, `filesPublished`), so they map like this:

| Hook | Release server today | GitHub |
| --- | --- | --- |
| `live(channel)` | read the live manifest from `/content/` | read `live/` from `release-state`; the post-deploy check confirms Pages serves the same bytes |
| `keep` / `history` | `/var/lib/wingman-release/manifests` | `history/` in `release-state` (git history is the audit log) |
| `publish` | FTP `goLive` (atomic rename) | commit `live/` + dispatch `pages.yml`; a Pages deployment replaces the whole site at once |
| `filesPublished` | HEAD `/content/<file>` | HEAD the release-asset URL, following redirects, with the size checked; also the `/content/` copy for format 2 |

- **Publish-time ordering (#725):** assets go up as a draft. The draft is
  checked (3.3), then published, so its assets are public. The asset URLs are
  then HEAD-checked. Only after that is the manifest committed and Pages
  deployed. **The manifest is always last.**
- **Pause and rollback:** `release-manage.yml` with
  `action=pause|rollback`, a channel, and optionally `to` and `force`. Same
  code, same rules: `chooseTarget` and `betaRollbackConflict`. A rollback of
  `/content/stable` to 6.4.0 works while 6.4.0's files are still on Pages
  (1.4).
- **Renewal:** the nightly run and a daily schedule run `renewChannels` with
  `within: 45` over all four live manifests (two formats × two channels). The
  `release-plan.js` expiry warning becomes a failed run, and GitHub emails the
  owner.

---

## 3. Workflows

All third-party actions are pinned by full commit SHA, with a version comment
(`uses: owner/action@<40-hex> # v2.x.y`). Dependabot updates them. Every job
declares minimal `permissions`. The default `GITHUB_TOKEN` stays read-only.
The release, management and Pages workflows share one `concurrency` group
(`release`), with `cancel-in-progress: false`.

### 3.1 Environments

| Environment | Branches | Protection | Holds |
| --- | --- | --- | --- |
| `signing` | `next`, `master` | branch rule only | **variables** (not secrets): `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `ARTIFACT_SIGNING_ENDPOINT`, `ARTIFACT_SIGNING_ACCOUNT=wingmansigning`, `ARTIFACT_SIGNING_PROFILE=WingmanPublic` |
| `release` | `next`, `master`; tags `nightly-*`, `v*` | branch rule only | **secrets** `EDITH_RELEASE_KEY_PEM` (Ed25519 private key; the name `publish.yml` already uses) and `RELEASE_STATE_DEPLOY_KEY` |
| `stable-approval` | `master` | **required reviewer: the owner** | nothing; a gate job that stable and stable management actions need |
| `github-pages` | `next`, `master` | branch rule only | created by Pages |

GitHub checks an environment's branches against the branch a run was
started on (its `--ref`), not the code a job checks out. So every run that
needs `stable-approval` (a stable release, a dry run too, and the stable and
`bridge-target` actions of `release-manage.yml`) is started on `master`:
`gh workflow run release.yml --ref master -f channel=stable`. Started on the
default branch, `next`, its `approve` job fails and nothing after it runs.

Keeping signing (Azure, Windows, after `npm ci`) apart from the Ed25519 key
(Linux, no `npm ci`) means third-party npm code never runs in a job that can
read the release key. `scripts/release-manifests.js` already uses only Node
built-ins and `src/update`.

### 3.2 `release.yml`: nightly beta and stable

Triggers: a `schedule` (nightly, Pacific night; it runs on the default branch,
`next`) and `workflow_dispatch` (`channel`, `fix`, `dry_run`): a beta by hand
from `next`, a stable by hand from `master` (`--ref master`, behind
`stable-approval`, 3.1). There is no `push` trigger: merging `next` into
`master` publishes nothing until the owner starts the stable run.

1. **plan** (ubuntu, contents: read). Uses `release-plan.js`, which reads
   `release-state` instead of `/content/`. It decides whether to publish
   (skipped when a channel already serves the commit), computes the version
   and tag with `scripts/release-version.js` (#732, which refuses a stable
   version that does not fit the scheme), and checks expiry.
2. **approve** (stable only, environment `stable-approval`): waits for the
   owner.
3. **test**: `npm ci && npm test` on ubuntu, and on windows-2025 on Electron's
   Node (#803). Nightly also needs the full Windows run (#803) to be green.
4. **build** (windows-2025, environment `signing`, permissions
   `id-token: write`, `contents: read`):
   1. `npm ci`; `node scripts/release-build.js --stage` (today's
      `release-ftp.js` build without upload) writes the release tree and
      `to-sign.txt`, the PowerShell scripts (`.ps1`, `.psm1`, `.psd1`) and,
      with #741, the unsigned PE files in the dependencies tree;
   2. `azure/login` (OIDC: `client-id`, `tenant-id`, `subscription-id`);
   3. `azure/artifact-signing-action` (`@v2`, pinned by SHA) with `endpoint`,
      `signing-account-name`, `certificate-profile-name`,
      `files-catalog: to-sign.txt`, `file-digest: SHA256`,
      `timestamp-rfc3161: http://timestamp.acs.microsoft.com`,
      `timestamp-digest: SHA256`
      ([artifact-signing-action](https://github.com/Azure/artifact-signing-action)).
      The action is Windows-only, and the signer needs the "Artifact Signing
      Certificate Profile Signer" role. **Both channels are signed** (#734).
   4. `node scripts/release-build.js --seal`: checks every listed file is
      validly signed (`hasValidSignature`, `scripts/code-signing.js`), then
      hashes, zips the source archive (and the dependencies archive when its
      fingerprint is new) and writes the **unsigned** format-2 and format-3
      manifests;
   5. uploads the result as a workflow artifact (retention 7 days).

   If the action cannot sign `.ps1` through its catalog (its README shows
   only exe, dll and msix), step 3 runs `scripts/code-signing.js` with SignTool
   and the Artifact Signing dlib instead. That code already supports a signed-in
   Azure CLI session, which `azure/login` provides. Phase 3 settles which.
5. **sign-manifest** (ubuntu, environment `release`, no `npm ci`): checks out
   the same SHA, downloads the artifact, signs both manifests with
   `signManifest` (verified against `src/update/release-key.js` before it
   leaves the job), writes them back to the artifact, and deletes the key file.
6. **draft** (ubuntu, `contents: write`): `gh release create <tag> --draft`
   with the assets. If the fingerprint is new, it also creates
   `deps-<fingerprint12>` (draft, then published once complete).
7. **candidate** (windows-2025 and ubuntu, `contents: read`): downloads the
   draft's assets with the token, serves them from `http://127.0.0.1:<port>/`
   in both layouts, and runs:
   - fresh install: `install.mjs --base http://127.0.0.1:<port>/…`, then
     `scripts/verify-install.js`; Windows also runs the desktop smoke test and
     `signtool verify /pa` on the shipped scripts (and on the binaries, #741);
   - **bridge test (Windows):** install 6.4.0 from its own pinned files, then
     run *6.4's* update (`src/main.js update`) with `EDITH_UPDATE_URL` pointing
     at the localhost `/content/` tree that names this candidate, start the
     result, and check that `active.json` names the candidate. This is #735's
     check plus #826's path, before anything is live.
8. **publish** (ubuntu, environment `release`, `contents: write`): publish
   the draft (stable with `--latest`; beta as a pre-release), HEAD-check every
   asset URL, commit the signed manifests to `release-state/live` and
   `history`, then `gh workflow run pages.yml --ref next`. That dispatch
   works with `GITHUB_TOKEN`
   ([GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token)).
   For beta it updates `/content/channels/beta.json` only before 27.1.0, or
   when the owner has set beta to follow the bridge.
9. **live-check** (after the Pages run): read
   `https://agent.ascii.computer/releases/<channel>.json` until it names the
   commit (up to 15 minutes, because of CDN caching), then install from the
   live site on Linux and Windows. If this fails, the run fails and the owner
   is emailed. It does not roll back on its own (pause and rollback are
   deliberate).
10. **after stable** (#740): opens pull requests `master → next` and for
    next's version line. PRs opened by `GITHUB_TOKEN` have their CI runs held
    for approval, so either approve them by hand or add a GitHub App token
    later
    ([triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)).

`dry_run: true` stops after step 7. Phase 3 runs it that way.

### 3.3 `release-manage.yml`

`workflow_dispatch` with `action` (`renew`, `pause`, `rollback`,
`bridge-target`), `channel`, `to`, `force`, and for `bridge-target` a tag.
Environment `release`; stable actions and `bridge-target` also need
`stable-approval`, so they are started with `--ref master` (3.1). It calls
`renewChannels` or `withdrawRelease` with the hooks from 2.3, then dispatches
`pages.yml`. A daily `schedule` runs `renew` with `within: 45`.

### 3.4 `pages.yml`

Triggers: `push` to `master` touching `site/**`, `workflow_dispatch` (from
the two workflows above), and `schedule` (daily, so the site follows a
renewal even if a dispatch was missed).

1. **assemble** (ubuntu, `contents: read`): check out `master` (`site/public`)
   and `release-state`. Copy `site/public` to `_site/`. Then:
   - `_site/releases/<channel>.json`: from `live/*.release.json`;
   - `_site/content/channels/<channel>.json(.sig)`: from `live/*.json(.sig)`;
   - for each format-2 manifest in `live/`, plus the rollback target in
     `bridge.json`: download its source archive and win32-x64 dependencies
     archive from their releases, **check size and SHA-256 against the signed
     manifest**, and write them to `content/source/`, `content/modules/`, and
     `content/objects/<sha>` (unpacked from the source archive, each one
     checked);
   - the Electron archive from the runtime release into
     `content/electron/signed-8ea7670d94e5/`, checked against
     `src/desktop/electron-runtime.json`;
   - fail if `_site` is larger than 900 MB, or if any manifest does not verify
     with the keys in `src/update/release-key.js`.
2. `actions/upload-pages-artifact` (v3, pinned by SHA), then
   **deploy** (environment `github-pages`, `pages: write`, `id-token: write`):
   `actions/deploy-pages` (v4, pinned by SHA)
   ([deploy-pages](https://github.com/actions/deploy-pages)).

Downloads go through the Actions cache, keyed by SHA-256, so a nightly deploy
does not fetch 255 MB again every night. The repository cache limit is 10 GB.

### 3.5 Unchanged or retired workflows

- `ci.yml` stays, with #803's changes.
- `publish.yml` is deleted (5).
- `releases.yml` (the vendored bundle) stays. `release:vendored` reads the
  Electron archive from the runtime release instead of `/content/`.

### 3.6 What the owner creates

**GitHub** (repository settings):
- environments `signing`, `release`, `stable-approval` (required reviewer:
  the owner) and `github-pages` (master only), with the branches in 3.1;
- secret `EDITH_RELEASE_KEY_PEM` in `release`: the existing Ed25519 private
  key. Never the backup key from #726, which stays offline;
- a write deploy key on the repository for `release-state`, with its private
  half as secret `RELEASE_STATE_DEPLOY_KEY` in `release`;
- variables in `signing`: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`,
  `AZURE_SUBSCRIPTION_ID`, `ARTIFACT_SIGNING_ENDPOINT` (the account's regional
  endpoint, for example `https://<region>.codesigning.azure.net/`),
  `ARTIFACT_SIGNING_ACCOUNT=wingmansigning`,
  `ARTIFACT_SIGNING_PROFILE=WingmanPublic`;
- rulesets:
  - `release-state`: no deletion and no force push; only the deploy key may
    push;
  - tags `v*`, `nightly-*`, `deps-*`, `runtime-*` and `model-*`: no deletion
    and no update;
- immutable releases turned on;
- Actions: require actions pinned to a full SHA where the setting exists;
  require approval for workflows from forks;
- after retirement, remove `EDITH_FTP_PASSWORD` and `EDITH_FTP_USER`.

**Azure** (tenant of `wingmansigning`):
- an Entra app registration, for example `wingman-github-signing`, with no
  client secret;
- a federated credential on it:
  - issuer `https://token.actions.githubusercontent.com`;
  - subject `repo:cobysmckinney/EDITH:environment:signing`;
  - audience `api://AzureADTokenExchange`

  ([OIDC in Azure](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-azure));
- a role assignment for its service principal: **Artifact Signing Certificate
  Profile Signer**, scoped to the `WingmanPublic` certificate profile of
  `wingmansigning`;
- the existing desktop service principal (`azure-signing.json`) stays for
  signing on the desktop.

---

## 4. GitHub Pages

### 4.1 Build and deploy

Pages' source is GitHub Actions (Settings → Pages → Build and deployment →
Source: GitHub Actions), so nothing is committed to a `gh-pages` branch.
Section 3.4 is the workflow. The site follows `master`, as it does today.

**At the cut-over (owner, 2026-12-12):** `master` still holds 6.4, without
this workflow or the scripts that build the site, until 27.1 ships. So
`pages.yml` runs from `next` (its own scripts) and checks out only
`site/public` from `master`; the release workflows start it with `--ref next`,
and the `github-pages` environment allows `next` and `master`. The site's
pages still follow `master`.

### 4.2 Custom domain and HTTPS

- Verify the domain for the account first, so no other account can claim it:
  a TXT record at `_github-pages-challenge-cobysmckinney.agent.ascii.computer`
  (or for the parent domain `ascii.computer`), with the value GitHub shows
  ([verifying a custom domain](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages)).
  Keep the record afterward.
- DNS: replace the A record of `agent.ascii.computer` with
  `CNAME cobysmckinney.github.io`. Lower the TTL to 300 a day before.
- Set the custom domain to `agent.ascii.computer` in Settings → Pages. Once the
  certificate is issued (minutes to an hour), turn on **Enforce HTTPS**.
  During that window, HTTPS to the new host can fail. 6.4 and the installers
  report "could not reach" and try again later. Cut over at a quiet hour.
- Pages' addresses are Fastly's 185.199.108.153 to 185.199.111.153. Networks
  that allow by IP need them; allowing by name needs only the name.

### 4.3 Install scripts

| File | What changes |
| --- | --- |
| `site/public/install.ps1` | `$site` stays `https://agent.ascii.computer`. The runtime pin's `Url` follows owner decision E (only the address changes; size and SHA-256 stay, and `test/site.test.js` keeps it equal to `electron-runtime.json`). The header names the hosts IT must allow. |
| `site/public/install.mjs` | `DEFAULT_BASE` becomes the format-3 reader (1.7), keeping `--base` and `EDITH_UPDATE_URL`. It falls back to `/content/` while the fallback exists. It keeps the second try when a signature does not match. |
| `site/public/install.sh` | No change in what it fetches (`install.mjs` from the site); only the host list in its comments. |

### 4.4 What Pages cannot do, and what to do about it

- **Content-Type of `install.ps1` and `install.sh`.** Caddy sends
  `text/plain`; Pages picks the type from the extension. **Before cut-over,
  test** `irm https://<pages>/install.ps1 | iex` in Windows PowerShell 5.1 and
  PowerShell 7, and `curl … | bash`. The documented curl.exe form
  (`curl.exe -fsSL … | Out-String | iex`) does not depend on the type. If
  `irm` fails, the documented command changes to the curl.exe form before DNS
  moves.
- **Security headers** (CSP, Permissions-Policy, `frame-ancestors`): move the
  CSP into a `<meta http-equiv="Content-Security-Policy">` on the site and
  demo pages (`frame-ancestors` cannot be set that way). The site has no
  forms, no logins and no cookies, so the loss is small. Write it down in
  site/README.md.
- **Caching:** Pages answers with `Cache-Control: max-age=600`, and the
  client's `no-cache` request header may not get past the CDN. A new manifest
  can therefore take about 10 minutes to reach everyone. The format-3 envelope
  avoids a mismatched pair (1.7). The format-2 bridge changes rarely, and a
  mismatched pair only makes 6.4 report "not signed" and try again at its next
  check.
- **Bandwidth:** soft limit 100 GB a month. Once 27.1 clients download from
  Releases, Pages bandwidth is the bridge (each 6.4 copy once, ≈ 260 MB) and
  first installs while the runtime is still on Pages (decision E).

---

## 5. What to delete, keep or change

### 5.1 Code and workflows

| Item | What happens |
| --- | --- |
| `scripts/release-server/` (`wingman-release`, `setup.sh`, `site-deploy-command`, nightly service and timer) | **Delete** (Phase 6), with `test/release-server.test.js`. |
| `scripts/release-upload.js` (FTPS, `goLive`, `checkRename`) | **Delete**, with its tests. |
| `scripts/release-ftp.js` | **Split and rename** to `scripts/release-build.js` (`--stage`, `--seal`). Keep the source archive, the objects for the bridge, the dependencies build and reuse, `signReleaseScripts`, the release notes and the manifest writing. Drop `--upload`, `--check-rename`, `EDITH_FTP_*` and `publishedManifest`'s read from `/content/` (it reads `release-state`). Until Phase 6 a thin `release-ftp.js` stays, so the frozen server can still roll back (6.4). |
| `scripts/release-manifests.js` | **Keep.** Only the hooks change (2.3). |
| `scripts/release-plan.js` | **Keep and adapt**: it reads `release-state`; tags as today; the version comes from `release-version.js`. |
| `scripts/release-version.js` (calendar-version delegate, #732) | **Keep**; `release.yml` calls it. |
| `scripts/code-signing.js` | **Keep**: signing on the desktop, `hasValidSignature` in `--seal`, and the fallback if the action cannot sign `.ps1`. |
| `scripts/sign-electron.js` | **Keep**, frozen (#827). Its `--upload` target becomes the runtime release (`gh release upload`), used only if a new runtime is ever approved. |
| `scripts/release-key.js`, `bundle.js`, `zip.js`, `verify-install.js` | **Keep.** |
| `.github/workflows/publish.yml` | **Delete** (Phase 6). `release.yml` replaces it. |
| Merged #838 (renew, ordering, pause, rollback, atomic go-live) | **Keep** `release-manifests.js` and its tests; replace the FTP `goLive` with the Pages deploy (whole site at once, envelope in one file). |
| #842 (not merged) | **Do not merge as is.** Keep `scripts/release-notes.js`, `docs/releases/unreleased/README.md`, the fragment format and their tests (`release.yml` collects the fragments into the release notes and the GitHub release body), in a new small PR. Drop `code-signing-jsign.js`, `setup-signing.sh`, the server and `publish.yml` changes, and the jsign tests. |

### 5.2 Documentation

- `docs/maintaining.md`: rewrite "Publishing", "Code signing" (Actions for
  releases, the desktop as fallback) and "Signed desktop runtime" (upload
  target). Update "The release key" (where the key lives: owner's desktop and
  the `release` environment; backup offline per #726).
- `site/README.md`: replace "The host", "Deploying the site", "Setting up
  /content/" and all of "Publishing a release" ("The release server",
  "Taking a release back", "Publishing from GitHub Actions", "Publishing by
  hand") with "Pages", "The bridge (`/content/`)" and "Releases on GitHub". Keep
  "The page", "The installers" (updated hosts) and "The live demo".
- `AGENTS.md`, release paragraph: replace the `wingman-release`, FTP and
  "stable is uploaded from the Windows computer" text with the workflows.
  Mention the `release-state` branch, and that `/content/` is a format-2
  bridge that must stay readable by 6.4.
- `docs/installing.md` (and #737's page): the hosts to allow:
  `agent.ascii.computer`, `github.com`, `release-assets.githubusercontent.com`
  (and `objects.githubusercontent.com`; see 7).

### 5.3 The old host

Deleted by the owner on 2026-12-13 (P6, without the 30-day wait).

- At cut-over: stop the nightly timer, so the host freezes and keeps serving
  signed bytes identical to what Pages serves.
- Keep it running, unchanged, for 30 days as the DNS rollback target.
- Then:
  - shred `/etc/wingman-release/release-key.pem`;
  - revoke `github-token` and remove `site-key` from the web host;
  - delete the FTP account and vsftpd;
  - remove the Caddy site;
  - keep a backup of `/var/lib/wingman-release/manifests` (it was imported
    into `release-state`).

### 5.4 Open issues this changes

| Issue | Change |
| --- | --- |
| #726 backup release key | Same goal. The key lives on the owner's desktop and in the `release` environment; the server copy goes. The backup key never goes to GitHub. The runbook becomes: pause with `release-manage.yml`, replace the `EDITH_RELEASE_KEY_PEM` secret, then sign with the backup key on the offline machine and commit to `release-state` by hand. Still lands before 27.1.0. |
| #729 SYSTEM update task | Step 1 item 2 now checks that SYSTEM reaches `agent.ascii.computer` (Pages), `github.com` and `release-assets.githubusercontent.com`, not the old host. |
| #732 version stamping | Moves into `scripts/release-version.js` (calendar delegate). `release.yml`'s plan job calls it and refuses a version that does not fit. The wording changes from "release server" to "release workflow". |
| #734 sign scripts on the server (jsign) | **Superseded** by its own fallback: sign on windows-2025 with `azure/artifact-signing-action` through OIDC, both channels. Retitle it. Its AGENTS.md change becomes the release-paragraph rewrite (5.2). Close #842's jsign part. |
| #735 install the candidate before go-live | Becomes `release.yml` step 7: draft-release assets served from localhost, Windows and Linux install, smoke test, `signtool verify`, and the 6.4 → candidate bridge test. No `candidates/` folder, no `approve` command, and no "Actions unavailable" path (Actions is the publisher). |
| #737 deploying in an organization | Its page lists the allowed hosts (5.2). The install command stays on `agent.ascii.computer`; check that `irm` works on Pages (4.4). |
| #738 faster first install | Step 4 (a CDN) is done by the move: release assets come from GitHub's CDN. Step 3 becomes a build matrix (ubuntu and macos runners, free on a public repository) that adds platforms to `deps-<fingerprint>`. Steps 1 and 2 are unchanged. Re-measure against GitHub. |
| #739 download inbox | Mechanism unchanged; the host list changes (as #729). |
| #740 merging the release PR publishes | Becomes `release.yml` started by hand on `master` (`--ref master`), behind `stable-approval`, instead of a server polling every 15 minutes. It stops publishing `objects/` except for the Pages bridge. The documentation rewrite is 5.2. Follow-up PRs: see 3.2 step 10. |
| #741 sign native binaries | The binaries are signed by the Artifact Signing action in step 4, not jsign. **Owner decision G** (6.3): under application whitelisting, signing changes the files' hashes, so check with IT whether rules are by hash or by publisher before turning this on. The runtime command is moot while Electron is frozen (#827). |
| #803 CI | The "minutes" problem goes away on a public repository (standard runners are free). Electron's Node, test timeouts, the 5.1 lane only when relevant, and the nightly full run stay. The nightly run gates `release.yml`'s nightly. |

---

## 6. Phasing

### 6.1 Pull requests, in order

Each is safe alone: nothing changes for installed copies until the cut-over
(P5), and every reader lands before its writer.

1. **P0 (this PR).** The plan.
2. **P1. Fixed-asset releases.** `release-assets.yml` (`workflow_dispatch`
   only): creates `runtime-electron-v44.4.5-signed-8ea7670d94e5` and
   `model-parakeet-unified-en-0.6b-int8` from the files now on `/content/`,
   each checked against `electron-runtime.json` or `parakeet-model.json`
   before upload. Nothing reads them yet. Needs the repository public.
3. **P2. Readers.** In `src/update` and `install.mjs`: the format-3 envelope,
   the fixed asset prefix, the fallback to `/content/` on `notFound`; model
   download from the model release, with fallback to `/content/models/`.
   Tests, including one that a 6.4-shaped format-2 manifest still parses.
   Nightlies from the old server keep working through the fallback. Decision
   E's `url` change, if approved, goes here.
4. **P3. Build split and shadow workflows.**
   - `release-ftp.js` → `release-build.js` (`--stage` / `--seal`), keeping a
     `release-ftp.js` wrapper for the frozen server.
   - `release.yml`, `release-manage.yml` and `pages.yml`, all with `dry_run`
     forced on: build, Artifact Signing through OIDC, manifest signing (with a
     throwaway key in a `release-test` environment, or the real key with
     nothing published), draft releases, candidate and bridge tests.
   - `pages.yml` deploys to `https://cobysmckinney.github.io/EDITH/` with the
     `/content/` bridge built from the **current live 6.4.0 manifests**
     (imported into `release-state`).
   - On a 6.4.0 VM, `EDITH_UPDATE_URL=https://cobysmckinney.github.io/EDITH/content/`
     updates to a dry-run candidate. This proves the 255 MB file, the
     redirects, `irm | iex`, and the action against `.ps1`.
   - Needs the owner's environments, secrets and federated credential.
5. **P4. Release notes from fragments.** The salvaged part of #842 (5.1).
   Independent; can land any time.
6. **P5. Cut-over.** Flip `release.yml` from `dry_run` to live, and set
   `release-state/live` to exactly the files the old host serves. Then the
   owner's checklist (6.2). The first live run is a nightly to beta.
7. **P6. Retire.** Delete what 5.1 lists and rewrite the documentation (5.2).
   Merge 30 days after P5 without a DNS rollback, keeping the `release-ftp.js`
   wrapper until then.
   **Done 2026-12-13.** At the owner's choice the old host was deleted on
   that day, without the 30-day wait, so the wrapper went with the rest of
   5.1 at once.
8. **P7. Follow-ups.** #740's automatic stable PRs, #741 (after decision G),
   #738's platform builds, and removing the format-2 fallback from the client
   (27.2).

27.1.0 ships through `release.yml` after P5. The bridge target moves to
27.1.0 with `release-manage.yml bridge-target v27.1.0`, after the bridge test
passes for that exact build.

### 6.2 The owner's cut-over checklist

Before P3:
- [ ] The repository is public. `gh repo view` already reported `PUBLIC` on
      2026-12-12; confirm this was intended and that the pre-public history
      audit's blockers are fixed.
- [ ] Settings → Pages → Source: **GitHub Actions**.
- [ ] Environments `signing`, `release`, `stable-approval` (required reviewer)
      and `github-pages`, with their branches (3.1).
- [ ] Secrets `EDITH_RELEASE_KEY_PEM` and `RELEASE_STATE_DEPLOY_KEY`; deploy
      key added with write access; the `signing` variables (3.6).
- [ ] Azure: the app registration, the federated credential
      `repo:cobysmckinney/EDITH:environment:signing`, and the role "Artifact
      Signing Certificate Profile Signer" on `WingmanPublic`.
- [ ] Rulesets for `release-state` and the release tags; immutable releases
      on; Actions pinned-SHA policy.
- [ ] **On a managed PC:** open
      `https://github.com/cobysmckinney/EDITH/releases/download/<P1 runtime tag>/electron-v44.4.5-win32-x64.zip`
      with `curl.exe -I -L`, and confirm that the redirect to
      **release-assets.githubusercontent.com** is allowed, not only
      objects.githubusercontent.com (7).

At P5:
- [ ] Dry runs green, including the 6.4 bridge test against `github.io` and
      `irm | iex` from Pages in 5.1 and 7.
- [ ] DNS TTL for `agent.ascii.computer` lowered to 300 a day before.
- [ ] Domain verified (TXT `_github-pages-challenge-cobysmckinney…`).
- [ ] On the old host: `systemctl disable --now wingman-release-nightly.timer`.
- [ ] Merge P5; check that `pages.yml` deployed a site whose
      `/content/channels/*.json` bytes equal the old host's.
- [ ] DNS: `agent.ascii.computer CNAME cobysmckinney.github.io`. Set the custom
      domain in Pages. Once the certificate is issued, **Enforce HTTPS**.
- [ ] From a home network and a managed PC:
  - `curl -I https://agent.ascii.computer/content/channels/stable.json`;
  - `irm https://agent.ascii.computer/install.ps1 | iex` into a temporary
    folder;
  - Settings, Updates, "Check now" on a 6.4 copy.
- [ ] Run `release.yml` by hand for a nightly and watch the live check.

### 6.3 Owner decisions this plan needs

- **E. The Electron archive's address in 27.1.** The recommended answer is
  yes: change only `url` in `src/desktop/electron-runtime.json` and the
  `install.ps1` pin, to the runtime release's asset. The bytes, size and
  SHA-256 stay the same. The installed folder
  `win32-x64-v44.4.5-8ea7670d94e5` and `electron.exe` stay identical
  (`launch.js:202-204`), so the approved path does not move. If the answer is
  no, Pages keeps serving the archive at today's address for good (it fits the
  budget).
- **F. How long `/content/` stays.** The recommendation is at least 12 months
  after 27.1.0, renewed automatically. The owner decides when to stop.
- **G. Signing native binaries (#741)** when whitelisting may be by hash.
- **H. Whether beta at `/content/` follows nightlies until 27.1.0.** The
  recommendation is yes: 6.4 beta copies test the bridge before stable.

### 6.4 Rollback

- **Pages or DNS fails at cut-over:** point `agent.ascii.computer` back to the
  old host's A record (TTL 300). The frozen host serves validly signed, at
  worst older, manifests. 6.4 sees nothing newer and keeps working. Keep the
  host for 30 days for this. (No longer possible: the old host was deleted
  on 2026-12-13, P6.)
- **A release fails before go-live:** the draft is never published. Delete
  it. Nothing reached clients.
- **A bad release is live:** `release-manage.yml pause|rollback <channel>`
  (2.2, the #725 rules). For the bridge: `bridge-target` back to the previous
  target, whose files stay on Pages for 30 days.
- **Actions or Pages are down while a release must be withdrawn:**
  1. sign the pause or rollback manifest on the owner's desktop with
     `release-manifests.js` (the key is there; `scripts/release-state.js
     pause|rollback` runs it on a checkout of `release-state`);
  2. commit it to `release-state`;
  3. Pages deploys it at its next run. Since P6 (2026-12-13) there is no
     fallback beyond that: the frozen host and its FTP upload no longer
     exist, so while Pages cannot deploy, the change waits on
     `release-state`.

---

## 7. Risks

| Risk | Mitigation |
| --- | --- |
| **Release downloads now redirect to `release-assets.githubusercontent.com`.** GitHub moved release-asset downloads there from `objects.githubusercontent.com` in 2025. Restricted networks that allow only the old host get 403s or blocks ([HashiCorp](https://support.hashicorp.com/hc/en-us/articles/42203329876883-Terraform-partner-and-third-party-providers-downloads-failing-from-release-assets-githubusercontent-com); [StepSecurity](https://www.stepsecurity.io/blog/harden-runner-detects-new-traffic-to-release-assets-githubusercontent-com-across-multiple-customers)). The owner's statement covers objects.githubusercontent.com only. | Checklist item before P3. If it is blocked, 27.1 cannot use release assets on those PCs. Then serve 27.x files from Pages too (the same copy mechanism as the bridge, within 1 GB) until IT allows the host. The 6.4 bridge is unaffected: its files are on Pages. |
| Rate limits | Clients never call the API: the manifest is on Pages, and asset downloads (`/releases/download/`) are not REST API calls. The API is used only by workflows, with a token. |
| Proxies on managed networks | On Windows, `curl.exe` and Electron's `net.fetch` are unchanged. New hosts: github.com and release-assets (above). `--proto-redir =https` and the HTTPS-only redirect rule hold, since both hops are HTTPS. Pre-signed redirect URLs expire within minutes, and a resume asks the original URL again (`curl.js:91`), so it gets a fresh redirect. TLS inspection: the existing "company root certificate" message applies to the new hosts too. |
| The CDN serves a stale or mismatched manifest pair (format 2) | Rare changes to `/content/`. 6.4 retries at its next check. 27.1 uses the one-file envelope. |
| Pages refuses the 255 MB file or a site near 1 GB | Proved in P3 before DNS moves; 900 MB guard in `pages.yml`; fallback B (1.3). #811 should shrink the dependencies archive a lot. |
| Pages outage | Updates and installs fail with "could not reach"; nothing is corrupted. Rollback by DNS during the first 30 days. |
| Asset size (2 GiB per file) | Largest asset is 654 MB (encoder); the dependencies archive is 255 MB and shrinking. |
| Actions minutes and cache | A public repository's standard runners are free. Cache (10 GB per repository): only downloads keyed by SHA-256 and npm. Windows jobs are the slowest; the nightly runs once a day. |
| Supply chain of actions | Only `actions/*`, `azure/login` and `azure/artifact-signing-action`, each pinned by full SHA, updated by Dependabot PRs that run the dry run. The Ed25519 key is only in the `release` environment, in jobs that run no `npm ci` and no third-party action but `actions/checkout`. Azure access is OIDC-only (no client secret) and limited to one certificate profile. |
| The release key leaks through Actions | Environment secret limited to `next` and `master`; `release` jobs run only our own Node code; logs never print it (it is written to a 0600 temp file and removed). #726's backup key allows rotation. |
| Pages loses security headers and `text/plain` | 4.4; test `irm | iex` before cut-over. |
| A fork or pull request reaches secrets | Environments are limited to `next` and `master`; `pull_request` workflows get no secrets; fork workflows need approval. |
| Pull requests opened by `GITHUB_TOKEN` do not run CI on their own | Approve by hand, or add a GitHub App token later (3.2 step 10). |

## Sources

- GitHub Pages limits: https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits
- Redirects on GitHub Pages (no server-side configuration): https://docs.github.com/enterprise/2.4/user/articles/redirects-on-github-pages
- Verifying a custom domain: https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages
- upload-pages-artifact (under 10 GB, recommended under 1 GB): https://github.com/actions/upload-pages-artifact
- deploy-pages (`pages: write`, `id-token: write`, `github-pages`): https://github.com/actions/deploy-pages
- About releases (1,000 assets, under 2 GiB each): https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases
- Immutable releases: https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases
- REST API rate limits (60 an hour, unauthenticated): https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- GITHUB_TOKEN and triggered workflows: https://docs.github.com/en/actions/concepts/security/github_token
- Triggering a workflow (pull requests opened by the token wait for approval): https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow
- OIDC in Azure: https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-azure
- Artifact Signing action: https://github.com/Azure/artifact-signing-action
- release-assets.githubusercontent.com: https://support.hashicorp.com/hc/en-us/articles/42203329876883-Terraform-partner-and-third-party-providers-downloads-failing-from-release-assets-githubusercontent-com and https://www.stepsecurity.io/blog/harden-runner-detects-new-traffic-to-release-assets-githubusercontent-com-across-multiple-customers
