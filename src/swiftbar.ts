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

const REVIEW_MARK: Record<string, string> = {
  APPROVED: "✅",
  CHANGES_REQUESTED: "❌",
  COMMENTED: "💬",
  DISMISSED: "🚫",
  PENDING: "⏳",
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
// SwiftBar は ansi=true の行で ANSI エスケープを解釈し、1 行の中で部分ごとに色や太字を変えられる。

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const gray = (s: string) => `${ESC}90m${s}${RESET}`;
const bold = (s: string) => `${ESC}1m${s}${RESET}`;

/**
 * ラベル色を文字色として読める明るさに寄せる。
 * GitHub のラベルは背景色として選ばれているので、薄い色（黄色など）や真っ黒もある。
 * 明度（HSL の L）を 38〜48% に収めて、ライト／ダークどちらのメニューでも読めるようにする。
 */
function readableRgb(hex: string): [number, number, number] {
  if (!/^[0-9a-f]{6}$/i.test(hex)) return [136, 136, 136];
  let [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  l = Math.min(0.48, Math.max(0.38, l));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r1, g1, b1].map((v) => Math.round((v + m) * 255)) as [number, number, number];
}

function labelText(l: Label): string {
  const [r, g, b] = readableRgb(l.color);
  return `${ESC}38;2;${r};${g};${b}m${clean(l.name)}${RESET}`;
}

// ---- 行の組み立て ----

function reviewersText(pr: PR, viewer: string): string {
  return [
    ...pr.reviews.map((r) => `${REVIEW_MARK[r.state] ?? r.state}${r.reviewer}`),
    // 自分への依頼は行頭の 👀 で分かるので、ここでは他の人だけ
    ...pr.pendingReviewers.filter((r) => r !== viewer).map((r) => `⏳${r}`),
  ].join(" ");
}

// 1 PR = 2 行。どちらの行もクリックで PR を開く。
//   1 行目: 作成者アイコン + (👀) + #番号(灰色) + タイトル(太字)
//   2 行目: ラベル(ラベル色の文字) + リポジトリ・base <- head・レビュアー・conflict(灰色、小さめ)
async function prLines(pr: PR, viewer: string): Promise<string[]> {
  const href = `href=${pr.url}`;
  const mark = pr.author !== viewer && pr.reviewRequestedFromMe ? "👀 " : "";
  const title = truncate(clean(`${pr.isDraft ? "[draft] " : ""}${pr.title}`), TITLE_MAX);
  const avatar = avatarSvg(await avatarPng(pr.author, pr.authorAvatarUrl));

  const meta = [clean(pr.repo), clean(`${pr.baseRef} <- ${pr.headRef}`)];
  const reviewers = reviewersText(pr, viewer);
  if (reviewers) meta.push(clean(reviewers));
  if (pr.mergeable === "CONFLICTING") meta.push("💥conflict");
  else if (pr.mergeable === "UNKNOWN") meta.push("conflict?");
  const labels = pr.labels.map(labelText).join(" ");

  return [
    `${mark}${gray(`#${pr.number}`)} ${bold(title)} | ${href} ansi=true image=${b64(avatar)}`,
    `${labels ? `${labels}  ` : ""}${gray(meta.join("  "))} | ${href} ansi=true size=11`,
  ];
}

async function main() {
  try {
    const { viewer, prs } = await fetchPRs();
    const toMe = prs.filter((p) => p.author !== viewer && p.reviewRequestedFromMe).length;
    const conflicts = prs.filter((p) => p.author === viewer && p.mergeable === "CONFLICTING").length;
    const bar = [toMe && `👀${toMe}`, conflicts && `💥${conflicts}`].filter(Boolean).join(" ");

    const sorted = [...prs].sort((a, b) => b[SORT_KEY].localeCompare(a[SORT_KEY]));
    const items = (await Promise.all(sorted.map((pr) => prLines(pr, viewer)))).flat();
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
