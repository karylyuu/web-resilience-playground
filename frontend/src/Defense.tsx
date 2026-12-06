import { useEffect, useState } from "react";
import { number, probeOnce, setDefense, setLiveSuspended, useDefense } from "./api";
import { isReady, pause, request } from "./kit";
import { formatMs, startedText } from "./phases";
import type { DefenseRun, DefenseSide, Diagnostic } from "./types";

/*
 * 대응: 정한 시간 안에 쓸 수 있는 답이 안 오면 직전에 받아 둔 데이터(저장본)를 보여 준다.
 * 비교는 같은 장애를 켜 두고 대응을 끈 요청(대조군)과 켠 요청(실험군)을 번갈아 보낸다.
 */
type Trial = { id: string; ms: number; ok: boolean; saved: boolean; ageMs: number };
const TARGET = "/api/market";
// 쉬는 시간은 장애의 멈춤 주기(최대 약 0.7초)보다 길게 둬야 요청이 아무 때나 도착한다.
const MAX_GAP_MS = 800;
// 장애는 60초 뒤 저절로 꺼진다. 도중에 꺼지지 않게 그 전에 다시 켠다.
const REARM_MS = 35000;

export function Defense({
  data,
  send,
  disabled,
  onBusy,
}: {
  data: Diagnostic | null;
  send: (command: Record<string, unknown>) => Promise<void>;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const defended = useDefense();
  const catalog = data?.catalog ?? [];
  const [fault, setFault] = useState("no-response");
  const [repeats, setRepeats] = useState("20");
  const [limit, setLimit] = useState("150");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [runs, setRuns] = useState<DefenseRun[]>([]);
  useEffect(() => {
    let mounted = true;
    request<{ runs: DefenseRun[] }>("/api/lab/defenses")
      .then((list) => mounted && setRuns(list.runs))
      .catch((failure: unknown) => {
        if (mounted)
          setError(failure instanceof Error ? failure.message : "비교 기록을 못 불러옴");
      });
    return () => {
      mounted = false;
    };
  }, []);
  // 고른 장애의 가장 최근 결과.
  const result = runs.findLast((item) => item.fault === fault) ?? null;

  const run = async () => {
    const n = Math.min(50, Math.max(1, Math.round(Number(repeats) || 20)));
    const limitMs = Math.max(20, Number(limit) || 150);
    const wasControlled = Boolean(data?.controlled);
    let hidden = document.hidden;
    setError("");
    setBusy("준비 중");
    onBusy(true);
    setLiveSuspended(true);
    try {
      await send({ type: "release" });
      await send({ type: "measure", enabled: true });
      await pause(500);
      // 장애가 나기 전에 받아 둔 저장본.
      let keptAt = (await probeOnce(TARGET, 5000)).ok ? performance.now() : 0;
      let armedAt = -Infinity;
      const arm = async () => {
        if (performance.now() - armedAt < REARM_MS) return;
        await send({ type: "fault", key: fault, enabled: false });
        await send({ type: "fault", key: fault, enabled: true });
        for (let attempt = 0; attempt < 40; attempt++) {
          if (await isReady(fault)) break;
          await pause(200);
        }
        armedAt = performance.now();
      };
      const offTrials: Trial[] = [];
      const onTrials: Trial[] = [];
      for (let index = 0; index < n; index++) {
        setBusy(`${index + 1}/${n}`);
        hidden ||= document.hidden;
        await arm();
        const plain = async () => {
          await pause(Math.random() * MAX_GAP_MS);
          offTrials.push({ ...(await probeOnce(TARGET, 15000)), saved: false, ageMs: 0 });
        };
        const guarded = async () => {
          await pause(Math.random() * MAX_GAP_MS);
          const answer = await probeOnce(TARGET, limitMs);
          const saved = !answer.ok && keptAt > 0;
          if (answer.ok) keptAt = performance.now();
          onTrials.push({
            id: answer.id,
            ms: answer.ms,
            ok: answer.ok || saved,
            saved,
            ageMs: saved ? performance.now() - keptAt : 0,
          });
        };
        // 어느 쪽을 먼저 보낼지도 무작위로 정한다.
        for (const once of Math.random() < 0.5 ? [plain, guarded] : [guarded, plain])
          await once();
      }
      if (!(await isReady(fault))) throw new Error("도중에 장애가 꺼져 결과를 버렸습니다.");
      // 브라우저 기록이 서버에 도착할 시간을 둔다.
      await pause(300);
      const saved = await request<{ run: DefenseRun }>("/api/lab/defenses", {
        fault,
        target: TARGET,
        limitMs,
        off: offTrials,
        on: onTrials,
        hidden,
      });
      setRuns((list) => [...list, saved.run]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "비교 실패");
    } finally {
      await send({ type: "fault", key: fault, enabled: false });
      if (!wasControlled) await send({ type: "measure", enabled: false });
      setLiveSuspended(false);
      setBusy("");
      onBusy(false);
    }
  };

  const spoiled = result
    ? [
        result.foreign && `섞인 다른 요청 ${number(result.foreign, 0)}건`,
        result.mismatched && `장애 상태가 어긋난 요청 ${number(result.mismatched, 0)}건`,
        result.hidden && "창이 가려진 채 측정",
      ].filter(Boolean)
    : [];
  const rows: [string, (side: DefenseSide) => string][] = [
    ["쓸 수 있었던 요청", (side) => `${side.ok} / ${side.count}`],
    ["그중 저장본", (side) => `${side.saved}건`],
    ["몇 초 전 데이터 (평균)", (side) => formatMs(side.ageMs)],
    ["사용자 대기 (평균)", (side) => formatMs(side.meanMs)],
  ];
  return (
    <section className="verify">
      <button
        className={`fault-card wide ${defended ? "on" : ""}`}
        role="switch"
        aria-checked={defended}
        onClick={() => setDefense(!defended)}
      >
        <span className="fault-top">
          <b>저장본 보여주기</b>
          <span className="switch" aria-hidden="true">
            <i />
          </span>
        </span>
        <span className="fault-do">실패하면 직전에 받은 데이터를 대신 표시</span>
      </button>

      <h3 className="sub">대응 전후 비교</h3>
      <fieldset disabled={disabled}>
        <div className="fields">
          <label>
            켤 장애
            <select value={fault} onChange={(event) => setFault(event.target.value)}>
              {catalog.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            요청 수
            <input
              type="number"
              min="1"
              max="50"
              value={repeats}
              onChange={(event) => setRepeats(event.target.value)}
            />
          </label>
          <label>
            한도 (ms)
            <input
              type="number"
              min="20"
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
            />
          </label>
        </div>
      </fieldset>
      <button className="measure-run-btn" onClick={run} disabled={disabled || !data}>
        {busy || "비교 시작"}
      </button>
      {error && <p className="alert">{error}</p>}
      {result && !busy && (
        <section className="compare inline">
          <table>
            <thead>
              <tr>
                <th>{result.label}</th>
                <th>
                  대응 끔<small>대조군</small>
                </th>
                <th className="on">
                  대응 켬<small>실험군</small>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([name, read]) => (
                <tr key={name}>
                  <th>{name}</th>
                  <td>{read(result.off)}</td>
                  <td>{read(result.on)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {spoiled.length > 0 && <p className="alert">{spoiled.join(", ")}</p>}
          <p className="muted">
            {startedText(result.at)} · 한도 {number(result.limitMs, 0)}ms. 그 안에 답이 없거나
            깨졌으면 저장본을 표시.
          </p>
        </section>
      )}
    </section>
  );
}
