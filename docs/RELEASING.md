# Releasing `nh-dl` and `@nh-dl/core`

Personal checklist for publishing new versions to **npm** and **GitHub Releases**.
Publishing is automated by [`.github/workflows/release.yml`](../.github/workflows/release.yml) using **npm Trusted Publishing (OIDC)** (no `NPM_TOKEN` secret is needed).

## Workspace Packages

Both publishable packages live under `packages/` and are versioned in lockstep:

- `packages/core` — `@nh-dl/core` (headless library, published first)
- `packages/nh-dl` — `nh-dl` (CLI + local offline web reader, depends on `@nh-dl/core` via `workspace:*`; `pnpm publish` rewrites `workspace:*` automatically)

> **First-time `@nh-dl/core` publish caveat:** Before OIDC Trusted Publishing can publish `@nh-dl/core`, create the scoped package on npmjs.com once (e.g., `pnpm --filter @nh-dl/core publish --access public --no-git-checks`) and configure Trusted Publishing on npmjs.com for `@nh-dl/core` pointing to `.github/workflows/release.yml` (matching `nh-dl`).

## Release Steps

1. **Finish & commit all your changes on `main`**
   - Your git working tree **must be clean** (`git status` shows no uncommitted changes).
   - *(Optional)* Run checks locally first:
     ```bash
     pnpm run check && pnpm run typecheck && pnpm test
     ```

2. **Bump both package versions in lockstep & create the git tag**
   Update `"version"` in both `packages/core/package.json` and `packages/nh-dl/package.json` to the same `X.Y.Z` (e.g. via `npm version` inside each package with `--no-git-tag-version`), then commit and tag:
   ```bash
   npm version patch --no-git-tag-version --prefix packages/core
   npm version patch --no-git-tag-version --prefix packages/nh-dl
   git add packages/core/package.json packages/nh-dl/package.json
   git commit -m "chore: release vX.Y.Z"
   git tag vX.Y.Z
   ```

3. **Push commits and tag**
   ```bash
   git push --follow-tags
   ```

4. **Wait for GitHub Actions**
   Pushing the `v*` tag triggers the **Release** workflow, which automatically:
   - Verifies `vX.Y.Z` matches both `packages/core/package.json` and `packages/nh-dl/package.json`
   - Installs dependencies (`pnpm install --frozen-lockfile`)
   - Runs `pnpm run check && pnpm run typecheck && pnpm test` (including `@nh-dl/core` consumer smoke check)
   - Publishes `@nh-dl/core` then `nh-dl` via `pnpm publish --access public --provenance --no-git-checks` (rewriting `workspace:*`)
   - Creates the matching GitHub Release with auto-generated release notes

---

## Troubleshooting

- **If `workspace:*` ends up in a tarball:** Make sure publishing uses `pnpm publish`, not `npm publish`.
- **If the GitHub Actions workflow fails:**
  Fix the issue, commit, delete the failed tag remotely & locally (`git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`), and re-tag or bump again (if npm already received that version for either package, bump to a new version).
