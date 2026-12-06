import { useState } from "react";
import {
  labCommand,
  number,
  setDefense,
  time,
  useDefense,
  useLostBrowserEvents,
} from "./api";
import { Defense } from "./Defense";
import { Experiment } from "./Experiment";
import { Faults } from "./Faults";
import { Impact } from "./Impact";
import { Report } from "./Report";
import { Resources } from "./Resources";
import type { Diagnostic, Fault } from "./types";
import "./lab.css";

const tabs = [
  ["faults", "장애 켜기"],
  ["experiment", "반복 실험"],
  ["defense", "대응"],
] as const;
const kinds = [
  ["detect", "탐지"],
  ["impact", "영향 범위"],
] as const;

export function Lab({
  data,
  error,
  delayMs,
}: {
  data: Diagnostic | null;
  error: string;
  delayMs: number | null;
}) {
  // 스위치는 누르는 즉시 바뀌고, 서버 상태가 뒤따라온다.
  const [switching, setSwitching] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [experimenting, setExperimenting] = useState(false);
  const [message, setMessage] = useState("");
  const [reportOpen, setReportOpen] = useState(false);
  const [tab, setTab] = useState<(typeof tabs)[number][0]>("faults");
  const [scope, setScope] = useState("");
  const [kind, setKind] = useState<(typeof kinds)[number][0]>("detect");
  const lostBrowserEvents = useLostBrowserEvents();
  const defended = useDefense();

  // 명령은 실험용 WebSocket으로 보낸다. 서비스 요청이 막혀 있어도 동작한다.
  const send = async (command: Record<string, unknown>) => {
    setMessage("");
    try {
      const reply = await labCommand(command);
      if (reply.status >= 400) setMessage(reply.body.message ?? "요청 거절");
    } catch (failure) {
      setMessage(failure instanceof Error ? failure.message : "요청 실패");
    }
  };
  const scopeFor = (key: string, where: string) =>
    data?.catalog.find((fault) => fault.key === key)?.scopable && where ? where : null;
  const toggle = async (key: string, enabled: boolean) => {
    setSwitching((value) => ({ ...value, [key]: enabled }));
    await send({ type: "fault", key, enabled, scope: scopeFor(key, scope) });
    setSwitching(({ [key]: _done, ...rest }) => rest);
  };
  // 켜 둔 채 기능을 바꾸면 그 기능으로 옮겨 건다.
  const changeScope = async (where: string) => {
    setScope(where);
    for (const fault of data?.catalog ?? [])
      if (fault.scopable && fault.enabled)
        await send({
          type: "fault",
          key: fault.key,
          enabled: true,
          scope: scopeFor(fault.key, where),
        });
  };
  const runAction = async (type: "release" | "run") => {
    setBusy(true);
    await send({ type });
    setBusy(false);
  };
  const exportReport = async (scope: string) => {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/lab/export?scope=${scope}`, {
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error("엑셀 생성 실패");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `resilience-${new Date().toISOString().replace(/[:.]/g, "-")}.xlsx`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      setMessage(failure instanceof Error ? failure.message : "저장 실패");
    } finally {
      setBusy(false);
    }
  };
  const elsewhere = Boolean(data?.experimenting) && !experimenting;
  const locked = experimenting || elsewhere;
  const isOn = (fault: Fault) => switching[fault.key] ?? fault.enabled;
  const anyOn = data?.catalog.some(isOn) ?? false;
  const link = error
    ? "끊김"
    : delayMs === null
      ? "연결 중"
      : `실시간 ${number(delayMs, delayMs < 10 ? 1 : 0)}ms`;

  return (
    <aside className="lab">
      <div className="lab-heading">
        <h2>장애 실험</h2>
        <span className={`link-state ${error ? "offline" : ""}`}>
          <i />
          {link}
        </span>
      </div>
      {(error || message) && (
        <p className="alert" role="alert">
          {error ? `${error} (마지막 수신 ${time(data?.capturedAt)})` : message}
        </p>
      )}
      {lostBrowserEvents > 0 && (
        <p className="alert" role="status">
          기록 전송 실패 {lostBrowserEvents}건
        </p>
      )}
      {elsewhere && (
        <p className="alert" role="status">
          실험 중인 다른 창이 있음
        </p>
      )}
      {defended && (
        <p className="alert fixed-data">
          저장본 보여주기 켜짐
          <button onClick={() => setDefense(false)}>끄기</button>
        </p>
      )}
      {data?.controlled && !locked && (
        <p className="alert fixed-data">
          외부 데이터 고정 중
          <button onClick={() => send({ type: "measure", enabled: false })}>해제</button>
        </p>
      )}

      <Resources data={data} />
      <div className="lab-tabs">
        {tabs.map(([key, name]) => (
          <button
            key={key}
            className={tab === key ? "active" : ""}
            onClick={() => setTab(key)}
          >
            {name}
          </button>
        ))}
      </div>
      {tab === "faults" && (
        <Faults
          data={data}
          offline={Boolean(error) || locked}
          isOn={isOn}
          pending={(key) => key in switching}
          scope={scope}
          onScope={changeScope}
          onToggle={toggle}
          onRelease={() => runAction("release")}
        />
      )}
      {/* 실험은 다른 탭을 봐도 계속 진행된다. */}
      <div hidden={tab !== "experiment"}>
        <div className="lab-tabs kinds-tabs">
          {kinds.map(([key, name]) => (
            <button
              key={key}
              className={kind === key ? "active" : ""}
              onClick={() => setKind(key)}
            >
              {name}
            </button>
          ))}
        </div>
        <div hidden={kind !== "detect"}>
          <Experiment
            data={data}
            disabled={locked}
            onBusy={setExperimenting}
            onExport={() => exportReport("current")}
          />
        </div>
        <div hidden={kind !== "impact"}>
          <Impact
            data={data}
            disabled={locked}
            onBusy={setExperimenting}
            onExport={() => exportReport("current")}
          />
        </div>
      </div>
      <div hidden={tab !== "defense"}>
        <Defense
          data={data}
          send={send}
          disabled={locked}
          onBusy={setExperimenting}
        />
      </div>
      <div className="lab-footer">
        <button
          onClick={() => runAction("run")}
          disabled={busy || anyOn || locked}
        >
          새 기록
        </button>
        <button onClick={() => exportReport("current")} disabled={busy || !data}>
          엑셀 저장
        </button>
        <button onClick={() => setReportOpen(true)}>상세 진단</button>
      </div>
      {reportOpen && (
        <Report
          data={data}
          busy={busy}
          onClose={() => setReportOpen(false)}
          onExport={exportReport}
        />
      )}
    </aside>
  );
}
