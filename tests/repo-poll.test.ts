/**
 * The repo poll, driven against an in-memory GitHub with an injected clock.
 */
import { describe, expect, test } from "bun:test";
import { RepoPoller, Reported, rateLimitPause } from "../shared/repo-poll.ts";

const REPO = "riverbend/harborlight";
const T0 = Date.parse("2026-12-04T12:00:00Z");

function run(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    check_suite_id: 9000 + id,
    status: "completed",
    conclusion: "success",
    head_branch: "feature",
    head_sha: `abcdef${id}000000`,
    updated_at: new Date(T0 + 1000).toISOString(),
    actor: { login: "alice" },
    ...over,
  };
}

function fakeGitHub() {
  const state = {
    runs: [] as ReturnType<typeof run>[],
    pulls: [] as Array<Record<string, unknown>>,
    requests: [] as Array<{ path: string; etag?: string }>,
    status: 200,
    headers: {} as Record<string, string>,
  };
  const fetch = async (path: string, etag?: string) => {
    state.requests.push({ path, etag });
    if (state.status !== 200) return new Response("{}", { status: state.status, headers: state.headers });
    const body = path.includes("/actions/runs") ? { workflow_runs: state.runs } : state.pulls;
    const tag = `"${Bun.hash(JSON.stringify(body))}"`;
    if (etag === tag) return new Response(null, { status: 304 });
    return Response.json(body, { headers: { etag: tag } });
  };
  return { state, fetch };
}

function setup() {
  const gh = fakeGitHub();
  const lines: string[] = [];
  const merges: number[] = [];
  let now = T0;
  const reported = new Reported();
  const poller = new RepoPoller({
    fetch: gh.fetch,
    deliver: (_repo, msg) => lines.push(msg),
    onMerge: (_repo, n) => merges.push(n),
    reported,
    now: () => now,
  });
  return { gh, lines, merges, poller, reported, advance: (ms: number) => { now += ms; } };
}

describe("RepoPoller", () => {
  test("first poll replays nothing; a run finished afterwards is delivered once", async () => {
    const { gh, lines, poller, advance } = setup();
    gh.state.runs = [run(1, { updated_at: new Date(T0 - 3_600_000).toISOString() })];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual([]);

    advance(30_000);
    gh.state.runs = [run(2, { conclusion: "failure", updated_at: new Date(T0 + 20_000).toISOString() }), ...gh.state.runs];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual(["❌ CI **failure** on `riverbend/harborlight` (`feature` @ abcdef2)"]);

    advance(30_000);
    await poller.pollAll(new Set([REPO]));
    expect(lines.length).toBe(1);
  });

  test("a run that finished after the watch began but before the first poll is news", async () => {
    const { gh, lines, reported } = setup();
    let now = T0 + 25_000;
    const poller = new RepoPoller({
      fetch: gh.fetch, deliver: (_r, m) => lines.push(m), onMerge: () => {}, reported,
      now: () => now, watchedSince: () => T0,
    });
    gh.state.runs = [
      run(8, { updated_at: new Date(T0 + 10_000).toISOString() }),
      run(9, { updated_at: new Date(T0 - 5_000).toISOString() }),
    ];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual(["✅ CI **success** on `riverbend/harborlight` (`feature` @ abcdef8)"]);
    now += 30_000;
    await poller.pollAll(new Set([REPO]));
    expect(lines.length).toBe(1);
  });

  test("an in-progress run is announced when it completes", async () => {
    const { gh, lines, poller, advance } = setup();
    gh.state.runs = [run(3, { status: "in_progress", conclusion: null })];
    await poller.pollAll(new Set([REPO]));
    advance(30_000);
    gh.state.runs = [run(3, { updated_at: new Date(T0 + 25_000).toISOString() })];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual(["✅ CI **success** on `riverbend/harborlight` (`feature` @ abcdef3)"]);
  });

  test("a CI result the notification path already delivered is not delivered again", async () => {
    const { gh, lines, poller, reported, advance } = setup();
    await poller.pollAll(new Set([REPO]));
    expect(reported.claim(Reported.ci(REPO, 9004))).toBe(true); // notification path
    advance(30_000);
    gh.state.runs = [run(4)];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual([]);
  });

  test("a re-run of the same check suite is news", async () => {
    const { gh, lines, poller, advance } = setup();
    await poller.pollAll(new Set([REPO]));
    advance(30_000);
    gh.state.runs = [run(7, { conclusion: "failure", run_attempt: 1 })];
    await poller.pollAll(new Set([REPO]));
    advance(30_000);
    gh.state.runs = [run(7, { conclusion: "success", run_attempt: 2, updated_at: new Date(T0 + 50_000).toISOString() })];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual([
      "❌ CI **failure** on `riverbend/harborlight` (`feature` @ abcdef7)",
      "✅ CI **success** on `riverbend/harborlight` (`feature` @ abcdef7)",
    ]);
  });

  test("sends the last ETag and treats 304 as nothing new", async () => {
    const { gh, poller, advance } = setup();
    gh.state.runs = [run(5)];
    await poller.pollAll(new Set([REPO]));
    advance(30_000);
    await poller.pollAll(new Set([REPO]));
    const runReqs = gh.state.requests.filter((r) => r.path.includes("/actions/runs"));
    expect(runReqs[0]!.etag).toBeUndefined();
    expect(runReqs[1]!.etag).toBeString();
  });

  test("a merge after the first poll is delivered and starts a deploy watch; an old close is not", async () => {
    const { gh, lines, merges, poller, advance } = setup();
    gh.state.pulls = [{ number: 970, title: "Old", closed_at: "2026-11-01T00:00:00Z", merged_at: null, html_url: "u970" }];
    await poller.pollAll(new Set([REPO]));
    advance(30_000);
    const closed = new Date(T0 + 10_000).toISOString();
    gh.state.pulls = [
      { number: 977, title: "Add retry", closed_at: closed, merged_at: closed, html_url: "https://github.com/riverbend/harborlight/pull/977" },
      { number: 960, title: "Commented on long after close", closed_at: "2026-10-01T00:00:00Z", merged_at: null, html_url: "u960" },
      ...gh.state.pulls,
    ];
    await poller.pollAll(new Set([REPO]));
    expect(lines).toEqual(["🔀 PR #977 merged on `riverbend/harborlight`: **Add retry**\nhttps://github.com/riverbend/harborlight/pull/977"]);
    expect(merges).toEqual([977]);
  });

  test("an unwatched repo is forgotten, so watching it again starts from now", async () => {
    const { gh, lines, poller, advance } = setup();
    await poller.pollAll(new Set([REPO]));
    await poller.pollAll(new Set());
    advance(30_000);
    gh.state.runs = [run(6, { updated_at: new Date(T0 + 10_000).toISOString() })];
    await poller.pollAll(new Set([REPO])); // fresh baseline: run 6 is history
    expect(lines).toEqual([]);
  });

  test("a rate-limit answer pauses polling until the reset", async () => {
    const { gh, poller, advance } = setup();
    gh.state.status = 403;
    gh.state.headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((T0 + 600_000) / 1000) };
    await poller.pollAll(new Set([REPO, "riverbend/saltmarsh"]));
    expect(gh.state.requests.length).toBe(1);
    advance(300_000);
    await poller.pollAll(new Set([REPO]));
    expect(gh.state.requests.length).toBe(1);
    gh.state.status = 200;
    advance(300_000);
    await poller.pollAll(new Set([REPO]));
    expect(gh.state.requests.length).toBe(3);
  });

  test("rateLimitPause ignores a 403 that is not a rate limit", () => {
    expect(rateLimitPause(new Response("", { status: 403 }), T0)).toBeNull();
    expect(rateLimitPause(new Response("", { status: 429, headers: { "retry-after": "7" } }), T0)).toBe(T0 + 7000);
  });
});
