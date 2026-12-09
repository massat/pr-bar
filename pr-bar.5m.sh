#!/bin/bash
# <swiftbar.title>pr-bar</swiftbar.title>
# <swiftbar.desc>GitHub PR monitor</swiftbar.desc>
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
# <swiftbar.hideDisablePlugin>true</swiftbar.hideDisablePlugin>
# SwiftBar は PATH が限られるので node と gh は絶対パスで指定する。
NODE="/Users/massat/.anyenv/envs/nodenv/versions/22.20.0/bin/node"
export PATH="/opt/homebrew/bin:/usr/bin:/bin"
REPO="/Users/massat/src/github.com/massat/pr-bar"
if [ ! -x "$NODE" ]; then echo "⚠️ node なし"; echo "---"; echo "$NODE が見つかりません"; exit 0; fi
exec "$NODE" "$REPO/src/swiftbar.ts" 2>/dev/null
