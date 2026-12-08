# Releasing `nh-dl`

Personal checklist for publishing new versions to **npm** and **GitHub Releases**.
Publishing is automated by [`.github/workflows/release.yml`](../.github/workflows/release.yml) using **npm Trusted Publishing (OIDC)** (no `NPM_TOKEN` secret is needed).

## TL;DR
Commit all changes first (pushing beforehand is optional, though the working tree must be clean), then run:

```bash
npm version patch   # or minor / major
git push --follow-tags
```
---

## Release Steps

1. **Finish & commit all your changes on `main`**
   - Your git working tree **must be clean** (`git status` shows no uncommitted changes), otherwise `npm version` will refuse to run.
   - Pushing your feature/fix commits beforehand is fine (or you can push everything together in step 4).
   - *(Optional)* Run checks locally first:
     ```bash
     pnpm check && pnpm test
     ```

2. **Bump the version & create the git tag**
   Pick the bump that matches your changes:
   ```bash
   npm version patch   # 1.0.0 -> 1.0.1 (bug fixes, README/docs, small tweaks)
   npm version minor   # 1.0.0 -> 1.1.0 (new backwards-compatible features)
   npm version major   # 1.0.0 -> 2.0.0 (breaking CLI/config changes)
   ```
   This automatically updates `package.json`, commits it, and creates the `vX.Y.Z` git tag.

3. **Push commits and tag**
   ```bash
   git push --follow-tags
   ```

4. **Wait for GitHub Actions**
   Pushing the `v*` tag triggers the **Release** workflow, which automatically:
   - Verifies `vX.Y.Z` matches `package.json`
   - Installs dependencies (`pnpm install --frozen-lockfile`)
   - Runs `pnpm check && pnpm test` (via `prepublishOnly`)
   - Publishes to npmjs.com with provenance (`npm publish --access public --provenance`)
   - Creates the matching GitHub Release with auto-generated release notes

---

## Troubleshooting

- **If `npm version` says `Git working directory not clean`:**
  Commit or stash your pending changes first, then re-run `npm version ...`.
- **If you ran `npm version` by mistake (before `git push`):**
  ```bash
  git tag -d vX.Y.Z
  git reset --hard HEAD~1
  ```
- **If the GitHub Actions workflow fails:**
  Fix the issue, commit, delete the failed tag remotely & locally (`git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`), and re-tag or bump again (if npm already received that version, you must bump to a new version).
