// pr-bar: SwiftBar プラグイン形式で PR 一覧を出力する。
// 実行: node src/swiftbar.ts   (通常は pr-bar.5m.sh 経由で SwiftBar から呼ばれる)
import { fetchPRs } from "./fetch.ts";
import type { PR } from "./fetch.ts";

const REVIEW_MARK: Record<string, string> = {
  APPROVED: "✅",
  CHANGES_REQUESTED: "❌",
  COMMENTED: "💬",
  DISMISSED: "🚫",
  PENDING: "⏳",
};
const TITLE_MAX = 60;

// SwiftBar は "|" をパラメータ区切りとして扱うので本文からは除く
const clean = (s: string) => s.replace(/\|/g, "│").replace(/\s+/g, " ").trim();
const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function detail(pr: PR): string {
  const parts: string[] = [pr.repo];
  const reviews = [
    ...pr.reviews.map((r) => `${REVIEW_MARK[r.state] ?? r.state}${r.reviewer}`),
    ...pr.pendingReviewers.map((r) => `⏳${r}`),
  ];
  if (reviews.length) parts.push(reviews.join(" "));
  if (pr.mergeable === "CONFLICTING") parts.push("💥conflict");
  else if (pr.mergeable === "UNKNOWN") parts.push("conflict?");
  if (pr.labels.length) parts.push(pr.labels.map((l) => `[${l}]`).join(""));
  return clean(parts.join("  "));
}

function prLines(pr: PR): string[] {
  const title = truncate(clean(`${pr.isDraft ? "[draft] " : ""}${pr.title}`), TITLE_MAX);
  const href = `href=${pr.url}`;
  return [`${title} | ${href}`, `${detail(pr)} | ${href} size=11 color=gray`];
}

function section(name: string, prs: PR[]): string[] {
  if (!prs.length) return [];
  return ["---", `${name} (${prs.length}) | size=12`, ...prs.flatMap(prLines)];
}

async function main() {
  try {
    const { viewer, prs } = await fetchPRs();
    const mine = prs.filter((p) => p.author === viewer);
    const toMe = prs.filter((p) => p.author !== viewer && p.reviewRequest.me);
    const viaTeam = prs.filter((p) => p.author !== viewer && !p.reviewRequest.me && p.reviewRequest.teams.length);
    const conflicts = mine.filter((p) => p.mergeable === "CONFLICTING").length;

    const bar = [toMe.length && `👀${toMe.length}`, viaTeam.length && `👥${viaTeam.length}`, conflicts && `💥${conflicts}`]
      .filter(Boolean)
      .join(" ");
    const out = [
      bar || "PR ✓",
      ...section("👀 自分宛てレビュー依頼", toMe),
      ...section("👥 チーム経由の依頼", viaTeam),
      ...section("✍️ 自分のPR", mine),
      "---",
      "更新 | refresh=true",
    ];
    console.log(out.join("\n"));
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

await main();
