import { useState } from "react";
import { number, time } from "./api";
import { average, formatMs, gigabytes, isProblem, routeName, unusable, verdictNames } from "./phases";
import { TimeChart } from "./TimeChart";
import type { Band } from "./TimeChart";
import type { Diagnostic, RequestSample } from "./types";

const WINDOW_SECONDS = 180;
const BLUE = "var(--chart-1)";
const ORANGE = "var(--chart-2)";

const waitsOf = (items: RequestSample[]) =>
  items.map((item) => item.waitMs).filter((value): value is number => value !== null);

/** 상세 진단: 최근 3분의 요청과 PC, 장애별 비교. */
export function Report({
  data,
  busy,
  onClose,
  onExport,
}: {
  data: Diagnostic | null;
  busy: boolean;
  onClose: () => void;
  onExport: (scope: string) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!data) return null;
  const end = Date.parse(data.capturedAt);
  const start = end - WINDOW_SECONDS * 1000;
  const label = (key: string) =>
    data.catalog.find((item) => item.key === key)?.label ?? key;
  const changes = [...data.transitions].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const bands: Band[] = changes
    .map((item, index) => ({
      from: Date.parse(item.at),
      to: changes[index + 1] ? Date.parse(changes[index + 1].at) : end,
      label: item.faults.map(label).join(" + "),
    }))
    .filter((band) => band.label && band.to > start && band.from < end)
    // 반복 테스트는 같은 장애를 짧게 껐다 켠다. 이어진 것은 한 구간으로 묶는다.
    .reduce<Band[]>((list, band) => {
      const last = list.at(-1);
      if (last && last.label === band.label && band.from - last.to < 4000) last.to = band.to;
      else list.push({ ...band });
      return list;
    }, []);

  const seen = data.requests.filter((item) => item.outcome !== "cancelled");
  const recent = seen.filter((item) => Date.parse(item.endedAt) >= start);
  const problems = recent.filter((item) => isProblem(item.verdict));
  const kinds = [...new Set(problems.map((item) => item.verdict))].map((verdict) => ({
    verdict,
    count: problems.filter((item) => item.verdict === verdict).length,
  }));
  // 고르지 않았으면 최근 3분에 요청이 가장 많았던 기능을 보여 준다.
  const tally = new Map<string, number>();
  for (const item of recent)
    if (!item.route.startsWith("/api/assets"))
      tally.set(`${item.method} ${item.route}`, (tally.get(`${item.method} ${item.route}`) ?? 0) + 1);
  const route =
    picked ?? [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "GET /api/market";
  const chosen = recent.filter((item) => `${item.method} ${item.route}` === route);
  const usable = chosen.filter((item) => !unusable(item.verdict) && item.waitMs !== null);
  const routes = [
    ...new Set([
      ...seen
        .filter((item) => !item.route.startsWith("/api/assets"))
        .map((item) => `${item.method} ${item.route}`),
    ]),
  ];
  const resources = data.resources.filter((item) => Date.parse(item.at) >= start);

  // 장애별로 모아 본 표. 같은 요청의 사용자 쪽과 서버 쪽을 나란히 둔다.
  const groups = new Map<string, RequestSample[]>();
  for (const item of seen) {
    if (item.phase === "mixed" || item.route.startsWith("/api/assets")) continue;
    const name = !item.faults.length
      ? "장애 없음"
      : item.applied.map(label).join(" + ") || "장애가 다른 기능에만 걸림";
    groups.set(name, [...(groups.get(name) ?? []), item]);
  }
  const rows = [...groups.entries()]
    .sort(([a], [b]) => Number(b === "장애 없음") - Number(a === "장애 없음"))
    .map(([name, items]) => {
      const answers = new Map<string, number>();
      for (const item of items)
        if (item.verdict !== "unknown")
          answers.set(verdictNames[item.verdict], (answers.get(verdictNames[item.verdict]) ?? 0) + 1);
      return {
        name,
        count: items.length,
        wait: average(waitsOf(items)),
        server: average(items.map((item) => item.durationMs)),
        failed: items.filter((item) => unusable(item.verdict)).length,
        answers: [...answers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3),
      };
    });
  const longest = Math.max(1, ...rows.map((row) => Math.max(row.wait ?? 0, row.server ?? 0)));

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
        aria-label="상세 진단"
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
      >
        <div className="report-heading">
          <h2>상세 진단</h2>
          <button autoFocus aria-label="닫기" onClick={onClose}>
            닫기
          </button>
        </div>

        <div className="stat-row">
          <div>
            <small>최근 3분 요청</small>
            <b>{number(recent.length, 0)}건</b>
          </div>
          <div>
            <small>사용자 대기 (평균)</small>
            <b>{formatMs(average(waitsOf(recent)))}</b>
          </div>
          <div>
            <small>서버 기록 (평균)</small>
            <b>{formatMs(average(recent.map((item) => item.durationMs)))}</b>
          </div>
          <div className={problems.length ? "bad" : ""}>
            <small>문제로 본 요청</small>
            <b>{number(problems.length, 0)}건</b>
          </div>
        </div>
        <p className="report-say">
          {kinds.length
            ? `찾은 문제: ${kinds
                .sort((a, b) => b.count - a.count)
                .map((kind) => `${verdictNames[kind.verdict]} ${kind.count}건`)
                .join(", ")}`
            : "최근 3분 동안 찾은 문제 없음"}
        </p>

        <div className="report-row">
          <h3>기능별 걸린 시간</h3>
          <select
            aria-label="기능"
            value={route}
            onChange={(event) => setPicked(event.target.value)}
          >
            {routes.map((item) => (
              <option key={item} value={item}>
                {routeName(item)}
              </option>
            ))}
          </select>
        </div>
        <TimeChart
          title={routeName(route)}
          start={start}
          end={end}
          bands={bands}
          format={(value) => (value >= 1000 ? `${number(value / 1000, 1)}초` : `${number(value, 0)}ms`)}
          lines={[
            {
              key: "wait",
              name: "사용자 대기",
              color: BLUE,
              points: usable.map((item) => ({ at: Date.parse(item.endedAt), value: item.waitMs! })),
            },
            {
              key: "server",
              name: "서버 기록",
              color: ORANGE,
              points: usable.map((item) => ({
                at: Date.parse(item.endedAt),
                value: item.durationMs,
              })),
            },
          ]}
          marks={chosen
            .filter((item) => unusable(item.verdict))
            .map((item) => ({ at: Date.parse(item.endedAt), label: verdictNames[item.verdict] }))}
          marksName="못 쓴 요청"
        />

        <h3>내 PC</h3>
        <div className="chart-pair">
          <TimeChart
            title="CPU"
            start={start}
            end={end}
            bands={bands}
            max={100}
            height={160}
            format={(value) => `${number(value, 0)}%`}
            lines={[
              {
                key: "all",
                name: "PC 전체",
                color: BLUE,
                points: resources.map((item) => ({
                  at: Date.parse(item.at),
                  value: item.systemCpuPercent,
                })),
              },
              {
                key: "server",
                name: "그중 실험 서버",
                color: ORANGE,
                points: resources.map((item) => ({
                  at: Date.parse(item.at),
                  value: item.cpuPercent / item.cores,
                })),
              },
            ]}
          />
          <TimeChart
            title="메모리"
            start={start}
            end={end}
            bands={bands}
            max={Math.ceil(data.host.memoryTotalMiB / 1024) * 1024}
            height={160}
            format={(value) => gigabytes(value)}
            lines={[
              {
                key: "all",
                name: "PC 전체",
                color: BLUE,
                points: resources.map((item) => ({
                  at: Date.parse(item.at),
                  value: item.systemMemoryUsedMiB,
                })),
              },
              {
                key: "server",
                name: "그중 실험 서버",
                color: ORANGE,
                points: resources.map((item) => ({ at: Date.parse(item.at), value: item.rssMiB })),
              },
            ]}
          />
        </div>

        <h3>장애별 비교</h3>
        <div className="table-scroll">
          <table className="plain-table">
            <thead>
              <tr>
                <th>켜진 장애</th>
                <th>요청</th>
                <th>걸린 시간 (평균)</th>
                <th>못 쓴 요청</th>
                <th>판정</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.name}>
                  <th>{row.name}</th>
                  <td>{number(row.count, 0)}건</td>
                  <td>
                    <PairBars wait={row.wait} server={row.server} max={longest} />
                  </td>
                  <td>
                    {row.failed ? `${number(row.failed, 0)}건` : "없음"}
                  </td>
                  <td>
                    {row.answers.map(([name, count]) => (
                      <span className="answer" key={name}>
                        {name} {number(count, 0)}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <details className="more">
          <summary>{routeName(route)} 최근 요청 20건</summary>
          <div className="table-scroll">
            <table className="plain-table">
              <thead>
                <tr>
                  <th>시각</th>
                  <th>걸린 장애</th>
                  <th>사용자 대기</th>
                  <th>서버 기록</th>
                  <th>판정</th>
                  <th>근거</th>
                </tr>
              </thead>
              <tbody>
                {seen
                  .filter((item) => `${item.method} ${item.route}` === route)
                  .slice(-20)
                  .reverse()
                  .map((item) => (
                    <tr key={item.id}>
                      <td>{time(item.endedAt)}</td>
                      <td>{item.applied.map(label).join(" + ") || "없음"}</td>
                      <td>{formatMs(item.waitMs)}</td>
                      <td>{formatMs(item.durationMs)}</td>
                      <td>{verdictNames[item.verdict]}</td>
                      <td className="reason">{item.reason}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </details>
        <div className="report-actions">
          <button disabled={busy} onClick={() => onExport("current")}>
            이번 기록 엑셀 저장
          </button>
          <button disabled={busy} onClick={() => onExport("session")}>
            서버 켠 뒤 전체 엑셀 저장
          </button>
        </div>
      </section>
    </div>
  );
}

/** 같은 요청을 사용자 쪽과 서버 쪽에서 본 시간. 같은 눈금으로 나란히. */
export function PairBars({
  wait,
  server,
  max,
}: {
  wait: number | null;
  server: number | null;
  max: number;
}) {
  const width = (value: number | null) =>
    value === null ? 0 : Math.max(0.8, Math.min(100, (value / max) * 100));
  return (
    <div className="pair">
      <div>
        <span>사용자</span>
        <i className="wait" style={{ width: `${width(wait) * 0.6}%` }} />
        <b>{formatMs(wait)}</b>
      </div>
      <div>
        <span>서버</span>
        <i className="srv" style={{ width: `${width(server) * 0.6}%` }} />
        <b>{formatMs(server)}</b>
      </div>
    </div>
  );
}
