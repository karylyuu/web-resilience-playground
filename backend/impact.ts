import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { catalog, scopable, strengthOf } from "./faults";
import { features, isFeature } from "./features";
import { foreignRequests, loadDuring } from "./telemetry";
import type { Load, Verdict } from "./telemetry";
import {
  decide,
  environment,
  MAX_REPEATS,
  readRequests,
  requestFailed,
} from "./verification";
import type { Environment, Reading } from "./verification";

/*
 * 영향 범위 실험.
 *   한 회     일곱 기능 모두에 요청을 보낸다. 장애를 끄고 한 번(대조군), 켜고 한 번(실험군).
 *             API 장애는 고른 기능 하나에만 건다. 자원 부족은 서버 전체에 걸린다.
 *   영향      한 기능의 요청 중 같은 문제가 2개 이상이면 그 기능은 영향을 받은 것이다.
 *   맞음      영향받았다고 판정한 기능이 실제로 장애를 건 기능과 정확히 같을 때.
 */
export type FeatureReading = {
  path: string;
  requests: Reading[];
  /** 이 기능에 대한 판정. */
  verdict: Verdict;
  affected: boolean;
};
export type ImpactTrial = {
  at: string;
  control: FeatureReading[];
  treated: FeatureReading[];
  /** 영향받은 기능을 정확히 짚었는가. 대조군에서는 하나도 없어야 한다. */
  exact: boolean;
  clean: boolean;
  foreign: number;
  hidden: boolean;
  load?: { control: Load; treated: Load };
};
export type ImpactCondition = {
  key: string;
  label: string;
  expect: Verdict;
  /** 장애를 건 기능. 비어 있으면 서버 전체. */
  scope: string | null;
  strength: string;
  trials: ImpactTrial[];
};
export type ImpactRun = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  completed: boolean;
  target: string;
  repeats: number;
  perFeature: number;
  environment: Environment;
  conditions: ImpactCondition[];
};

const MAX_PER_FEATURE = 10;
const KEEP_RUNS = 20;
let runs: ImpactRun[] = [];
let touchedAt = 0;
let file = "";

const mean = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** 장애를 걸었을 때 영향을 받아야 하는 기능. */
const expected = (scope: string | null) =>
  scope ? [scope] : features.map((item) => item.path);

export function summarizeImpact(condition: ImpactCondition) {
  const side = (which: "control" | "treated", feature: string) => {
    const readings = condition.trials.flatMap((trial) =>
      trial[which].filter((item) => item.path === feature),
    );
    const requests = readings.flatMap((item) => item.requests);
    return {
      affected: readings.filter((item) => item.affected).length,
      waitMs: mean(
        requests.map((item) => item.waitMs).filter((value): value is number => value !== null),
      ),
      failed: requests.filter((item) => requestFailed(item.verdict)).length,
      requests: requests.length,
    };
  };
  const rows = features.map((feature) => ({
    ...feature,
    direct: expected(condition.scope).includes(feature.path),
    control: side("control", feature.path),
    treated: side("treated", feature.path),
  }));
  const trials = condition.trials.length;
  return {
    trials,
    features: rows,
    /** 절반이 넘는 회에서 영향을 받은 기능의 수. */
    reached: rows.filter((row) => row.treated.affected * 2 > trials).length,
    exact: condition.trials.filter((trial) => trial.exact).length,
    clean: condition.trials.filter((trial) => trial.clean).length,
  };
}
export const impactWithSummary = (run: ImpactRun) => ({
  ...run,
  conditions: run.conditions.map((item) => ({ ...item, summary: summarizeImpact(item) })),
});

export async function loadImpacts(directory: string) {
  file = path.join(directory, "impacts-1.json");
  try {
    runs = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
/** 오래된 것부터. */
export const allImpacts = () => runs;
export function isImpactRunning() {
  const last = runs.at(-1);
  return Boolean(last && !last.finishedAt && Date.now() - touchedAt < 60000);
}
export async function abandonImpact() {
  const last = runs.at(-1);
  if (last && !last.finishedAt) await finishImpact(last.id, false);
}

const whole = (value: unknown, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

export function startImpact(input: {
  target?: unknown;
  repeats?: unknown;
  perFeature?: unknown;
  conditions?: unknown;
}) {
  const chosen =
    input.conditions === undefined
      ? catalog.map((item) => item.key as string)
      : input.conditions;
  if (
    !isFeature(input.target) ||
    !whole(input.repeats, MAX_REPEATS) ||
    !whole(input.perFeature, MAX_PER_FEATURE) ||
    !Array.isArray(chosen) ||
    !chosen.length ||
    !chosen.every((key) => catalog.some((item) => item.key === key))
  )
    return { status: 400, body: { message: "실험 설정 값이 올바르지 않아요." } };
  const run: ImpactRun = {
    id: randomUUID(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    completed: false,
    target: input.target,
    repeats: input.repeats as number,
    perFeature: input.perFeature as number,
    environment: environment(),
    conditions: catalog
      .filter((item) => chosen.includes(item.key))
      .map((item) => ({
        key: item.key as string,
        label: item.label as string,
        expect: item.expect as Verdict,
        scope: scopable(item.key) ? (input.target as string) : null,
        strength: strengthOf(item.key),
        trials: [],
      })),
  };
  runs = [...runs, run].slice(-KEEP_RUNS);
  touchedAt = Date.now();
  return { status: 201, body: { run: impactWithSummary(run) } };
}

export function addImpactTrial(
  runId: string,
  input: { condition?: unknown; control?: unknown; treated?: unknown; hidden?: unknown },
) {
  const run = runs.find((item) => item.id === runId && !item.finishedAt);
  const condition = run?.conditions.find((item) => item.key === input.condition);
  if (!run || !condition)
    return { status: 404, body: { message: "진행 중인 실험이 아니에요." } };
  const read = (value: unknown) => {
    const sent = value as Record<string, unknown> | null;
    return features.map((feature) => sent?.[feature.path]);
  };
  const control = read(input.control);
  const treated = read(input.treated);
  const all = [...control, ...treated];
  const complete = all.every(
    (ids): ids is string[] =>
      Array.isArray(ids) &&
      ids.length === run.perFeature &&
      ids.every((id) => typeof id === "string"),
  );
  const ids = all.flat() as string[];
  if (!complete || new Set(ids).size !== ids.length)
    return { status: 400, body: { message: "요청 목록이 올바르지 않아요." } };

  const side = (list: unknown[], faults: string[]): FeatureReading[] =>
    features.map((feature, index) => {
      const requests = readRequests(list[index] as string[], faults);
      const verdict = decide(requests.map((item) => item.verdict));
      return {
        path: feature.path,
        requests,
        verdict,
        affected: verdict !== "normal" && verdict !== "unknown",
      };
    });
  const off = side(control, []);
  const on = side(treated, [condition.key]);
  const hit = on.filter((item) => item.affected).map((item) => item.path);
  const should = expected(condition.scope);
  const trial: ImpactTrial = {
    at: new Date().toISOString(),
    control: off,
    treated: on,
    exact: hit.length === should.length && should.every((item) => hit.includes(item)),
    clean: off.every((item) => !item.affected),
    foreign: foreignRequests(ids),
    hidden: input.hidden === true,
    load: {
      control: loadDuring(control.flat() as string[]),
      treated: loadDuring(treated.flat() as string[]),
    },
  };
  condition.trials.push(trial);
  touchedAt = Date.now();
  return { status: 201, body: { trial, summary: summarizeImpact(condition) } };
}

export async function finishImpact(runId: string, completed: unknown) {
  const run = runs.find((item) => item.id === runId && !item.finishedAt);
  if (!run) return { status: 404, body: { message: "진행 중인 실험이 아니에요." } };
  run.finishedAt = new Date().toISOString();
  run.completed =
    completed === true &&
    run.conditions.every((item) => item.trials.length === run.repeats);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(runs), "utf8");
  await rename(`${file}.tmp`, file);
  return { status: 200, body: { run: impactWithSummary(run) } };
}
