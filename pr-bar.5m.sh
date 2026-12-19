#!/bin/bash
# <swiftbar.title>pr-bar</swiftbar.title>
# <swiftbar.desc>GitHub PR monitor</swiftbar.desc>
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
# <swiftbar.hideDisablePlugin>true</swiftbar.hideDisablePlugin>

# SwiftBar のプラグインフォルダにはこのファイルへのシンボリックリンクを置く想定。
# リンクをたどって実体の場所（= リポジトリ）を求める。相対リンクにも対応する。
src="$0"
while [ -L "$src" ]; do
  dir="$(cd "$(dirname "$src")" && pwd)"
  src="$(readlink "$src")"
  case "$src" in /*) ;; *) src="$dir/$src" ;; esac
done
REPO="$(cd "$(dirname "$src")" && pwd)"

# SwiftBar から起動されると PATH が限られるので、よくある場所を足して node と gh を探す。
# nodenv（anyenv 経由を含む）の shims を使うので、Node のバージョンを上げても壊れない。
export PATH="$HOME/.anyenv/envs/nodenv/shims:$HOME/.anyenv/envs/nodenv/bin:$HOME/.nodenv/shims:$HOME/.nodenv/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1 || ! command -v gh >/dev/null 2>&1; then
  # 見つからなければ、ふだんのシェルの PATH を借りる
  shell_path="$(/bin/zsh -ic 'echo $PATH' 2>/dev/null | tail -1)"
  [ -n "$shell_path" ] && export PATH="$shell_path:$PATH"
fi
if ! command -v node >/dev/null 2>&1; then
  echo "⚠️ node が見つからない"
  echo "---"
  echo "node をインストールするか、PATH を確認してください"
  exit 0
fi
# nodenv はカレントディレクトリの .node-version を見るので、リポジトリに移ってから起動する
cd "$REPO" || exit 0
exec node src/swiftbar.ts 2>/dev/null
