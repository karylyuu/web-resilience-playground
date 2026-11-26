import { useEffect, useRef, useState } from "react";
import { number } from "./api";
import {
  environmentText,
  formatMs,
  gigabytes,
  josa,
  stallText,
  startedText,
  unusable,
  verdictNames,
} from "./phases";
import { PairBars } from "./Report";
import type {
  ExperimentCondition,
  ExperimentOutcome,
  ExperimentReading,
  ExperimentRun,
  ExperimentSide,
  ExperimentTrial,
  Fault,
} from "./types";

const outcomeNames: Record<ExperimentOutcome, string> = {
  correct: "탐지",
  missed: "놓침",
  "false-alarm": "오탐",
  misclassified: "다른 원인",
  undecided: "기록 없음",
};
const mean = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const pick = (side: ExperimentSide, key: "waitMs" | "serverMs") =>
  mean(
    side.requests.map((item) => item[key]).filter((value): value is number => value !== null),
  );
const failedOf = (side: ExperimentSide) =>
  side.requests.filter((item) => unusable(item.verdict)).length;
/** 내용을 아예 못 쓰게 하는 장애인가(아니면 느려지게 하는 장애). */
const breaks = (condition: ExperimentCondition) => unusable(condition.expect);

/** 앞보다 늘었는지 줄었는지. 5% 안쪽이면 그대로로 본다. */
function moved(before: number | null, after: number | null) {
  const from = before ?? 0;
  const to = after ?? 0;
  if (Math.abs(to - from) <= Math.max(from, to) * 0.05) return "으로 그대로입니다";
  return to > from ? "으로 늘었습니다" : "으로 줄었습니다";
}

/** 한 장애의 결과를 말로. 무엇을 켜고 몇 회 했더니 무엇이 어떻게 달라졌는가. */
function conclusion({ label, summary, expect }: ExperimentCondition) {
  const { control, treated, trials } = summary;
  const start = `${label}${josa(label, "을", "를")} 켜고 ${trials}회 반복한 결과,`;
  const change = unusable(expect)
    ? `못 쓴 요청이 ${control.requests}건 중 ${control.failed}건에서 ${treated.requests}건 중 ${treated.failed}건${moved(control.failed, treated.failed)}.`
    : `사용자 대기가 ${formatMs(control.waitMs)}에서 ${formatMs(treated.waitMs)}${moved(
        control.waitMs,
        treated.waitMs,
      ).replace("으로", "로")}. 서버 기록은 ${formatMs(control.serverMs)}에서 ${formatMs(treated.serverMs)}로 ${
        (treated.serverMs ?? 0) - (control.serverMs ?? 0) < 10 ? "거의 그대로이고" : "늘었고"
      }, 그동안 서버가 멈춘 시간은 ${stallText(treated.cpuStallMs, treated.memoryStallMs)}입니다.`;
  return `${start} ${change} 서버 기록만 보면 ${trials}회 중 ${summary.serverDetected}회, 두 기록을 비교하면 ${summary.detected}회 찾았습니다.`;
}

// 측정 조건이 흐트러진 흔적. 하나라도 있으면 시간 값을 그대로 믿기 어렵다.
function notesOf(run: ExperimentRun) {
  const trials = run.conditions.flatMap((item) => item.trials);
  const foreign = trials.reduce((sum, trial) => sum + trial.foreign, 0);
  const hidden = trials.filter((trial) => trial.hidden).length;
  const off = trials
    .flatMap((trial) => [...trial.control.requests, ...trial.treated.requests])
    .filter((item) => !item.asPlanned).length;
  return [
    { name: "섞인 다른 요청", count: foreign, unit: "건" },
    { name: "장애 상태가 어긋난 요청", count: off, unit: "건" },
    { name: "창이 가려진 채 잰 회", count: hidden, unit: "회" },
  ];
}

/** 실험하는 동안 PC가 얼마나 바빴는가. 재지 않던 때의 기록이면 비운다. */
function loadRows(load: ExperimentCondition["summary"]["load"]): [string, string, string][] {
  const { control, treated } = load;
  if (control.cpuPercent === null || treated.cpuPercent === null) return [];
  const percent = (value: number | null) => (value === null ? "—" : `${number(value, 0)}%`);
  return [
    ["PC CPU (평균)", percent(control.cpuPercent), percent(treated.cpuPercent)],
    ["실험 서버 메모리 (평균)", gigabytes(control.serverMiB), gigabytes(treated.serverMiB)],
  ];
}

/** 서버에 무엇이 남았는가. 기록은 모든 요청에 남는다. */
function serverLeft(sides: ExperimentSide[]) {
  const requests = sides.flatMap((side) => side.requests);
  const count = (test: (status: number | null) => boolean) =>
    requests.filter((item) => test(item.status)).length;
  return [
    ["성공", count((status) => status !== null && status < 400)] as const,
    ["오류", count((status) => status !== null && status >= 400)] as const,
    ["응답 없음", count((status) => status === null)] as const,
  ]
    .filter(([, found]) => found > 0)
    .map(([name, found]) => `${name} ${number(found, 0)}건`)
    .join(", ");
}

/** 장애별 찾은 횟수: 서버 기록만 보면 / 두 기록을 비교하면. */
function FoundBars({ run }: { run: ExperimentRun }) {
  return (
    <div className="found-bars">
      {run.conditions.map(({ key, label, summary, trials }) => (
        <div key={key}>
          <b>{label}</b>
          <small>
            서버에 남은 기록: {serverLeft(trials.map((trial) => trial.treated))},{" "}
            {formatMs(summary.treated.serverMs)}
          </small>
          {(
            [
              ["srv", "서버 기록만", summary.serverDetected],
              ["wait", "두 기록 비교", summary.detected],
            ] as const
          ).map(([tone, name, count]) => (
            <div className="found-row" key={tone} title={`${label} · ${name} ${count}/${summary.trials}`}>
              <span>{name}</span>
              <div>
                <i
                  className={tone}
                  style={{ width: `${summary.trials ? (count / summary.trials) * 100 : 0}%` }}
                />
              </div>
              <em>{count ? `${count}회 찾음` : "못 찾음"}</em>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function niceMax(value: number) {
  if (value <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (value <= step * unit) return step * unit;
  return 10 * unit;
}

/** 회차마다 대조군과 실험군을 나란히 세운 막대. */
function RepeatChart({ condition }: { condition: ExperimentCondition }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(420);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(260, Math.round(entry.contentRect.width))),
    );
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  const failing = breaks(condition);
  const perTrial = condition.trials[0]?.control.requests.length ?? 1;
  const series: { key: string; name: string; value: (trial: ExperimentTrial) => number }[] =
    failing
      ? [
          { key: "ctl", name: "장애 끔", value: (trial) => failedOf(trial.control) },
          { key: "wait", name: "장애 켬", value: (trial) => failedOf(trial.treated) },
        ]
      : [
          { key: "ctl", name: "사용자 대기, 끔", value: (trial) => pick(trial.control, "waitMs") ?? 0 },
          { key: "wait", name: "사용자 대기, 켬", value: (trial) => pick(trial.treated, "waitMs") ?? 0 },
          { key: "srv", name: "서버 기록, 켬", value: (trial) => pick(trial.treated, "serverMs") ?? 0 },
        ];
  const highest = Math.max(
    ...condition.trials.flatMap((trial) => series.map((item) => item.value(trial))),
  );
  const limit = failing ? perTrial : niceMax(highest);
  const height = 190;
  const left = failing ? 34 : 52;
  const bottom = 24;
  const top = 8;
  const plot = height - top - bottom;
  const slot = (width - left) / Math.max(1, condition.trials.length);
  const bar = Math.min(12, Math.max(2, (slot * 0.72 - 2 * (series.length - 1)) / series.length));
  const y = (value: number) => top + plot - (Math.min(value, limit) / limit) * plot;
  const format = (value: number) => (failing ? `${number(value, 0)}건` : formatMs(value));
  return (
    <figure className="repeat-chart" ref={box}>
      <figcaption>
        <b>{failing ? `회차별 못 쓴 요청 (${perTrial}개 중)` : "회차별 걸린 시간"}</b>
        <span className="keys">
          {series.map((item) => (
            <span key={item.key}>
              <i className={item.key} />
              {item.name}
            </span>
          ))}
        </span>
      </figcaption>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${condition.label} 회차별 결과`}
      >
        {[0, 0.5, 1].map((share) => (
          <g key={share}>
            <line className="grid" x1={left} x2={width} y1={y(limit * share)} y2={y(limit * share)} />
            <text className="tick" x={left - 6} y={y(limit * share) + 4} textAnchor="end">
              {failing ? number(limit * share, 1) : formatMs(limit * share)}
            </text>
          </g>
        ))}
        {condition.trials.map((trial, index) => {
          const center = left + slot * (index + 0.5);
          const start = center - (series.length * bar + (series.length - 1) * 2) / 2;
          return (
            <g
              key={trial.at}
              onPointerEnter={() => setHover(index)}
              onPointerLeave={() => setHover(null)}
            >
              <rect
                className={`hit ${hover === index ? "on" : ""}`}
                x={center - slot / 2}
                y={top}
                width={slot}
                height={plot}
              />
              {series.map((item, at) => {
                const value = item.value(trial);
                const size = Math.max(value > 0 ? 1 : 0, top + plot - y(value));
                return (
                  <rect
                    key={item.key}
                    className={item.key}
                    x={start + at * (bar + 2)}
                    y={top + plot - size}
                    width={bar}
                    height={size}
                    rx={Math.min(2, bar / 3)}
                  />
                );
              })}
              <text className="tick" x={center} y={height - 7} textAnchor="middle">
                {index + 1}회
              </text>
            </g>
          );
        })}
      </svg>
      <p className="repeat-read">
        {hover !== null && condition.trials[hover]
          ? `${hover + 1}회 · ${series
              .map((item) => `${item.name} ${format(item.value(condition.trials[hover]))}`)
              .join(" · ")}`
          : " "}
      </p>
    </figure>
  );
}

function Requests({ side, longest }: { side: ExperimentSide; longest: number }) {
  const line = (item: ExperimentReading) =>
    `${verdictNames[item.verdict]}${item.reason ? ` · ${item.reason}` : ""}`;
  return (
    <ol>
      {side.requests.map((item) => (
        <li key={item.id}>
          <PairBars wait={item.waitMs} server={item.serverMs} max={longest} />
          <small>{line(item)}</small>
        </li>
      ))}
    </ol>
  );
}

function ConditionBlock({
  condition,
  fault,
}: {
  condition: ExperimentCondition;
  fault: Fault | undefined;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const { summary } = condition;
  if (!summary.trials) return null;
  const { control, treated } = summary;
  const trial = open === null ? undefined : condition.trials[open];
  const longest = trial
    ? Math.max(
        100,
        ...[...trial.control.requests, ...trial.treated.requests].map((item) =>
          Math.max(item.waitMs ?? 0, item.serverMs ?? 0),
        ),
      )
    : 0;
  const rows: [string, string, string][] = [
    ["보낸 요청", `${control.requests}건`, `${treated.requests}건`],
    ["사용자 대기 (평균)", formatMs(control.waitMs), formatMs(treated.waitMs)],
    [
      "서버에 남은 기록",
      serverLeft(condition.trials.map((item) => item.control)),
      serverLeft(condition.trials.map((item) => item.treated)),
    ],
    ["서버 기록 (평균)", formatMs(control.serverMs), formatMs(treated.serverMs)],
    [
      "서버가 멈춘 시간 (평균)",
      stallText(control.cpuStallMs, control.memoryStallMs),
      stallText(treated.cpuStallMs, treated.memoryStallMs),
    ],
    ["못 쓴 요청", `${control.failed}건`, `${treated.failed}건`],
    ...loadRows(summary.load),
    [
      "서버 기록만 보고 문제로 본 회",
      `${summary.serverFalseAlarms}/${summary.trials}`,
      `${summary.serverDetected}/${summary.trials}`,
    ],
    [
      "두 기록을 비교해 문제로 본 회",
      `${summary.falseAlarms}/${summary.trials}`,
      `${summary.detected}/${summary.trials}`,
    ],
  ];
  return (
    <section className="condition">
      <header>
        <h3>{condition.label}</h3>
        {fault && (
          <small>
            {fault.when} · {fault.action}
          </small>
        )}
      </header>
      <p className="say">{conclusion(condition)}</p>
      <div className="condition-body">
        <table className="plain-table">
          <thead>
            <tr>
              <th />
              <th>대조군 (장애 끔)</th>
              <th>실험군 (장애 켬)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, off, on], index) => (
              <tr key={name} className={index === rows.length - 2 ? "split" : ""}>
                <th>{name}</th>
                <td>{off}</td>
                <td>{on}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <RepeatChart condition={condition} />
      </div>
      {summary.corruptions.length > 0 && (
        <table className="plain-table kinds">
          <thead>
            <tr>
              <th>손상 종류</th>
              <th>보낸 요청</th>
              <th>서버 기록만</th>
              <th>두 기록 비교</th>
            </tr>
          </thead>
          <tbody>
            {summary.corruptions.map((item) => (
              <tr key={item.label}>
                <th>{item.label}</th>
                <td>{item.requests}건</td>
                <td>{item.serverFound}건 찾음</td>
                <td>{item.found}건 찾음</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="tries" role="group" aria-label="회차별 요청 기록">
        <span>요청 기록</span>
        {condition.trials.map((item, index) => {
          const good = item.control.outcome === "correct" && item.treated.outcome === "correct";
          return (
            <button
              key={item.at}
              className={`${good ? "ok" : "no"} ${open === index ? "open" : ""}`}
              title={`${index + 1}회: 끔 ${verdictNames[item.control.verdict]}, 켬 ${verdictNames[item.treated.verdict]}`}
              onClick={() => setOpen(open === index ? null : index)}
            >
              {index + 1}회
            </button>
          );
        })}
      </div>
      {trial && (
        <div className="trial-detail">
          <div>
            <h4>
              대조군 <small>판정 {verdictNames[trial.control.verdict]}</small>
            </h4>
            <Requests side={trial.control} longest={longest} />
          </div>
          <div>
            <h4>
              실험군{" "}
              <small>
                판정 {verdictNames[trial.treated.verdict]} ({outcomeNames[trial.treated.outcome]})
              </small>
            </h4>
            <Requests side={trial.treated} longest={longest} />
          </div>
        </div>
      )}
    </section>
  );
}

export function ExperimentResult({
  run,
  runs,
  catalog,
  targets,
  onPick,
  onClose,
  onExport,
}: {
  run: ExperimentRun;
  runs: ExperimentRun[];
  catalog: Fault[];
  targets: { path: string; label: string }[];
  onPick: (id: string) => void;
  onClose: () => void;
  onExport: () => void;
}) {
  const sum = (read: (item: ExperimentCondition["summary"]) => number) =>
    run.conditions.reduce((total, item) => total + read(item.summary), 0);
  const tried = sum((item) => item.trials);
  const notes = notesOf(run);
  const spoiled = notes.filter((note) => note.count > 0);
  const targetName = (path: string) =>
    targets.find((item) => item.path === path)?.label ?? path;
  return (
    <div
      className="modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="report dialog report-page"
        role="dialog"
        aria-modal="true"
        aria-label="반복 실험 결과"
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
      >
        <div className="report-heading">
          <h2>반복 실험 결과</h2>
          <div className="heading-actions">
            <select
              aria-label="지난 실험"
              value={run.id}
              onChange={(event) => onPick(event.target.value)}
            >
              {runs.map((item) => (
                <option key={item.id} value={item.id}>
                  {startedText(item.startedAt)} · {targetName(item.target)}
                  {item.completed ? "" : " (중단)"}
                </option>
              ))}
            </select>
            <button onClick={onExport}>엑셀 저장</button>
            <button autoFocus onClick={onClose}>
              닫기
            </button>
          </div>
        </div>

        {spoiled.length > 0 && (
          <p className="alert" role="status">
            {spoiled
              .map((note) => `${note.name} ${number(note.count, 0)}${note.unit}`)
              .join(", ")}
          </p>
        )}
        <div className="stat-row setup">
          <div>
            <small>대조군</small>
            <b>장애 끄고 {run.perTrial}개</b>
          </div>
          <div>
            <small>실험군</small>
            <b>장애 켜고 {run.perTrial}개</b>
          </div>
          <div>
            <small>반복</small>
            <b>
              {run.conditions.length}가지 × {run.repeats}회
            </b>
          </div>
          <div>
            <small>보낸 요청 ({targetName(run.target)})</small>
            <b>{number(sum((item) => item.control.requests + item.treated.requests), 0)}건</b>
          </div>
        </div>

        <div className="headline">
          <div>
            <small>장애를 켠 {tried}회 중 찾은 횟수</small>
            <p>
              <span>
                서버 기록만 <b>{sum((item) => item.serverDetected)}회</b>
              </span>
              <span className="strong">
                두 기록 비교 <b>{sum((item) => item.detected)}회</b>
              </span>
            </p>
          </div>
          <div>
            <small>장애를 끈 {tried}회 중 오탐</small>
            <p>
              <span>
                서버 기록만 <b>{sum((item) => item.serverFalseAlarms)}회</b>
              </span>
              <span className="strong">
                두 기록 비교 <b>{sum((item) => item.falseAlarms)}회</b>
              </span>
            </p>
          </div>
        </div>
        <div className="table-scroll methods">
          <table className="plain-table">
            <thead>
              <tr>
                <th>판단 방식</th>
                <th>보는 것</th>
                <th>문제로 보는 기준</th>
                <th>답</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th>서버 기록만</th>
                <td>서버가 적은 응답 코드, 처리 시간</td>
                <td>응답 없음, 오류 코드, 처리 100ms 이상</td>
                <td>문제인지 아닌지</td>
              </tr>
              <tr>
                <th>두 기록 비교</th>
                <td>서버 기록, 브라우저 기록, 서버가 멈춘 시간</td>
                <td>응답 없음, 오류 코드, 사용자가 못 씀, 100ms 이상 기다림</td>
                <td>문제의 이름</td>
              </tr>
            </tbody>
          </table>
        </div>
        <h3 className="found-title">장애별 찾은 횟수 ({run.repeats}회 중)</h3>
        <FoundBars run={run} />

        {run.conditions.map((condition) => (
          <ConditionBlock
            key={`${run.id}-${condition.key}`}
            condition={condition}
            fault={catalog.find((item) => item.key === condition.key)}
          />
        ))}

        <details className="more">
          <summary>측정 조건</summary>
          <table className="plain-table">
            <tbody>
              {run.environment && (
                <tr>
                  <th>측정 PC</th>
                  <td>{environmentText(run.environment)}</td>
                </tr>
              )}
              {run.conditions.map(
                (item) =>
                  item.strength && (
                    <tr key={item.key}>
                      <th>{item.label}의 세기</th>
                      <td>{item.strength}</td>
                    </tr>
                  ),
              )}
              <tr>
                <th>한 회의 판정</th>
                <td>요청 {run.perTrial}개 중 같은 문제가 2개 이상</td>
              </tr>
              <tr>
                <th>지연 기준</th>
                <td>사용자 대기 100ms 이상</td>
              </tr>
              <tr>
                <th>서버 기록</th>
                <td>서버 프로그램이 남긴 것 (앞단 중계 서버의 기록은 제외)</td>
              </tr>
              <tr>
                <th>데이터 손상</th>
                <td>읽을 수 없음, 필요한 값이 없음, 값의 종류가 다름 (틀린 값은 제외)</td>
              </tr>
              <tr>
                <th>요청을 보낸 시각</th>
                <td>{number((run.perTrial * 300) / 1000, 1)}초 동안 무작위</td>
              </tr>
              {notes.map((note) => (
                <tr key={note.name}>
                  <th>{note.name}</th>
                  <td>
                    {number(note.count, 0)}
                    {note.unit}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </section>
    </div>
  );
}
