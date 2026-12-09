// pr-bar: SwiftBar プラグイン形式で PR 一覧を出力する。
// 実行: node src/swiftbar.ts   (通常は pr-bar.5m.sh 経由で SwiftBar から呼ばれる)
//
// SwiftBar は 1 行につき画像を 1 つ（テキストの左）しか置けず、テキストに枠も付けられない。
// そこでアバターとラベルの pill は SVG で描き、image= に base64 で渡す（macOS の NSImage は SVG を読める）。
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
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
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

// ---- ラベルの pill ----

const PILL_H = 16;
const PILL_FONT = 10.5;
const PILL_PAD = 7;
const PILL_GAP = 4;

// 文字幅の概算（SVG 側で実測できないため）。全角はおよそ 1em、半角は 0.6em。
function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[\u0000-ÿ]/.test(ch) ? PILL_FONT * 0.6 : PILL_FONT;
  return w;
}

/** ラベルを GitHub 風の pill（ラベル色の枠と薄い背景）にして横に並べた SVG */
export function labelsSvg(labels: Label[]): string | null {
  if (!labels.length) return null;
  let x = 0;
  const parts: string[] = [];
  for (const l of labels) {
    const color = /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : "#888888";
    const w = Math.ceil(textWidth(l.name) + PILL_PAD * 2);
    parts.push(
      `<rect x="${x + 0.5}" y="0.5" width="${w - 1}" height="${PILL_H - 1}" rx="${(PILL_H - 1) / 2}" ` +
        `fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="1"/>` +
        `<text x="${x + w / 2}" y="${PILL_H / 2 + PILL_FONT * 0.36}" font-size="${PILL_FONT}" ` +
        `font-family="-apple-system, Helvetica Neue, sans-serif" font-weight="500" text-anchor="middle" fill="${color}">${xml(l.name)}</text>`,
    );
    x += w + PILL_GAP;
  }
  const width = Math.ceil(x - PILL_GAP);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${PILL_H}" viewBox="0 0 ${width} ${PILL_H}">${parts.join("")}</svg>`;
}

// ---- 行の組み立て ----

function meta(pr: PR, viewer: string): string {
  const parts: string[] = [pr.repo, `${pr.baseRef} <- ${pr.headRef}`];
  const reviews = [
    ...pr.reviews.map((r) => `${REVIEW_MARK[r.state] ?? r.state}${r.reviewer}`),
    // 自分への依頼は行頭の 👀 で分かるので、ここでは他の人だけ
    ...pr.pendingReviewers.filter((r) => r !== viewer).map((r) => `⏳${r}`),
  ];
  if (reviews.length) parts.push(reviews.join(" "));
  if (pr.mergeable === "CONFLICTING") parts.push("💥conflict");
  else if (pr.mergeable === "UNKNOWN") parts.push("conflict?");
  return clean(parts.join("  "));
}

async function prLines(pr: PR, viewer: string): Promise<string[]> {
  const mark = pr.author !== viewer && pr.reviewRequestedFromMe ? "👀 " : "";
  const title = truncate(clean(`${mark}#${pr.number} ${pr.isDraft ? "[draft] " : ""}${pr.title}`), TITLE_MAX);
  const href = `href=${pr.url}`;
  const avatar = avatarSvg(await avatarPng(pr.author, pr.authorAvatarUrl));
  const labels = labelsSvg(pr.labels);
  // 1 行目: アバター + タイトル、2 行目: ラベルの pill + メタ情報
  return [
    `${title} | ${href} image=${b64(avatar)}`,
    `${meta(pr, viewer)} | ${href} size=11 color=gray${labels ? ` image=${b64(labels)}` : ""}`,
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
