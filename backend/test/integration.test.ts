import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { WebSocket } from "ws";
import ExcelJS from "exceljs";
import { XMLValidator } from "fast-xml-parser";
import { DEFAULT_VIDEO_ID, parseVideoId } from "../../frontend/src/video";
import { compareSides, incidentsOf, reachOf } from "../../frontend/src/phases";
import { shapeProblem } from "../../frontend/src/shape";
import { corrupt } from "../faults";
import { features } from "../features";
import * as fixtures from "../fixtures";
import { addBrowserEvent, judgeRecord, observeRequest, serverOnly, snapshot } from "../telemetry";
import { decide, outcomeOf } from "../verification";

const port = 3197;
const root = `http://127.0.0.1:${port}`;
let server: ReturnType<typeof spawn>;
let directory: string;

test("YouTube 주소를 임베드 ID로 해석하고 잘못된 출처는 거부한다", () => {
  assert.equal(DEFAULT_VIDEO_ID, "ieGKMldpp-M");
  for (const value of [
    "ieGKMldpp-M",
    "https://www.youtube.com/watch?v=ieGKMldpp-M",
    "https://youtu.be/ieGKMldpp-M?si=example",
    "https://www.youtube.com/shorts/ieGKMldpp-M",
    "https://www.youtube-nocookie.com/embed/ieGKMldpp-M",
  ]) {
    assert.equal(parseVideoId(value), DEFAULT_VIDEO_ID);
  }
  for (const value of [
    "",
    "https://unrelated.example/watch?v=ieGKMldpp-M",
    "https://youtube.com.evil.example/watch?v=ieGKMldpp-M",
    "javascript:alert(1)",
    "https://www.youtube.com/playlist?list=abc",
  ]) {
    assert.equal(parseVideoId(value), null);
  }
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const get = async (route: string) => (await fetch(`${root}${route}`)).json();
const post = (route: string, body = {}, session?: string) =>
  fetch(`${root}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(session ? { Authorization: `Bearer ${session}` } : {}),
    },
    body: JSON.stringify(body),
  });
const fault = async (key: string, enabled: boolean) => {
  const response = await post(`/api/lab/faults/${key}`, { enabled });
  assert.equal(response.status, 200);
};

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "resilience-test-"));
  server = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, PORT: String(port), DATA_DIR: directory },
    stdio: "pipe",
    windowsHide: true,
  });
  let logs = "";
  server.stderr?.on("data", (chunk) => {
    logs += chunk;
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const data = await get("/api/lab");
      if (data.catalog?.length === 4) {
        ready = true;
        break;
      }
    } catch {
      /* Wait for owned test process. */
    }
    await pause(100);
  }
  assert.ok(ready, `Test API did not start: ${logs}`);
});

after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await exited;
  }
  if (
    directory &&
    path.dirname(directory) === path.resolve(tmpdir()) &&
    path.basename(directory).startsWith("resilience-test-")
  )
    await rm(directory, { recursive: true, force: true });
});

test("실제 요청 ID, 응답시간과 주입 전 표본을 기록한다", async () => {
  const response = await fetch(`${root}/api/pulse`);
  assert.equal(response.status, 200);
  const id = response.headers.get("x-request-id");
  await response.json();
  const lab = await get("/api/lab");
  const item = lab.requests.find((request: any) => request.id === id);
  assert.equal(item.phase, "baseline");
  assert.ok(item.durationMs >= 0);
  assert.equal(item.route, "/api/pulse");
  assert.equal(lab.comparisons[0].baseline.count, 1);
});

test("API 중단은 켜는 즉시 연결을 끊고, 끄면 바로 돌아온다", async () => {
  await fault("no-response", true);
  const start = performance.now();
  await assert.rejects(() => fetch(`${root}/api/pulse`));
  assert.ok(performance.now() - start < 500);
  const sample = (await get("/api/lab")).requests.at(-1);
  assert.equal(sample.phase, "active");
  assert.equal(sample.status, null);
  assert.equal(sample.outcome, "disconnected");
  // 장애가 켜진 동안에는 새 기록을 시작할 수 없다.
  assert.equal((await post("/api/lab/runs")).status, 409);
  await fault("no-response", false);
  assert.equal((await fetch(`${root}/api/pulse`)).status, 200);
  assert.equal((await get("/api/lab")).inFlight, 0);
});

test("브라우저가 같은 요청을 다시 보내도 요청 하나로 센다", async () => {
  const id = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++)
    await (await fetch(`${root}/api/pulse`, { headers: { "X-Client-Request-Id": id } })).json();
  const same = (await get("/api/lab")).requests.filter((item: any) => item.id === id);
  assert.equal(same.length, 1);
});

test("데이터 손상은 네 종류를 돌아가며 넣고, 제어 채널은 살아 있다", async () => {
  await post("/api/lab/measure", { enabled: true });
  const whole = await (await fetch(`${root}/api/market`)).text();
  assert.equal(shapeProblem("/api/market", JSON.parse(whole)), null);
  await fault("invalid-json", true);
  const seen: (string | null)[] = [];
  for (let index = 0; index < 4; index++) {
    const response = await fetch(`${root}/api/market`);
    assert.equal(response.status, 200);
    const text = await response.text();
    if (index === 0) {
      assert.equal(text, whole.slice(0, Math.floor(whole.length / 2)));
      assert.throws(() => JSON.parse(text));
      seen.push("깨져서 읽을 수 없음");
    } else seen.push(shapeProblem("/api/market", JSON.parse(text)));
  }
  assert.deepEqual(seen, [
    "깨져서 읽을 수 없음",
    "가격이 없음",
    "가격이 숫자가 아님",
    "시세 목록이 없음",
  ]);
  const lab = await get("/api/lab");
  // 무엇을 넣었는지는 기록에 남는다.
  assert.deepEqual(
    lab.requests.slice(-4).map((item: any) => item.corruption),
    ["cut", "missing", "type", "no-list"],
  );
  const state = lab.catalog.find((item: any) => item.key === "invalid-json");
  assert.equal(state.enabled, true);
  assert.equal(state.ready, true);
  await fault("invalid-json", false);
  await post("/api/lab/measure", { enabled: false });
  assert.equal((await fetch(`${root}/api/pulse`)).status, 200);
  assert.equal((await get("/api/lab")).requests.at(-1).corruption, null);
});

test("값 검사: 정상 데이터는 모두 통과하고, 손상된 데이터는 모두 걸린다", () => {
  const post = {
    id: "p1",
    author: "준서",
    text: "글",
    at: "2026-01-01T00:00:00.000Z",
    likes: 2,
    comments: [{ author: "하나", text: "댓글", at: "2026-01-01T00:00:00.000Z" }],
  };
  const normal: Record<string, unknown> = {
    "/api/market": fixtures.marketFixture,
    "/api/feed": fixtures.feedFixture,
    "/api/search": fixtures.feedFixture,
    "/api/sections": fixtures.sectionsFixture,
    "/api/tech": fixtures.techFixture,
    "/api/popular": fixtures.popularFixture,
    "/api/weather": fixtures.weatherFixture,
    "/api/community": { posts: [post] },
  };
  for (const [route, data] of Object.entries(normal)) {
    assert.equal(shapeProblem(route, data), null, route);
    const kinds = new Set<string>();
    for (let turn = 0; turn < 4; turn++) {
      const { kind, text } = corrupt("GET", route, data);
      kinds.add(kind);
      let problem: string | null = "읽을 수 없음";
      try {
        problem = shapeProblem(route, JSON.parse(text));
      } catch {
        assert.equal(kind, "cut");
      }
      assert.ok(problem, `${route} ${kind}`);
    }
    assert.deepEqual([...kinds].sort(), ["cut", "missing", "no-list", "type"], route);
  }
  // 정상으로 봐야 하는 것: 빈 목록, 서버가 비워 보낸 값, 주소에 붙은 검색어.
  assert.equal(shapeProblem("/api/search?q=abc", { items: [], providers: [] }), null);
  assert.equal(shapeProblem("/api/market", { coins: null, fx: null, errors: ["Upbit"] }), null);
  assert.equal(shapeProblem("/api/community", { posts: [] }), null);
  assert.equal(shapeProblem("/api/pulse", {}), null);
  // 목록에 글자만 있어도 손상을 넣다가 오류가 나지 않는다.
  const failing = { coins: null, fx: null, errors: ["Upbit 실패"] };
  for (let turn = 0; turn < 4; turn++)
    assert.equal(corrupt("GET", "/api/market", failing).kind, "cut");
  // 한계: 종류가 맞는 틀린 값은 알 수 없다.
  const wrong = structuredClone(fixtures.marketFixture);
  wrong.coins.data[0].price = 0;
  assert.equal(shapeProblem("/api/market", wrong), null);
  // 글쓰기와 화면에 값이 없는 요청은 자르기만 한다.
  assert.equal(corrupt("POST", "/api/community", post).kind, "cut");
  assert.equal(corrupt("GET", "/api/pulse", { ok: true }).kind, "cut");
});

test("이미지·스타일 파일은 데이터 API 장애의 대상이 아니어서 계속 전달된다", async () => {
  await fault("invalid-json", true);
  await assert.rejects(async () => (await fetch(`${root}/api/pulse`)).json());
  assert.match(await (await fetch(`${root}/api/assets/cover.svg`)).text(), /<svg/);
  assert.match(
    await (await fetch(`${root}/api/assets/portal.css`)).text(),
    /portal-skin/,
  );
  await fault("invalid-json", false);
});

test("장애 변경과 판정은 그 순간 알림으로 전달된다", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/lab/ws`);
  const messages: { at: number; type: string; data?: any; [key: string]: any }[] = [];
  ws.on("message", (raw) =>
    messages.push({ ...JSON.parse(String(raw)), at: performance.now() }),
  );
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const next = async (match: (message: any) => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const found = messages.find(match);
      if (found) return found;
      await pause(10);
    }
    throw new Error("expected WebSocket message did not arrive");
  };
  try {
    const first = await next((message) => message.type === "lab");
    assert.equal(first.data.catalog.length, 4);

    const toggledAt = performance.now();
    ws.send(JSON.stringify({ type: "fault", id: 1, key: "invalid-json", enabled: true }));
    const change = await next(
      (message) => message.type === "change" && message.data.segment > first.data.segment,
    );
    assert.ok(change.at - toggledAt < 300, `${change.at - toggledAt}`);
    assert.equal(
      change.data.catalog.find((item: any) => item.key === "invalid-json").enabled,
      true,
    );
    // 바뀐 것만 보낸다: 요청 목록은 처음 연결할 때만.
    assert.equal(change.data.requests, undefined);

    // 브라우저 기록이 도착한 순간 판정이 나온다(1초 주기를 기다리지 않는다).
    const id = randomUUID();
    await (await fetch(`${root}/api/pulse`, { headers: { "X-Client-Request-Id": id } })).text();
    const reportedAt = performance.now();
    ws.send(
      JSON.stringify({ type: "browser", kind: "request-error", route: "/api/pulse", requestId: id, durationMs: 9 }),
    );
    const judged = await next((message) => message.type === "judged" && message.data.id === id);
    assert.ok(judged.at - reportedAt < 300, `${judged.at - reportedAt}`);
    assert.equal(judged.data.verdict, "hidden-mistake");
    assert.equal(judged.data.serverProblem, false);
    assert.deepEqual(judged.data.faults, ["invalid-json"]);

    ws.send(JSON.stringify({ type: "release", id: 2 }));
    await next(
      (message) => message.type === "change" && message.data.catalog.every((item: any) => !item.enabled),
    );
    ws.send(JSON.stringify({ type: "ping", at: 12 }));
    assert.equal((await next((message) => message.type === "pong")).data, undefined);
    // PC 자원은 잴 때마다(1초) 온다.
    assert.ok((await next((message) => message.type === "resource")).data.systemMemoryTotalMiB > 0);
  } finally {
    ws.close();
  }
});

test("WebSocket으로 장애를 켜고 끄며, 서버가 과부하여도 제어가 된다", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/lab/ws`);
  const messages: any[] = [];
  ws.on("message", (raw) => messages.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const reply = async (id: number) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const found = messages.find((message) => message.type === "reply" && message.id === id);
      if (found) return found;
      await pause(20);
    }
    throw new Error("expected WebSocket reply did not arrive");
  };
  try {
    ws.send(JSON.stringify({ type: "fault", id: 1, key: "cpu-work", enabled: true }));
    assert.equal((await reply(1)).status, 200);
    await pause(700);
    ws.send(JSON.stringify({ type: "fault", id: 2, key: "cpu-work", enabled: false }));
    assert.equal((await reply(2)).status, 200);
    assert.equal((await fetch(`${root}/api/pulse`)).status, 200);

    ws.send(JSON.stringify({ type: "fault", id: 3, key: "nope", enabled: true }));
    assert.equal((await reply(3)).status, 400);

    // PC 값은 운영체제에서 읽는다.
    const latest = (await get("/api/lab")).resources.at(-1);
    assert.ok(latest.cores >= 1);
    assert.ok(latest.systemMemoryTotalMiB > latest.systemMemoryUsedMiB);
    assert.ok(latest.systemCpuPercent >= 0 && latest.systemCpuPercent <= 100);
  } finally {
    ws.close();
  }
});

test("다른 웹사이트에서 연 WebSocket은 거부한다", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/lab/ws`, {
    headers: { Origin: "https://unrelated.example" },
  });
  const outcome = await new Promise((resolve) => {
    ws.once("open", () => resolve("open"));
    ws.once("error", () => resolve("rejected"));
  });
  ws.terminate();
  assert.equal(outcome, "rejected");
});

test("서버는 200이어도 브라우저가 못 쓴 요청은 실패로 센다", async () => {
  await fault("invalid-json", true);
  const id = randomUUID();
  const response = await fetch(`${root}/api/pulse`, {
    headers: { "X-Client-Request-Id": id },
  });
  assert.equal(response.status, 200);
  await post("/api/lab/browser", {
    kind: "request-error",
    route: "/api/pulse",
    requestId: id,
    durationMs: 12,
    detail: "JSON 해석 실패",
  });
  // 앞선 테스트에서도 쓴 장애이므로 가장 최근 구간을 본다.
  const segment = [...(await get("/api/lab")).segments].reverse().find(
    (item: any) =>
      item.route === "GET /api/pulse" && item.faults.includes("invalid-json"),
  );
  await fault("invalid-json", false);
  assert.equal(segment.failurePercent, 100);
  assert.equal(segment.userMeanMs, 12);
  // 분포 통계: 표본 1개면 분위수는 그 값, 표준편차는 정의되지 않음(null).
  assert.equal(segment.userP50Ms, 12);
  assert.equal(segment.userP95Ms, 12);
  assert.equal(segment.userP99Ms, 12);
  assert.equal(segment.userStdevMs, null);
});

test("브라우저가 스스로 취소한 요청은 순서와 상관없이 장애로 세지 않는다", () => {
  // 서버 안에서 연결 종료와 취소 알림이 도착하는 순서를 바꿔 본다.
  const open = () => {
    const id = randomUUID();
    const response = Object.assign(new EventEmitter(), {
      setHeader: () => undefined,
      statusCode: 200,
      writableFinished: false,
    });
    observeRequest(
      { headers: { "x-client-request-id": id }, query: {}, method: "GET", path: "/api/pulse" } as any,
      response as any,
      () => undefined,
    );
    return { id, response };
  };
  const cancel = (id: string) =>
    addBrowserEvent({ kind: "request-cancelled", route: "/api/pulse", requestId: id });
  const record = (id: string) => snapshot().requests.find((item) => item.id === id)!;

  const before = open();
  before.response.emit("close");
  assert.equal(record(before.id).outcome, "disconnected");
  cancel(before.id);
  assert.equal(record(before.id).outcome, "cancelled");

  const after = open();
  cancel(after.id);
  after.response.emit("close");
  assert.equal(record(after.id).outcome, "cancelled");
  assert.equal(record(after.id).verdict, "unknown");
});

test("CPU 과부하는 이 PC의 CPU를 실제로 쓰고, 끄면 멈춘다", async () => {
  const serverShare = async () => {
    const lab = await get("/api/lab");
    const last = lab.resources.at(-1);
    return last.cpuPercent / last.cores;
  };
  await fault("cpu-work", true);
  await pause(2600);
  const during = await serverShare();
  await fault("cpu-work", false);
  await pause(2600);
  const after = await serverShare();
  const cores = (await get("/api/lab")).host.cores;
  // 코어 절반을 쓴다. 다른 작업과 나눠 쓰는 몫을 감안해 그 절반만 넘으면 된다.
  assert.ok(during >= 25 * (Math.max(1, Math.floor(cores / 2)) / (cores / 2)) * 0.9, `during ${during}`);
  assert.ok(after < during / 3, `after ${after}`);
});

test("메모리 과부하는 실제 메모리를 차지하고, 끄면 돌려준다", async () => {
  const rss = async () => {
    await pause(1300);
    return (await get("/api/lab")).resources.at(-1).rssMiB;
  };
  const before = await rss();
  await fault("memory-work", true);
  const ready = async () =>
    (await get("/api/lab")).catalog.find((item: any) => item.key === "memory-work").ready;
  for (let attempt = 0; attempt < 100 && !(await ready()); attempt++) await pause(100);
  assert.equal(await ready(), true);
  const during = await rss();
  await fault("memory-work", false);
  await pause(500);
  const after = await rss();
  assert.ok(during - before > 250, `before ${before} during ${during}`);
  assert.ok(after - before < 120, `before ${before} after ${after}`);
});

test("지연의 원인을 서버가 멈춘 시간과 겹치는지로 가린다", async () => {
  await post("/api/lab/measure", { enabled: true });
  const run = async (key: string) => {
    await fault(key, true);
    for (let attempt = 0; attempt < 100; attempt++) {
      const item = (await get("/api/lab")).catalog.find((entry: any) => entry.key === key);
      if (item.ready) break;
      await pause(100);
    }
    const ids: string[] = [];
    for (let index = 0; index < 14; index++) {
      await pause(Math.random() * 250);
      const id = randomUUID();
      const start = performance.now();
      await (
        await fetch(`${root}/api/market`, { headers: { "X-Client-Request-Id": id } })
      ).json();
      await post("/api/lab/browser", {
        kind: "data-received",
        route: "/api/market",
        requestId: id,
        durationMs: performance.now() - start,
        detail: "원인 구분 테스트",
      });
      ids.push(id);
    }
    await fault(key, false);
    await pause(200);
    const body = await (await post("/api/lab/verdicts", { ids })).json();
    return body.verdicts.map((item: any) => item.verdict).filter((item: string) => item !== "normal");
  };
  const cpu = await run("cpu-work");
  const memory = await run("memory-work");
  await post("/api/lab/measure", { enabled: false });
  assert.ok(cpu.length >= 2, `cpu ${cpu}`);
  assert.ok(cpu.every((item: string) => item === "cpu-latency"), `cpu ${cpu}`);
  assert.ok(memory.length >= 2, `memory ${memory}`);
  assert.ok(memory.every((item: string) => item === "memory-latency"), `memory ${memory}`);
});

test("인증, 글, 댓글, 공감은 서버 검증과 파일 저장을 거친다", async () => {
  assert.equal(
    (await post("/api/community", { text: "unauthorized" })).status,
    401,
  );
  assert.equal(
    (await post("/api/auth/login", { email: "wrong", password: "wrong" }))
      .status,
    401,
  );
  const profile = await (
    await post("/api/auth/login", {
      email: "demo@resilience.local",
      password: "resilience",
    })
  ).json();
  assert.equal(profile.name, "karylyuu");
  const created = await (
    await post("/api/community", { text: "실제 저장 테스트" }, profile.session)
  ).json();
  await post(
    `/api/community/${created.id}/comment`,
    { text: "실제 댓글" },
    profile.session,
  );
  await post(`/api/community/${created.id}/like`, {}, profile.session);
  const feed = await get("/api/community");
  assert.equal(feed.posts[0].likes, 1);
  assert.equal(feed.posts[0].comments[0].text, "실제 댓글");
  const saved = JSON.parse(
    await readFile(path.join(directory, "community.json"), "utf8"),
  );
  assert.equal(saved[0].text, "실제 저장 테스트");
});

test("새 관찰이 기존 기록을 덮지 않고, Excel은 네 장과 기본 그래프로 저장된다", async () => {
  const previous = await get("/api/lab");
  const next = await (await post("/api/lab/runs")).json();
  assert.notEqual(previous.runId, next.runId);
  assert.equal((await get("/api/lab")).requests.length, 0);
  await fetch(`${root}/api/pulse`);
  const response = await fetch(`${root}/api/lab/export?scope=session`);
  assert.equal(response.status, 200);
  const buffer = Buffer.from(await response.arrayBuffer());
  const zip = await JSZip.loadAsync(buffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  assert.deepEqual(
    workbook.worksheets.map((sheet) => sheet.name),
    ["요약", "반복 실험", "요청 기록", "PC 자원"],
  );
  assert.ok(
    workbook.getWorksheet("요청 기록")!.rowCount > previous.requests.length,
  );
  // 그래프는 자원 시트에 꺾은선 두 개(검증 기록이 없을 때).
  const pc = workbook.getWorksheet("PC 자원")!;
  const sheetXml = await zip.file(`xl/worksheets/sheet${pc.id}.xml`)!.async("string");
  assert.match(sheetXml, /<drawing r:id="rIdCharts"/);
  for (const entry of [
    "xl/charts/chart1.xml",
    "xl/charts/chart2.xml",
    "xl/drawings/drawing1.xml",
    `xl/worksheets/sheet${pc.id}.xml`,
  ])
    assert.equal(XMLValidator.validate(await zip.file(entry)!.async("string")), true, entry);
  assert.match(await zip.file("xl/charts/chart1.xml")!.async("string"), /lineChart/);
});

test("통제된 측정 모드: 외부 대신 고정 데이터를 주고, 그 위에 장애가 적용된다", async () => {
  const on = await post("/api/lab/measure", { enabled: true });
  assert.equal(on.status, 200);
  assert.equal((await get("/api/lab")).controlled, true);

  const feed = await get("/api/feed");
  assert.ok(feed.items[0].title.includes("통제 측정용"));
  const market = await get("/api/market");
  assert.equal(market.coins.source, "fixture");

  // 외부 변동은 차단되지만 주입한 장애는 고정 데이터 위에도 그대로 적용된다.
  await fault("invalid-json", true);
  const damaged = await (await fetch(`${root}/api/feed`)).text();
  assert.notEqual(damaged, JSON.stringify(feed));
  await fault("invalid-json", false);

  const off = await post("/api/lab/measure", { enabled: false });
  assert.equal(off.status, 200);
  assert.equal((await get("/api/lab")).controlled, false);
});

test("판정 규칙: 서버 기록과 브라우저 기록을 비교해 답을 낸다", () => {
  const base = {
    status: 200,
    durationMs: 1,
    cancelled: false,
    waitMs: 12 as number | undefined,
    failed: false,
    memoryStallMs: 0,
    cpuStallMs: 0,
  };
  const answer = (change: Partial<typeof base> & { status?: number | null }) =>
    judgeRecord({ ...base, ...change } as any).verdict;
  assert.equal(answer({}), "normal");
  assert.equal(answer({ status: null, failed: true }), "no-response");
  assert.equal(answer({ status: 502, failed: true }), "visible-error");
  assert.equal(answer({ failed: true }), "hidden-mistake");
  assert.equal(
    judgeRecord({ ...base, failed: true, problem: "가격이 없음" }).reason,
    "서버 성공(200), 가격이 없음",
  );
  assert.equal(answer({ waitMs: 99 }), "normal");
  assert.equal(answer({ waitMs: 300, cpuStallMs: 250 }), "cpu-latency");
  assert.equal(answer({ waitMs: 300, memoryStallMs: 250, cpuStallMs: 20 }), "memory-latency");
  // 멈춘 시간이 기다린 시간의 30%에 못 미치면 원인으로 보지 않는다.
  assert.equal(answer({ waitMs: 300, cpuStallMs: 80 }), "hidden-latency");
  assert.equal(answer({ waitMs: 300, durationMs: 200 }), "visible-latency");
  // 멈춘 시간이 설명하면 서버 처리 시간이 길어도 원인을 먼저 답한다.
  assert.equal(answer({ waitMs: 300, durationMs: 200, memoryStallMs: 200 }), "memory-latency");
  assert.equal(answer({ waitMs: undefined }), "unknown");
  assert.equal(answer({ cancelled: true, status: null }), "unknown");

  // 비교 대상: 서버 기록만 보는 방식은 데이터 손상과 줄 서서 기다린 지연을 못 본다.
  assert.equal(serverOnly({ status: null, durationMs: 0 }), true);
  assert.equal(serverOnly({ status: 502, durationMs: 1 }), true);
  assert.equal(serverOnly({ status: 200, durationMs: 150 }), true);
  assert.equal(serverOnly({ status: 200, durationMs: 1 }), false);
});

test("실제 요청의 판정: 같은 요청 ID로 짝지은 두 기록으로 답한다", async () => {
  const send = async () => {
    const id = randomUUID();
    const start = performance.now();
    let status: number | null = null;
    try {
      const response = await fetch(`${root}/api/pulse`, {
        headers: { "X-Client-Request-Id": id },
      });
      status = response.status;
      await response.text();
    } catch {
      status = null;
    }
    return { id, status, waitMs: performance.now() - start };
  };
  const report = (id: string, kind: string, durationMs: number) =>
    post("/api/lab/browser", {
      kind,
      route: "/api/pulse",
      requestId: id,
      durationMs,
      detail: "판정 규칙 테스트",
    });
  const normal = await send();
  await report(normal.id, "data-received", 10);

  // 실제 서버 오류: 로그인하지 않고 글을 쓰면 서버가 거절한다.
  const errorId = randomUUID();
  const denied = await fetch(`${root}/api/community`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Request-Id": errorId },
    body: JSON.stringify({ text: "거절되어야 하는 글" }),
  });
  await denied.text();
  await report(errorId, "request-error", 5);

  await fault("no-response", true);
  const cut = await send();
  await report(cut.id, "request-error", cut.waitMs);
  await fault("no-response", false);

  await fault("invalid-json", true);
  const broken = await send();
  await report(broken.id, "request-error", broken.waitMs);
  await fault("invalid-json", false);

  // 서버는 바로 처리했고 멈춘 적도 없는데 브라우저는 오래 기다린 경우.
  const queued = await send();
  await report(queued.id, "data-received", 300);
  // 브라우저 기록이 없으면 판정하지 않는다.
  const silent = await send();

  const response = await post("/api/lab/verdicts", {
    ids: [normal.id, errorId, cut.id, broken.id, queued.id, silent.id, randomUUID()],
  });
  const verdicts = (await response.json()).verdicts;
  assert.deepEqual(
    verdicts.map((item: any) => item.verdict),
    ["normal", "visible-error", "no-response", "hidden-mistake", "hidden-latency", "unknown", "unknown"],
  );
  assert.deepEqual(
    verdicts.map((item: any) => item.serverProblem),
    [false, true, true, false, false, false, false],
  );
  assert.equal(denied.status, 401);
  assert.equal(broken.status, 200);
  assert.equal(cut.status, null);
});

test("탐지 기록의 건수는 묶인 요청 수와 같고, 켠 뒤 첫 탐지까지의 시간이 나온다", () => {
  const at = (ms: number) => new Date(1_800_000_000_000 + ms).toISOString();
  const request = (ms: number, verdict: string, faults: string[] = [], segment = 0) =>
    ({
      id: randomUUID(),
      runId: "run",
      segment,
      phase: faults.length ? "active" : "baseline",
      faults,
      applied: faults,
      scopes: {},
      route: "/api/market",
      method: "GET",
      startedAt: at(ms),
      endedAt: at(ms),
      durationMs: 1,
      status: 200,
      concurrent: 1,
      outcome: "completed",
      waitMs: verdict === "normal" ? 12 : 400,
      serverProblem: false,
      cpuStallMs: 0,
      memoryStallMs: 0,
      verdict,
      reason: "",
    }) as any;
  const requests = [
    request(0, "normal"),
    request(1200, "cpu-latency", ["cpu-work"], 1),
    request(2200, "normal", ["cpu-work"], 1),
    request(3200, "cpu-latency", ["cpu-work"], 1),
    request(5000, "normal", [], 2),
    request(30000, "cpu-latency", ["cpu-work"], 3),
  ];
  const transitions = [
    { runId: "run", segment: 1, phase: "active", faults: ["cpu-work"], at: at(1000), reason: "" },
    { runId: "run", segment: 2, phase: "recovery", faults: [], at: at(4000), reason: "" },
    { runId: "run", segment: 3, phase: "active", faults: ["cpu-work"], at: at(29500), reason: "" },
  ] as any;
  const incidents = incidentsOf(requests, transitions);
  assert.deepEqual(
    incidents.map((item) => [item.verdict, item.requests.length, item.afterMs]),
    [
      ["cpu-latency", 1, 500],
      ["cpu-latency", 2, 200],
    ],
  );
  const { off, on } = compareSides(requests);
  assert.equal(off.count, 2);
  assert.equal(on!.count, 1);
  assert.equal(on!.waitMs, 400);

  // 시세에만 건 API 중단: 시세만 영향, 나머지는 정상.
  const scoped = (route: string, verdict: string) => ({
    ...request(40000, verdict, ["no-response"], 4),
    route,
    scopes: { "no-response": "/api/market" },
    applied: route === "/api/market" ? ["no-response"] : [],
  });
  const reach = reachOf(
    [
      ...requests,
      scoped("/api/market", "no-response"),
      scoped("/api/feed", "normal"),
      scoped("/api/search", "normal"),
      scoped("/api/community/1/like", "normal"),
    ],
    features,
  )!;
  assert.equal(reach.reached, 1);
  const row = (path: string) => reach.rows.find((item) => item.path === path)!;
  assert.deepEqual([row("/api/market").failed, row("/api/market").direct], [1, true]);
  assert.deepEqual([row("/api/feed").count, row("/api/feed").problems], [2, 0]);
  assert.equal(row("/api/feed").direct, false);
  assert.equal(row("/api/community").count, 1);
  assert.equal(row("/api/weather").count, 0);
  assert.equal(reachOf([request(0, "normal")], features), null);
});

test("한 회의 판정: 같은 문제가 2개 이상이어야 문제로 본다", () => {
  assert.equal(
    decide(["normal", "hidden-latency", "normal", "hidden-latency", "normal"]),
    "hidden-latency",
  );
  // 한 번 튄 것, 서로 다른 문제가 한 번씩 나온 것은 문제로 보지 않는다.
  assert.equal(decide(["normal", "normal", "hidden-latency", "normal"]), "normal");
  assert.equal(decide(["normal", "no-response", "hidden-latency", "normal"]), "normal");
  // 더 많이 나온 쪽, 판정할 기록이 없으면 기록 없음.
  assert.equal(
    decide(["cpu-latency", "cpu-latency", "cpu-latency", "memory-latency", "memory-latency"]),
    "cpu-latency",
  );
  assert.equal(decide(["unknown", "unknown"]), "unknown");

  assert.equal(outcomeOf("normal", "normal"), "correct");
  assert.equal(outcomeOf("hidden-latency", "normal"), "missed");
  assert.equal(outcomeOf("normal", "hidden-latency"), "false-alarm");
  assert.equal(outcomeOf("hidden-latency", "no-response"), "misclassified");
  assert.equal(outcomeOf("normal", "unknown"), "undecided");
});

test("반복 실험은 대조군과 실험군을 짝지어 판정하고 파일과 Excel에 남긴다", async () => {
  const begin = (input: object) => post("/api/lab/verifications", input);
  assert.equal((await begin({ target: "/api/lab", repeats: 1, perTrial: 2 })).status, 400);
  assert.equal(
    (await begin({ target: "/api/market", repeats: 1, perTrial: 2, conditions: ["nope"] })).status,
    400,
  );
  await post("/api/lab/measure", { enabled: true });
  const started = await begin({
    target: "/api/market",
    repeats: 1,
    perTrial: 2,
    conditions: ["no-response", "invalid-json"],
  });
  assert.equal(started.status, 201);
  const { run } = await started.json();
  assert.deepEqual(
    run.conditions.map((item: any) => item.key),
    ["no-response", "invalid-json"],
  );
  // 진행 중에는 다른 창에서 시작할 수 없다.
  assert.equal((await begin({ target: "/api/market", repeats: 1, perTrial: 2 })).status, 409);
  assert.equal(
    (await post("/api/lab/impacts", { target: "/api/market", repeats: 1, perFeature: 2 })).status,
    409,
  );
  // 실험마다 PC와 장애의 세기를 함께 남긴다.
  assert.ok(run.environment.cores >= 1 && run.environment.memoryMiB > 0);
  assert.match(run.environment.node, /^v\d+/);
  assert.ok(run.conditions.every((item: any) => item.strength.length > 5));
  const probe = async () => {
    const id = randomUUID();
    const start = performance.now();
    let kind = "request-error";
    try {
      const response = await fetch(`${root}/api/market`, {
        headers: { "X-Client-Request-Id": id },
      });
      const data = await response.json();
      if (response.ok && !shapeProblem("/api/market", data)) kind = "data-received";
    } catch {
      // 실패도 기록 대상.
    }
    await post("/api/lab/browser", {
      kind,
      route: "/api/market",
      requestId: id,
      durationMs: performance.now() - start,
      detail: "실험 테스트",
    });
    return id;
  };
  const pair = async () => [await probe(), await probe()];
  const during = async (key: string) => {
    await fault(key, true);
    const ids = await pair();
    await fault(key, false);
    return ids;
  };
  const submit = async (condition: string, control: string[], treated: string[]) =>
    (await (await post(`/api/lab/verifications/${run.id}/trials`, { condition, control, treated })).json());

  // 데이터 손상: 서버 기록만 보면 못 찾고, 두 기록을 비교하면 찾는다.
  const broken = await submit("invalid-json", await pair(), await during("invalid-json"));
  assert.equal(broken.trial.control.outcome, "correct");
  assert.equal(broken.trial.treated.outcome, "correct");
  assert.equal(broken.trial.treated.serverProblem, false);
  assert.deepEqual(
    [broken.summary.detected, broken.summary.serverDetected, broken.summary.falseAlarms],
    [1, 0, 0],
  );
  assert.equal(broken.summary.control.failed, 0);
  assert.equal(broken.summary.treated.failed, 2);
  assert.deepEqual(
    broken.summary.corruptions.map((item: any) => [item.label, item.requests, item.found, item.serverFound]),
    [
      ["앞 절반만 보냄", 1, 1, 0],
      ["값을 뺌", 1, 1, 0],
    ],
  );
  assert.deepEqual(broken.summary.control.failed, 0);
  assert.ok(
    [...broken.trial.control.requests, ...broken.trial.treated.requests].every(
      (item: any) => item.asPlanned,
    ),
  );
  assert.equal(broken.trial.foreign, 0);
  // 요청이 1초보다 짧게 끝나면 그동안 잰 PC 값이 없을 수 있다.
  for (const side of ["control", "treated"])
    for (const value of Object.values(broken.trial.load[side]))
      assert.ok(value === null || typeof value === "number");

  // API 중단: 서버 기록에도 응답을 못 보낸 흔적이 남아 둘 다 찾는다.
  const control = await pair();
  // 실험 요청 사이에 다른 요청이 끼면 섞인 요청으로 센다.
  await fetch(`${root}/api/pulse`);
  const cut = await submit("no-response", control, await during("no-response"));
  assert.deepEqual([cut.summary.detected, cut.summary.serverDetected], [1, 1]);
  assert.equal(cut.trial.foreign, 1);

  // 장애가 꺼진 채 보낸 요청을 실험군으로 내면 놓침이고, 상태가 어긋났다고 남는다.
  const plain = await submit("no-response", await pair(), await pair());
  assert.equal(plain.trial.treated.outcome, "missed");
  assert.ok(plain.trial.treated.requests.every((item: any) => !item.asPlanned));

  assert.equal(
    (await post(`/api/lab/verifications/${run.id}/trials`, { condition: "no-response", control: ["a"], treated: ["b"] })).status,
    400,
  );
  const finished = await (
    await post(`/api/lab/verifications/${run.id}/finish`, { completed: true })
  ).json();
  // 회수가 계획과 다르면(한 장애를 두 번 냄) 완료로 치지 않는다.
  assert.equal(finished.run.completed, false);
  assert.equal(
    (await post(`/api/lab/verifications/${run.id}/trials`, { condition: "no-response", control, treated: control })).status,
    404,
  );

  // 계획대로 끝낸 실험.
  const again = (await (await begin({ target: "/api/market", repeats: 1, perTrial: 2, conditions: ["invalid-json"] })).json()).run;
  await post(`/api/lab/verifications/${again.id}/trials`, {
    condition: "invalid-json",
    control: await pair(),
    treated: await during("invalid-json"),
  });
  const complete = await (
    await post(`/api/lab/verifications/${again.id}/finish`, { completed: true })
  ).json();
  assert.equal(complete.run.completed, true);
  await post("/api/lab/measure", { enabled: false });

  const saved = JSON.parse(
    await readFile(path.join(directory, "verifications-7.json"), "utf8"),
  );
  assert.equal(saved.at(-1).id, again.id);
  const listed = await get("/api/lab/verifications");
  assert.equal(listed.runs.at(-1).conditions[0].summary.detected, 1);
  const workbook = new ExcelJS.Workbook();
  const exported = await fetch(`${root}/api/lab/export?scope=current`);
  await workbook.xlsx.load(Buffer.from(await exported.arrayBuffer()) as any);
  // 머리글 1줄 + 회 4번 × (대조군 2 + 실험군 2).
  assert.equal(workbook.getWorksheet("반복 실험")!.rowCount, 1 + 16);
  // 끝낸 실험이 있으면 요약에 막대 그래프 두 개가 붙는다.
  const zip = await JSZip.loadAsync(
    Buffer.from(await (await fetch(`${root}/api/lab/export?scope=session`)).arrayBuffer()),
  );
  assert.match(await zip.file("xl/charts/chart1.xml")!.async("string"), /barChart/);
  assert.match(await zip.file("xl/charts/chart3.xml")!.async("string"), /lineChart/);
});

test("대응 비교 결과는 저장되고 Excel 요약에 표와 그래프로 남는다", async () => {
  await post("/api/lab/measure", { enabled: true });
  const ask = async () => {
    const id = randomUUID();
    await fetch(`${root}/api/market`, { headers: { "X-Client-Request-Id": id } }).catch(() => null);
    return id;
  };
  await fault("no-response", true);
  const off = [];
  const on = [];
  for (let index = 0; index < 2; index++) {
    off.push({ id: await ask(), ms: 4, ok: false, saved: false, ageMs: 0 });
    on.push({ id: await ask(), ms: 3, ok: true, saved: true, ageMs: 1000 + index * 2000 });
  }
  await fault("no-response", false);
  const send = (change: object) =>
    post("/api/lab/defenses", { fault: "no-response", target: "/api/market", limitMs: 150, off, on, ...change });

  for (const wrong of [
    { fault: "nope" },
    { target: "/api/lab" },
    { limitMs: 5 },
    { off: [] },
    { off: off.slice(1) },
    { on: off },
    { on: [{ ...on[0], ms: "빠름" }, on[1]] },
  ])
    assert.equal((await send(wrong)).status, 400, JSON.stringify(wrong).slice(0, 60));

  const saved = await send({});
  assert.equal(saved.status, 201);
  const { run } = await saved.json();
  assert.equal(run.label, "API 중단");
  assert.deepEqual(run.off, { count: 2, ok: 0, saved: 0, meanMs: 4, ageMs: null });
  assert.deepEqual(run.on, { count: 2, ok: 2, saved: 2, meanMs: 3, ageMs: 2000 });
  assert.equal(run.mismatched, 0);
  assert.equal(run.foreign, 0);

  // 장애가 꺼진 채 보낸 요청이 섞이면 어긋났다고 남는다.
  const late = { id: await ask(), ms: 3, ok: true, saved: false, ageMs: 0 };
  const mixed = await (await send({ on: [on[0], late] })).json();
  assert.equal(mixed.run.mismatched, 1);
  await post("/api/lab/measure", { enabled: false });

  assert.equal((await get("/api/lab/defenses")).runs.length, 2);
  const file = JSON.parse(await readFile(path.join(directory, "defenses-1.json"), "utf8"));
  assert.equal(file[0].off.length, 2);

  const buffer = Buffer.from(
    await (await fetch(`${root}/api/lab/export?scope=session`)).arrayBuffer(),
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const summary = workbook.getWorksheet("요약")!;
  const texts: string[] = [];
  summary.eachRow((row) => texts.push(String(row.getCell(1).value ?? "")));
  assert.ok(texts.some((text) => text.startsWith("3. 대응 전후 비교")));
  assert.ok(texts.includes("지금까지 한 대응 비교"));
  // 반복 실험 막대 둘, 대응 비교 막대 둘, PC 자원 꺾은선 둘.
  const zip = await JSZip.loadAsync(buffer);
  for (const number of [1, 2, 3, 4])
    assert.match(await zip.file(`xl/charts/chart${number}.xml`)!.async("string"), /barChart/);
  assert.match(await zip.file("xl/charts/chart5.xml")!.async("string"), /lineChart/);
  assert.equal(XMLValidator.validate(await zip.file("xl/charts/chart3.xml")!.async("string")), true);
});

test("API 장애는 고른 기능에만 걸리고, 자원 장애는 기능을 고를 수 없다", async () => {
  await post("/api/lab/measure", { enabled: true });
  const on = (key: string, scope: string | null) =>
    post(`/api/lab/faults/${key}`, { enabled: true, scope });
  const works = async (route: string) => {
    try {
      const response = await fetch(`${root}${route}`);
      return !shapeProblem(route, await response.json());
    } catch {
      return false;
    }
  };
  const broken = async () => {
    const list: string[] = [];
    for (const feature of features) if (!(await works(feature.path))) list.push(feature.path);
    return list;
  };
  assert.equal((await on("no-response", "/api/lab")).status, 400);
  assert.equal((await on("cpu-work", "/api/market")).status, 400);

  assert.equal((await on("no-response", "/api/market")).status, 200);
  assert.deepEqual(await broken(), ["/api/market"]);
  const lab = await get("/api/lab");
  assert.equal(lab.catalog.find((item: any) => item.key === "no-response").scope, "/api/market");
  const last = (route: string) => lab.requests.filter((item: any) => item.route === route).at(-1);
  assert.deepEqual(last("/api/market").applied, ["no-response"]);
  assert.deepEqual(last("/api/feed").applied, []);
  assert.deepEqual(last("/api/feed").faults, ["no-response"]);

  // 켜 둔 채 다른 기능으로 옮기면 바로 그 기능으로 바뀐다. 검색은 뉴스에 속한다.
  assert.equal((await on("no-response", "/api/feed")).status, 200);
  assert.deepEqual(await broken(), ["/api/feed"]);
  assert.equal(await works("/api/search?q=a"), false);
  await on("no-response", null);
  assert.equal((await broken()).length, features.length);
  await fault("no-response", false);

  await on("invalid-json", "/api/weather");
  assert.deepEqual(await broken(), ["/api/weather"]);
  await fault("invalid-json", false);
  // 끄고 다시 켜면 앞에서 고른 기능이 남아 있지 않다.
  await fault("invalid-json", true);
  assert.equal((await broken()).length, features.length);
  await fault("invalid-json", false);
  assert.deepEqual(await broken(), []);
  await post("/api/lab/measure", { enabled: false });
});

test("영향 범위 실험은 영향받은 기능을 정확히 짚고 파일과 Excel에 남긴다", async () => {
  const begin = (input: object) => post("/api/lab/impacts", input);
  assert.equal((await begin({ target: "/api/nope", repeats: 1, perFeature: 2 })).status, 400);
  assert.equal((await begin({ target: "/api/market", repeats: 1, perFeature: 99 })).status, 400);
  await post("/api/lab/measure", { enabled: true });
  const started = await begin({
    target: "/api/market",
    repeats: 2,
    perFeature: 2,
    conditions: ["invalid-json"],
  });
  assert.equal(started.status, 201);
  const { run } = await started.json();
  assert.equal(run.conditions[0].scope, "/api/market");
  assert.equal((await begin({ target: "/api/market", repeats: 1, perFeature: 2 })).status, 409);
  assert.equal(
    (await post("/api/lab/verifications", { target: "/api/market", repeats: 1, perTrial: 2 })).status,
    409,
  );
  const probe = async (route: string) => {
    const id = randomUUID();
    const start = performance.now();
    let kind = "request-error";
    try {
      const response = await fetch(`${root}${route}`, { headers: { "X-Client-Request-Id": id } });
      if (!shapeProblem(route, await response.json())) kind = "data-received";
    } catch {
      // 실패도 기록 대상.
    }
    await post("/api/lab/browser", {
      kind,
      route,
      requestId: id,
      durationMs: performance.now() - start,
      detail: "영향 범위 테스트",
    });
    return id;
  };
  const sendAll = async () => {
    const ids: Record<string, string[]> = {};
    for (const feature of features)
      ids[feature.path] = [await probe(feature.path), await probe(feature.path)];
    return ids;
  };
  const submit = async (control: object, treated: object) =>
    await post(`/api/lab/impacts/${run.id}/trials`, { condition: "invalid-json", control, treated });

  const control = await sendAll();
  await post("/api/lab/faults/invalid-json", { enabled: true, scope: "/api/market" });
  const treated = await sendAll();
  await fault("invalid-json", false);
  const hit = await (await submit(control, treated)).json();
  assert.equal(hit.trial.exact, true);
  assert.equal(hit.trial.clean, true);
  assert.deepEqual(
    hit.trial.treated.filter((item: any) => item.affected).map((item: any) => item.path),
    ["/api/market"],
  );
  assert.equal(hit.summary.reached, 1);
  const market = hit.summary.features.find((item: any) => item.path === "/api/market");
  assert.deepEqual([market.direct, market.treated.failed, market.control.failed], [true, 2, 0]);

  // 장애를 다른 기능에 걸었으면 정확히 짚은 것이 아니다.
  const again = await sendAll();
  await post("/api/lab/faults/invalid-json", { enabled: true, scope: "/api/feed" });
  const elsewhere = await sendAll();
  await fault("invalid-json", false);
  assert.equal((await (await submit(again, elsewhere)).json()).trial.exact, false);

  // 기능 하나라도 빠지면 받지 않는다.
  const { "/api/feed": _left, ...partial } = control;
  assert.equal((await submit(partial, treated)).status, 400);

  const finished = await (
    await post(`/api/lab/impacts/${run.id}/finish`, { completed: true })
  ).json();
  assert.equal(finished.run.completed, true);
  assert.equal(finished.run.conditions[0].summary.exact, 1);
  assert.ok(finished.run.environment.cores >= 1);
  await post("/api/lab/measure", { enabled: false });
  const saved = JSON.parse(await readFile(path.join(directory, "impacts-1.json"), "utf8"));
  assert.equal(saved.at(-1).id, run.id);
  // 두 기능이 2회 중 1회씩 영향받았다. 절반을 넘지 않으므로 세지 않는다.
  assert.equal((await get("/api/lab/impacts")).runs.at(-1).conditions[0].summary.reached, 0);

  const buffer = Buffer.from(
    await (await fetch(`${root}/api/lab/export?scope=session`)).arrayBuffer(),
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const texts: string[] = [];
  workbook
    .getWorksheet("요약")!
    .eachRow((row) => texts.push(String(row.getCell(1).value ?? "")));
  assert.ok(texts.some((text) => text.startsWith("2. 영향 범위 실험")));
  const rows = workbook.getWorksheet("반복 실험")!;
  let impactRows = 0;
  rows.eachRow((row) => {
    if (row.getCell(2).value === "영향 범위") impactRows += 1;
  });
  // 회 2번 × (대조군 + 실험군) × 기능 7 × 요청 2.
  assert.equal(impactRows, 56);
});

test("실험하던 창이 사라지면 장애와 고정 데이터를 되돌리고 실험을 중단으로 끝낸다", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/lab/ws`);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "busy", enabled: true }));
  await post("/api/lab/measure", { enabled: true });
  const { run } = await (
    await post("/api/lab/verifications", { target: "/api/market", repeats: 2, perTrial: 2 })
  ).json();
  await fault("invalid-json", true);
  assert.equal((await get("/api/lab")).experimenting, true);
  ws.terminate();
  // 잠깐 끊긴 것일 수 있어 바로 되돌리지는 않는다.
  await pause(1000);
  assert.equal((await get("/api/lab")).controlled, true);
  await pause(5000);
  const lab = await get("/api/lab");
  assert.equal(lab.controlled, false);
  assert.equal(lab.experimenting, false);
  assert.ok(lab.catalog.every((item: any) => !item.enabled));
  const ended = (await get("/api/lab/verifications")).runs.find((item: any) => item.id === run.id);
  assert.equal(ended.completed, false);
  assert.ok(ended.finishedAt);
});

test("상태 요청은 쌓인 기록과 상관없이 가볍다", async () => {
  const status = await get("/api/lab/status");
  assert.deepEqual(Object.keys(status).sort(), ["catalog", "inFlight"]);
  assert.equal(status.catalog.length, 4);
  assert.ok(JSON.stringify(status).length < 4000);
});

test("잘못된 요청은 400, 다른 이름으로 들어온 요청은 거부한다", async () => {
  const broken = await fetch(`${root}/api/lab/release`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{oops",
  });
  assert.equal(broken.status, 400);
  // 다른 사이트가 자기 도메인을 이 PC로 돌려 놓은 경우.
  const asked = (name: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: "/api/lab/status", headers: { Host: name } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        })
        .on("error", reject);
    });
  assert.equal(await asked(`evil.example:${port}`), 403);
  assert.equal(await asked(`localhost:${port}`), 200);
  assert.equal(await asked(`127.0.0.1:${port}`), 200);
});

test("외부 웹사이트의 제어 요청과 잘못된 장애 키를 거부한다", async () => {
  const response = await fetch(`${root}/api/lab/release`, {
    method: "POST",
    headers: { Origin: "https://unrelated.example" },
  });
  assert.equal(response.status, 403);
  assert.equal(
    (await post("/api/lab/faults/unknown", { enabled: true })).status,
    400,
  );
});
