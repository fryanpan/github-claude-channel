/**
 * Poll each watched repo directly for CI results and closed pull requests.
 *
 * Notifications alone miss most of what a session cares about: GitHub sends a
 * CI notification only to the person who started the run, and the token's
 * owner does not watch every repo a session subscribes to. A run another
 * contributor started on a watched repo reached nobody. So the broker also
 * reads each watched repo's workflow runs and closed pull requests, and both
 * paths share one record of what has already been delivered.
 *
 * Kept out of broker.ts so it can be tested without starting the daemon.
 */

/** Conditional GET: pass the last ETag, get a 304 when nothing changed. A 304
 *  does not count against GitHub's rate limit. */
export type GhFetch = (path: string, etag?: string) => Promise<Response>;

export interface CiResult {
  conclusion: string;
  head_branch: string | null;
  head_sha: string;
}

export interface ClosedPr {
  number: number;
  title: string;
  merged_at: string | null;
  html_url: string;
}

/** The CI line, identical whichever path found the result. */
export function ciLine(repo: string, r: CiResult): string {
  const icon = r.conclusion === "success" ? "✅" : "❌";
  return `${icon} CI **${r.conclusion}** on \`${repo}\` (\`${r.head_branch ?? "?"}\` @ ${r.head_sha.slice(0, 7)})`;
}

export function prLine(repo: string, pr: ClosedPr): string {
  return pr.merged_at
    ? `🔀 PR #${pr.number} merged on \`${repo}\`: **${pr.title}**\n${pr.html_url}`
    : `🚫 PR #${pr.number} closed on \`${repo}\`: **${pr.title}**`;
}

/**
 * Events already delivered, shared by the notification path and the repo poll
 * so an event that arrives both ways is delivered once.
 *
 * A workflow run's `check_suite_id` is the id of the check suite a CI
 * notification points at, so both paths key CI on it, plus the run attempt:
 * a re-run keeps its run id and its check suite id (measured on a public
 * repo's attempt 1 and 2) and only the attempt moves, so a flaky failure
 * re-run to green is news. A closed PR keys on its
 * number and `closed_at`, so a PR reopened and closed again is news again.
 */
export class Reported {
  private keys = new Set<string>();
  constructor(private readonly cap = 10_000) {}

  static ci(repo: string, checkSuiteId: number | string, attempt = 1): string {
    return `ci:${repo}:${checkSuiteId}:${attempt}`;
  }

  static pr(repo: string, number: number, closedAt: string | null): string {
    return `pr:${repo}#${number}:${closedAt ?? ""}`;
  }

  /** True the first time a key is seen; false after. */
  claim(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    // Insertion order is age order, so the oldest go first.
    if (this.keys.size > this.cap) {
      const drop = this.keys.size - this.cap;
      let i = 0;
      for (const k of this.keys) {
        if (i++ >= drop) break;
        this.keys.delete(k);
      }
    }
    return true;
  }
}

export interface WorkflowRun {
  id: number;
  check_suite_id: number | null;
  run_attempt?: number;
  event?: string;
  created_at?: string;
  status: string;
  conclusion: string | null;
  head_branch: string | null;
  head_sha: string;
  updated_at: string;
}

interface PullListItem {
  number: number;
  title: string;
  closed_at: string | null;
  merged_at: string | null;
  html_url: string;
}

interface RepoState {
  /** When this repo's history ends: nothing older than this is announced. */
  baselineRuns: number | null;
  baselinePulls: number | null;
  runsEtag?: string;
  pullsEtag?: string;
  backoffUntil: number;
}

export interface RepoPollerDeps {
  fetch: GhFetch;
  deliver: (repo: string, message: string) => void;
  onMerge: (repo: string, prNumber: number, title: string, mergedAt: number) => void;
  reported: Reported;
  /** A run another reader owns: the deploy watch announces a merge's deploy
   *  run as a deploy, so the repo poll leaves it alone. */
  skipRun?: (repo: string, run: WorkflowRun) => boolean;
  /** When a session started watching the repo. The first poll can come up to
   *  an interval later; what finished in between is news, not history. */
  watchedSince?: (repo: string) => number | undefined;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Back off a repo that answers 404 or another error, so a typo or a lost
 *  permission costs one request every few minutes, not two every interval. */
const ERROR_BACKOFF_MS = 5 * 60_000;
/** GitHub's timestamps and this machine's clock may disagree a little. */
const CLOCK_SLACK_MS = 60_000;

export class RepoPoller {
  private repos = new Map<string, RepoState>();
  /** The rate limit is per token, so one exhausted limit pauses every repo. */
  private pausedUntil = 0;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly deps: RepoPollerDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  /** Poll every watched repo once. A repo nobody watches any more is dropped,
   *  so watching it again starts from that moment rather than replaying. */
  async pollAll(watched: Set<string>): Promise<void> {
    for (const repo of this.repos.keys()) {
      if (!watched.has(repo)) this.repos.delete(repo);
    }
    for (const repo of watched) {
      if (this.now() < this.pausedUntil) return;
      await this.pollRepo(repo);
    }
  }

  private baseline(repo: string): number {
    const since = this.deps.watchedSince?.(repo);
    return since !== undefined && since <= this.now() ? since : this.now();
  }

  async pollRepo(repo: string): Promise<void> {
    let st = this.repos.get(repo);
    if (!st) {
      st = { baselineRuns: null, baselinePulls: null, backoffUntil: 0 };
      this.repos.set(repo, st);
    }
    if (this.now() < st.backoffUntil) return;
    await this.pollRuns(repo, st);
    if (this.now() < this.pausedUntil || this.now() < st.backoffUntil) return;
    await this.pollPulls(repo, st);
  }

  /** Fetch conditionally. Returns the parsed body, or null when there is
   *  nothing new (304) or the request failed. */
  private async get<T>(repo: string, st: RepoState, path: string, etag: string | undefined,
    setEtag: (e: string | undefined) => void): Promise<T | null> {
    let res: Response;
    try {
      res = await this.deps.fetch(path, etag);
    } catch (e) {
      this.log(`Repo poll fetch error on ${repo}: ${e}`);
      return null;
    }
    if (res.status === 304) return null;
    if (res.status === 403 || res.status === 429) {
      const pause = rateLimitPause(res, this.now());
      if (pause !== null) {
        this.pausedUntil = pause;
        this.log(`Rate limited; repo polling paused for ${Math.round((pause - this.now()) / 1000)}s`);
        return null;
      }
    }
    if (!res.ok) {
      st.backoffUntil = this.now() + ERROR_BACKOFF_MS;
      this.log(`Repo poll ${path} answered ${res.status}; backing off ${repo}`);
      return null;
    }
    try {
      const body = (await res.json()) as T;
      // Only after the body parsed: an ETag for a page never read would turn
      // the next poll into a 304 and lose that page.
      setEtag(res.headers.get("etag") ?? undefined);
      return body;
    } catch {
      return null;
    }
  }

  private async pollRuns(repo: string, st: RepoState): Promise<void> {
    const body = await this.get<{ workflow_runs?: WorkflowRun[] }>(
      repo, st, `/repos/${repo}/actions/runs?per_page=30`, st.runsEtag, (e) => { st.runsEtag = e; });
    if (!body) return;
    const runs = Array.isArray(body.workflow_runs) ? body.workflow_runs : [];

    const first = st.baselineRuns === null;
    if (first) st.baselineRuns = this.baseline(repo);
    const floor = st.baselineRuns! - CLOCK_SLACK_MS;

    for (const run of runs) {
      if (run.status !== "completed" || !run.conclusion) continue;
      const key = Reported.ci(repo, run.check_suite_id ?? `run-${run.id}`, run.run_attempt ?? 1);
      const at = Date.parse(run.updated_at);
      // First sight of a repo: what finished before the watch began is
      // history. Mark it seen and announce nothing.
      if (first && !(at >= st.baselineRuns!)) { this.deps.reported.claim(key); continue; }
      if (at < floor) continue;
      if (this.deps.skipRun?.(repo, run)) continue;
      if (!this.deps.reported.claim(key)) continue;
      this.deps.deliver(repo, ciLine(repo, {
        conclusion: run.conclusion, head_branch: run.head_branch, head_sha: run.head_sha,
      }));
    }
  }

  private async pollPulls(repo: string, st: RepoState): Promise<void> {
    const pulls = await this.get<PullListItem[]>(
      repo, st, `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
      st.pullsEtag, (e) => { st.pullsEtag = e; });
    if (!Array.isArray(pulls)) return;

    const first = st.baselinePulls === null;
    if (first) st.baselinePulls = this.baseline(repo);
    const floor = st.baselinePulls! - CLOCK_SLACK_MS;

    for (const pr of pulls) {
      if (!pr.closed_at) continue;
      const key = Reported.pr(repo, pr.number, pr.closed_at);
      const at = Date.parse(pr.closed_at);
      if (first && !(at >= st.baselinePulls!)) { this.deps.reported.claim(key); continue; }
      // Sorted by update, so an old PR that just got a comment rises to the
      // top; its close is not news.
      if (at < floor) continue;
      if (!this.deps.reported.claim(key)) continue;
      this.deps.deliver(repo, prLine(repo, pr));
      if (pr.merged_at) this.deps.onMerge(repo, pr.number, pr.title, Date.parse(pr.merged_at));
    }
  }
}

/** When a 403/429 is a rate limit, the time to resume; null when it is not. */
export function rateLimitPause(res: Response, now: number): number | null {
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter && Number.isFinite(Number(retryAfter))) return now + Number(retryAfter) * 1000;
  if (res.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    return Number.isFinite(reset) && reset > 0 ? Math.max(reset * 1000, now + 60_000) : now + 60_000;
  }
  if (res.status === 429) return now + 60_000;
  return null;
}
