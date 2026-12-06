import { useState } from "react";
import type { ReactNode } from "react";
import { number, time, useNow } from "./api";
import {
  compareSides,
  formatMs,
  incidentsOf,
  isService,
  reachOf,
  routeName,
  stallText,
  unusable,
  verdictNames,
} from "./phases";
import type { Incident } from "./phases";
import { TimeChart } from "./TimeChart";
import type { Band } from "./TimeChart";
import type { Diagnostic, Fault, RequestSample } from "./types";

const CHART_MS = 60000;

/** 장애를 켜고, 그 결과를 같은 자리에서 본다. */
export function Faults({
  data,
  offline,
  isOn,
  pending,
  scope,
  onScope,
  onToggle,
  onRelease,
}: {
  data: Diagnostic | null;
  offline: boolean;
  isOn: (fault: Fault) => boolean;
  pending: (key: string) => boolean;
  /** API 장애를 걸 기능. 빈 글자면 전체. */
  scope: string;
  onScope: (scope: string) => void;
  onToggle: (key: string, enabled: boolean) => void;
  onRelease: () => void;
}) {
  const catalog = data?.catalog ?? [];
  const groups = [...new Set(catalog.map((fault) => fault.group))];
  const anyOn = catalog.some(isOn);
  const now = useNow(1000, anyOn);
  return (
    <>
      <section className="fault-board">
        {groups.map((group) => (
          <div key={group}>
            <h3>
              {group}
              <small>{catalog.find((fault) => fault.group === group)?.user}</small>
              {catalog.some((fault) => fault.group === group && fault.scopable) ? (
                <select
                  aria-label={`${group}를 걸 기능`}
                  value={scope}
                  disabled={offline}
                  onChange={(event) => onScope(event.target.value)}
                >
                  <option value="">전체 기능</option>
                  {data?.features.map((feature) => (
                    <option key={feature.path} value={feature.path}>
                      {feature.label}만
                    </option>
                  ))}
                </select>
              ) : (
                <em>서버 전체</em>
              )}
            </h3>
            <div className="fault-pair">
              {catalog
                .filter((fault) => fault.group === group)
                .map((fault) => {
                  const on = isOn(fault);
                  return (
                    <button
                      key={fault.key}
                      className={`fault-card ${on ? "on" : ""}`}
                      role="switch"
                      aria-checked={on}
                      disabled={offline || pending(fault.key)}
                      onClick={() => onToggle(fault.key, !on)}
                    >
                      <span className="fault-top">
                        <b>{fault.label}</b>
                        <span className="switch" aria-hidden="true">
                          <i />
                        </span>
                      </span>
                      <span className="fault-do">{fault.action}</span>
                      {on && fault.expiresAt && (
                        <span className="fault-left">
                          {Math.max(0, Math.ceil((fault.expiresAt - now) / 1000))}초 뒤 꺼짐
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
          </div>
        ))}
        <button className="release" disabled={!anyOn || offline} onClick={onRelease}>
          모두 끄기
        </button>
      </section>
      {data && <Reach data={data} />}
      {data && <Compare data={data} />}
      {data && <Incidents data={data} />}
      {data && <LiveChart data={data} />}
    </>
  );
}

const labelsOf = (
  data: Diagnostic,
  faults: string[],
  scopes: Record<string, string> = {},
) =>
  faults
    .map((key) => {
      const label = data.catalog.find((fault) => fault.key === key)?.label ?? key;
      const where = data.features.find((item) => item.path === scopes[key])?.label;
      return where ? `${label} (${where})` : label;
    })
    .join(" + ");

/** 영향 범위: 장애를 켠 동안 일곱 기능이 각각 어떻게 됐는가. */
function Reach({ data }: { data: Diagnostic }) {
  const reach = reachOf(data.requests, data.features);
  if (!reach) return null;
  const state = (row: (typeof reach.rows)[number]) =>
    !row.count
      ? "요청 없음"
      : row.failed
        ? `못 씀 ${row.failed}/${row.count}`
        : row.problems
          ? `느림 ${formatMs(row.waitMs)}`
          : `정상 ${formatMs(row.waitMs)}`;
  return (
    <section className="reach">
      <h3>
        영향 범위
        <small>
          {labelsOf(data, reach.faults, reach.scopes)} · {data.features.length}개 중{" "}
          {reach.reached}개 기능
        </small>
      </h3>
      <ul>
        {reach.rows.map((row) => (
          <li
            key={row.path}
            className={row.failed ? "fail" : row.problems ? "slow" : row.count ? "ok" : ""}
          >
            <b>
              {row.label}
              {row.direct && reach.rows.some((item) => !item.direct) && (
                <em>장애를 건 곳</em>
              )}
            </b>
            <span>{state(row)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

type Side = ReturnType<typeof compareSides>["off"];
function found(side: Side) {
  const counts = new Map<string, number>();
  for (const item of side.problems)
    counts.set(verdictNames[item.verdict], (counts.get(verdictNames[item.verdict]) ?? 0) + 1);
  if (!counts.size) return "정상";
  return (
    <b className="bad">
      {[...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([name, count]) => `${name} ${count}건`)
        .join(", ")}
    </b>
  );
}

/** 대조군(장애 끔)과 실험군(장애 켬)을 나란히. */
function Compare({ data }: { data: Diagnostic }) {
  const { off, on } = compareSides(data.requests);
  const rows: [string, (side: Side) => ReactNode][] = [
    ["사용자 대기", (side) => formatMs(side.waitMs)],
    ["서버 기록", (side) => formatMs(side.serverMs)],
    ["서버가 멈춘 시간", (side) => stallText(side.cpuStallMs, side.memoryStallMs)],
    ["못 쓴 요청", (side) => `${number(side.failed, 0)} / ${number(side.count, 0)}`],
    [
      "서버 기록만 보면",
      (side) =>
        side.serverProblems ? (
          <b className="bad">문제 {number(side.serverProblems, 0)}건</b>
        ) : (
          "정상"
        ),
    ],
    ["두 기록을 비교하면", found],
  ];
  return (
    <section className="compare">
      <table>
        <thead>
          <tr>
            <th />
            <th>
              장애 끔<small>대조군</small>
            </th>
            <th className={on ? "on" : ""}>
              {on ? labelsOf(data, on.faults, on.scopes) : "장애 켬"}
              <small>실험군</small>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, cell], index) => (
            <tr key={name} className={index === 4 ? "split" : ""}>
              <th>{name}</th>
              <td>{off.count ? cell(off) : "—"}</td>
              <td>{on ? cell(on) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function IncidentItem({ incident, first }: { incident: Incident; first: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? first;
  return (
    <li>
      <button
        className="incident-head"
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
      >
        <b>{verdictNames[incident.verdict]}</b>
        <span>{number(incident.requests.length, 0)}건</span>
        <small>
          {time(incident.from)}
          {incident.to - incident.from >= 1000 && ` ~ ${time(incident.to)}`}
          {incident.afterMs !== null &&
            ` · 켜고 ${number(incident.afterMs / 1000, 2)}초 뒤 첫 탐지`}
        </small>
      </button>
      {shown && (
        <ul>
          {[...incident.requests].reverse().map((item) => (
            <li key={item.id}>
              <small>{time(item.endedAt)}</small>
              <span>{routeName(item.route)}</span>
              <em>{item.reason}</em>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Incidents({ data }: { data: Diagnostic }) {
  const incidents = incidentsOf(data.requests, data.transitions);
  return (
    <section className="incidents">
      <h3>탐지 기록</h3>
      {incidents.length ? (
        <ol>
          {incidents.slice(0, 20).map((incident, index) => (
            <IncidentItem
              key={incident.requests[0].id}
              incident={incident}
              first={index === 0}
            />
          ))}
        </ol>
      ) : (
        <p className="muted">없음</p>
      )}
    </section>
  );
}

function LiveChart({ data }: { data: Diagnostic }) {
  const end = Date.parse(data.capturedAt);
  const start = end - CHART_MS;
  const changes = [...data.transitions].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const bands = changes
    .map(
      (item, index): Band => ({
        from: Date.parse(item.at),
        to: changes[index + 1] ? Date.parse(changes[index + 1].at) : end,
        label: labelsOf(data, item.faults, item.scopes),
      }),
    )
    .filter((band) => band.label && band.to > start && band.from < end);
  const recent = data.requests.filter(
    (item) =>
      isService(item) && item.waitMs !== null && Date.parse(item.endedAt) >= start,
  );
  const usable = recent.filter((item) => !unusable(item.verdict));
  const points = (pick: (item: RequestSample) => number) =>
    usable.map((item) => ({ at: Date.parse(item.endedAt), value: pick(item) }));
  return (
    <section className="live-chart">
      <TimeChart
        title="최근 60초"
        start={start}
        end={end}
        height={150}
        bands={bands}
        format={formatMs}
        lines={[
          {
            key: "wait",
            name: "사용자 대기",
            color: "var(--chart-1)",
            points: points((item) => item.waitMs!),
          },
          {
            key: "server",
            name: "서버 기록",
            color: "var(--chart-2)",
            points: points((item) => item.durationMs),
          },
        ]}
        marks={recent
          .filter((item) => unusable(item.verdict))
          .map((item) => ({
            at: Date.parse(item.endedAt),
            label: verdictNames[item.verdict],
          }))}
        marksName="못 쓴 요청"
      />
    </section>
  );
}
