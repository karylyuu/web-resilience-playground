import { useCallback, useEffect, useRef, useState } from "react";
import { labCommand, probe, setLiveSuspended } from "./api";
import { ExperimentResult } from "./ExperimentResult";
import {
  clamp,
  command,
  pause,
  request,
  SETTLE_MS,
  waitForQuiet,
  waitUntilReady,
} from "./kit";
import type { Step } from "./kit";
import { formatMs, startedText, verdictNames } from "./phases";
import type {
  Diagnostic,
  ExperimentRun,
  ExperimentSide,
  ExperimentSummary,
  ExperimentTrial,
} from "./types";

/*
 * 반복 실험: 한 회마다 같은 요청을 장애를 끄고(대조군) 한 번, 켜고(실험군) 한 번 보낸다.
 * 판정과 저장은 서버가 한다(backend/verification.ts).
 */
type RunList = {
  targets: { path: string; label: string }[];
  runs: ExperimentRun[];
};

// 요청을 정한 시간 안의 무작위 시각에 보낸다. 앞 요청이 끝나기를 기다렸다 보내면 늘
// 멈춤이 끝난 직후에 보내게 되어, 사용자가 아무 때나 접속하는 것과 달라진다.
const SPREAD_MS = 300;
// 진행 시간 어림(초): 한 회의 대조군 + 실험군.
const SECONDS: Record<string, number> = {
  "no-response": 7,
  "invalid-json": 7,
  "cpu-work": 8,
  "memory-work": 10,
};

const waitOf = (side: ExperimentSide) => {
  const waits = side.requests
    .map((item) => item.waitMs)
    .filter((value): value is number => value !== null);
  return waits.length ? waits.reduce((sum, value) => sum + value, 0) / waits.length : null;
};

export function Experiment({
  data,
  disabled,
  onBusy,
  onExport,
}: {
  data: Diagnostic | null;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onExport: () => void;
}) {
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [repeats, setRepeats] = useState("10");
  const [perTrial, setPerTrial] = useState("10");
  const [targets, setTargets] = useState<RunList["targets"]>([]);
  const [target, setTarget] = useState("/api/market");
  const [runs, setRuns] = useState<ExperimentRun[]>([]);
  const [shown, setShown] = useState<string | null>(null);
  const [resultOpen, setResultOpen] = useState(false);
  const [live, setLive] = useState<ExperimentRun | null>(null);
  const [done, setDone] = useState(0);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const stopAsked = useRef(false);
  const [stopping, setStopping] = useState(false);

  const accept = useCallback((list: RunList) => {
    setTargets(list.targets);
    setRuns(
      list.runs
        .filter((item) => item.conditions.some((row) => row.trials.length))
        .reverse(),
    );
  }, []);
  useEffect(() => {
    let mounted = true;
    request<RunList>("/api/lab/verifications")
      .then((list) => mounted && accept(list))
      .catch((failure: unknown) => {
        if (mounted)
          setError(failure instanceof Error ? failure.message : "실험 기록을 못 불러옴");
      });
    return () => {
      mounted = false;
    };
  }, [accept]);

  const catalog = data?.catalog ?? [];
  const selected = chosen ?? catalog.map((item) => item.key);
  const n = clamp(repeats, 1, 30, 10);
  const k = clamp(perTrial, 2, 15, 10);
  const totalTries = selected.length * n;
  const minutes =
    (n * selected.reduce((sum, key) => sum + (SECONDS[key] ?? 6), 0) * (0.3 + 0.07 * k)) / 60;

  const run = async () => {
    const wasControlled = Boolean(data?.controlled);
    stopAsked.current = false;
    setStopping(false);
    setError("");
    setRunning(true);
    onBusy(true);
    setDone(0);
    setSteps([]);
    setLiveSuspended(true);
    let runId: string | null = null;
    let completed = false;
    let hidden = false;
    const say = (step: Step) =>
      setSteps((list) => [step, ...list.filter((item) => item.key !== step.key)].slice(0, 5));
    const sendAll = async () => {
      const times = Array.from({ length: k }, () => Math.random() * k * SPREAD_MS);
      return Promise.all(
        times
          .sort((a, b) => a - b)
          .map(async (at) => {
            await pause(at);
            hidden ||= document.hidden;
            return (await probe(target)).id;
          }),
      );
    };
    try {
      say({ key: "ready", text: "화면 요청을 멈추고 외부 데이터를 고정하는 중", state: "now" });
      await command({ type: "release" });
      await command({ type: "measure", enabled: true });
      await waitForQuiet();
      const started = await request<{ run: ExperimentRun }>("/api/lab/verifications", {
        target,
        repeats: n,
        perTrial: k,
        conditions: selected,
      });
      runId = started.run.id;
      let current = started.run;
      setLive(current);
      setSteps([]);
      rounds: for (let index = 0; index < n; index++) {
        for (const condition of started.run.conditions) {
          if (stopAsked.current) break rounds;
          const key = `${condition.key}-${index}`;
          const name = `${index + 1}회 ${condition.label}`;
          hidden = document.hidden;
          await pause(SETTLE_MS);
          say({ key, text: `${name}: 장애 끄고 요청 ${k}개`, state: "now" });
          const control = await sendAll();
          say({ key, text: `${name}: 장애 켜고 요청 ${k}개`, state: "now" });
          await command({ type: "fault", key: condition.key, enabled: true });
          let treated: string[];
          try {
            if (condition.key === "memory-work") await waitUntilReady(condition.key);
            treated = await sendAll();
          } finally {
            await command({ type: "fault", key: condition.key, enabled: false });
          }
          // 브라우저 기록이 서버에 도착할 시간을 둔다.
          await pause(300);
          const { trial, summary } = await request<{
            trial: ExperimentTrial;
            summary: ExperimentSummary;
          }>(`/api/lab/verifications/${runId}/trials`, {
            condition: condition.key,
            control,
            treated,
            hidden,
          });
          say({
            key,
            text: `${name}: 대기 ${formatMs(waitOf(trial.control))} / ${formatMs(waitOf(trial.treated))}, 판정 ${verdictNames[trial.control.verdict]} / ${verdictNames[trial.treated.verdict]}`,
            state:
              trial.control.outcome === "correct" && trial.treated.outcome === "correct"
                ? "ok"
                : "bad",
          });
          current = {
            ...current,
            conditions: current.conditions.map((item) =>
              item.key === condition.key
                ? { ...item, trials: [...item.trials, trial], summary }
                : item,
            ),
          };
          setLive(current);
          setDone((value) => value + 1);
        }
      }
      completed = !stopAsked.current;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "실험 실패");
    } finally {
      await labCommand({ type: "release" }).catch(() => undefined);
      if (!wasControlled)
        await labCommand({ type: "measure", enabled: false }).catch(() => undefined);
      if (runId) {
        try {
          await request(`/api/lab/verifications/${runId}/finish`, { completed });
          accept(await request<RunList>("/api/lab/verifications"));
          setShown(runId);
          if (completed) setResultOpen(true);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : "실험 결과 저장 실패");
        }
      }
      setLive(null);
      setLiveSuspended(false);
      setRunning(false);
      onBusy(false);
    }
  };

  const view = live ?? runs.find((item) => item.id === shown) ?? runs[0] ?? null;
  return (
    <section className="verify">
      <table className="plan">
        <tbody>
          <tr>
            <th>대조군</th>
            <td>장애 끄고 요청 {k}개</td>
          </tr>
          <tr>
            <th>실험군</th>
            <td>장애 켜고 같은 요청 {k}개</td>
          </tr>
          <tr>
            <th>반복</th>
            <td>
              장애 {selected.length}가지 × {n}회
            </td>
          </tr>
        </tbody>
      </table>
      <fieldset disabled={disabled}>
        <legend>켤 장애</legend>
        <div className="choices">
          {catalog.map((item) => (
            <label key={item.key}>
              <input
                type="checkbox"
                checked={selected.includes(item.key)}
                onChange={(event) =>
                  setChosen(
                    catalog
                      .map((entry) => entry.key)
                      .filter((key) =>
                        key === item.key ? event.target.checked : selected.includes(key),
                      ),
                  )
                }
              />
              {item.label}
            </label>
          ))}
        </div>
        <div className="fields">
          <label>
            반복
            <input
              type="number"
              min="1"
              max="30"
              value={repeats}
              onChange={(event) => setRepeats(event.target.value)}
            />
          </label>
          <label>
            요청 수
            <input
              type="number"
              min="2"
              max="15"
              value={perTrial}
              onChange={(event) => setPerTrial(event.target.value)}
            />
          </label>
          <label>
            기능
            <select value={target} onChange={(event) => setTarget(event.target.value)}>
              {targets.map((item) => (
                <option key={item.path} value={item.path}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </fieldset>
      {running ? (
        <button
          className="measure-run-btn stop"
          disabled={stopping}
          onClick={() => {
            stopAsked.current = true;
            setStopping(true);
          }}
        >
          {stopping
            ? "이번 것까지 마치고 중단"
            : `${done}/${totalTries} 진행 중 · 중단`}
        </button>
      ) : (
        <button
          className="measure-run-btn"
          onClick={run}
          disabled={disabled || !targets.length || !selected.length}
        >
          반복 실험 시작 (약 {Math.max(1, Math.round(minutes))}분)
        </button>
      )}
      {running && (
        <>
          <div className="progress">
            <i style={{ width: `${(done / totalTries) * 100}%` }} />
          </div>
          <ol className="steps-log" aria-live="polite">
            {steps.map((step) => (
              <li key={step.key} className={step.state}>
                {step.text}
              </li>
            ))}
          </ol>
        </>
      )}
      {error && <p className="alert">{error}</p>}

      {view && (
        <>
          <div className="result-head">
            <h3>찾은 횟수</h3>
            <small>{live ? "진행 중" : startedText(view.startedAt)}</small>
          </div>
          <table className="score">
            <thead>
              <tr>
                <th>켠 장애</th>
                <th>서버 기록만</th>
                <th>두 기록 비교</th>
                <th>오탐</th>
              </tr>
            </thead>
            <tbody>
              {view.conditions.map(({ key, label, summary }) => (
                <tr key={key}>
                  <th>{label}</th>
                  <td className={summary.serverDetected < summary.trials ? "bad" : ""}>
                    {summary.serverDetected}/{summary.trials}
                  </td>
                  <td className={summary.detected < summary.trials ? "bad" : ""}>
                    {summary.detected}/{summary.trials}
                  </td>
                  <td className={summary.falseAlarms ? "bad" : ""}>
                    {summary.falseAlarms}/{summary.trials}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!live && (
            <button className="open-result" onClick={() => setResultOpen(true)}>
              결과 자세히
            </button>
          )}
        </>
      )}
      {resultOpen && view && (
        <ExperimentResult
          run={view}
          runs={runs}
          catalog={catalog}
          targets={targets}
          onPick={setShown}
          onClose={() => setResultOpen(false)}
          onExport={onExport}
        />
      )}
    </section>
  );
}
