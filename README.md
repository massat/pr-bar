# pr-bar

A tiny GitHub PR monitor for the macOS menu bar. One [SwiftBar](https://github.com/swiftbar/SwiftBar) plugin, two TypeScript files, no build step.

```
 [pull] 16  ⚠︎3
 ───────────────────────────────────────────────────────────────
 (@) #87 Bump zenn-cli from 0.1.144 to 0.1.147  dependencies
     massat/zenn.dev @dependabot   ⎇ main < dependabot/...   ◌ @massat
 (@) #42 Add retry to the webhook sender  bug  draft
     you/repo @you   ⎇ main < fix/retry   ✓ @alice   ✗ @bob   ⚠︎
```

`◌` waiting · `✓` approved · `✗` changes requested · `✎` commented · `⚠︎` conflict

## Requirements

- [SwiftBar](https://github.com/swiftbar/SwiftBar)
- [gh](https://cli.github.com/), logged in (`read:org` scope for team review requests)
- Node.js 22.18+ (runs `.ts` directly)

## Install

```sh
git clone https://github.com/massat/pr-bar && cd pr-bar && npm install
ln -s "$PWD/pr-bar.5m.sh" "<your SwiftBar plugin folder>/"
gh auth login
```

The `5m` in the file name is the refresh interval. Rename the link (e.g. `pr-bar.1m.sh`) to change it.

## Config

`config.yaml` takes plain [GitHub search queries](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests). Results are merged and de-duplicated, newest update first.

```yaml
queries:
  - is:open is:pr author:@me
  - is:open is:pr review-requested:@me
```

The token comes from `gh auth token` at run time and is never written anywhere. Avatars are cached in `~/Library/Caches/pr-bar`.
