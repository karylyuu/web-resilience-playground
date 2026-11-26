import { number } from "./api";
import { gigabytes } from "./phases";
import type { Diagnostic } from "./types";

const modelName = (cpu: string) =>
  cpu
    .replace(/^\d+th Gen /, "")
    .replace(/ @.*$/, "")
    .replace(/ CPU$/, "");

function Row({
  name,
  value,
  server,
  total,
  part,
}: {
  name: string;
  value: string;
  server: string;
  /** PC 전체와 그중 실험 서버의 비율(0~100). */
  total: number;
  part: number;
}) {
  const own = Math.min(total, Math.max(0, part));
  return (
    <div className="pc-row">
      <span>{name}</span>
      <div
        className="meter"
        role="img"
        aria-label={`${name} ${value}, 그중 실험 서버 ${server}`}
      >
        <i className="server" style={{ width: `${own}%` }} />
        <i className="rest" style={{ width: `${Math.max(0, total - own)}%` }} />
      </div>
      <b>{value}</b>
      <small>
        <i /> 실험 서버 {server}
      </small>
    </div>
  );
}

/** 이 서버가 실행 중인 PC의 CPU와 메모리. CPU는 %, 메모리는 GB. */
export function Resources({ data }: { data: Diagnostic | null }) {
  const latest = data?.resources.at(-1);
  if (!data || !latest) return <section className="pc" />;
  const { host } = data;
  const all = latest.systemMemoryTotalMiB;
  return (
    <section className="pc">
      <h3>
        내 PC
        <small>
          {modelName(host.cpu)} · {host.cores}코어 · {gigabytes(all)}
          {host.container && " · Docker"}
        </small>
      </h3>
      <Row
        name="CPU"
        value={`${number(latest.systemCpuPercent, 0)}%`}
        server={`${number(latest.cpuPercent / latest.cores, 0)}%`}
        total={latest.systemCpuPercent}
        part={latest.cpuPercent / latest.cores}
      />
      <Row
        name="메모리"
        value={gigabytes(latest.systemMemoryUsedMiB)}
        server={gigabytes(latest.rssMiB)}
        total={(100 * latest.systemMemoryUsedMiB) / all}
        part={(100 * latest.rssMiB) / all}
      />
    </section>
  );
}
