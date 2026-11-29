# Releasing `proxy-analytics`

Releases go out from GitHub Actions, never from a laptop (after the very first
one). The flow:

1. **Make a change on a branch and add a changeset:** `pnpm changeset`, pick
   patch / minor / major, write one line for the changelog, commit the `.md`
   file it creates. CI fails a PR that changes the SDK without one.
2. **Merge to `main`.** The Release workflow opens (or updates) a
   **"Release: version packages"** PR that bumps the version and writes
   `CHANGELOG.md`. More merges just add to that PR.
3. **Merge that PR when you want to ship.** The workflow re-runs lint,
   typecheck, tests, build and the package checks on that exact commit, packs
   the tarball, and then **waits for you**: open the run in the Actions tab and
   approve the `npm` environment. Only then is it published, tagged
   (`proxy-analytics@x.y.z`) and given a GitHub release.

Nothing is published if any check fails, if the version is already on npm, or
until you approve. While on 0.x, a `minor` bump is the place for breaking
changes.

Note: the version PR is opened by the workflow's own token, so CI doesn't run
on it automatically. It only touches the version and changelog; the full checks
run again before publishing anyway.

## One-time setup

### 1. Publish 0.1.0 by hand (npm needs the package to exist first)

```sh
npm login
cd packages/proxy-analytics
pnpm publish        # runs build, tests and package checks first (prepublishOnly)
```

### 2. Connect npm to this repo (trusted publishing, no tokens)

On npmjs.com → `proxy-analytics` → **Settings** → **Trusted publishing** →
**GitHub Actions**:

| Field              | Value             |
| ------------------ | ----------------- |
| Organization/user  | `overthemike`     |
| Repository         | `proxy-analytics` |
| Workflow filename  | `release.yml`     |
| Environment        | `npm`             |

Under allowed actions, tick **npm publish** (new configurations only allow
staged publishing by default, which Changesets doesn't support yet). npm
expects the first CI publish within 2 days of saving this, or the
configuration expires; if it does, delete and re-add it.

Then, on the same settings page, set **Publishing access** to *Require
two-factor authentication and disallow tokens*. From then on, CI is the only
way to publish.

### 3. GitHub settings

- **Settings → Environments → New environment `npm`** → **Required
  reviewers**: add yourself. Under *Deployment branches*, choose *Selected
  branches* → `main`.
- **Settings → Actions → General → Workflow permissions**: tick **Allow GitHub
  Actions to create and approve pull requests** (for the version PR).
- Optional: **Settings → Branches → add a rule for `main`** requiring the CI
  checks to pass before merging.

## If something goes wrong

- **Publish failed with 404 / ENEEDAUTH:** the trusted publisher fields don't
  match exactly (they're case-sensitive), the environment name differs, or
  `repository.url` in `packages/proxy-analytics/package.json` doesn't point at
  this repo.
- **Published a bad version:** publish a fixed patch, then
  `npm deprecate proxy-analytics@x.y.z "Broken, use x.y.z+1"`. Unpublishing is
  only allowed within 72 hours and the version number can never be reused.
- **Renaming the package:** change `name` in its package.json, publish under
  the new name, set up trusted publishing for it, then
  `npm deprecate proxy-analytics "Renamed to <new-name>"`.
