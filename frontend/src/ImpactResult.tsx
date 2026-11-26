import { number } from "./api";
import { environmentText, formatMs, josa, startedText, unusable } from "./phases";
import type { Feature, ImpactCondition, ImpactFeature, ImpactRun } from "./types";

/** 한 장애의 결과를 말로. 어디에 걸었더니 어디까지 영향이 갔는가. */
function conclusion({ label, scope, summary }: ImpactCondition) {
  const { trials, features } = summary;
  const where = features.find((item) => item.path === scope)?.label;
  const object = `${label}${josa(label, "을", "를")}`;
  const start = where
    ? `${object} ${where}에만 걸고 ${trials}회 반복한 결과,`
    : `${object} 켜고 ${trials}회 반복한 결과,`;
  const hit = features.filter((item) => item.treated.affected * 2 > trials);
  const reached =
    hit.length === features.length
      ? "일곱 기능 모두 영향을 받았습니다."
      : hit.length
        ? `일곱 기능 중 ${hit.length}개(${hit.map((item) => item.label).join(", ")})만 영향을 받았습니다.`
        : "영향을 받은 기능이 없었습니다.";
  return `${start} ${reached} 영향받은 기능을 ${trials}회 중 ${summary.exact}회 정확히 짚었습니다.`;
}

function Cell({ row, trials, breaks }: { row: ImpactFeature; trials: number; breaks: boolean }) {
  const { affected, failed, requests, waitMs } = row.treated;
  if (!trials) return <td>—</td>;
  return (
    <td className={affected ? (breaks ? "fail" : "slow") : ""}>
      <b>{affected ? `영향 ${affected}/${trials}회` : "영향 없음"}</b>
      <small>
        {failed ? `못 쓴 요청 ${failed}/${requests}` : `대기 ${formatMs(waitMs)}`}
      </small>
    </td>
  );
}

export function ImpactResult({
  run,
  runs,
  features,
  onPick,
  onClose,
  onExport,
}: {
  run: ImpactRun;
  runs: ImpactRun[];
  features: Feature[];
  onPick: (id: string) => void;
  onClose: () => void;
  onExport: () => void;
}) {
  const label = (path: string) => features.find((item) => item.path === path)?.label ?? path;
  const trials = run.conditions.flatMap((item) => item.trials);
  const sent = trials.reduce(
    (sum, trial) =>
      sum +
      [...trial.control, ...trial.treated].reduce((all, item) => all + item.requests.length, 0),
    0,
  );
  const clean = run.conditions.reduce((sum, item) => sum + item.summary.clean, 0);
  const notes = [
    {
      name: "섞인 다른 요청",
      count: trials.reduce((sum, trial) => sum + trial.foreign, 0),
      unit: "건",
    },
    {
      name: "장애 상태가 어긋난 요청",
      count: trials
        .flatMap((trial) => [...trial.control, ...trial.treated])
        .flatMap((item) => item.requests)
        .filter((item) => !item.asPlanned).length,
      unit: "건",
    },
    { name: "창이 가려진 채 잰 회", count: trials.filter((trial) => trial.hidden).length, unit: "회" },
  ];
  const spoiled = notes.filter((note) => note.count > 0);
  const columns = run.conditions;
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
        aria-label="영향 범위 실험 결과"
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
      >
        <div className="report-heading">
          <h2>영향 범위 실험 결과</h2>
          <div className="heading-actions">
            <select
              aria-label="지난 실험"
              value={run.id}
              onChange={(event) => onPick(event.target.value)}
            >
              {runs.map((item) => (
                <option key={item.id} value={item.id}>
                  {startedText(item.startedAt)} · {label(item.target)}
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
            <small>API 장애를 건 곳</small>
            <b>{label(run.target)}만</b>
          </div>
          <div>
            <small>자원 부족을 건 곳</small>
            <b>서버 전체</b>
          </div>
          <div>
            <small>반복</small>
            <b>
              {columns.length}가지 × {run.repeats}회
            </b>
          </div>
          <div>
            <small>보낸 요청 (기능마다 {run.perFeature}개)</small>
            <b>{number(sent, 0)}건</b>
          </div>
        </div>

        <h3 className="found-title">기능별 영향</h3>
        <div className="table-scroll">
          <table className="plain-table matrix">
            <thead>
              <tr>
                <th>기능</th>
                {columns.map((item) => (
                  <th key={item.key}>
                    {item.label}
                    <small>{item.scope ? `${label(item.scope)}에만 검` : "서버 전체에 검"}</small>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {features.map((feature) => (
                <tr key={feature.path}>
                  <th>
                    {feature.label}
                    {feature.path === run.target && <small>API 장애를 건 곳</small>}
                  </th>
                  {columns.map((item) => {
                    const row = item.summary.features.find(
                      (entry) => entry.path === feature.path,
                    );
                    return row ? (
                      <Cell
                        key={item.key}
                        row={row}
                        trials={item.summary.trials}
                        breaks={unusable(item.expect)}
                      />
                    ) : (
                      <td key={item.key}>—</td>
                    );
                  })}
                </tr>
              ))}
              <tr className="total">
                <th>영향받은 기능</th>
                {columns.map((item) => (
                  <td key={item.key}>
                    <b>
                      {item.summary.reached}/{features.length}개
                    </b>
                  </td>
                ))}
              </tr>
              <tr>
                <th>영향받은 기능을 정확히 짚은 회</th>
                {columns.map((item) => (
                  <td key={item.key}>
                    <b>
                      {item.summary.exact}/{item.summary.trials}회
                    </b>
                  </td>
                ))}
              </tr>
              <tr>
                <th>장애를 끈 회의 오탐</th>
                {columns.map((item) => (
                  <td key={item.key}>
                    <b>
                      {item.summary.trials - item.summary.clean}/{item.summary.trials}회
                    </b>
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
        <ul className="impact-says">
          {columns
            .filter((item) => item.summary.trials)
            .map((item) => (
              <li key={item.key}>{conclusion(item)}</li>
            ))}
        </ul>

        <details className="more">
          <summary>측정 조건</summary>
          <table className="plain-table">
            <tbody>
              <tr>
                <th>측정 PC</th>
                <td>{environmentText(run.environment)}</td>
              </tr>
              {columns.map((item) => (
                <tr key={item.key}>
                  <th>{item.label}의 세기</th>
                  <td>{item.strength}</td>
                </tr>
              ))}
              <tr>
                <th>영향받음</th>
                <td>그 기능의 요청 {run.perFeature}개 중 같은 문제가 2개 이상</td>
              </tr>
              <tr>
                <th>정확히 짚음</th>
                <td>영향받았다고 판정한 기능이 장애를 건 기능과 모두 같음</td>
              </tr>
              <tr>
                <th>영향받은 기능 수</th>
                <td>절반이 넘는 회에서 영향받은 기능</td>
              </tr>
              <tr>
                <th>장애를 끈 회 중 깨끗한 회</th>
                <td>
                  {clean}/{trials.length}회
                </td>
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
