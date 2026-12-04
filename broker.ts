#!/usr/bin/env bun
/**
 * GitHub channel broker daemon
 *
 * One instance per user, persists across Claude Code session restarts.
 * Started automatically by the MCP server if not already running.
 *
 * Responsibilities:
 * - Poll /notifications every 5s for review requests, mentions and other
 *   events aimed at the token's owner
 * - Poll each watched repo's workflow runs and closed PRs every 30s, so CI and
 *   merges arrive whoever started them (shared/repo-poll.ts)
 * - On PR merge: start a deploy watch for that repo
 * - Poll /actions/runs every 30s per active deploy watch (multiple in-flight supported)
 * - Route events to the right sessions by repo
 */

import { formatNotif, isNewIssue, type GHNotif } from "./shared/format-notif.ts";
import { ciLine, prLine, Reported, RepoPoller, type WorkflowRun } from "./shared/repo-poll.ts";

const PORT = parseInt(process.env.GITHUB_CHANNEL_PORT ?? "7902", 10);
/**
 * Resolve a token the way a person would expect it to be found.
 *
 * The env var alone is a single point of failure that fails silently: the
 * broker starts, logs one warning, serves /health with ok:true, and never
 * polls again. On a machine where `gh auth token` succeeds and
 * `gh api /notifications` returns 200, the only thing missing was a file --
 * and every GitHub event stayed invisible for days while /health said ok.
 *
 * The keyring is checked second, not first, so an explicitly-set env var still
 * wins. The token value is never logged; only which source answered.
 */
const GH_BINARIES = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "gh"];

function resolveToken(): { token: string; source: string; tried: string[] } {
  const tried: string[] = [];

  const fromEnv = process.env.GITHUB_TOKEN ?? "";
  if (fromEnv) return { token: fromEnv, source: "GITHUB_TOKEN env", tried };
  tried.push("GITHUB_TOKEN env: unset");

  for (const gh of GH_BINARIES) {
    try {
      const p = Bun.spawnSync([gh, "auth", "token"], { stderr: "pipe" });
      if (p.exitCode === 0) {
        const token = new TextDecoder().decode(p.stdout).trim();
        if (token) return { token, source: `${gh} auth token`, tried };
        tried.push(`${gh}: empty output`);
      } else {
        tried.push(`${gh}: exit ${p.exitCode}`);
      }
    } catch {
      tried.push(`${gh}: not executable`);
    }
  }

  return { token: "", source: "", tried };
}

const { token: GITHUB_TOKEN, source: TOKEN_SOURCE, tried: TOKEN_TRIED } =
  resolveToken();

/** The broker can only deliver events if a token resolved. Every health surface
 *  reads this rather than process liveness. */
const POLLING = Boolean(GITHUB_TOKEN);

/** Overridable so a test can point the broker at a fake GitHub. */
const API_BASE = (process.env.GITHUB_CHANNEL_API_BASE ?? "https://api.github.com").replace(/\/$/, "");
const NOTIFICATION_POLL_MS = parseInt(process.env.GITHUB_CHANNEL_NOTIF_POLL_MS ?? "5000", 10);
/** Two conditional requests per watched repo per interval; a 304 is free. */
const REPO_POLL_MS = parseInt(process.env.GITHUB_CHANNEL_REPO_POLL_MS ?? "30000", 10);
const DEPLOY_POLL_MS = parseInt(process.env.GITHUB_CHANNEL_DEPLOY_POLL_MS ?? "30000", 10);
const DEPLOY_WATCH_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const SESSION_TIMEOUT_MS = 30_000; // drop session if no heartbeat

function log(msg: string) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[github-broker ${ts}] ${msg}`);
}

// ─── State ───────────────────────────────────────────────────────────────────

interface Session {
  id: string;
  repos: Set<string>;
  queue: string[];
  lastSeen: number;
}

interface DeployWatch {
  prNumber: number;
  prTitle: string;
  mergedAt: number; // epoch ms
  expiresAt: number; // epoch ms
}

const sessions = new Map<string, Session>();
// When each repo gained its first watcher: the repo poll's "from now".
const watchStart = new Map<string, number>();

function noteWatchStart(repo: string) {
  if (!reposWithWatchers().has(repo)) watchStart.set(repo, Date.now());
}
const deployWatches = new Map<string, DeployWatch[]>(); // repo → watches
const reportedRunIds = new Set<string>(); // action run IDs already delivered
// CI results and closed PRs already delivered, by either path.
const reported = new Reported();
// Keyed on thread id + reason: GitHub reuses one thread id per issue or PR, so
// an id alone would drop an assignment on a thread first seen as `subscribed`.
const seenNotifIds = new Set<string>();

let lastNotifSince = new Date(Date.now() - 60_000).toISOString();

// ─── Session helpers ─────────────────────────────────────────────────────────

function makeId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function pruneDeadSessions() {
  const cutoff = Date.now() - SESSION_TIMEOUT_MS;
  for (const [id, s] of sessions) {
    if (s.lastSeen < cutoff) {
      sessions.delete(id);
      log(`Session ${id} expired`);
    }
  }
}

function reposWithWatchers(): Set<string> {
  const repos = new Set<string>();
  for (const s of sessions.values()) {
    for (const r of s.repos) repos.add(r);
  }
  return repos;
}

function deliver(repo: string, message: string) {
  let delivered = 0;
  for (const s of sessions.values()) {
    if (s.repos.has(repo)) {
      s.queue.push(message);
      delivered++;
    }
  }
  if (delivered > 0) log(`Delivered to ${delivered} session(s): ${message.slice(0, 80)}`);
}

// ─── GitHub API ──────────────────────────────────────────────────────────────

async function ghFetch(pathOrUrl: string, etag?: string): Promise<Response> {
  const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${API_BASE}${pathOrUrl}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (etag) headers["If-None-Match"] = etag;
  return fetch(url, { headers });
}

// ─── Notification polling ─────────────────────────────────────────────────────

async function pollNotifications() {
  if (!GITHUB_TOKEN) return;
  const watched = reposWithWatchers();
  if (watched.size === 0) return;

  let res: Response;
  try {
    res = await ghFetch(`/notifications?all=false&participating=false&since=${lastNotifSince}&per_page=50`);
  } catch (e) {
    log(`Notification fetch error: ${e}`);
    return;
  }

  if (res.status === 304 || !res.ok) return;
  lastNotifSince = new Date().toISOString();

  const notifs = await res.json() as GHNotif[];
  if (!Array.isArray(notifs)) return;

  for (const n of notifs) {
    const repo = n.repository?.full_name;
    if (!repo || !watched.has(repo)) continue;

    const seenKey = `${n.id}:${n.reason}`;
    if (seenNotifIds.has(seenKey)) continue;
    seenNotifIds.add(seenKey);

    const { type, url } = n.subject;

    if (n.reason === "ci_activity" || type === "CheckSuite") {
      // Fetch the check suite to get the conclusion
      if (url) handleCheckSuiteNotif(repo, url).catch(() => {});
    } else if (type === "PullRequest" && n.reason === "state_change") {
      // Could be a merge or close — fetch the PR to find out
      if (url) handlePRStateChange(repo, n.subject.title, url).catch(() => {});
    } else if (n.reason === "subscribed" && type === "Issue") {
      // `subscribed` covers every kind of activity on a watched repo's issues;
      // fetch the issue so a comment on an old one is not announced as new
      if (url) handleSubscribedIssue(repo, n).catch(() => {});
    } else {
      const msg = formatNotif(n);
      if (msg) deliver(repo, msg);
    }
  }
}

async function handleCheckSuiteNotif(repo: string, suiteUrl: string) {
  try {
    const res = await ghFetch(suiteUrl);
    if (!res.ok) return;
    const suite = await res.json() as {
      id: number;
      conclusion: string | null;
      status: string;
      head_branch: string | null;
      head_sha: string;
    };
    if (suite.status !== "completed" || !suite.conclusion) return;
    // The suite carries no attempt number; its Actions run does.
    const attempt = await runAttempt(repo, suite.id);
    if (!reported.claim(Reported.ci(repo, suite.id, attempt))) return; // the repo poll got it first
    deliver(repo, ciLine(repo, { ...suite, conclusion: suite.conclusion }));
  } catch (e) {
    log(`Check suite fetch error: ${e}`);
  }
}

/** The attempt number of the workflow run behind a check suite: 1 when the
 *  suite is not an Actions run or the lookup fails. */
async function runAttempt(repo: string, suiteId: number): Promise<number> {
  try {
    const res = await ghFetch(`/repos/${repo}/actions/runs?check_suite_id=${suiteId}&per_page=1`);
    if (!res.ok) return 1;
    const body = await res.json() as { workflow_runs?: Array<{ run_attempt?: number }> };
    return body.workflow_runs?.[0]?.run_attempt ?? 1;
  } catch {
    return 1;
  }
}

async function handleSubscribedIssue(repo: string, n: GHNotif) {
  try {
    const res = await ghFetch(n.subject.url!);
    if (!res.ok) return;
    const issue = await res.json() as { created_at: string };
    if (!isNewIssue(issue.created_at, Date.now())) return;
    const msg = formatNotif(n);
    if (msg) deliver(repo, msg);
  } catch (e) {
    log(`Issue fetch error: ${e}`);
  }
}

async function handlePRStateChange(repo: string, title: string, prUrl: string) {
  try {
    const res = await ghFetch(prUrl);
    if (!res.ok) return;
    const pr = await res.json() as {
      number: number;
      title: string;
      state: string;
      merged: boolean;
      merged_at: string | null;
      closed_at: string | null;
      html_url: string;
    };

    if (pr.state !== "closed") return;
    if (!reported.claim(Reported.pr(repo, pr.number, pr.closed_at))) return; // the repo poll got it first
    const mergedAt = pr.merged ? pr.merged_at : null;
    deliver(repo, prLine(repo, { ...pr, merged_at: mergedAt }));
    if (mergedAt) addDeployWatch(repo, pr.number, pr.title, new Date(mergedAt).getTime());
  } catch (e) {
    log(`PR fetch error: ${e}`);
  }
}

// ─── Deploy watch ─────────────────────────────────────────────────────────────

function addDeployWatch(repo: string, prNumber: number, prTitle: string, mergedAt: number) {
  const existing = deployWatches.get(repo) ?? [];
  existing.push({ prNumber, prTitle, mergedAt, expiresAt: Date.now() + DEPLOY_WATCH_TIMEOUT_MS });
  deployWatches.set(repo, existing);
  log(`Deploy watch started for ${repo} PR #${prNumber} (${existing.length} active)`);
}

async function pollDeployWatches() {
  if (!GITHUB_TOKEN) return;

  for (const [repo, watches] of deployWatches) {
    // Remove expired watches
    const active = watches.filter((w) => Date.now() < w.expiresAt);
    if (active.length === 0) {
      deployWatches.delete(repo);
      continue;
    }
    deployWatches.set(repo, active);

    // Earliest merge time across all active watches — look for runs after this
    const since = Math.min(...active.map((w) => w.mergedAt));

    let res: Response;
    try {
      res = await ghFetch(`/repos/${repo}/actions/runs?branch=main&per_page=20&event=push`);
    } catch {
      continue;
    }
    if (!res.ok) continue;

    const data = await res.json() as {
      workflow_runs: Array<{
        id: number;
        check_suite_id: number | null;
        run_attempt?: number;
        name: string;
        status: string;
        conclusion: string | null;
        created_at: string;
        head_branch: string;
        head_sha: string;
        html_url: string;
      }>;
    };

    for (const run of data.workflow_runs ?? []) {
      const runId = String(run.id);
      if (reportedRunIds.has(runId)) continue;
      if (run.status !== "completed") continue;

      const runCreatedAt = new Date(run.created_at).getTime();
      if (runCreatedAt < since) continue; // predates all active watches

      reportedRunIds.add(runId);
      // The repo poll must not announce the same run again as plain CI.
      reported.claim(Reported.ci(repo, run.check_suite_id ?? `run-${run.id}`, run.run_attempt ?? 1));

      const icon = run.conclusion === "success" ? "🚀" : "💥";
      deliver(repo, `${icon} Deploy **${run.name}** ${run.conclusion ?? "unknown"} on \`${repo}\` (${run.head_sha.slice(0, 7)} @ \`${run.head_branch}\`)\n${run.html_url}`);

      // Mark watches that this run satisfied as done
      // A run satisfies a watch if the run started after that watch's mergedAt
      const remaining = active.filter((w) => {
        // Keep watches whose mergedAt is after this run (run was from an earlier merge)
        return w.mergedAt > runCreatedAt;
      });
      deployWatches.set(repo, remaining.filter((w) => Date.now() < w.expiresAt));
    }
  }
}

// ─── Polling loops ───────────────────────────────────────────────────────────

async function notificationLoop() {
  while (true) {
    pruneDeadSessions();
    await pollNotifications().catch((e) => log(`Poll error: ${e}`));
    await Bun.sleep(NOTIFICATION_POLL_MS);
  }
}

/** The run pollDeployWatches will announce as a deploy: a push to main
 *  created after an active watch's merge. */
function isDeployRun(repo: string, run: WorkflowRun): boolean {
  const active = (deployWatches.get(repo) ?? []).filter((w) => Date.now() < w.expiresAt);
  if (active.length === 0 || run.event !== "push" || run.head_branch !== "main") return false;
  const since = Math.min(...active.map((w) => w.mergedAt));
  return Date.parse(run.created_at ?? "") >= since;
}

const repoPoller = new RepoPoller({
  fetch: ghFetch,
  deliver,
  onMerge: addDeployWatch,
  reported,
  skipRun: isDeployRun,
  watchedSince: (repo) => watchStart.get(repo),
  log,
});

async function repoPollLoop() {
  while (true) {
    if (GITHUB_TOKEN) {
      pruneDeadSessions();
      await repoPoller.pollAll(reposWithWatchers()).catch((e) => log(`Repo poll error: ${e}`));
    }
    await Bun.sleep(REPO_POLL_MS);
  }
}

async function deployWatchLoop() {
  while (true) {
    await Bun.sleep(DEPLOY_POLL_MS);
    await pollDeployWatches().catch((e) => log(`Deploy poll error: ${e}`));
  }
}

// ─── HTTP server ─────────────────────────────────────────────────────────────

// Loopback only: the API has no auth and hands out the owner's notifications.
Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/health") {
      // `ok` tracks whether the broker can actually DELIVER, not whether the
      // process is up. A broker with no token serves requests and polls nothing;
      // reporting that as ok is what let sixteen days of silence look healthy.
      return Response.json({
        ok: POLLING,
        degraded: !POLLING,
        polling: POLLING,
        tokenSource: TOKEN_SOURCE || null,
        triedSources: POLLING ? undefined : TOKEN_TRIED,
        sessions: sessions.size,
        deployWatches: deployWatches.size,
      });
    }

    if (url.pathname === "/state") {
      // Debug: GET or POST both fine
    } else if (req.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;

    switch (url.pathname) {
      case "/register": {
        const id = makeId();
        const repos = new Set<string>(Array.isArray(body.repos) ? body.repos as string[] : []);
        for (const r of repos) noteWatchStart(r);
        sessions.set(id, { id, repos, queue: [], lastSeen: Date.now() });
        log(`Session ${id} registered (repos: ${[...repos].join(", ") || "none"})`);
        return Response.json({ id });
      }

      case "/heartbeat": {
        const s = sessions.get(body.id as string);
        if (s) s.lastSeen = Date.now();
        return Response.json({ ok: true });
      }

      case "/poll": {
        const s = sessions.get(body.id as string);
        if (!s) return Response.json({ events: [] });
        s.lastSeen = Date.now();
        const events = s.queue.splice(0);
        return Response.json({ events });
      }

      case "/watch": {
        const s = sessions.get(body.id as string);
        if (!s) return Response.json({ ok: false });
        noteWatchStart(body.repo as string);
        s.repos.add(body.repo as string);
        s.lastSeen = Date.now();
        log(`Session ${s.id} watching ${body.repo}`);
        return Response.json({ ok: true });
      }

      case "/unwatch": {
        const s = sessions.get(body.id as string);
        if (!s) return Response.json({ ok: false });
        s.repos.delete(body.repo as string);
        s.lastSeen = Date.now();
        return Response.json({ ok: true });
      }

      case "/state": {
        // Debug endpoint
        const state = {
          polling: POLLING,
          tokenSource: TOKEN_SOURCE || null,
          triedSources: POLLING ? undefined : TOKEN_TRIED,
          sessions: [...sessions.values()].map((s) => ({
            id: s.id,
            repos: [...s.repos],
            queueDepth: s.queue.length,
            lastSeenAgo: Math.round((Date.now() - s.lastSeen) / 1000) + "s",
          })),
          deployWatches: Object.fromEntries(
            [...deployWatches.entries()].map(([repo, watches]) => [
              repo,
              watches.map((w) => ({
                prNumber: w.prNumber,
                prTitle: w.prTitle,
                mergedAgo: Math.round((Date.now() - w.mergedAt) / 1000) + "s",
                expiresIn: Math.round((w.expiresAt - Date.now()) / 1000) + "s",
              })),
            ])
          ),
        };
        return Response.json(state);
      }

      default:
        return new Response("Not Found", { status: 404 });
    }
  },
});

log(`Broker listening on port ${PORT}`);
if (GITHUB_TOKEN) {
  log(`Token resolved from ${TOKEN_SOURCE}`);
} else {
  log(`WARNING: no token — polling disabled. Tried: ${TOKEN_TRIED.join("; ")}`);
}

notificationLoop();
repoPollLoop();
deployWatchLoop();
