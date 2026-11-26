import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { catalog, strengthOf } from "./faults";
import { foreignRequests, verdictsFor } from "./telemetry";
import { environment, targets } from "./verification";
import type { Environment } from "./verification";

/*
 * 대응 전후 비교의 기록. 같은 장애를 켜 두고 대응을 끈 요청(대조군)과 켠 요청(실험군)을
 * 섞어 보낸 결과를 보관한다. 시간과 쓸 수 있었는지는 브라우저가 잰 값이고, 그때 장애가
 * 정말 켜져 있었는지는 서버가 같은 요청 번호로 확인한다.
 */
export type DefenseTrial = {
  id: string;
  /** 사용자가 기다린 시간. */
  ms: number;
  /** 화면을 쓸 수 있었는가(저장본 포함). */
  ok: boolean;
  /** 저장본을 보여 줬는가. */
  saved: boolean;
  /** 저장본이 얼마나 오래된 것이었는가. */
  ageMs: number;
};
export type DefenseRun = {
  id: string;
  at: string;
  fault: string;
  label: string;
  target: string;
  limitMs: number;
  /** 장애의 세기와 실험한 PC(이 값이 없던 때의 기록도 있다). */
  strength?: string;
  environment?: Environment;
  off: DefenseTrial[];
  on: DefenseTrial[];
  /** 장애 상태가 어긋난 요청, 섞인 다른 요청, 창이 가려졌는가. */
  mismatched: number;
  foreign: number;
  hidden: boolean;
};

const MAX_TRIALS = 50;
const KEEP_RUNS = 60;
let runs: DefenseRun[] = [];
let file = "";

const mean = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

export function summarizeDefense(trials: DefenseTrial[]) {
  const saved = trials.filter((trial) => trial.saved);
  return {
    count: trials.length,
    ok: trials.filter((trial) => trial.ok).length,
    saved: saved.length,
    meanMs: mean(trials.map((trial) => trial.ms)),
    ageMs: mean(saved.map((trial) => trial.ageMs)),
  };
}
const withSummary = ({ off, on, ...run }: DefenseRun) => ({
  ...run,
  off: summarizeDefense(off),
  on: summarizeDefense(on),
});

export async function loadDefenses(directory: string) {
  file = path.join(directory, "defenses-1.json");
  try {
    runs = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** 오래된 것부터. */
export const allDefenses = () => runs;
export const listDefenses = () => runs.map(withSummary);

function readTrials(input: unknown): DefenseTrial[] | null {
  if (!Array.isArray(input) || !input.length || input.length > MAX_TRIALS) return null;
  const time = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  const valid = input.every(
    (item) =>
      item &&
      typeof item.id === "string" &&
      time(item.ms) &&
      time(item.ageMs) &&
      typeof item.ok === "boolean" &&
      typeof item.saved === "boolean",
  );
  return valid
    ? input.map(({ id, ms, ok, saved, ageMs }) => ({ id, ms, ok, saved, ageMs }))
    : null;
}

export async function addDefense(input: {
  fault?: unknown;
  target?: unknown;
  limitMs?: unknown;
  off?: unknown;
  on?: unknown;
  hidden?: unknown;
}) {
  const fault = catalog.find((item) => item.key === input.fault);
  const off = readTrials(input.off);
  const on = readTrials(input.on);
  const ids = [...(off ?? []), ...(on ?? [])].map((trial) => trial.id);
  if (
    !fault ||
    !off ||
    !on ||
    off.length !== on.length ||
    new Set(ids).size !== ids.length ||
    !targets.some((item) => item.path === input.target) ||
    typeof input.limitMs !== "number" ||
    !(input.limitMs >= 20 && input.limitMs <= 10000)
  )
    return { status: 400, body: { message: "비교 결과 값이 올바르지 않아요." } };
  const run: DefenseRun = {
    id: randomUUID(),
    at: new Date().toISOString(),
    fault: fault.key,
    label: fault.label,
    target: input.target as string,
    limitMs: input.limitMs,
    strength: strengthOf(fault.key),
    environment: environment(),
    off,
    on,
    mismatched: verdictsFor(ids).filter(
      (item) => item.faults.length !== 1 || item.faults[0] !== fault.key,
    ).length,
    foreign: foreignRequests(ids),
    hidden: input.hidden === true,
  };
  runs = [...runs, run].slice(-KEEP_RUNS);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(runs), "utf8");
  await rename(`${file}.tmp`, file);
  return { status: 201, body: { run: withSummary(run) } };
}
