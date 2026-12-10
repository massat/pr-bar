// pr-bar: GitHub から PR 情報を取得する。
// 実行: node src/fetch.ts   (Node 22.18+ の型ストリップでそのまま動く)
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

export type Mergeable = "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
export type ReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";

export interface Label {
  name: string;
  /** "d73a4a" のような 6 桁の16進（# なし） */
  color: string;
}

export interface PR {
  id: string;
  number: number;
  title: string;
  url: string;
  repo: string;
  author: string;
  authorAvatarUrl: string | null;
  baseRef: string;
  headRef: string;
  createdAt: string;
  updatedAt: string;
  isDraft: boolean;
  mergeable: Mergeable;
  labels: Label[];
  /** 自分が個人としてレビュー依頼されているか（チーム経由は含まない） */
  reviewRequestedFromMe: boolean;
  /** 自分が作者の PR のレビュー状況 */
  reviewDecision: string | null;
  reviews: { reviewer: string; state: ReviewState }[];
  /** 未回答のレビュアー（個人のみ。チームは含めない） */
  pendingReviewers: string[];
  /** この PR を拾った config のクエリ（複数のクエリに当たることがある） */
  matchedQueries: string[];
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** 自分用の設定（リポジトリの外。業務のリポジトリ名などを書いても公開されない） */
export const USER_CONFIG = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pr-bar", "config.yaml");
/** リポジトリに入っている見本。自分用の設定が無いときはこれを使う */
export const EXAMPLE_CONFIG = join(ROOT, "config.example.yaml");

/** 自分用の設定が無ければ見本をコピーして作り、そのパスを返す */
export function ensureUserConfig(): string {
  if (!existsSync(USER_CONFIG)) {
    mkdirSync(dirname(USER_CONFIG), { recursive: true });
    copyFileSync(EXAMPLE_CONFIG, USER_CONFIG);
  }
  return USER_CONFIG;
}

const PR_QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number title url isDraft mergeable reviewDecision
        createdAt updatedAt baseRefName headRefName
        repository { nameWithOwner }
        author { login avatarUrl(size: 64) }
        labels(first: 20) { nodes { name color } }
        reviewRequests(first: 20) {
          nodes {
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Bot { login }
              ... on Mannequin { login }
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

function loadQueries(): string[] {
  const file = existsSync(USER_CONFIG) ? USER_CONFIG : EXAMPLE_CONFIG;
  const cfg = parse(readFileSync(file, "utf8")) ?? {};
  const qs = cfg.queries;
  if (!Array.isArray(qs) || qs.length === 0) throw new Error(`${file}: queries is empty`);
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

function toPR(n: any, viewer: string): PR {
  const requested = (n.reviewRequests?.nodes ?? []).map((x: any) => x.requestedReviewer);
  const author = n.author?.login ?? "(ghost)";
  return {
    id: n.id,
    number: n.number,
    title: n.title,
    url: n.url,
    repo: n.repository.nameWithOwner,
    author,
    authorAvatarUrl: n.author?.avatarUrl ?? null,
    baseRef: n.baseRefName,
    headRef: n.headRefName,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    isDraft: n.isDraft,
    mergeable: n.mergeable,
    labels: (n.labels?.nodes ?? []).map((l: any) => ({ name: l.name, color: l.color })),
    reviewRequestedFromMe: requested.some((r: any) => r?.__typename === "User" && r.login === viewer),
    reviewDecision: n.reviewDecision ?? null,
    reviews: (n.latestOpinionatedReviews?.nodes ?? []).map((r: any) => ({
      reviewer: r.author?.login ?? "(ghost)",
      state: r.state,
    })),
    pendingReviewers: requested.filter((r: any) => r && r.__typename !== "Team" && r.login).map((r: any) => r.login),
    matchedQueries: [],
  };
}

export async function fetchPRs(): Promise<{ viewer: string; prs: PR[] }> {
  const token = getToken();
  const queries = loadQueries();
  const viewer: string = (await graphql(token, "{ viewer { login } }", {})).viewer.login;
  const byId = new Map<string, PR>();
  for (const q of queries) {
    let after: string | null = null;
    do {
      const data: any = await graphql(token, PR_QUERY, { q, after });
      for (const n of data.search.nodes) {
        if (!n?.id) continue;
        if (!byId.has(n.id)) byId.set(n.id, toPR(n, viewer));
        byId.get(n.id)!.matchedQueries.push(q);
      }
      after = data.search.pageInfo.hasNextPage ? data.search.pageInfo.endCursor : null;
    } while (after);
  }
  return { viewer, prs: [...byId.values()] };
}

function format(pr: PR, viewer: string): string {
  const lines = [
    `■ #${pr.number} ${pr.isDraft ? "[draft] " : ""}${pr.title}`,
    `  ${pr.repo}  ${pr.baseRef} <- ${pr.headRef}  by ${pr.author}  (updated ${pr.updatedAt})`,
    `  ${pr.url}`,
  ];
  lines.push(`  レビュー依頼(自分宛て): ${pr.reviewRequestedFromMe ? "あり" : "なし"}`);
  if (pr.author === viewer) {
    const reviews = pr.reviews.map((r) => `${r.reviewer}=${r.state}`).join(", ") || "なし";
    const pending = pr.pendingReviewers.join(", ") || "なし";
    lines.push(`  自分のPRのレビュー: decision=${pr.reviewDecision ?? "-"} / 回答済み: ${reviews} / 未回答: ${pending}`);
  }
  lines.push(`  conflict: ${pr.mergeable}`);
  lines.push(`  ラベル: ${pr.labels.map((l) => l.name).join(", ") || "なし"}`);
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
