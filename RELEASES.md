# Releases

A release is a tag `vMAJOR.MINOR.PATCH`, made by the owner, on a commit that carries the
built files. A tag is never moved or deleted: a fix is a new tag.

## How the owner makes one

1. The version in `package.json` is the new one, on `main` (by pull request).
2. If the surface changed, or was never approved: read `SURFACE.json`, and write your name
   and the date in its `approved` line. `main` takes changes by pull request only, yours
   included: editing the file on GitHub's site makes one for you.
3. On `main`, up to date: `npm run release`. It checks everything and makes the release
   commit, or says why not.
4. Run the two commands it prints: they tag that commit and push it. **The tag goes on
   the release commit, never on `main`**: `main` has no built files, and a tag on it
   cannot be installed. If you make the tag on GitHub's site instead ("Draft a new
   release"), choose the branch `release` as its target, after that branch has been pushed.
5. Add the release to the table below, by pull request.

Each release is marked here when it is **proven**:

- **for aceedit**: aceedit has run on it, deployed, in real use, and the owner says so;
- **for jzed**: what only jzed uses has passed this package's checks and jzed's own tests
  against the tag, and the owner says so.

An editor takes a release that has the mark for what it uses.

| Release | Date | Changes the surface | Proven for aceedit | Proven for jzed |
|---|---|---|---|---|
| v0.1.0 | 2026-12-31 | (the first) | **not usable** | **not usable** |
| v0.1.1 | 2026-12-31 | no (the first usable one) | running there since 2026-12-31; not yet marked proven | not yet |
| v0.2.0 | 2027-01-01 | no: `SURFACE.json` is as at v0.1.1 (the messages of a page's socket gained three things, by additions only: #12) | taken by its test build since 2027-01-01; not yet marked proven | not yet |
| v0.3.0 | 2027-01-01 | no: `SURFACE.json` is as at v0.1.1 (a terminal, or all the tabs, in another window of the browser: #19) | taken by its test build since 2027-01-01; not yet marked proven | not yet |
| v0.4.0 | 2027-01-02 | no: `SURFACE.json` is as at v0.1.1 (a machine's disk as a file, taken out, optionally protected with a passphrase, and put back: #22) | not yet taken | not yet |
| v0.5.0 | 2027-01-02 | no: `SURFACE.json` is as at v0.1.1 (a machine's memory and disk can be asked for, within limits; one with 2 GiB of memory or more cannot be suspended, and says so: #25) | not yet taken | not yet |

**v0.1.0 cannot be installed. Do not pin it.** It was tagged on `main`, which has no built
files, at a commit where `SURFACE.json` was not valid JSON. A tag is never moved, so it
stays as it is, and the first release to use is the next one.
