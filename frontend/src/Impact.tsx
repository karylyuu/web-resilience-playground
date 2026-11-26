import { useCallback, useEffect, useRef, useState } from "react";
import { labCommand, probe, setLiveSuspended } from "./api";
import { ImpactResult } from "./ImpactResult";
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
import { startedText } from "./phases";
import type { Diagnostic, Feature, ImpactRun, ImpactSummary, ImpactTrial } from "./types";

/*
 * 영향 범위 실험: 한 회마다 일곱 기능 모두에 요청을 보낸다. 장애를 끄고 한 번(대조군),
 * 켜고 한 번(실험군). API 장애는 고른 기능 하나에만 건다.
 * 판정과 저장은 서버가 한다(backend/impact.ts).
 */
type RunList = { features: Feature[]; runs: ImpactRun[] };
// 요청 하나마다 이만큼씩 시간을 늘려, 그 안의 무작위 시각에 보낸다.
const SPREAD_MS = 120;

export function Impact({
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
  const [repeats, setRepeats] = useState("5");
  const [perFeature, setPerFeature] = useState("6");
  const [target, setTarget] = useState("/api/market");
  const [features, setFeatures] = useState<Feature[]>([]);
  const [runs, setRuns] = useState<ImpactRun[]>([]);
  const [shown, setShown] = useState<string | null>(null);
  const [resultOpen, setResultOpen] = useState(false);
  const [live, setLive] = useState<ImpactRun | null>(null);
  const [done, setDone] = useState(0);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopAsked = useRef(false);

  const accept = useCallback((list: RunList) => {
    setFeatures(list.features);
    setRuns(
      list.runs
        .filter((item) => item.conditions.some((row) => row.trials.length))
        .reverse(),
    );
  }, []);
  useEffect(() => {
    let mounted = true;
    request<RunList>("/api/lab/impacts")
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
  const n = clamp(repeats, 1, 30, 5);
  const k = clamp(perFeature, 2, 10, 6);
  const total = selected.length * n;
  const windowMs = features.length * k * SPREAD_MS;
  const minutes = (total * (2 * windowMs + 2000)) / 60000;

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
    // 일곱 기능의 요청을 섞어 무작위 시각에 보낸다.
    const sendAll = async () => {
      const ids: Record<string, string[]> = Object.fromEntries(
        features.map((feature) => [feature.path, [] as string[]]),
      );
      await Promise.all(
        features.flatMap((feature) =>
          Array.from({ length: k }, async () => {
            await pause(Math.random() * windowMs);
            hidden ||= document.hidden;
            ids[feature.path].push((await probe(feature.path)).id);
          }),
        ),
      );
      return ids;
    };
    try {
      say({ key: "ready", text: "화면 요청을 멈추고 외부 데이터를 고정하는 중", state: "now" });
      await command({ type: "release" });
      await command({ type: "measure", enabled: true });
      await waitForQuiet();
      const started = await request<{ run: ImpactRun }>("/api/lab/impacts", {
        target,
        repeats: n,
        perFeature: k,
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
          say({ key, text: `${name}: 장애 끄고 일곱 기능에 요청`, state: "now" });
          const control = await sendAll();
          say({ key, text: `${name}: 장애 켜고 일곱 기능에 요청`, state: "now" });
          await command({
            type: "fault",
            key: condition.key,
            enabled: true,
            scope: condition.scope,
          });
          let treated: Record<string, string[]>;
          try {
            if (condition.key === "memory-work") await waitUntilReady(condition.key);
            treated = await sendAll();
          } finally {
            await command({ type: "fault", key: condition.key, enabled: false });
          }
          // 브라우저 기록이 서버에 도착할 시간을 둔다.
          await pause(300);
          const { trial, summary } = await request<{
            trial: ImpactTrial;
            summary: ImpactSummary;
          }>(`/api/lab/impacts/${runId}/trials`, {
            condition: condition.key,
            control,
            treated,
            hidden,
          });
          const hit = trial.treated.filter((item) => item.affected);
          const names = hit.map(
            (item) => features.find((feature) => feature.path === item.path)?.label,
          );
          say({
            key,
            text: `${name}: 영향 ${hit.length}개${
              hit.length && hit.length < features.length ? ` (${names.join(", ")})` : ""
            }`,
            state: trial.exact && trial.clean ? "ok" : "bad",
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
          await request(`/api/lab/impacts/${runId}/finish`, { completed });
          accept(await request<RunList>("/api/lab/impacts"));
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
  const targetLabel = features.find((item) => item.path === target)?.label ?? "";
  return (
    <section className="verify">
      <table className="plan">
        <tbody>
          <tr>
            <th>대조군</th>
            <td>장애 끄고 일곱 기능에 요청 {k}개씩</td>
          </tr>
          <tr>
            <th>실험군</th>
            <td>장애 켜고 같은 요청. API 장애는 {targetLabel}에만</td>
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
            기능당 요청
            <input
              type="number"
              min="2"
              max="10"
              value={perFeature}
              onChange={(event) => setPerFeature(event.target.value)}
            />
          </label>
          <label>
            장애를 걸 기능
            <select value={target} onChange={(event) => setTarget(event.target.value)}>
              {features.map((item) => (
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
          {stopping ? "이번 것까지 마치고 중단" : `${done}/${total} 진행 중 · 중단`}
        </button>
      ) : (
        <button
          className="measure-run-btn"
          onClick={run}
          disabled={disabled || !features.length || !selected.length}
        >
          영향 범위 실험 시작 (약 {Math.max(1, Math.round(minutes))}분)
        </button>
      )}
      {running && (
        <>
          <div className="progress">
            <i style={{ width: `${(done / total) * 100}%` }} />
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
            <h3>영향받은 기능</h3>
            <small>{live ? "진행 중" : startedText(view.startedAt)}</small>
          </div>
          <table className="score">
            <thead>
              <tr>
                <th>켠 장애</th>
                <th>건 곳</th>
                <th>영향</th>
                <th>정확히 짚음</th>
              </tr>
            </thead>
            <tbody>
              {view.conditions.map(({ key, label, scope, summary }) => (
                <tr key={key}>
                  <th>{label}</th>
                  <td>
                    {scope
                      ? (features.find((item) => item.path === scope)?.label ?? scope)
                      : "서버 전체"}
                  </td>
                  <td>
                    {summary.trials ? `${summary.reached}/${summary.features.length}개` : "—"}
                  </td>
                  <td className={summary.exact < summary.trials ? "bad" : ""}>
                    {summary.exact}/{summary.trials}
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
        <ImpactResult
          run={view}
          runs={runs}
          features={features}
          onPick={setShown}
          onClose={() => setResultOpen(false)}
          onExport={onExport}
        />
      )}
    </section>
  );
}
