// pr-bar: GitHub から PR 情報を取得する。
// 実行: node src/fetch.ts   (Node 22.18+ の型ストリップでそのまま動く)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

export type Mergeable = "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
export type ReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";

export interface PR {
  id: string;
  title: string;
  url: string;
  repo: string;
  author: string;
  isDraft: boolean;
  mergeable: Mergeable;
  labels: string[];
  /** 自分へのレビュー依頼: me=個人宛て、teams=自分が所属するチーム経由（自分のPRでは空） */
  reviewRequest: { me: boolean; teams: string[] };
  /** 自分が作者の PR のレビュー状況 */
  reviewDecision: string | null;
  reviews: { reviewer: string; state: ReviewState }[];
  pendingReviewers: string[];
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PR_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id title url isDraft mergeable reviewDecision
        repository { nameWithOwner }
        author { login }
        labels(first: 20) { nodes { name } }
        reviewRequests(first: 20) {
          nodes {
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Bot { login }
              ... on Mannequin { login }
              ... on Team { combinedSlug }
            }
          }
        }
        latestOpinionatedReviews(first: 20) {
          nodes { state author { login } }
        }
      }
    }
  }
}`;

const TEAMS_QUERY = `
query($login: String!) {
  viewer {
    organizations(first: 100) {
      nodes { teams(first: 100, userLogins: [$login]) { nodes { combinedSlug } } }
    }
  }
}`;

// 自分が所属するチーム（"org/team" 形式）。read:org スコープが必要。
async function fetchMyTeams(token: string, viewer: string): Promise<Set<string>> {
  const data = await graphql(token, TEAMS_QUERY, { login: viewer });
  const slugs = data.viewer.organizations.nodes.flatMap((o: any) => o.teams.nodes.map((t: any) => t.combinedSlug));
  return new Set(slugs);
}

function loadQueries(): string[] {
  const cfg = parse(readFileSync(join(ROOT, "config.yaml"), "utf8")) ?? {};
  const qs = cfg.queries;
  if (!Array.isArray(qs) || qs.length === 0) throw new Error("config.yaml: queries が空です");
  return qs.map(String);
}

function getToken(): string {
  // トークンはメモリ上でのみ扱い、保存も出力もしない
  return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function graphql(token: string, query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json", "User-Agent": "pr-bar" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  const json: any = await res.json();
  if (json.errors?.length) throw new Error(`GitHub API: ${json.errors.map((e: any) => e.message).join("; ")}`);
  return json.data;
}

function reviewerName(r: any): string {
  if (!r) return "(unknown)";
  return r.__typename === "Team" ? `@${r.combinedSlug}` : r.login;
}

function toPR(n: any, viewer: string, myTeams: Set<string>): PR {
  const requested = (n.reviewRequests?.nodes ?? []).map((x: any) => x.requestedReviewer);
  const author = n.author?.login ?? "(ghost)";
  return {
    id: n.id,
    title: n.title,
    url: n.url,
    repo: n.repository.nameWithOwner,
    author,
    isDraft: n.isDraft,
    mergeable: n.mergeable,
    labels: (n.labels?.nodes ?? []).map((l: any) => l.name),
    reviewRequest: {
      me: requested.some((r: any) => r?.__typename === "User" && r.login === viewer),
      teams:
        author === viewer
          ? []
          : requested
              .filter((r: any) => r?.__typename === "Team" && myTeams.has(r.combinedSlug))
              .map((r: any) => `@${r.combinedSlug}`),
    },
    reviewDecision: n.reviewDecision ?? null,
    reviews: (n.latestOpinionatedReviews?.nodes ?? []).map((r: any) => ({
      reviewer: r.author?.login ?? "(ghost)",
      state: r.state,
    })),
    pendingReviewers: requested.map(reviewerName),
  };
}

export async function fetchPRs(): Promise<{ viewer: string; prs: PR[] }> {
  const token = getToken();
  const queries = loadQueries();
  const viewer: string = (await graphql(token, "{ viewer { login } }", {})).viewer.login;
  const myTeams = await fetchMyTeams(token, viewer);
  const byId = new Map<string, PR>();
  for (const q of queries) {
    let after: string | null = null;
    do {
      const data: any = await graphql(token, PR_QUERY, { q, after });
      for (const n of data.search.nodes) {
        if (n?.id && !byId.has(n.id)) byId.set(n.id, toPR(n, viewer, myTeams));
      }
      after = data.search.pageInfo.hasNextPage ? data.search.pageInfo.endCursor : null;
    } while (after);
  }
  return { viewer, prs: [...byId.values()] };
}

function format(pr: PR, viewer: string): string {
  const lines = [`■ ${pr.isDraft ? "[draft] " : ""}${pr.title}`, `  ${pr.repo}  by ${pr.author}`, `  ${pr.url}`];
  const rr = pr.reviewRequest;
  const kinds = [rr.me ? "自分宛て" : "", rr.teams.length ? `チーム経由(${rr.teams.join(", ")})` : ""].filter(Boolean);
  lines.push(`  レビュー依頼: ${kinds.join(" + ") || "なし"}`);
  if (pr.author === viewer) {
    const reviews = pr.reviews.map((r) => `${r.reviewer}=${r.state}`).join(", ") || "なし";
    const pending = pr.pendingReviewers.join(", ") || "なし";
    lines.push(`  自分のPRのレビュー: decision=${pr.reviewDecision ?? "-"} / 回答済み: ${reviews} / 未回答: ${pending}`);
  }
  lines.push(`  conflict: ${pr.mergeable}`);
  lines.push(`  ラベル: ${pr.labels.join(", ") || "なし"}`);
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { viewer, prs } = await fetchPRs();
    console.log(`viewer: ${viewer} / ${prs.length} PRs\n`);
    for (const pr of prs) console.log(format(pr, viewer) + "\n");
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
  }
}
