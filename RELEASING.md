# Releasing

Releases are published from `.github/workflows/publish.yml` using npm trusted publishing (OIDC). There is no long-lived npm token in the repo.

## One-time setup (maintainer, on npmjs.com)

1. The package must exist on npm before trusted publishing can be configured for it. The first release is bootstrapped with a manual `npm publish --access public` from the maintainer's account (2FA/OTP as npm requires). This is the only manual publish.
2. On npmjs.com → package → Settings → Trusted Publisher → GitHub Actions, set:
   - Organization/user: `paulbellamy`
   - Repository: `herdr-acp`
   - Workflow filename: `publish.yml`
   - Environment: leave blank
   - Allowed actions: `npm publish` (and `npm stage publish` if you want staged releases)
3. The first trusted publish must complete within 2 days of creating the configuration, or it expires.
4. After trusted publishing works, set Publishing access to "Require two-factor authentication and disallow tokens" so only OIDC can publish.

## Cutting a release

1. Update `version` in `package.json` and move the CHANGELOG's "Unreleased" section under the new version.
2. Commit on `main`.
3. Tag and push:
   ```sh
   git tag v0.3.0
   git push origin v0.3.0
   ```
4. The Publish workflow runs on the tag. Verify:
   - `npm view herdr-acp version`
   - `npx -y herdr-acp --version`
   - the package page shows a provenance attestation.
5. Create a GitHub Release with the changelog notes.

## Notes

- `publishConfig.access` is `public`; the package is unscoped.
- The workflow uses npm >= 11.5.1 and Node >= 22.14, which trusted publishing requires.
- The tag must match the version in `package.json`.
- The repo can be private at release time, but npm provenance for a public package requires the repository to be public. Flip the repo public before the trusted publish if provenance fails.