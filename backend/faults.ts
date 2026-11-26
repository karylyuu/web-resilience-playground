import { pbkdf2Sync } from "node:crypto";
import os from "node:os";
import v8 from "node:v8";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import type { RequestHandler } from "express";
import { features, inScope } from "./features";
import { notifyContextChange, transition } from "./telemetry";

// 장애는 두 갈래, 네 가지.
//   API 장애   화면에 내용이 아예 안 나온다.
//   자원 부족   내용은 나오지만 늦게 나온다.
// action 켜면 하는 일 / when 실제로 생기는 상황 / user 사용자가 겪는 것 / server 서버 기록에 남는 것
// expect 탐지기가 내야 할 답(장애와 같은 이름을 쓴다)
export const catalog = [
  {
    key: "no-response",
    group: "API 장애",
    label: "API 중단",
    action: "API 연결을 모두 끊음",
    when: "API 서버가 꺼진 상황",
    user: "내용이 안 나옴",
    server: "응답을 못 보냄",
    expect: "no-response",
  },
  {
    key: "invalid-json",
    group: "API 장애",
    label: "데이터 손상",
    action: "데이터를 자르거나 빼거나 바꿔서 보냄",
    when: "서버가 잘못된 내용을 성공으로 보낸 상황",
    user: "내용이 안 나옴",
    server: "성공",
    expect: "hidden-mistake",
  },
  {
    key: "cpu-work",
    group: "자원 부족",
    label: "CPU 과부하",
    action: "CPU 코어 절반을 계산으로 채움",
    when: "무거운 계산이 한꺼번에 몰린 상황",
    user: "늦게 나옴",
    server: "빠르게 처리함",
    expect: "cpu-latency",
  },
  {
    key: "memory-work",
    group: "자원 부족",
    label: "메모리 과부하",
    action: "메모리를 최대 1GB 채우고 정리를 반복",
    when: "메모리가 한계까지 차 서버가 죽기 직전인 상황",
    user: "늦게 나옴",
    server: "빠르게 처리함",
    expect: "memory-latency",
  },
] as const;

export type FaultKey = (typeof catalog)[number]["key"];
const AUTO_OFF_MS = 60000;
const enabled = new Map<FaultKey, number>();
const timers = new Map<FaultKey, NodeJS.Timeout>();
// 장애를 건 기능. 없으면 전체. API 장애만 기능을 고를 수 있고, 자원은 서버가 나눠 쓰므로
// 한 기능에만 부족하게 만들 수 없다.
const scopes = new Map<FaultKey, string>();
export const scopable = (key: string) => key === "no-response" || key === "invalid-json";

export function faultState() {
  return catalog.map((item) => ({
    ...item,
    enabled: enabled.has(item.key),
    scopable: scopable(item.key),
    scope: scopes.get(item.key) ?? null,
    expiresAt: enabled.get(item.key) ?? null,
    // 메모리는 목표량까지 채우는 데 1~2초 걸린다.
    ready: enabled.has(item.key) && (item.key !== "memory-work" || memoryReady),
  }));
}

export function hasFault(key: FaultKey) {
  return enabled.has(key);
}
/** 이 장애가 이 주소에 걸려 있는가. */
function hits(key: FaultKey, path: string) {
  const scope = scopes.get(key);
  return enabled.has(key) && (!scope || inScope(scope, path));
}

/* ---- CPU 과부하 ---- */
// 요청을 처리하는 스레드는 500ms씩 계산하고 15ms 쉰다. 나머지 코어는 작업 스레드가
// 쉬지 않고 계산한다. 화면과 다른 프로그램이 멈추지 않도록 코어 절반까지만 쓴다.
const CPU_BUSY_MS = 500;
const CPU_WORKERS = Math.max(0, Math.floor(os.cpus().length / 2) - 1);
const workerSource = `
  const { pbkdf2Sync } = require("node:crypto");
  for (;;) pbkdf2Sync("local-experiment", "resilience", 20000, 32, "sha256");
`;
let cpuTimer: NodeJS.Timeout | undefined;
let cpuWorkers: Worker[] = [];

function cpuWork() {
  if (!hasFault("cpu-work")) return;
  const until = performance.now() + CPU_BUSY_MS;
  while (performance.now() < until)
    pbkdf2Sync("local-experiment", "resilience", 2000, 32, "sha256");
  cpuTimer = setTimeout(cpuWork, 15);
}
function startCpu() {
  cpuWorkers = Array.from({ length: CPU_WORKERS }, () => {
    const worker = new Worker(workerSource, { eval: true, execArgv: [] });
    worker.on("error", () => undefined);
    return worker;
  });
  // 켰다는 알림을 먼저 내보내고 계산을 시작한다.
  cpuTimer = setTimeout(cpuWork, 0);
}
function stopCpu() {
  clearTimeout(cpuTimer);
  for (const worker of cpuWorkers) void worker.terminate();
  cpuWorkers = [];
}

/* ---- 메모리 과부하 ---- */
// 메모리가 한계에 가까운 서버는 안 쓰는 메모리를 찾는 정리(GC)를 반복하느라 요청을
// 못 받는다. 실제 한계까지 채우면 서버가 죽으므로, 남은 메모리의 일부만 진짜
// 데이터로 채우고 전체 정리를 반복시켜 같은 멈춤을 만든다. 멈춤은 실제로 걸린 시간이다.
const MIB = 1024 * 1024;
const MEMORY_MAX_MIB = 1024;
const MEMORY_BLOCK_MIB = 320;
const MEMORY_STEP_MIB = 160;
const LONG_ENOUGH_MS = 300;
const PRESS_MS = 400;
const REST_MS = 40;
v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc") as (options?: object) => void;
type Session = { id: number; next: Session | null; tag: { at: number } };
let hoard: Session | null = null;
let blocks: Buffer[] = [];
let memoryReady = false;
let memoryTimer: NodeJS.Timeout | undefined;
let memoryRound = 0;

const heapMiB = () => v8.getHeapStatistics().used_heap_size / MIB;

function startMemory() {
  const round = ++memoryRound;
  const base = heapMiB();
  const limit = Math.max(
    128,
    Math.min(
      MEMORY_MAX_MIB,
      (os.freemem() / MIB) * 0.4,
      (v8.getHeapStatistics().heap_size_limit / MIB) * 0.4,
    ),
  );
  const block = Math.min(MEMORY_BLOCK_MIB, limit * 0.3);
  const heapLimit = limit - block;
  let checkAt = MEMORY_STEP_MIB;
  const going = () => hasFault("memory-work") && round === memoryRound;
  const press = () => {
    if (!going()) return;
    // 한계에 찬 서버처럼 정리를 거듭한다. 400ms를 넘기면 40ms 쉰다.
    const until = performance.now() + PRESS_MS;
    do collect();
    while (performance.now() < until);
    memoryTimer = setTimeout(press, REST_MS);
  };
  const fill = () => {
    if (!going()) return;
    // 큰 덩어리는 먼저 잡아 메모리 사용량이 바로 오르게 한다. 0이 아닌 값을 써야
    // 운영체제가 실제 메모리를 내준다.
    if (!blocks.length) blocks.push(Buffer.alloc(Math.floor(block * MIB), 1));
    const until = performance.now() + 8;
    while (performance.now() < until)
      for (let index = 0; index < 1000; index++)
        hoard = { id: index, next: hoard, tag: { at: index } };
    const filled = heapMiB() - base;
    if (filled >= checkAt || filled >= heapLimit) {
      const start = performance.now();
      collect();
      // PC가 느리면 적게 채워도 멈춤이 길다. 필요한 만큼만 채운다.
      if (performance.now() - start >= LONG_ENOUGH_MS || filled >= heapLimit) {
        memoryReady = true;
        notifyContextChange();
        memoryTimer = setTimeout(press, REST_MS);
        return;
      }
      checkAt = filled + MEMORY_STEP_MIB;
    }
    setImmediate(fill);
  };
  memoryTimer = setTimeout(fill, 0);
}
function stopMemory() {
  memoryRound += 1;
  memoryReady = false;
  clearTimeout(memoryTimer);
  hoard = null;
  blocks = [];
  // 채운 메모리를 곧바로 운영체제에 돌려준다.
  collect({ type: "major", execution: "sync", flavor: "last-resort" });
}

/** 실험 기록에 남길 장애의 세기. */
export function strengthOf(key: string) {
  if (key === "no-response") return "요청이 오면 바로 연결을 끊음";
  if (key === "invalid-json") return "요청마다 네 가지 손상을 돌아가며 넣음";
  if (key === "cpu-work")
    return `요청 처리 흐름을 ${CPU_BUSY_MS}ms 계산, 15ms 쉼. 코어 ${CPU_WORKERS + 1}개 사용`;
  return `최대 ${MEMORY_MAX_MIB}MB 채움(남은 메모리의 40%까지), 정리 ${PRESS_MS}ms 이상 반복, ${REST_MS}ms 쉼`;
}

/* ---- 데이터 손상 ---- */
// 실제로 생기는 손상을 네 가지로 만들어, 같은 기능에 온 요청마다 돌아가며 넣는다.
//   cut      앞 절반만 보냄        읽을 수 없다
//   missing  중요한 값을 뺌        읽히지만 값이 없다
//   type     값의 종류를 바꿈      숫자 자리에 글자, 글자 자리에 숫자
//   no-list  목록을 통째로 뺌      목록 자리가 비어 있다(null)
export const corruptionNames = {
  cut: "앞 절반만 보냄",
  missing: "값을 뺌",
  type: "값의 종류를 바꿈",
  "no-list": "목록을 뺌",
} as const;
export type Corruption = keyof typeof corruptionNames;
const kinds = Object.keys(corruptionNames) as Corruption[];
/** 기능마다 화면에서 가장 중요한 값. */
const mainValue: Record<string, string> = {
  "/api/market": "price",
  "/api/feed": "title",
  "/api/sections": "title",
  "/api/tech": "title",
  "/api/popular": "title",
  "/api/search": "title",
  "/api/community": "text",
  "/api/weather": "tempC",
};
const paths = Object.keys(mainValue);
const turns = new Map<string, number>();

const has = (item: unknown, key: string) =>
  typeof item === "object" && item !== null && key in item;

/** 값 하나하나를 돌며 바꾼다. 바꾼 개수를 돌려준다. */
function change(node: unknown, key: string, kind: Corruption): number {
  if (!node || typeof node !== "object") return 0;
  let count = 0;
  const holder = node as Record<string, unknown>;
  for (const name of Object.keys(holder)) {
    const value = holder[name];
    if (kind === "no-list" && Array.isArray(value) && value.some((item) => has(item, key))) {
      holder[name] = null;
      count += 1;
    } else if (name === key && kind === "missing") {
      delete holder[name];
      count += 1;
    } else if (name === key && kind === "type") {
      holder[name] = typeof value === "number" ? "잘못된 값" : 0;
      count += 1;
    } else count += change(value, key, kind);
  }
  return count;
}

export function corrupt(method: string, path: string, body: unknown) {
  const whole = JSON.stringify(body) ?? "";
  const cut = {
    kind: "cut" as Corruption,
    text: whole.slice(0, Math.max(1, Math.floor(whole.length / 2))),
  };
  const key = mainValue[path];
  // 글쓰기나 화면에 값이 없는 요청은 자르기만 한다.
  if (method !== "GET" || !key) return cut;
  const turn = turns.get(path) ?? paths.indexOf(path);
  turns.set(path, turn + 1);
  const kind = kinds[turn % kinds.length];
  if (kind === "cut") return cut;
  const copy: unknown = JSON.parse(whole);
  return change(copy, key, kind) ? { kind, text: JSON.stringify(copy) } : cut;
}

export function setFault(
  key: FaultKey,
  active: boolean,
  reason = "직접 변경",
  scope: string | null = null,
) {
  if (!catalog.some((item) => item.key === key))
    throw new Error("알 수 없는 장애 유형입니다.");
  const same = (scopes.get(key) ?? null) === scope;
  if (active === enabled.has(key) && (!active || same)) return;
  if (active && scope) scopes.set(key, scope);
  else scopes.delete(key);
  // 켜 둔 채 기능만 바꾸는 경우에는 장애를 다시 시작하지 않는다.
  if (active && !enabled.has(key)) {
    enabled.set(key, Date.now() + AUTO_OFF_MS);
    if (key === "invalid-json") turns.clear();
    timers.set(
      key,
      setTimeout(() => setFault(key, false, "60초 자동 해제"), AUTO_OFF_MS),
    );
    if (key === "cpu-work") startCpu();
    if (key === "memory-work") startMemory();
  } else if (!active) {
    enabled.delete(key);
    clearTimeout(timers.get(key));
    timers.delete(key);
    if (key === "cpu-work") stopCpu();
    if (key === "memory-work") stopMemory();
  }
  const where = features.find((item) => item.path === scope)?.label ?? "전체";
  transition(
    [...enabled.keys()],
    `${reason}: ${key} ${active ? `ON (${where})` : "OFF"}`,
    Object.fromEntries(scopes),
  );
}

export function releaseAll() {
  for (const key of [...enabled.keys()]) setFault(key, false, "전체 해제");
}

export const injectFault: RequestHandler = (request, response, next) => {
  // 이미지·스타일 파일은 데이터 API 장애의 대상이 아니다.
  if (request.path.startsWith("/api/assets/")) {
    next();
    return;
  }
  if (hits("no-response", request.path)) {
    request.socket.destroy();
    return;
  }
  if (hits("invalid-json", request.path)) {
    // 실제로 보낼 데이터를 손상시킨다. 응답 코드는 성공 그대로다.
    const send = response.json.bind(response);
    response.json = (body) => {
      if (response.statusCode >= 400) return send(body);
      const { kind, text } = corrupt(request.method, request.path, body);
      // 무엇을 했는지는 기록에만 남긴다. 판정에는 쓰지 않는다.
      response.locals.corruption = kind;
      return response.type("json").send(text);
    };
  }
  next();
};
