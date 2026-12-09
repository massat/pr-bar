// pr-bar: SwiftBar プラグイン形式で PR 一覧を出力する。
// 実行: node src/swiftbar.ts   (通常は pr-bar.5m.sh 経由で SwiftBar から呼ばれる)
//
// 作成者アイコンは丸く切り抜いた SVG にして image= に base64 で渡す（macOS の NSImage は SVG を読める）。
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fetchPRs } from "./fetch.ts";
import type { Label, PR } from "./fetch.ts";

/** 並び順に使う日時。"createdAt" にすると作成日の新しい順になる */
const SORT_KEY: "updatedAt" | "createdAt" = "updatedAt";
const TITLE_MAX = 60;
const AVATAR = 16; // pt
const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_DIR = join(homedir(), "Library", "Caches", "pr-bar", "avatars");

// レビュー状態の印。⎇ と同じくモノクロの Unicode 記号に揃える（絵文字にならない文字を選ぶ）
const REVIEW_MARK: Record<string, string> = {
  APPROVED: "✓",
  CHANGES_REQUESTED: "✗",
  COMMENTED: "✎",
  DISMISSED: "⊘",
  PENDING: "◌",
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
const yellow = (s: string) => `${ESC}33m${s}${RESET}`;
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

function reviewersText(pr: PR): string[] {
  return [
    ...pr.reviews.map((r) => `${REVIEW_MARK[r.state] ?? r.state} @${r.reviewer}`),
    ...pr.pendingReviewers.map((r) => `${REVIEW_MARK.PENDING} @${r}`),
  ];
}

// 1 PR = 2 行。クリックで PR を開くのは 1 行目だけ。
//   1 行目: 作成者アイコン  #番号(灰色)  タイトル  ラベル(ラベルに近い色)  draft(灰色、draft のときだけ)
//   2 行目: repo @作成者（灰色、小さめ） base < head(背景色付き)  レビュー状況(黄色)  💥
// 一覧で目が左端を追いやすいよう、追加情報はどちらの行も右に足す。
async function prLines(pr: PR): Promise<string[]> {
  const href = `href=${pr.url}`;
  // ラベルが切れないように、ラベルの文字数ぶんタイトルを短くする
  const labelLen = pr.labels.reduce((n, l) => n + l.name.length + 3, 0) + (pr.isDraft ? 7 : 0);
  const titleMax = Math.max(30, TITLE_MAX - labelLen);
  const title = truncate(clean(pr.title), titleMax);
  const labels = pr.labels.map(labelText);
  if (pr.isDraft) labels.push(gray("draft"));
  const avatar = avatarSvg(await avatarPng(pr.author, pr.authorAvatarUrl));

  const who = clean(`${pr.repo} @${pr.author}`);
  const extras = reviewersText(pr).map((t) => yellow(clean(t)));
  if (pr.mergeable === "CONFLICTING") extras.push("💥");

  return [
    `${[`${gray(`#${pr.number}`)} ${title}`, ...labels].join("  ")} | ${href} ansi=true image=${b64(avatar)}`,
    `${[`${gray(who)}   ${gray("⎇")} ${branchChip(pr.baseRef)} ${gray("<")} ${branchChip(pr.headRef)}`, ...extras].join("   ")} | ansi=true size=11`,
  ];
}

async function main() {
  try {
    const { viewer, prs } = await fetchPRs();
    // 自分以外の PR はすべて「自分（または所属チーム）へのレビュー依頼」で拾われたもの
    const toMe = prs.filter((p) => p.author !== viewer).length;
    const conflicts = prs.filter((p) => p.author === viewer && p.mergeable === "CONFLICTING").length;
    const bar = [toMe && `👀${toMe}`, conflicts && `💥${conflicts}`].filter(Boolean).join(" ");

    const sorted = [...prs].sort((a, b) => b[SORT_KEY].localeCompare(a[SORT_KEY]));
    const items = (await Promise.all(sorted.map((pr) => prLines(pr)))).flat();
    console.log([bar || "PR ✓", "---", ...items, "---", "更新 | refresh=true"].join("\n"));
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    let reason = "取得エラー";
    if (/spawnSync gh ENOENT/.test(msg)) reason = "gh が見つからない";
    else if (/gh auth|not logged|auth token/i.test(msg)) reason = "gh 未ログイン";
    else if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|network/i.test(msg)) reason = "ネットワーク";
    else if (/HTTP 401/.test(msg)) reason = "認証エラー";
    console.log([`⚠️ ${reason}`, "---", clean(truncate(msg, 200)), "---", "更新 | refresh=true"].join("\n"));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
