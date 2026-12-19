// pr-bar: SwiftBar プラグイン形式で PR 一覧を出力する。
// 実行: node src/swiftbar.ts   (通常は pr-bar.5m.sh 経由で SwiftBar から呼ばれる)
//
// 作成者アイコンは丸く切り抜いた SVG にして image= に base64 で渡す（macOS の NSImage は SVG を読める）。
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureUserConfig, fetchPRs } from "./fetch.ts";
import type { Label, PR } from "./fetch.ts";

/** 並び順に使う日時。"createdAt" にすると作成日の新しい順になる */
const SORT_KEY: "updatedAt" | "createdAt" = "updatedAt";
const TITLE_MAX = 70;
const AVATAR = 18; // pt
/** PR 項目の文字サイズ。1 項目の中では行ごとにサイズを変えられない（メニューの既定は 14） */
const TITLE_SIZE = 13;
const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_DIR = join(homedir(), "Library", "Caches", "pr-bar", "avatars");
/** 2 行目（メタ情報）と下部の等幅フォント */
const MONO = "font=Menlo size=11";
/** メニューバーのアイコン（SF Symbols） */
const BAR_SYMBOL = "arrow.triangle.pull";
/** conflict の印。U+FE0E で絵文字ではなく文字として出す */
const CONFLICT = "⚠\uFE0E";

// レビュー状態の印と色（ANSI の基本色コード）。⎇ と同じくモノクロの Unicode 記号に揃える
const REVIEW_MARK: Record<string, [mark: string, color: number]> = {
  APPROVED: ["✓", 32], // 緑
  CHANGES_REQUESTED: ["✗", 31], // 赤
  COMMENTED: ["✎", 90], // 灰
  DISMISSED: ["⊘", 90], // 灰
  PENDING: ["◌", 33], // 黄（自分を含め、まだ誰かの回答待ち）
};

// SwiftBar は "|" をパラメータ区切りとして扱うので本文からは除く
const clean = (s: string) => s.replace(/\|/g, "│").replace(/\s+/g, " ").trim();
const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const b64 = (s: string) => Buffer.from(s).toString("base64");

// ---- アバター（キャッシュ付き） ----

async function avatarPng(login: string, url: string | null): Promise<Buffer | null> {
  if (!url) return null;
  const file = join(CACHE_DIR, `${login.replace(/[^\w.-]/g, "_")}.png`);
  try {
    if (Date.now() - statSync(file).mtimeMs < AVATAR_TTL_MS) return readFileSync(file);
  } catch {}
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(file, buf);
    return buf;
  } catch {
    return null;
  }
}

function avatarSvg(png: Buffer | null): string {
  const r = AVATAR / 2;
  const inner = png
    ? `<defs><clipPath id="c"><circle cx="${r}" cy="${r}" r="${r}"/></clipPath></defs>` +
      `<image width="${AVATAR}" height="${AVATAR}" clip-path="url(#c)" xlink:href="data:image/png;base64,${png.toString("base64")}"/>`
    : `<circle cx="${r}" cy="${r}" r="${r - 0.5}" fill="#888888" fill-opacity="0.5"/>`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${AVATAR}" height="${AVATAR}" viewBox="0 0 ${AVATAR} ${AVATAR}">${inner}</svg>`
  );
}

// ---- 文字の装飾（ansi=true） ----
// SwiftBar は ansi=true の行で ANSI エスケープを解釈し、1 行の中で部分ごとに文字色を変えられる。
// ただし 24 ビットカラー（38;2;R;G;B）は解釈されず、数字が別々のコードとして読まれる
// （例: 102 が「明るい緑の背景」になる）。そのため基本の 16 色だけを使う。

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const gray = (s: string) => `${ESC}90m${s}${RESET}`;
const red = (s: string) => `${ESC}31m${s}${RESET}`;
/**
 * ブランチ名。2 行目はリンクでないので既定の文字色だと灰色に沈んで区切りが分からない。
 * ANSI の色指定は薄くならずに残るので、彩度のない白(37)で明るさだけ上げる（色付きはチカチカした）。
 */
const branchChip = (s: string) => `${ESC}37m${clean(s)}${RESET}`;

/** ラベル色（"d73a4a" 形式）を、色相が近い ANSI の基本文字色コードに置き換える */
function ansiColorCode(hex: string): number {
  if (!/^[0-9a-f]{6}$/i.test(hex)) return 90;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  if (d < 0.15) return 90; // 彩度が低い（白・黒・灰色系）
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 20 || h >= 330) return 31; // 赤
  if (h < 70) return 33; // 橙・黄
  if (h < 160) return 32; // 緑
  if (h < 200) return 36; // シアン
  if (h < 260) return 34; // 青
  return 35; // 紫・マゼンタ
}

function labelText(l: Label): string {
  return `${ESC}${ansiColorCode(l.color)}m${clean(l.name)}${RESET}`;
}

// ---- 行の組み立て ----

function reviewerToken(state: string, login: string): string {
  const [mark, color] = REVIEW_MARK[state] ?? ["?", 90];
  return `${ESC}${color}m${mark} @${clean(login)}${RESET}`;
}

function reviewersText(pr: PR): string[] {
  return [
    ...pr.reviews.map((r) => reviewerToken(r.state, r.reviewer)),
    ...pr.pendingReviewers.map((r) => reviewerToken("PENDING", r)),
  ];
}

// 1 PR = 1 メニュー項目。タイトル行の中で "\\n" を使うと SwiftBar が複数行の 1 項目として描くので、
// マウスオーバーのハイライトも PR ごとにまとまる（trailer と同じ見え方）。
//   1 行目: 作成者アイコン  #番号(灰色)  タイトル  draft  ⚠︎ conflict   ※ PR そのものの状態はタイトルの後ろ
//   2 行目: repo   ⎇ base < head   @作成者                ※ ブランチ名だけ白で浮かせる
//   3 行目: ラベル                                         ※ なければ行ごと省く
//   4 行目: レビュー状況                                   ※ なければ行ごと省く
//   5 行目: Updated 3h ago                                 ※ 灰色
// 1 行に詰め込まず、情報の種類ごとに行を分ける。
async function prItem(pr: PR): Promise<string> {
  const title = truncate(clean(pr.title), TITLE_MAX);
  const avatar = avatarSvg(await avatarPng(pr.author, pr.authorAvatarUrl));

  const state: string[] = [];
  if (pr.isDraft) state.push(gray("draft"));
  if (pr.mergeable === "CONFLICTING") state.push(red(`${CONFLICT} conflict`));
  const labels = pr.labels.map(labelText);
  const reviews = reviewersText(pr);

  const lines = [
    [`${gray(`#${pr.number}`)} ${title}`, ...state].join("  "),
    `${gray(clean(pr.repo))}   ${gray("⎇")} ${branchChip(pr.baseRef)} ${gray("<")} ${branchChip(pr.headRef)}   ${gray(`@${clean(pr.author)}`)}`,
    ...(labels.length ? [labels.join("   ")] : []),
    ...(reviews.length ? [reviews.join("   ")] : []),
    gray(`Updated ${ago(pr.updatedAt)}`),
  ];
  return `${lines.join("\\n")} | href=${pr.url} ansi=true size=${TITLE_SIZE} image=${b64(avatar)}`;
}

/**
 * PR と PR の間の余白。中身のない項目は高さが通常の 1 行ぶんになるので、
 * 幅ゼロの空白（U+200B。SwiftBar の空白除去で消えない）を小さい文字で置いて低く抑える。
 * クリック先がない項目は無効扱いになり、マウスオーバーでもハイライトされない。
 */
const SPACER = "\u200B | size=4";

/** "3h ago" のような相対時刻 */
function ago(iso: string): string {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

const hhmm = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** 下部の共通項目: 状態の 1 行、リフレッシュ、GitHub の PR 一覧、設定ファイルを開く */
function footer(status: string): string[] {
  return [
    "---",
    `${status} | ${MONO} color=gray`,
    "↻ Refresh | refresh=true",
    "github.com/pulls | href=https://github.com/pulls",
    `Edit config | bash=/usr/bin/open param1=-t param2=${ensureUserConfig()} terminal=false`,
  ];
}

async function main() {
  try {
    const { viewer, prs } = await fetchPRs();
    // レビュー待ち = review-requested:@me（自分か所属チームへの依頼）のクエリで拾われた、他人の PR。
    // リポジトリ全体を出すクエリがあっても、件数はふくらまない
    const toReview = prs.filter(
      (p) => p.author !== viewer && p.matchedQueries.some((q) => /\breview-requested:@me\b/.test(q)),
    ).length;
    const mine = prs.filter((p) => p.author === viewer).length;
    const conflicts = prs.filter((p) => p.author === viewer && p.mergeable === "CONFLICTING").length;

    // メニューバー: PR アイコン + レビュー待ちの件数（+ 自分の PR の conflict 数）
    const bar = `${toReview}${conflicts ? `  ${CONFLICT}${conflicts}` : ""} | sfimage=${BAR_SYMBOL}`;
    const status = `@${viewer} · ${toReview} to review · ${mine} mine · ${prs.length} open · ${hhmm()}`;

    const sorted = [...prs].sort((a, b) => b[SORT_KEY].localeCompare(a[SORT_KEY]));
    const items = (await Promise.all(sorted.map((pr) => prItem(pr)))).flatMap((item, i) => (i ? [SPACER, item] : [item]));
    console.log([bar, "---", ...items, ...footer(status)].join("\n"));
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    let reason = "error";
    if (/spawnSync gh ENOENT/.test(msg)) reason = "gh not found";
    else if (/gh auth|not logged|auth token/i.test(msg)) reason = "gh: not logged in";
    else if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|network/i.test(msg)) reason = "offline";
    else if (/HTTP 401/.test(msg)) reason = "auth error";
    const out = [`${CONFLICT} ${reason} | sfimage=${BAR_SYMBOL}`, "---", `${clean(truncate(msg, 200))} | ${MONO}`];
    console.log([...out, ...footer(`failed · ${hhmm()}`)].join("\n"));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
