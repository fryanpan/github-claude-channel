/**
 * A CI run someone else started on a watched repo reaches the session.
 *
 * GitHub notifies only the person who started a run, so a broker that reads
 * only the token owner's notifications never saw these. The broker now polls
 * each watched repo too. This runs the real broker against a fake GitHub:
 * the token belongs to Alice, Bob starts the run, and Alice's notifications
 * are empty.
 *
 * Each test file gets its own broker on its own port, so nothing touches the
 * live broker on 7902, and nothing here reaches the real GitHub.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const BROKER = new URL("../broker.ts", import.meta.url).pathname;
const REPO = "riverbend/harborlight";
const startedAt = Date.now();

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
}

// ─── Fake GitHub ────────────────────────────────────────────────────────────

const gh = {
  runs: [] as Array<Record<string, unknown>>,
  pulls: [] as Array<Record<string, unknown>>,
  notifs: [] as Array<Record<string, unknown>>,
  suites: new Map<number, Record<string, unknown>>(),
  log: [] as string[],
};

function run(id: number, actor: string, sha: string, updated = new Date().toISOString()) {
  return {
    id,
    name: "CI",
    check_suite_id: 5000 + id,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    event: "pull_request",
    head_branch: "feature-977",
    head_sha: sha,
    created_at: updated,
    updated_at: updated,
    html_url: `https://github.com/${REPO}/actions/runs/${id}`,
    actor: { login: actor },
    triggering_actor: { login: actor },
  };
}

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== "Bearer fake-token-for-alice") {
      return new Response("{}", { status: 401 });
    }
    gh.log.push(url.pathname);
    if (url.pathname === "/notifications") return Response.json(gh.notifs);
    if (url.pathname === `/repos/${REPO}/actions/runs`) {
      const branch = url.searchParams.get("branch");
      const event = url.searchParams.get("event");
      const suite = url.searchParams.get("check_suite_id");
      const runs = gh.runs.filter((r) =>
        (!branch || r.head_branch === branch) && (!event || r.event === event) &&
        (!suite || String(r.check_suite_id) === suite));
      return conditional(req, { total_count: runs.length, workflow_runs: runs });
    }
    if (url.pathname === `/repos/${REPO}/pulls`) return conditional(req, gh.pulls);
    const pull = url.pathname.match(/\/pulls\/(\d+)$/);
    if (pull) return Response.json(gh.pulls.find((p) => String(p.number) === pull[1]) ?? {});
    const suite = url.pathname.match(/\/check-suites\/(\d+)$/);
    if (suite) return Response.json(gh.suites.get(Number(suite[1])) ?? {});
    return new Response("{}", { status: 404 });
  },
});
const API = `http://127.0.0.1:${fake.port}`;

function conditional(req: Request, body: unknown): Response {
  const tag = `W/"${Bun.hash(JSON.stringify(body))}"`;
  if (req.headers.get("if-none-match") === tag) {
    gh.log.push("304");
    return new Response(null, { status: 304 });
  }
  return Response.json(body, { headers: { etag: tag } });
}

// ─── Broker ─────────────────────────────────────────────────────────────────

const port = freePort();
const BASE = `http://127.0.0.1:${port}`;
const broker = Bun.spawn([process.execPath, BROKER], {
  env: {
    ...process.env,
    GITHUB_CHANNEL_PORT: String(port),
    GITHUB_TOKEN: "fake-token-for-alice",
    GITHUB_CHANNEL_API_BASE: API,
    GITHUB_CHANNEL_REPO_POLL_MS: "100",
    GITHUB_CHANNEL_NOTIF_POLL_MS: "100",
    GITHUB_CHANNEL_DEPLOY_POLL_MS: "100",
  },
  stdout: "ignore",
  stderr: "ignore",
});

afterAll(() => {
  broker.kill();
  fake.stop(true);
});

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
  return (await res.json()) as T;
}

async function waitFor<T>(what: string, probe: () => Promise<T | null> | T | null, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await probe();
    if (v !== null) return v;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Count of requests to `path` the fake has answered so far. */
const hits = (path: string) => gh.log.filter((p) => p === path).length;

/** Two more full poll cycles of `path` than now: anything due has been read. */
async function pollsPass(path: string): Promise<void> {
  const target = hits(path) + 2;
  await waitFor(`${path} polled`, () => (hits(path) >= target ? true : null));
}

let sessionId = "";
const received: string[] = [];
async function drain(): Promise<string[]> {
  const { events } = await post<{ events: string[] }>("/poll", { id: sessionId });
  received.push(...events);
  return events;
}

beforeAll(async () => {
  await waitFor("broker up", async () => {
    try {
      return (await fetch(`${BASE}/health`)).ok ? true : null;
    } catch {
      return null;
    }
  });
  // A run Bob finished an hour ago is history, not news.
  gh.runs = [run(1, "bob", "1111111aaaa", new Date(startedAt - 3_600_000).toISOString())];
  ({ id: sessionId } = await post<{ id: string }>("/register", { repos: [REPO] }));
  // The first poll of the repo sets its baseline.
  await pollsPass(`/repos/${REPO}/actions/runs`);
});

describe("the broker polls watched repos directly", () => {
  test("first poll does not replay history", async () => {
    expect(await drain()).toEqual([]);
  });

  test("a CI run someone other than the token's user started produces a CI line", async () => {
    // Alice owns the token; Bob started the run; Alice's notifications are empty.
    gh.runs = [run(47413790700, "bob", "977aaaa0000"), ...gh.runs];
    const line = await waitFor("CI line", async () => {
      await drain();
      return received.find((l) => l.includes("977aaaa")) ?? null;
    });
    expect(line).toBe("✅ CI **success** on `riverbend/harborlight` (`feature-977` @ 977aaaa)");
    expect(gh.notifs).toEqual([]);
  });

  test("unchanged repo state is re-read with a conditional request", async () => {
    const before = hits("304");
    await pollsPass(`/repos/${REPO}/actions/runs`);
    expect(hits("304")).toBeGreaterThan(before);
  });

  test("a CI result that arrives by notification and by repo poll is delivered once", async () => {
    received.length = 0;
    const r = run(3, "alice", "333bbbb0000");
    const suiteId = r.check_suite_id;
    gh.suites.set(suiteId, { id: suiteId, status: "completed", conclusion: "failure", head_branch: "feature-977", head_sha: "333bbbb0000" });
    gh.notifs = [{
      id: "thread-1",
      reason: "ci_activity",
      repository: { full_name: REPO },
      subject: { type: "CheckSuite", title: "CI", url: `${API}/repos/${REPO}/check-suites/${suiteId}` },
    }];
    gh.runs = [{ ...r, conclusion: "failure" }, ...gh.runs];
    await waitFor("check suite fetched", () => (hits(`/repos/${REPO}/check-suites/${suiteId}`) > 0 ? true : null));
    await pollsPass(`/repos/${REPO}/actions/runs`);
    await pollsPass("/notifications");
    await drain();
    expect(received.filter((l) => l.includes("333bbbb"))).toEqual([
      "❌ CI **failure** on `riverbend/harborlight` (`feature-977` @ 333bbbb)",
    ]);
  });

  test("a PR someone else merged produces one merge line and one deploy watch, though it arrives both ways", async () => {
    received.length = 0;
    const closed = new Date().toISOString();
    gh.pulls = [{
      number: 977, title: "Add retry", state: "closed", closed_at: closed, merged_at: closed, merged: true,
      html_url: `https://github.com/${REPO}/pull/977`, user: { login: "bob" },
    }];
    const line = await waitFor("merge line", async () => {
      await drain();
      return received.find((l) => l.startsWith("🔀")) ?? null;
    });
    expect(line).toBe(`🔀 PR #977 merged on \`${REPO}\`: **Add retry**\nhttps://github.com/${REPO}/pull/977`);
    // Then the owner's notification for the same merge arrives.
    gh.notifs = [{
      id: "thread-977",
      reason: "state_change",
      repository: { full_name: REPO },
      subject: { type: "PullRequest", title: "Add retry", url: `${API}/repos/${REPO}/pulls/977` },
    }];
    await waitFor("PR fetched by the notification path", () => (hits(`/repos/${REPO}/pulls/977`) > 0 ? true : null));
    await pollsPass(`/repos/${REPO}/pulls`);
    await drain();
    expect(received.filter((l) => l.startsWith("🔀"))).toEqual([line]);
    const state = await (await fetch(`${BASE}/state`)).json() as { deployWatches: Record<string, unknown[]> };
    expect(state.deployWatches[REPO]?.length).toBe(1);
  });

  test("the deploy run after that merge is announced as a deploy, not also as CI", async () => {
    received.length = 0;
    const deploy = { ...run(5, "bob", "555cccc0000"), name: "Deploy", event: "push", head_branch: "main" };
    gh.runs = [deploy, ...gh.runs];
    const line = await waitFor("deploy line", async () => {
      await drain();
      return received.find((l) => l.startsWith("🚀")) ?? null;
    });
    expect(line).toContain("Deploy **Deploy** success");
    await pollsPass(`/repos/${REPO}/actions/runs`);
    await drain();
    expect(received.filter((l) => l.includes("555cccc"))).toEqual([line]);
  });
});
