import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { shapeProblem } from "./shape";
import type { Diagnostic, RequestSample, ResourceSample, Scope } from "./types";

let currentScope: Partial<Scope> = {};
export function setObservationScope(scope: Scope) {
  currentScope = {
    runId: scope.runId,
    segment: scope.segment,
    phase: scope.phase,
    faults: [...scope.faults],
  };
}

let lostBrowserEvents = 0;
const deliveryListeners = new Set<() => void>();
export function useLostBrowserEvents() {
  return useSyncExternalStore(
    (listener) => {
      deliveryListeners.add(listener);
      return () => {
        deliveryListeners.delete(listener);
      };
    },
    () => lostBrowserEvents,
  );
}

export function recordBrowser(
  kind: string,
  route: string,
  detail: string,
  durationMs: number | null = null,
  requestId: string | null = null,
  scope = currentScope,
) {
  const event = { ...scope, kind, route, detail, durationMs, requestId };
  // The lab socket is not affected by stuck service requests, so use it first.
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "browser", ...event }));
    return;
  }
  void fetch("/api/lab/browser", {
    method: "POST",
    // Still delivered while the page is unloading (reload, navigation).
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  })
    .then((response) => {
      if (!response.ok) throw new Error("관찰 전송 실패");
    })
    .catch(() => {
      // Keep delivery failures local; recursively reporting them would amplify an outage.
      lostBrowserEvents += 1;
      deliveryListeners.forEach((listener) => listener());
    });
}

/*
 * Lab connection: one WebSocket for live state, fault switches and browser
 * records. Browsers allow only ~6 HTTP connections per address, so when a
 * delay fault holds the service's requests, an HTTP "turn off" would wait
 * behind them until the page is reloaded. WebSockets are outside that limit.
 */
let socket: WebSocket | null = null;
let nextCommandId = 1;
type Reply = { status: number; body: { message?: string } & Record<string, unknown> };
const replies = new Map<number, (reply: Reply) => void>();

export async function labCommand(command: Record<string, unknown>): Promise<Reply> {
  if (socket?.readyState === WebSocket.OPEN) {
    const id = nextCommandId++;
    const open = socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        replies.delete(id);
        reject(new Error("실험 서버 응답 없음"));
      }, 5000);
      replies.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      open.send(JSON.stringify({ ...command, id }));
    });
  }
  // Fallback while the socket is reconnecting.
  const path =
    command.type === "fault"
      ? `/api/lab/faults/${String(command.key)}`
      : command.type === "release"
        ? "/api/lab/release"
        : command.type === "measure"
          ? "/api/lab/measure"
          : "/api/lab/runs";
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

// Live fault changes. Every hook that loads data re-requests as soon as the
// fault configuration changes, so the effect shows up without a page refresh.
type Store = { value: number; listeners: Set<() => void> };
const createStore = (): Store => ({ value: 0, listeners: new Set() });
const faultStore = createStore();
// 장애를 바꾼 직후 3초 동안은 화면을 더 자주 다시 받아 변화를 바로 보여 준다.
const QUICK_FOR_MS = 3000;
let faultChangedAt = -Infinity;
function bump(store: Store) {
  store.value += 1;
  store.listeners.forEach((listener) => listener());
}
function useStore(store: Store) {
  return useSyncExternalStore(
    (listener) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    () => store.value,
  );
}
/** Increases whenever any fault is turned on or off. */
export const useFaultRevision = () => useStore(faultStore);

// 서버가 보내는 채널별 revision. 바뀌면 해당 채널 훅만 다시 그린다.
let channelRevisions: Record<string, number> = {};
const revisionListeners = new Set<() => void>();
function setChannelRevisions(next: Record<string, number> | undefined) {
  if (!next) return;
  channelRevisions = next;
  revisionListeners.forEach((listener) => listener());
}
/** 채널의 현재 revision(없으면 0). 서버가 변경을 감지할 때마다 증가. */
export function useChannelRevision(channel?: string) {
  return useSyncExternalStore(
    (listener) => {
      revisionListeners.add(listener);
      return () => {
        revisionListeners.delete(listener);
      };
    },
    () => (channel ? (channelRevisions[channel] ?? 0) : 0),
  );
}

// 반복 실험 중에는 화면 칸들이 요청을 보내지 않게 한다. 같은 주소의 요청이나 연결
// 6개를 채운 요청이 먼저 나가 있으면 실험 요청이 브라우저 안에서 줄을 서고, 서버에
// 안 찍히는 대기가 끼어 판정이 흔들린다.
let suspendedHere = false;
// 다른 창에서 실험 중이어도 멈춘다. 같은 서버를 나눠 쓰기 때문이다.
let suspendedElsewhere = false;
export function setLiveSuspended(value: boolean) {
  suspendedHere = value;
  tellBusy();
}
// 이 창이 실험 중임을 서버에 알린다. 창이 닫히면 서버가 장애와 고정 데이터를 되돌린다.
function tellBusy() {
  if (socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify({ type: "busy", enabled: suspendedHere }));
}
const isSuspended = () => suspendedHere || suspendedElsewhere;

// 상세 진단이 보는 3분 치가 잘리지 않을 만큼.
const KEEP_REQUESTS = 2000;
const KEEP_RESOURCES = 180;
type LabMessage = {
  type: string;
  id?: number;
  at?: number;
  data?: unknown;
  host?: Diagnostic["host"];
  experimenting?: boolean;
} & Reply;

export function useLabStream() {
  const [data, setData] = useState<Diagnostic | null>(null);
  const [error, setError] = useState("");
  // 화면과 실험 서버 사이를 알림 하나가 오가는 데 걸린 시간.
  const [delayMs, setDelayMs] = useState<number | null>(null);
  const lastSegment = useRef<string | null>(null);

  const enter = useCallback((next: Diagnostic) => {
    // 아래에서 다시 보낼 요청이 새 구간을 달고 나가도록 먼저 바꾼다.
    setObservationScope(next);
    setChannelRevisions(next.revisions);
    suspendedElsewhere = next.experimenting;
    // 장애가 바뀌었거나, 켠 장애가 제 세기에 이르렀으면 화면을 바로 다시 받는다.
    const segment = `${next.runId}:${next.segment}:${next.catalog.map((item) => item.ready).join()}`;
    if (
      !isSuspended() &&
      lastSegment.current !== null &&
      lastSegment.current !== segment
    ) {
      faultChangedAt = performance.now();
      bump(faultStore);
    }
    lastSegment.current = segment;
  }, []);

  const receive = useCallback(
    (message: LabMessage) => {
      if (message.type === "lab" || message.type === "change") {
        const next = message.data as Diagnostic;
        enter(next);
        setData((old) => (message.type === "lab" ? next : old && { ...old, ...next }));
      } else if (message.type === "judged") {
        const sample = message.data as RequestSample;
        setData((old) =>
          old && old.runId === sample.runId
            ? {
                ...old,
                capturedAt: sample.endedAt,
                requests: [
                  ...old.requests.filter((item) => item.id !== sample.id),
                  sample,
                ].slice(-KEEP_REQUESTS),
              }
            : old,
        );
      } else if (message.type === "resource") {
        const sample = message.data as ResourceSample;
        const experimenting = message.experimenting ?? false;
        suspendedElsewhere = experimenting;
        setData((old) =>
          old
            ? {
                ...old,
                capturedAt: sample.at,
                host: message.host ?? old.host,
                experimenting,
                resources: [...old.resources, sample].slice(-KEEP_RESOURCES),
              }
            : old,
        );
      }
      setError("");
    },
    [enter],
  );

  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const lost = () => setError("실험 서버 연결 끊김 · 재연결 중");
    // PC 자원은 1초마다 온다. 4초 동안 아무 알림이 없으면 끊긴 것이다.
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (stopped) return;
        lost();
        connect();
      }, 4000);
    };
    const connect = () => {
      clearTimeout(retry);
      socket?.close();
      const scheme = window.location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${scheme}://${window.location.host}/api/lab/ws`);
      socket = ws;
      arm();
      ws.onopen = () => {
        if (suspendedHere) tellBusy();
      };
      ws.onmessage = (event) => {
        arm();
        let message: LabMessage;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message.type === "pong" && message.at !== undefined)
          setDelayMs((performance.now() - message.at) / 2);
        else if (message.type === "reply" && message.id !== undefined) {
          replies.get(message.id)?.(message);
          replies.delete(message.id);
        } else receive(message);
      };
      ws.onclose = () => {
        // Ignore sockets we replaced on purpose.
        if (socket !== ws || stopped) return;
        socket = null;
        lost();
        retry = setTimeout(connect, 1500);
      };
    };
    connect();
    const pinger = setInterval(() => {
      if (socket?.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "ping", at: performance.now() }));
    }, 1000);
    return () => {
      stopped = true;
      clearInterval(pinger);
      clearTimeout(retry);
      clearTimeout(watchdog);
      socket?.close();
      socket = null;
    };
  }, [receive]);

  return { data, error, delayMs };
}

/** 요청이 왜 실패했는지. */
export type FailKind = "unreachable" | "broken" | "status" | "timeout";
export class ApiError extends Error {
  kind: FailKind;
  constructor(kind: FailKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

const UNREADABLE = "깨져서 읽을 수 없음";

export async function api<T>(
  path: string,
  options: RequestInit = {},
  /** 걸린 시간을 알려 준다(성공한 요청만). */
  onTime?: (ms: number) => void,
): Promise<T> {
  const controlled = !path.startsWith("/api/lab");
  const scope = { ...currentScope };
  const id = crypto.randomUUID();
  const start = performance.now();
  let status: number | undefined;
  try {
    const response = await fetch(path, {
      ...options,
      signal: options.signal ?? AbortSignal.timeout(controlled ? 20000 : 10000),
      headers: {
        "Content-Type": "application/json",
        "X-Client-Request-Id": id,
        ...options.headers,
      },
    });
    status = response.status;
    if (response.status === 204) {
      if (controlled)
        recordBrowser(
          "data-received",
          path,
          "HTTP 204 · 요청 완료",
          performance.now() - start,
          id,
          scope,
        );
      return undefined as T;
    }
    let data: T & { message?: string };
    try {
      data = await response.json();
    } catch (failure) {
      // Cancelled while reading the body: a cancellation, not broken data.
      if (failure instanceof DOMException && failure.name === "AbortError")
        throw failure;
      // 받는 도중 연결이 끊긴 것은 데이터 문제가 아니다.
      if (failure instanceof TypeError) throw failure;
      // 성공 응답인데 읽지 못한 것만 데이터 문제다.
      throw response.ok
        ? new ApiError("broken", UNREADABLE)
        : new ApiError("status", `서버 오류 (${status})`);
    }
    if (!response.ok)
      throw new ApiError("status", data.message ?? `서버 오류 (${response.status})`);
    // 읽히더라도 화면에 필요한 값이 없거나 종류가 다르면 쓸 수 없다.
    const problem = options.method ? null : shapeProblem(path, data);
    if (problem) throw new ApiError("broken", problem);
    onTime?.(performance.now() - start);
    if (controlled)
      recordBrowser(
        "data-received",
        path,
        `HTTP ${status} · JSON 해석 완료`,
        performance.now() - start,
        id,
        scope,
      );
    return data;
  } catch (caught) {
    const error =
      caught instanceof TypeError
        ? new ApiError("unreachable", "API에 연결할 수 없음")
        : caught instanceof DOMException && caught.name === "TimeoutError"
          ? new ApiError("timeout", "20초 동안 응답 없음")
          : caught;
    const message = error instanceof Error ? error.message : "요청 실패";
    // Leaving the page, reloading or a fault switch re-requesting cancels the
    // old request. That is the browser's choice, not a service failure.
    const cancelled =
      error instanceof DOMException && error.name === "AbortError";
    if (controlled && cancelled)
      recordBrowser(
        "request-cancelled",
        path,
        "화면 이동·새로고침으로 브라우저가 취소",
        performance.now() - start,
        id,
        scope,
      );
    else if (controlled)
      recordBrowser(
        "request-error",
        path,
        status ? message : `응답 없음: ${message}`,
        performance.now() - start,
        id,
        scope,
      );
    throw error;
  }
}

/**
 * 반복 실험용 요청 하나. 요청 ID를 직접 만들어 헤더로 보내고, 브라우저가 실제로
 * 기다린 시간과 데이터를 쓸 수 있었는지를 같은 ID로 서버에 기록한다. 서버는 이
 * ID로 자기 기록과 짝지어 판정한다.
 */
export async function probe(path: string, timeoutMs = 15000) {
  const id = crypto.randomUUID();
  const scope = { ...currentScope };
  const start = performance.now();
  try {
    const response = await fetch(path, {
      // 같은 주소의 요청이 먼저 나가 있으면 브라우저가 캐시 때문에 차례로 보낸다.
      // 그 대기가 측정에 끼지 않게 캐시를 거치지 않는다.
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "X-Client-Request-Id": id },
    });
    let problem = response.ok ? null : `서버 오류 (${response.status})`;
    try {
      const data: unknown = await response.json();
      problem ??= shapeProblem(path, data);
    } catch {
      problem ??= UNREADABLE;
    }
    const usable = problem === null;
    const waitMs = performance.now() - start;
    recordBrowser(
      usable ? "data-received" : "request-error",
      path,
      problem ?? `HTTP ${response.status} · JSON 해석 완료`,
      waitMs,
      id,
      scope,
    );
    return { id, ok: usable, status: response.status as number | null, waitMs };
  } catch (failure) {
    const waitMs = performance.now() - start;
    recordBrowser(
      "request-error",
      path,
      `응답 없음: ${failure instanceof Error ? failure.message : "요청 실패"}`,
      waitMs,
      id,
      scope,
    );
    return { id, ok: false, status: null as number | null, waitMs };
  }
}

/**
 * 대응 비교용 요청 하나. 정한 시간 안에 쓸 수 있는 답이 왔는지 돌려준다.
 * 한도를 넘겨 그만둔 것은 서버의 실패가 아니므로 취소로 기록한다.
 */
export async function probeOnce(path: string, timeoutMs: number) {
  const id = crypto.randomUUID();
  const scope = { ...currentScope };
  const start = performance.now();
  const done = (kind: string, detail: string) => {
    const ms = performance.now() - start;
    recordBrowser(kind, path, detail, ms, id, scope);
    return { id, ok: kind === "data-received", ms };
  };
  try {
    const response = await fetch(path, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "X-Client-Request-Id": id },
    });
    if (!response.ok) return done("request-error", `서버 오류 (${response.status})`);
    const problem = shapeProblem(path, await response.json());
    return problem
      ? done("request-error", problem)
      : done("data-received", `HTTP ${response.status} · JSON 해석 완료`);
  } catch (failure) {
    if (failure instanceof DOMException)
      return done("request-cancelled", `한도 ${timeoutMs}ms를 넘겨 그만둠`);
    return done(
      "request-error",
      failure instanceof SyntaxError ? UNREADABLE : "API에 연결할 수 없음",
    );
  }
}

/*
 * 대응: 실패했을 때 직전에 받아 둔 데이터를 대신 보여 준다. 꺼 두면 실패가 화면에
 * 그대로 드러난다.
 */
const defenseStore = createStore();
let defended = false;
export function setDefense(value: boolean) {
  defended = value;
  bump(defenseStore);
}
export function useDefense() {
  useStore(defenseStore);
  return defended;
}

export function useLive<T>(path: string, interval: number, channel?: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(false);
  // 지금 나가 있는 요청이 시작된 시각. 대기 시간을 실시간으로 보여 줄 때 쓴다.
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  /** 마지막으로 성공한 요청에서 사용자가 기다린 시간. */
  const [lastMs, setLastMs] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const faultRevision = useFaultRevision();
  const channelRevision = useChannelRevision(channel);
  const keep = useDefense();

  useEffect(() => {
    const version = ++generation.current;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;
    const load = async () => {
      // 반복 실험 중에는 화면 요청을 미룬다. 실험 요청과 같은 연결을 나눠 쓰면 서로
      // 줄을 서게 되기 때문이다.
      if (isSuspended()) {
        timer = setTimeout(load, 500);
        return;
      }
      controller = new AbortController();
      setLoading(true);
      setWaitingSince(Date.now());
      const timeout = setTimeout(
        () => controller.abort(new DOMException("20초 응답 없음", "TimeoutError")),
        20000,
      );
      try {
        const result = await api<T>(path, { signal: controller.signal }, (ms) => {
          if (!stopped) setLastMs(ms);
        });
        if (!stopped && generation.current === version) {
          setData(result);
          setError(null);
          setReceivedAt(Date.now());
        }
      } catch (failure) {
        if (!stopped)
          setError(
            failure instanceof ApiError
              ? failure
              : new ApiError("unreachable", "불러오기 실패"),
          );
      } finally {
        clearTimeout(timeout);
        if (!stopped) {
          setLoading(false);
          setWaitingSince(null);
          // 칸마다 조금씩 어긋나게 받아 한꺼번에 몰리지 않게 한다.
          const quick = performance.now() - faultChangedAt < QUICK_FOR_MS;
          timer = setTimeout(
            load,
            (quick ? Math.min(interval, 400) : interval) * (0.7 + 0.6 * Math.random()),
          );
        }
      }
    };
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [path, interval, revision, faultRevision, channelRevision]);

  return {
    // 실패하면 내용이 사라진다. 대응을 켜 두었을 때만 직전 데이터가 남는다.
    data: error && !keep ? null : data,
    error,
    loading,
    waitingSince,
    receivedAt,
    lastMs,
    refresh,
  };
}

/** 시각. 19:33:07 */
export function time(value: string | number | null | undefined) {
  if (value === null || value === undefined || value === "") return "—";
  const at = new Date(value);
  return [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

export function number(value: number | null | undefined, digits = 1) {
  return value === null || value === undefined
    ? "—"
    : value.toLocaleString("ko-KR", { maximumFractionDigits: digits });
}

/** Current time, re-rendered every `interval` ms while `active`. */
export function useNow(interval = 100, active = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [interval, active]);
  return now;
}
