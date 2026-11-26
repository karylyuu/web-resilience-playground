import { useEffect, useRef, useState } from "react";
import { time } from "./api";

export type Point = { at: number; value: number };
export type Line = { key: string; name: string; color: string; points: Point[] };
export type Band = { from: number; to: number; label: string };

// 눈금은 0에서 시작하는 보통 눈금. 1, 2, 5 단위로 끊는다.
function niceMax(value: number) {
  if (value <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (value <= step * unit) return step * unit;
  return 10 * unit;
}

/** 시간에 따른 꺾은선. 장애가 켜진 구간은 바탕색과 이름으로 표시한다. */
export function TimeChart({
  title,
  lines,
  bands,
  start,
  end,
  max,
  format,
  marks = [],
  marksName,
  height = 190,
}: {
  title: string;
  lines: Line[];
  bands: Band[];
  start: number;
  end: number;
  max?: number;
  format: (value: number) => string;
  /** 선으로 그릴 수 없는 것(내용을 쓰지 못한 요청)의 시각. */
  marks?: { at: number; label: string }[];
  marksName?: string;
  height?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(300, Math.round(entry.contentRect.width))),
    );
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const left = 54;
  const right = 14;
  const top = 26;
  const bottom = 24;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const inside = lines.map((line) => ({
    ...line,
    points: line.points.filter((point) => point.at >= start && point.at <= end),
  }));
  const highest = Math.max(0, ...inside.flatMap((line) => line.points.map((p) => p.value)));
  const limit = max ?? niceMax(highest * 1.05);
  const x = (at: number) => left + ((at - start) / (end - start)) * plotWidth;
  const y = (value: number) => top + plotHeight - (Math.min(value, limit) / limit) * plotHeight;
  const seconds = Math.round((end - start) / 1000);
  const every = seconds <= 90 ? 15 : width < 560 ? 60 : 30;
  const ticks = Array.from({ length: Math.floor(seconds / every) + 1 }, (_, i) => i * every);

  const nearest = (line: Line, at: number) => {
    let best: Point | null = null;
    for (const point of line.points)
      if (!best || Math.abs(point.at - at) < Math.abs(best.at - at)) best = point;
    return best && Math.abs(best.at - at) < (end - start) / 12 ? best : null;
  };
  const hoverBand =
    hover === null ? null : bands.find((band) => hover >= band.from && hover <= band.to);
  const hoverMark =
    hover === null
      ? null
      : marks.find((mark) => Math.abs(mark.at - hover) < ((end - start) / plotWidth) * 6);

  return (
    <figure className="time-chart" ref={box}>
      <figcaption>
        <b>{title}</b>
        <span className="keys">
          {lines.map((line) => (
            <span key={line.key}>
              <i style={{ background: line.color }} />
              {line.name}
            </span>
          ))}
          {marksName && (
            <span>
              <i className="mark" />
              {marksName}
            </span>
          )}
          <span>
            <i className="band" />
            장애 켜진 동안
          </span>
        </span>
      </figcaption>
      <div className="plot">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={title}
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const position = ((event.clientX - rect.left) / rect.width) * width;
            const at = start + ((position - left) / plotWidth) * (end - start);
            setHover(at >= start && at <= end ? at : null);
          }}
          onPointerLeave={() => setHover(null)}
        >
          {bands.map((band) => {
            const from = x(Math.max(band.from, start));
            const to = x(Math.min(band.to, end));
            return (
              <g key={`${band.from}-${band.label}`}>
                <rect
                  className="band"
                  x={from}
                  y={top}
                  width={Math.max(2, to - from)}
                  height={plotHeight}
                />
                {to - from > band.label.length * 10.5 && (
                  <text className="band-text" x={from + 4} y={top - 8}>
                    {band.label}
                  </text>
                )}
              </g>
            );
          })}
          {[0, 0.5, 1].map((share) => (
            <g key={share}>
              <line
                className="grid"
                x1={left}
                x2={width - right}
                y1={y(limit * share)}
                y2={y(limit * share)}
              />
              <text className="tick" x={left - 6} y={y(limit * share) + 4} textAnchor="end">
                {format(limit * share)}
              </text>
            </g>
          ))}
          {ticks.map((value) => (
            <text
              key={value}
              className="tick"
              x={x(end - value * 1000)}
              y={height - 7}
              textAnchor={value === 0 ? "end" : value === seconds ? "start" : "middle"}
            >
              {value === 0 ? "지금" : `${value}초 전`}
            </text>
          ))}
          {inside.map((line) => (
            <g key={line.key}>
              <polyline
                className="line"
                style={{ stroke: line.color }}
                points={line.points.map((p) => `${x(p.at)},${y(p.value)}`).join(" ")}
              />
              {line.points.length <= 60 &&
                line.points.map((p) => (
                  <circle
                    key={p.at}
                    className="dot"
                    style={{ fill: line.color }}
                    cx={x(p.at)}
                    cy={y(p.value)}
                    r="3.5"
                  />
                ))}
            </g>
          ))}
          {marks
            .filter((mark) => mark.at >= start && mark.at <= end)
            .map((mark, index) => (
              <g className="cross" key={`${mark.at}-${index}`}>
                <line x1={x(mark.at) - 4} x2={x(mark.at) + 4} y1={top + 4} y2={top + 12} />
                <line x1={x(mark.at) - 4} x2={x(mark.at) + 4} y1={top + 12} y2={top + 4} />
              </g>
            ))}
          {hover !== null && (
            <line
              className="hair"
              x1={x(hover)}
              x2={x(hover)}
              y1={top}
              y2={top + plotHeight}
            />
          )}
        </svg>
        {hover !== null && (
          <div
            className="tip"
            style={
              x(hover) > width / 2
                ? { right: width - x(hover) + 10 }
                : { left: x(hover) + 10 }
            }
          >
            <small>{time(new Date(hover).toISOString())}</small>
            {inside.map((line) => {
              const point = nearest(line, hover);
              return (
                <span key={line.key}>
                  <i style={{ background: line.color }} />
                  {line.name} <b>{point ? format(point.value) : "기록 없음"}</b>
                </span>
              );
            })}
            {hoverMark && <span>{hoverMark.label}</span>}
            <span>{hoverBand ? `켜진 장애: ${hoverBand.label}` : "장애 없음"}</span>
          </div>
        )}
      </div>
    </figure>
  );
}
