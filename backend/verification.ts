import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { catalog, corruptionNames, strengthOf } from "./faults";
import type { Corruption } from "./faults";
import { host } from "./host";
import { foreignRequests, loadDuring, verdictsFor } from "./telemetry";
import type { Load, Verdict } from "./telemetry";

/*
 * 반복 실험.
 *   한 회       같은 기능에 요청 K개를 장애를 끈 채 보내고(대조군), 바로 이어서 장애를 켜고
 *               K개를 보낸다(실험군). 달라진 것은 장애 하나뿐이다.
 *   회의 판정   K개 중 같은 문제가 2개 이상이면 그 문제. 한 번 튄 값은 문제로 보지 않는다.
 *   비교 방식   같은 요청을 두 가지로 본다.
 *                 서버 기록만     서버 접속 기록만 본다(기존 방식).
 *                 두 기록 비교    서버 기록과 브라우저 기록을 요청 ID로 짝지어 본다.
 *   반복        N회. 대조군에서 문제가 나오면 오탐, 실험군에서 못 찾으면 놓침이다.
 */
export type Outcome =
  | "correct"
  | "missed"
  | "false-alarm"
  | "misclassified"
  | "undecided";
export const outcomeNames: Record<Outcome, string> = {
  correct: "탐지",
  missed: "놓침",
  "false-alarm": "오탐",
  misclassified: "다른 원인",
  undecided: "기록 없음",
};
export const verdictNames: Record<Verdict, string> = {
  normal: "정상",
  "no-response": "API 중단",
  "visible-error": "서버 오류",
  "hidden-mistake": "데이터 손상",
  "visible-latency": "처리 지연",
  "cpu-latency": "CPU 과부하",
  "memory-latency": "메모리 과부하",
  "hidden-latency": "원인 미상 지연",
  unknown: "기록 없음",
};
/** 실험할 수 있는 기능. 외부 데이터를 고정해 둘 수 있는 것만. */
export const targets = [
  { path: "/api/market", label: "시세·환율" },
  { path: "/api/feed", label: "뉴스" },
  { path: "/api/community", label: "카페" },
];

const REPEAT_MIN = 2;
export const MAX_REPEATS = 30;
const MAX_PER_TRIAL = 15;
const KEEP_RUNS = 30;
// 횟수가 같으면 앞에 있는 것을 고른다.
const ORDER: Verdict[] = [
  "no-response",
  "visible-error",
  "hidden-mistake",
  "memory-latency",
  "cpu-latency",
  "hidden-latency",
  "visible-latency",
];

/** 요청 여러 개의 판정을 하나로: 같은 문제가 2개 이상이면 그 문제. */
export function decide(verdicts: Verdict[]): Verdict {
  const usable = verdicts.filter((verdict) => verdict !== "unknown");
  if (!usable.length) return "unknown";
  let best: Verdict = "normal";
  let most = Math.min(REPEAT_MIN, usable.length) - 1;
  for (const verdict of ORDER) {
    const found = usable.filter((item) => item === verdict).length;
    if (found > most) {
      best = verdict;
      most = found;
    }
  }
  return best;
}

export function outcomeOf(expect: Verdict, verdict: Verdict): Outcome {
  if (verdict === expect) return "correct";
  if (verdict === "unknown") return "undecided";
  if (expect === "normal") return "false-alarm";
  if (verdict === "normal") return "missed";
  return "misclassified";
}

export type Reading = {
  id: string;
  status: number | null;
  serverMs: number | null;
  waitMs: number | null;
  verdict: Verdict;
  reason: string;
  /** 서버 기록만 봤을 때 문제로 보이는가. */
  serverProblem: boolean;
  /** 사용자가 기다린 동안 서버가 멈춰 있던 시간: 계산 때문에 / 메모리 정리 때문에. */
  cpuStallMs: number;
  memoryStallMs: number;
  /** 이 응답에 넣은 손상의 종류(데이터 손상을 켰을 때만). */
  corruption: string | null;
  /** 이 요청이 처리될 때 장애 상태가 계획대로였는가. */
  asPlanned: boolean;
};
export type Side = {
  requests: Reading[];
  /** 두 기록 비교로 낸 답. */
  verdict: Verdict;
  /** 서버 기록만 봤을 때의 답(같은 2개 이상 규칙). */
  serverProblem: boolean;
  outcome: Outcome;
};
/** 실험한 PC. */
export type Environment = {
  cpu: string;
  cores: number;
  memoryMiB: number;
  system: string;
  node: string;
  container: boolean;
};
export const environment = (): Environment => ({
  cpu: host.cpu,
  cores: host.cores,
  memoryMiB: Math.round(host.memoryTotalMiB),
  system: host.system,
  node: process.version,
  container: host.container,
});
export type Trial = {
  at: string;
  control: Side;
  treated: Side;
  /** 그동안 PC가 얼마나 바빴는가(이 값이 없던 때의 기록도 있다). */
  load?: { control: Load; treated: Load };
  /** 실험 중 서버에 함께 들어온, 실험이 아닌 요청 수. */
  foreign: number;
  /** 창이 가려진 채 쟀는가(시간이 부정확해질 수 있다). */
  hidden: boolean;
};
export type Condition = {
  key: string;
  label: string;
  expect: Verdict;
  /** 장애의 세기(이 값이 없던 때의 기록도 있다). */
  strength?: string;
  trials: Trial[];
};
export type Run = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  completed: boolean;
  target: string;
  repeats: number;
  perTrial: number;
  environment?: Environment;
  conditions: Condition[];
};

/** 사용자가 내용을 쓰지 못한 요청인가. */
export const requestFailed = (verdict: Verdict) =>
  verdict === "no-response" ||
  verdict === "visible-error" ||
  verdict === "hidden-mistake";

const mean = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

function summarizeSide(sides: Side[]) {
  const requests = sides.flatMap((side) => side.requests);
  const numbers = (pick: (item: Reading) => number | null) =>
    requests.map(pick).filter((value): value is number => value !== null);
  return {
    requests: requests.length,
    waitMs: mean(numbers((item) => item.waitMs)),
    serverMs: mean(numbers((item) => item.serverMs)),
    cpuStallMs: mean(requests.map((item) => item.cpuStallMs)),
    memoryStallMs: mean(requests.map((item) => item.memoryStallMs)),
    failed: requests.filter((item) => requestFailed(item.verdict)).length,
    /** 문제로 본 요청 수: 서버 기록만 / 두 기록 비교. */
    serverProblems: requests.filter((item) => item.serverProblem).length,
    problems: requests.filter(
      (item) => item.verdict !== "normal" && item.verdict !== "unknown",
    ).length,
  };
}
function summarizeLoad(condition: Condition, side: "control" | "treated") {
  const loads = condition.trials.flatMap((trial) => (trial.load ? [trial.load[side]] : []));
  const pick = (key: keyof Load) =>
    mean(loads.map((load) => load[key]).filter((value): value is number => value !== null));
  return {
    cpuPercent: pick("cpuPercent"),
    memoryUsedMiB: pick("memoryUsedMiB"),
    serverMiB: pick("serverMiB"),
  };
}
export function summarize(condition: Condition) {
  const control = condition.trials.map((trial) => trial.control);
  const treated = condition.trials.map((trial) => trial.treated);
  return {
    trials: condition.trials.length,
    /** 실험하는 동안 PC가 얼마나 바빴는가. */
    load: {
      control: summarizeLoad(condition, "control"),
      treated: summarizeLoad(condition, "treated"),
    },
    control: summarizeSide(control),
    treated: summarizeSide(treated),
    /** 데이터 손상: 손상 종류마다 보낸 요청과 찾은 요청. */
    corruptions: (Object.keys(corruptionNames) as Corruption[]).flatMap((kind) => {
      const sent = treated
        .flatMap((side) => side.requests)
        .filter((item) => item.corruption === kind);
      return sent.length
        ? [
            {
              label: corruptionNames[kind] as string,
              requests: sent.length,
              found: sent.filter((item) => item.verdict === condition.expect).length,
              serverFound: sent.filter((item) => item.serverProblem).length,
            },
          ]
        : [];
    }),
    /** 실험군에서 장애를 찾은 회 수: 두 기록 비교 / 서버 기록만. */
    detected: treated.filter((side) => side.outcome === "correct").length,
    serverDetected: treated.filter((side) => side.serverProblem).length,
    /** 대조군에서 문제가 있다고 한 회 수. */
    falseAlarms: control.filter((side) => side.outcome === "false-alarm").length,
    serverFalseAlarms: control.filter((side) => side.serverProblem).length,
  };
}
export const withSummary = (run: Run) => ({
  ...run,
  conditions: run.conditions.map((item) => ({ ...item, summary: summarize(item) })),
});

let runs: Run[] = [];
let touchedAt = 0;
let file = "";

export async function loadRuns(directory: string) {
  // 실험 방식이나 장애의 뜻이 바뀌기 전의 기록(verifications-6.json까지)과 섞지 않는다.
  file = path.join(directory, "verifications-7.json");
  try {
    runs = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function saveRuns() {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(runs), "utf8");
  await rename(`${file}.tmp`, file);
}

/** 실험이 진행 중인가. 60초 동안 소식이 없으면 창이 닫힌 것으로 본다. */
export function isRunning() {
  const last = runs.at(-1);
  return Boolean(last && !last.finishedAt && Date.now() - touchedAt < 60000);
}

/** 실험하던 창이 사라졌을 때: 하던 실험을 중단으로 끝낸다. */
export async function abandonRun() {
  const last = runs.at(-1);
  if (last && !last.finishedAt) await finishVerification(last.id, false);
}

/** 오래된 것부터. */
export const allRuns = () => runs;

const whole = (value: unknown, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

export function startVerification(input: {
  target?: unknown;
  repeats?: unknown;
  perTrial?: unknown;
  /** 실험할 장애. 비우면 모두. */
  conditions?: unknown;
}) {
  const chosen =
    input.conditions === undefined
      ? catalog.map((item) => item.key as string)
      : input.conditions;
  if (
    !targets.some((item) => item.path === input.target) ||
    !whole(input.repeats, MAX_REPEATS) ||
    !whole(input.perTrial, MAX_PER_TRIAL) ||
    !Array.isArray(chosen) ||
    !chosen.length ||
    !chosen.every((key) => catalog.some((item) => item.key === key))
  )
    return { status: 400, body: { message: "실험 설정 값이 올바르지 않아요." } };
  // 두 창에서 동시에 돌리면 서로의 장애와 요청이 섞인다.
  if (isRunning())
    return { status: 409, body: { message: "다른 창에서 실험이 진행 중이에요." } };
  const run: Run = {
    id: randomUUID(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    completed: false,
    target: input.target as string,
    repeats: input.repeats as number,
    perTrial: input.perTrial as number,
    environment: environment(),
    conditions: catalog
      .filter((item) => chosen.includes(item.key))
      .map((item) => ({
        key: item.key as string,
        label: item.label as string,
        expect: item.expect as Verdict,
        strength: strengthOf(item.key),
        trials: [],
      })),
  };
  runs = [...runs, run].slice(-KEEP_RUNS);
  touchedAt = Date.now();
  return { status: 201, body: { run: withSummary(run) } };
}

/** 요청 번호들의 판정을 읽는다. faults는 그때 켜져 있어야 하는 장애. */
export function readRequests(ids: string[], faults: string[]): Reading[] {
  return verdictsFor(ids).map((item) => ({
    id: item.id,
    status: item.status,
    serverMs: item.serverMs,
    waitMs: item.waitMs,
    verdict: item.verdict,
    reason: item.reason,
    serverProblem: item.serverProblem,
    cpuStallMs: item.cpuStallMs,
    memoryStallMs: item.memoryStallMs,
    corruption: item.corruption,
    asPlanned:
      item.faults.length === faults.length &&
      item.faults.every((key, index) => key === faults[index]),
  }));
}
function readSide(ids: string[], expect: Verdict, faults: string[]): Side {
  const requests = readRequests(ids, faults);
  const verdict = decide(requests.map((item) => item.verdict));
  return {
    requests,
    verdict,
    serverProblem:
      requests.filter((item) => item.serverProblem).length >=
      Math.min(REPEAT_MIN, requests.length),
    outcome: outcomeOf(expect, verdict),
  };
}

export function addTrial(
  runId: string,
  input: { condition?: unknown; control?: unknown; treated?: unknown; hidden?: unknown },
) {
  const run = runs.find((item) => item.id === runId && !item.finishedAt);
  const condition = run?.conditions.find((item) => item.key === input.condition);
  if (!run || !condition)
    return { status: 404, body: { message: "진행 중인 실험이 아니에요." } };
  const complete = (ids: unknown): ids is string[] =>
    Array.isArray(ids) &&
    ids.length === run.perTrial &&
    new Set(ids).size === ids.length &&
    ids.every((id) => typeof id === "string");
  if (!complete(input.control) || !complete(input.treated))
    return { status: 400, body: { message: "요청 목록이 올바르지 않아요." } };
  const trial: Trial = {
    at: new Date().toISOString(),
    control: readSide(input.control, "normal", []),
    treated: readSide(input.treated, condition.expect, [condition.key]),
    foreign: foreignRequests([...input.control, ...input.treated]),
    hidden: input.hidden === true,
    load: {
      control: loadDuring(input.control),
      treated: loadDuring(input.treated),
    },
  };
  condition.trials.push(trial);
  touchedAt = Date.now();
  return { status: 201, body: { trial, summary: summarize(condition) } };
}

export async function finishVerification(runId: string, completed: unknown) {
  const run = runs.find((item) => item.id === runId && !item.finishedAt);
  if (!run) return { status: 404, body: { message: "진행 중인 실험이 아니에요." } };
  run.finishedAt = new Date().toISOString();
  run.completed =
    completed === true &&
    run.conditions.every((item) => item.trials.length === run.repeats);
  await saveRuns();
  return { status: 200, body: { run: withSummary(run) } };
}
