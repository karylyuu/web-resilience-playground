import { number } from "./api";
import type { Environment, Feature, RequestSample, Transition, Verdict } from "./types";

/** Friendly names for the routes people see in the lab. */
const routeNames: Record<string, string> = {
  "/api/pulse": "연결 확인",
  "/api/feed": "뉴스",
  "/api/search": "검색",
  "/api/market": "시세·환율",
  "/api/community": "카페",
  "/api/auth/login": "로그인",
  "/api/auth/logout": "로그아웃",
  "/api/assets/cover.svg": "이미지",
  "/api/assets/portal.css": "스타일(CSS)",
  "/api/sections": "분야별 뉴스",
  "/api/tech": "테크 뉴스",
  "/api/popular": "개발자 인기글",
  "/api/weather": "날씨",
  "/api/assets/img": "기사 이미지",
};
export function routeName(route: string) {
  const path = route.includes(" ") ? route.split(" ").slice(1).join(" ") : route;
  if (routeNames[path]) return routeNames[path];
  if (path.startsWith("/api/community/")) return "카페 글 반응";
  return path;
}

/** 시간. 1초 미만은 ms, 그 이상은 초. */
export function formatMs(value: number | null | undefined) {
  if (value === null || value === undefined) return "—";
  if (value >= 1000) return `${number(value / 1000, 1)}초`;
  if (value >= 10) return `${number(value, 0)}ms`;
  return `${number(value, 1)}ms`;
}

/** 탐지기의 답. 장애와 같은 이름을 써서 켠 것과 바로 비교한다. */
export const verdictNames: Record<Verdict, string> = {
  normal: "정상",
  "no-response": "API 중단",
  "visible-error": "서버 오류",
  "hidden-mistake": "데이터 손상",
  "visible-latency": "처리 지연",
  "cpu-latency": "CPU 과부하",
  "memory-latency": "메모리 과부하",
  "hidden-latency": "원인 미상 지연",
  unknown: "기록 없음",
};
/** 문제로 본 답인가. */
export const isProblem = (verdict: Verdict) =>
  verdict !== "normal" && verdict !== "unknown";
/** 사용자가 내용을 쓰지 못한 답인가. */
export const unusable = (verdict: Verdict) =>
  verdict === "no-response" ||
  verdict === "visible-error" ||
  verdict === "hidden-mistake";

/** 서버가 멈춘 시간과 이유. 거의 없으면 0ms. */
export function stallText(cpuMs: number | null, memoryMs: number | null) {
  const cpu = cpuMs ?? 0;
  const memory = memoryMs ?? 0;
  if (cpu + memory < 1) return "0ms";
  return cpu >= memory ? `${formatMs(cpu)} (계산)` : `${formatMs(memory)} (메모리 정리)`;
}

/** 메모리는 어디서나 GB 하나로 쓴다. */
export const gigabytes = (mib: number | null | undefined, digits = 1) =>
  mib === null || mib === undefined ? "—" : `${number(mib / 1024, digits)}GB`;

/** 받침에 맞는 조사. josa("중단", "을", "를") = "을" */
export function josa(word: string, withFinal: string, without: string) {
  const code = word.charCodeAt(word.length - 1) - 0xac00;
  return code >= 0 && code <= 11171 && code % 28 ? withFinal : without;
}

/** 패널에서 다루는 요청: 이미지·스타일과 브라우저가 취소한 것은 뺀다. */
export const isService = (item: RequestSample) =>
  !item.route.startsWith("/api/assets") && item.outcome !== "cancelled";
export const average = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** 이어진 같은 문제를 하나로 묶은 탐지 기록. */
export type Incident = {
  verdict: Verdict;
  from: number;
  to: number;
  requests: RequestSample[];
  /** 장애를 켠 뒤 첫 탐지까지 걸린 시간(ms). 장애가 꺼진 상태면 null. */
  afterMs: number | null;
};
const SAME_INCIDENT_MS = 6000;
/** 최근 것부터. 건수는 묶인 요청 수와 항상 같다. */
export function incidentsOf(requests: RequestSample[], transitions: Transition[]) {
  const list: Incident[] = [];
  for (const item of requests) {
    if (!isService(item) || !isProblem(item.verdict)) continue;
    const at = Date.parse(item.endedAt);
    const open = list.findLast(
      (entry) => entry.verdict === item.verdict && at - entry.to <= SAME_INCIDENT_MS,
    );
    if (open) {
      open.requests.push(item);
      open.to = Math.max(open.to, at);
      continue;
    }
    const switched = transitions.findLast((entry) => Date.parse(entry.at) <= at);
    list.push({
      verdict: item.verdict,
      from: at,
      to: at,
      requests: [item],
      afterMs: switched?.faults.length ? at - Date.parse(switched.at) : null,
    });
  }
  return list.reverse();
}

/** 이 주소가 그 기능에 속하는가(backend/features.ts와 같다). */
export const inScope = (scope: string, route: string) =>
  route === scope ||
  route.startsWith(`${scope}/`) ||
  (scope === "/api/feed" && route === "/api/search");

/** 장애를 켠 동안 일곱 기능이 각각 어떻게 됐는가. 켠 적이 없으면 null. */
export function reachOf(requests: RequestSample[], features: Feature[]) {
  const usable = requests.filter(
    (item) => isService(item) && item.phase !== "mixed" && item.waitMs !== null,
  );
  const last = usable.findLast((item) => item.faults.length);
  if (!last) return null;
  const during = usable.filter((item) => item.segment === last.segment);
  const rows = features.map((feature) => {
    const items = during.filter((item) => inScope(feature.path, item.route));
    const problems = items.filter((item) => isProblem(item.verdict));
    const failed = items.filter((item) => unusable(item.verdict)).length;
    return {
      ...feature,
      count: items.length,
      problems: problems.length,
      failed,
      waitMs: average(items.map((item) => item.waitMs!)),
      /** 장애를 이 기능에 직접 걸었는가. */
      direct: last.faults.some((key) => {
        const scope = last.scopes[key];
        return !scope || scope === feature.path;
      }),
    };
  });
  return {
    faults: last.faults,
    scopes: last.scopes,
    rows,
    reached: rows.filter((row) => row.problems > 0).length,
  };
}

/** 장애를 끈 동안과 켠 동안의 요청을 나눈다(전환 중에 걸친 요청은 뺀다). */
export function compareSides(requests: RequestSample[]) {
  const usable = requests.filter(
    (item) => isService(item) && item.phase !== "mixed" && item.waitMs !== null,
  );
  const on = usable.filter((item) => item.applied.length);
  const last = on.at(-1);
  // 한 기능에만 걸었으면 끈 쪽도 그 기능의 요청만 본다.
  const scopes = last ? last.faults.map((key) => last.scopes[key]) : [];
  const near = (item: RequestSample) =>
    !scopes.length ||
    scopes.some((scope) => !scope || inScope(scope, item.route));
  const summarize = (items: RequestSample[]) => ({
    count: items.length,
    waitMs: average(items.map((item) => item.waitMs!)),
    serverMs: average(items.map((item) => item.durationMs)),
    cpuStallMs: average(items.map((item) => item.cpuStallMs)),
    memoryStallMs: average(items.map((item) => item.memoryStallMs)),
    failed: items.filter((item) => unusable(item.verdict)).length,
    serverProblems: items.filter((item) => item.serverProblem).length,
    problems: items.filter((item) => isProblem(item.verdict)),
  });
  return {
    off: summarize(usable.filter((item) => !item.faults.length && near(item)).slice(-60)),
    on: last
      ? {
          faults: last.faults,
          scopes: last.scopes,
          ...summarize(on.filter((item) => item.segment === last.segment)),
        }
      : null,
  };
}

/** 실험을 시작한 때. 11. 25. 19:33 */
export const startedText = (at: string) =>
  new Date(at).toLocaleString("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

/** 실험한 PC. */
export const environmentText = (pc: Environment) =>
  [
    pc.cpu,
    `${pc.cores}코어`,
    `메모리 ${gigabytes(pc.memoryMiB)}`,
    pc.system,
    `Node ${pc.node}`,
    pc.container ? "Docker" : "",
  ]
    .filter(Boolean)
    .join(" · ");
