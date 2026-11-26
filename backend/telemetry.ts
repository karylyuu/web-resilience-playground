import { randomUUID } from "node:crypto";
import os from "node:os";
import { performance, PerformanceObserver } from "node:perf_hooks";
import type { RequestHandler } from "express";
import { inScope } from "./features";
import { systemCpuPercent } from "./host";

export type Phase = "baseline" | "active" | "recovery" | "mixed";
export type Context = {
  runId: string;
  segment: number;
  phase: Phase;
  faults: string[];
  /** 기능 하나에만 건 장애와 그 기능. 여기 없는 장애는 전체에 걸린 것이다. */
  scopes: Record<string, string>;
};
export type RequestSample = Context & {
  id: string;
  /** 켜진 장애 중 이 요청에 실제로 걸린 것. */
  applied: string[];
  route: string;
  method: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: number | null;
  // "cancelled": the browser itself gave up (page left, reloaded), as reported
  // by its matching browser event. Not counted as a service failure.
  outcome: "completed" | "disconnected" | "cancelled";
  concurrent: number;
  /** 데이터 손상을 켠 동안 이 응답에 넣은 손상의 종류. 결과를 설명할 때만 쓴다. */
  corruption: string | null;
  /** 서버가 이 요청을 끝낸 시각(프로세스 시계 ms). 멈춤 구간과 겹치는지 볼 때 쓴다. */
  endPerf: number;
  startSegment: number;
  endSegment: number;
};
export type ResourceSample = Context & {
  at: string;
  cpuPercent: number;
  rssMiB: number;
  heapMiB: number;
  eventLoopDelayMs: number;
  /** Whole PC, read from the operating system (all cores, 100% = every core busy). */
  systemCpuPercent: number;
  systemMemoryUsedMiB: number;
  systemMemoryTotalMiB: number;
  cores: number;
  inFlight: number;
};
export type BrowserSample = Context & {
  at: string;
  requestId: string | null;
  route: string;
  kind: string;
  durationMs: number | null;
  detail: string;
};
export type Transition = Context & { at: string; reason: string };

const LIMIT = 12000;
const requests: RequestSample[] = [];
const resources: ResourceSample[] = [];
const browserEvents: BrowserSample[] = [];
const transitions: Transition[] = [];
let dropped = 0;
let context: Context = {
  runId: randomUUID(),
  segment: 0,
  phase: "baseline",
  faults: [],
  scopes: {},
};
let inFlight = 0;
// Requests that have started but not finished yet (e.g. held by a delay fault),
// so live views can show "waiting" while it is happening, not only afterwards.
type Pending = {
  id: string;
  runId: string;
  method: string;
  route: string;
  startedAt: string;
};
const pending = new Map<string, Pending>();
let cpuPrevious = process.cpuUsage();
let samplePrevious = performance.now();

function retain<T>(list: T[], value: T) {
  list.push(value);
  if (list.length > LIMIT) {
    dropped += 1;
    return list.shift();
  }
  return undefined;
}
// 요청 ID로 바로 찾기 위한 색인. 브라우저가 끊긴 연결에서 같은 요청을 다시 보내면
// 같은 ID로 두 번 들어온다. 사용자에게는 요청 하나이므로 나중 것으로 바꿔 둔다.
const requestById = new Map<string, RequestSample>();
function retainRequest(sample: RequestSample) {
  const earlier = requestById.get(sample.id);
  if (earlier) {
    const index = requests.lastIndexOf(earlier);
    if (index >= 0) requests.splice(index, 1);
  }
  requestById.set(sample.id, sample);
  const gone = retain(requests, sample);
  if (gone && requestById.get(gone.id) === gone) requestById.delete(gone.id);
}

// Fired whenever the fault context changes, so live views can react without polling.
const contextListeners = new Set<() => void>();
export function onContextChange(listener: () => void) {
  contextListeners.add(listener);
  return () => {
    contextListeners.delete(listener);
  };
}
export function notifyContextChange() {
  for (const listener of contextListeners) listener();
}

export function currentContext(): Context {
  return { ...context, faults: [...context.faults], scopes: { ...context.scopes } };
}

export function transition(
  faults: string[],
  reason: string,
  scopes: Record<string, string> = {},
) {
  context = {
    ...context,
    segment: context.segment + 1,
    faults,
    scopes,
    phase: faults.length ? "active" : "recovery",
  };
  retain(transitions, {
    ...currentContext(),
    at: new Date().toISOString(),
    reason,
  });
  notifyContextChange();
}

export function newRun() {
  context = {
    runId: randomUUID(),
    segment: context.segment + 1,
    phase: "baseline",
    faults: [],
    scopes: {},
  };
  retain(transitions, {
    ...currentContext(),
    at: new Date().toISOString(),
    reason: "새 기록 시작",
  });
  notifyContextChange();
  return context.runId;
}

export const observeRequest: RequestHandler = (request, response, next) => {
  const start = currentContext();
  const startTime = performance.now();
  const startedAt = new Date().toISOString();
  const clientId = request.headers["x-client-request-id"] ?? request.query.rid;
  const id =
    typeof clientId === "string" && /^[a-f0-9-]{36}$/.test(clientId)
      ? clientId
      : randomUUID();
  const concurrent = ++inFlight;
  pending.set(id, {
    id,
    runId: start.runId,
    method: request.method,
    route: request.path,
    startedAt,
  });
  let recorded = false;
  response.setHeader("X-Request-Id", id);
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Experiment-Run", start.runId);
  response.setHeader("X-Experiment-Segment", start.segment);
  response.setHeader("X-Experiment-Phase", start.phase);
  const record = (ended: RequestSample["outcome"]) => {
    if (recorded) return;
    recorded = true;
    // 브라우저의 취소 알림이 연결 종료보다 먼저 도착했을 수도 있다.
    const outcome =
      ended === "disconnected" && browserCancelled.has(id) ? "cancelled" : ended;
    inFlight--;
    pending.delete(id);
    const end = currentContext();
    retainRequest({
      ...start,
      phase: start.segment === end.segment ? start.phase : "mixed",
      id,
      applied: start.faults.filter((key) => {
        const scope = start.scopes[key];
        return !scope || inScope(scope, request.path);
      }),
      route: request.path,
      method: request.method,
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: performance.now() - startTime,
      status: outcome === "completed" ? response.statusCode : null,
      outcome,
      concurrent,
      corruption: response.locals?.corruption ?? null,
      endPerf: performance.now(),
      startSegment: start.segment,
      endSegment: end.segment,
    });
    if (browserWait.has(id)) announce(id);
  };
  response.once("finish", () => record("completed"));
  response.once("close", () =>
    record(response.writableFinished ? "completed" : "disconnected"),
  );
  next();
};

const resourceListeners = new Set<(sample: ResourceSample) => void>();
/** 자원을 잴 때마다(1초) 부른다. */
export function onResource(listener: (sample: ResourceSample) => void) {
  resourceListeners.add(listener);
}

// CPU is process CPU time / elapsed wall time. 100% means one logical core.
// A delayed sampling callback is measured, never filled with an invented value.
let resourceContext = currentContext();
const resourceTimer = setInterval(() => {
  const now = performance.now();
  const cpu = process.cpuUsage();
  const memory = process.memoryUsage();
  const elapsed = now - samplePrevious;
  const end = currentContext();
  retain(resources, {
    ...resourceContext,
    phase:
      resourceContext.segment === end.segment ? resourceContext.phase : "mixed",
    at: new Date().toISOString(),
    cpuPercent:
      ((cpu.user - cpuPrevious.user + cpu.system - cpuPrevious.system) /
        1000 /
        elapsed) *
      100,
    rssMiB: memory.rss / 1024 / 1024,
    heapMiB: memory.heapUsed / 1024 / 1024,
    eventLoopDelayMs: Math.max(0, elapsed - 1000),
    systemCpuPercent: systemCpuPercent(),
    systemMemoryUsedMiB: (os.totalmem() - os.freemem()) / 1024 / 1024,
    systemMemoryTotalMiB: os.totalmem() / 1024 / 1024,
    cores: os.cpus().length,
    inFlight,
  });
  resourceContext = end;
  samplePrevious = now;
  cpuPrevious = cpu;
  for (const listener of resourceListeners) listener(resources[resources.length - 1]);
}, 1000);
resourceTimer.unref();

/*
 * 서버가 멈춘 구간 — 지연의 원인을 가릴 때 쓴다.
 *   memory  메모리 정리(GC)로 멈춘 시간. Node가 직접 알려 주는 값.
 *   cpu     20ms마다 도는 타이머가 늦게 돈 시간. 연산이 처리 흐름을 차지한 동안이다.
 *           (GC로 멈춘 동안도 타이머가 늦으므로, 겹치는 만큼은 memory로 본다.)
 */
type Stall = { from: number; to: number };
const gcStalls: Stall[] = [];
const loopStalls: Stall[] = [];
const keepStall = (list: Stall[], stall: Stall) => {
  list.push(stall);
  if (list.length > 6000) list.shift();
};
const gcWatch = new PerformanceObserver((list) => {
  for (const entry of list.getEntries())
    if (entry.duration >= 5)
      keepStall(gcStalls, {
        from: entry.startTime,
        to: entry.startTime + entry.duration,
      });
});
gcWatch.observe({ entryTypes: ["gc"] });
const LOOP_STEP = 20;
let loopAt = performance.now();
const loopTimer = setInterval(() => {
  const now = performance.now();
  if (now - loopAt >= LOOP_STEP + 25)
    keepStall(loopStalls, { from: loopAt, to: now });
  loopAt = now;
}, LOOP_STEP);
loopTimer.unref();

const overlap = (list: Stall[], from: number, to: number) => {
  let total = 0;
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index].to < from - 60000) break;
    total += Math.max(0, Math.min(to, list[index].to) - Math.max(from, list[index].from));
  }
  return total;
};
/** 사용자가 기다린 구간 중 서버가 멈춰 있던 시간(ms). */
function stallsDuring(sample: RequestSample, waitMs: number) {
  const from = sample.endPerf - waitMs;
  const memoryMs = overlap(gcStalls, from, sample.endPerf);
  const cpuMs = Math.max(0, overlap(loopStalls, from, sample.endPerf) - memoryMs);
  return { memoryMs, cpuMs };
}

// 브라우저가 실제로 기다린 시간(요청 시작 ~ 내용을 다 읽음). 서버가 바빠서 줄 서
// 있던 시간까지 들어 있다. 서버 자신의 시계로는 볼 수 없는 값이다.
const userWaitKinds = new Set([
  "data-received",
  "request-error",
  "image-loaded",
  "image-error",
  "style-loaded",
  "style-error",
]);
const browserFailureKinds = new Set(["request-error", "image-error", "style-error"]);
const browserWait = new Map<string, number>();
// 서버가 성공 코드를 보냈더라도 브라우저가 쓰지 못한 요청.
// 왜 못 썼는지("가격이 없음")도 함께 둔다.
const browserFailed = new Map<string, string>();
const browserCancelled = new Set<string>();

export function addBrowserEvent(input: Partial<BrowserSample>) {
  const id =
    typeof input.requestId === "string" ? input.requestId.slice(0, 80) : null;
  const linked = id ? requestById.get(id) : undefined;
  if (input.kind === "request-cancelled" && linked?.outcome === "disconnected")
    linked.outcome = "cancelled";
  const valid = transitions.find(
    (item) => item.runId === input.runId && item.segment === input.segment,
  );
  const scope = linked ?? valid ?? currentContext();
  const event: BrowserSample = {
    runId: scope.runId,
    segment: scope.segment,
    phase: scope.phase,
    faults: scope.faults,
    scopes: scope.scopes,
    at: new Date().toISOString(),
    requestId: id,
    route: String(input.route ?? "")
      .split("?")[0]
      .slice(0, 120),
    kind: String(input.kind ?? "unknown").slice(0, 40),
    durationMs:
      typeof input.durationMs === "number" &&
      Number.isFinite(input.durationMs) &&
      input.durationMs >= 0
        ? input.durationMs
        : null,
    detail: String(input.detail ?? "").slice(0, 300),
  };
  const gone = retain(browserEvents, event);
  if (gone?.requestId) {
    browserWait.delete(gone.requestId);
    browserFailed.delete(gone.requestId);
    browserCancelled.delete(gone.requestId);
  }
  if (!id) return;
  if (event.kind === "request-cancelled") browserCancelled.add(id);
  if (browserFailureKinds.has(event.kind)) browserFailed.set(id, event.detail);
  if (event.durationMs !== null && userWaitKinds.has(event.kind)) {
    browserWait.set(id, event.durationMs);
    if (linked) announce(id);
  }
}

/*
 * 판정 규칙. 같은 요청 ID로 짝지은 서버 기록과 브라우저 기록을 비교한다.
 * 위에서부터 차례로 검사해 처음 해당하는 답을 낸다.
 *   1 서버가 응답을 보내지 못함                     API 중단
 *   2 서버 응답 코드 400 이상                       서버 오류
 *   3 서버는 성공인데 브라우저가 내용을 못 씀       데이터 손상
 *       읽히지 않거나, 화면에 필요한 값이 없거나, 값의 종류가 다름
 *   4 사용자가 100ms 이상 기다림
 *       기다린 시간의 30% 이상 서버가 멈춰 있었음
 *         메모리 정리(GC)로 멈춤                    메모리 과부하
 *         계산으로 멈춤                             CPU 과부하
 *       서버 처리 시간이 기다린 시간의 절반 이상    처리 지연
 *       둘 다 아님                                  원인 미상 지연
 *   5 그 밖                                         정상
 * 브라우저 기록이 없거나 브라우저가 스스로 취소한 요청은 판정하지 않는다.
 * 어떤 장애를 켰는지는 판정에 쓰지 않는다.
 */
export type Verdict =
  | "normal"
  | "no-response"
  | "visible-error"
  | "hidden-mistake"
  | "visible-latency"
  | "cpu-latency"
  | "memory-latency"
  | "hidden-latency"
  | "unknown";
// 정상 요청의 대기는 10~20ms. 그 몇 배를 지연 기준으로 둔다.
export const SLOW_MS = 100;
const SERVER_SHARE = 0.5;
const STALL_SHARE = 0.3;

type Judgement = { verdict: Verdict; reason: string };
export function judgeRecord(record: {
  status: number | null;
  durationMs: number;
  cancelled: boolean;
  /** 브라우저 기록. 없으면 undefined. */
  waitMs: number | undefined;
  failed: boolean;
  /** 브라우저가 못 쓴 이유. */
  problem?: string;
  memoryStallMs: number;
  cpuStallMs: number;
}): Judgement {
  const { status, durationMs, waitMs } = record;
  if (record.cancelled)
    return { verdict: "unknown", reason: "브라우저가 요청을 취소" };
  if (waitMs === undefined && !record.failed)
    return { verdict: "unknown", reason: "브라우저 기록 없음" };
  if (status === null)
    return { verdict: "no-response", reason: "서버 응답 없음, 브라우저 실패" };
  if (status >= 400)
    return { verdict: "visible-error", reason: `서버 오류 ${status}` };
  if (record.failed)
    return {
      verdict: "hidden-mistake",
      reason: `서버 성공(${status}), ${record.problem || "브라우저는 내용을 못 읽음"}`,
    };
  if (waitMs === undefined || waitMs < SLOW_MS) return { verdict: "normal", reason: "" };
  const times = `사용자 ${Math.round(waitMs)}ms, 서버 ${Math.round(durationMs)}ms`;
  const { memoryStallMs, cpuStallMs } = record;
  if (memoryStallMs >= waitMs * STALL_SHARE && memoryStallMs >= cpuStallMs)
    return {
      verdict: "memory-latency",
      reason: `${times}, 메모리 정리로 멈춤 ${Math.round(memoryStallMs)}ms`,
    };
  if (cpuStallMs >= waitMs * STALL_SHARE)
    return {
      verdict: "cpu-latency",
      reason: `${times}, 계산으로 멈춤 ${Math.round(cpuStallMs)}ms`,
    };
  if (durationMs >= waitMs * SERVER_SHARE)
    return { verdict: "visible-latency", reason: times };
  return { verdict: "hidden-latency", reason: `${times}, 서버가 멈춘 기록 없음` };
}

/**
 * 비교 대상: 서버 접속 기록만 보는 방식. 응답을 못 보냈거나, 오류 코드를 보냈거나,
 * 처리 시간이 기준을 넘으면 문제로 본다.
 */
export const serverOnly = (record: { status: number | null; durationMs: number }) =>
  record.status === null || record.status >= 400 || record.durationMs >= SLOW_MS;

// 끝난 지 1초가 지난 요청의 판정은 바뀌지 않으므로 기억해 둔다. (그 전에는 멈춤 기록이
// 아직 도착하지 않았을 수 있다.)
type Classified = Judgement & { cpuStallMs: number; memoryStallMs: number };
const settled = new Map<string, Classified>();
function classify(sample: RequestSample): Classified {
  const known = settled.get(sample.id);
  if (known) return known;
  const waitMs = browserWait.get(sample.id);
  // 사용자가 기다린 동안 서버가 멈춰 있던 시간.
  const stalls =
    waitMs === undefined ? { memoryMs: 0, cpuMs: 0 } : stallsDuring(sample, waitMs);
  const judgement = judgeRecord({
    status: sample.status,
    durationMs: sample.durationMs,
    cancelled: sample.outcome === "cancelled",
    waitMs,
    failed: browserFailed.has(sample.id),
    problem: browserFailed.get(sample.id),
    memoryStallMs: stalls.memoryMs,
    cpuStallMs: stalls.cpuMs,
  });
  const result = {
    ...judgement,
    cpuStallMs: stalls.cpuMs,
    memoryStallMs: stalls.memoryMs,
  };
  if (result.verdict !== "unknown" && performance.now() - sample.endPerf > 1000) {
    settled.set(sample.id, result);
    if (settled.size > LIMIT) settled.delete(settled.keys().next().value!);
  }
  return result;
}
export const judged = (sample: RequestSample) => ({
  ...sample,
  waitMs: browserWait.get(sample.id) ?? null,
  serverProblem: serverOnly(sample),
  ...classify(sample),
});
export type JudgedSample = ReturnType<typeof judged>;

// 서버 기록과 브라우저 기록이 모두 모인 순간 판정해 바로 알린다. 기다린 요청은 GC
// 기록이 한 박자 늦게 들어오므로 그만큼만 미룬다.
const judgedListeners = new Set<(sample: JudgedSample) => void>();
export function onJudged(listener: (sample: JudgedSample) => void) {
  judgedListeners.add(listener);
}
function announce(id: string) {
  const tell = () => {
    const sample = requestById.get(id);
    if (!sample) return;
    const result = judged(sample);
    for (const listener of judgedListeners) listener(result);
  };
  if ((browserWait.get(id) ?? 0) >= SLOW_MS) setImmediate(() => setImmediate(tell));
  else tell();
}

/** 반복 검증용: 주어진 요청 ID들의 판정 결과. */
export function verdictsFor(ids: string[]) {
  return ids.map((id) => {
    const sample = requestById.get(id);
    if (!sample)
      return {
        id,
        route: null,
        status: null,
        serverMs: null,
        waitMs: null,
        verdict: "unknown" as Verdict,
        reason: "서버 기록 없음",
        serverProblem: false,
        cpuStallMs: 0,
        memoryStallMs: 0,
        corruption: null,
        faults: [] as string[],
        applied: [] as string[],
      };
    return {
      id,
      route: sample.route,
      status: sample.status,
      serverMs: sample.durationMs,
      waitMs: browserWait.get(id) ?? null,
      serverProblem: serverOnly(sample),
      corruption: sample.corruption,
      faults: sample.faults,
      applied: sample.applied,
      ...classify(sample),
    };
  });
}

/**
 * 반복 검증용: 주어진 요청들이 처리된 시간대에 서버에 함께 들어와 있던 다른 요청 수.
 * 화면 요청이 섞이면 검증 요청이 브라우저 안에서 줄을 설 수 있어, 섞였는지를 남긴다.
 */
export function foreignRequests(ids: string[]) {
  const own = new Set(ids);
  const samples = ids
    .map((id) => requestById.get(id))
    .filter((item): item is RequestSample => item !== undefined);
  if (!samples.length) return 0;
  const from = Math.min(...samples.map((item) => Date.parse(item.startedAt)));
  const to = Math.max(...samples.map((item) => Date.parse(item.endedAt)));
  return (
    requests.filter(
      (item) =>
        !own.has(item.id) &&
        Date.parse(item.endedAt) >= from &&
        Date.parse(item.startedAt) <= to,
    ).length +
    [...pending.values()].filter(
      (item) => !own.has(item.id) && Date.parse(item.startedAt) <= to,
    ).length
  );
}

// 정렬된 표본에서 p분위수(선형 보간). 평균 하나로 결론 내지 않기 위함.
function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

// 표본 표준편차(n-1). 값이 2개 미만이면 의미 없으므로 null.
function stdev(values: number[], mean: number): number | null {
  if (values.length < 2) return null;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    (values.length - 1);
  return Math.sqrt(variance);
}

function aggregate(all: RequestSample[]) {
  // Requests the browser cancelled itself say nothing about the service.
  const items = all.filter((item) => item.outcome !== "cancelled");
  const total = items.length;
  const waits = items
    .map((item) => browserWait.get(item.id))
    .filter((value): value is number => value !== undefined);
  const sortedWaits = [...waits].sort((a, b) => a - b);
  const userMeanMs = waits.length
    ? waits.reduce((sum, value) => sum + value, 0) / waits.length
    : null;
  return {
    count: total,
    meanMs: total
      ? items.reduce((sum, item) => sum + item.durationMs, 0) / total
      : null,
    userCount: waits.length,
    userMeanMs,
    userP50Ms: percentile(sortedWaits, 50),
    userP95Ms: percentile(sortedWaits, 95),
    userP99Ms: percentile(sortedWaits, 99),
    userStdevMs: userMeanMs !== null ? stdev(waits, userMeanMs) : null,
    failurePercent: total
      ? (100 *
          items.filter(
            (item) =>
              item.status === null ||
              item.status >= 400 ||
              browserFailed.has(item.id),
          ).length) /
        total
      : null,
  };
}

const ofThisRun = <T extends { runId: string }>(items: T[], keep: number) =>
  items.filter((item) => item.runId === context.runId).slice(-keep);
/** 장애를 켜고 끌 때마다 보내는 상태. */
export function changeState() {
  return {
    ...currentContext(),
    capturedAt: new Date().toISOString(),
    slowMs: SLOW_MS,
    transitions: ofThisRun(transitions, 200),
  };
}
/** 주어진 요청들이 처리되는 동안 PC가 얼마나 바빴는가(1초마다 잰 값의 평균). */
export type Load = {
  cpuPercent: number | null;
  memoryUsedMiB: number | null;
  serverMiB: number | null;
};
export function loadDuring(ids: string[]): Load {
  const samples = ids
    .map((id) => requestById.get(id))
    .filter((item): item is RequestSample => item !== undefined);
  const from = Math.min(...samples.map((item) => Date.parse(item.startedAt)));
  const to = Math.max(...samples.map((item) => Date.parse(item.endedAt)));
  const during = resources.filter(
    // 값 하나는 앞 1초 동안을 잰 것이다.
    (item) => Date.parse(item.at) - 500 >= from && Date.parse(item.at) - 500 <= to,
  );
  const average = (pick: (item: ResourceSample) => number) =>
    during.length
      ? during.reduce((sum, item) => sum + pick(item), 0) / during.length
      : null;
  return {
    cpuPercent: average((item) => item.systemCpuPercent),
    memoryUsedMiB: average((item) => item.systemMemoryUsedMiB),
    serverMiB: average((item) => item.rssMiB),
  };
}
/** 지금 처리 중인 요청 수. */
export const inFlightCount = () => inFlight;
/** 화면이 처음 연결될 때 받는 상태. 그 뒤로는 바뀐 것만 보낸다. */
export function screenState() {
  return {
    ...changeState(),
    requests: ofThisRun(requests, 2000).map(judged),
    resources: ofThisRun(resources, 180),
  };
}

export function snapshot(allRuns = false) {
  const select = <T extends { runId: string }>(items: T[]) =>
    allRuns ? [...items] : items.filter((item) => item.runId === context.runId);
  const selected = select(requests);
  const routes = [
    ...new Set(
      selected.map((item) => `${item.runId}|${item.method} ${item.route}`),
    ),
  ];
  const comparisons = routes.map((key) => {
    const [runId, route] = key.split("|");
    const routeItems = selected.filter(
      (item) =>
        item.runId === runId && `${item.method} ${item.route}` === route,
    );
    return {
      runId,
      route,
      baseline: aggregate(
        routeItems.filter((item) => item.phase === "baseline"),
      ),
      active: aggregate(routeItems.filter((item) => item.phase === "active")),
      recovery: aggregate(
        routeItems.filter((item) => item.phase === "recovery"),
      ),
      mixed: aggregate(routeItems.filter((item) => item.phase === "mixed")),
    };
  });
  const groups = new Map<string, RequestSample[]>();
  for (const item of selected) {
    const key = `${item.runId}|${item.segment}|${item.phase}|${item.method} ${item.route}`;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const segments = [...groups.values()].map((group) => ({
    runId: group[0].runId,
    segment: group[0].segment,
    phase: group[0].phase,
    faults: group[0].faults,
    applied: group[0].applied,
    route: `${group[0].method} ${group[0].route}`,
    ...aggregate(group),
  }));
  const selectedResources = select(resources);
  const resourceComparisons = (["baseline", "active", "recovery"] as const).map(
    (phase) => {
      const samples = selectedResources.filter((item) => item.phase === phase);
      const mean = (field: "cpuPercent" | "rssMiB" | "eventLoopDelayMs") =>
        samples.length
          ? samples.reduce((sum, item) => sum + item[field], 0) / samples.length
          : null;
      return {
        phase,
        count: samples.length,
        cpuPercent: mean("cpuPercent"),
        rssMiB: mean("rssMiB"),
        eventLoopDelayMs: mean("eventLoopDelayMs"),
      };
    },
  );
  return {
    ...currentContext(),
    capturedAt: new Date().toISOString(),
    inFlight,
    pending: [...pending.values()],
    dropped,
    retentionLimit: LIMIT,
    requestCount: selected.length,
    requests: selected.map(judged),
    resources: select(resources),
    browserEvents: select(browserEvents),
    transitions: select(transitions),
    comparisons,
    segments,
    resourceComparisons,
  };
}

retain(transitions, {
  ...currentContext(),
  at: new Date().toISOString(),
  reason: "서버 시작",
});
