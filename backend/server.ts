import express from "express";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  catalog,
  faultState,
  injectFault,
  releaseAll,
  scopable,
  setFault,
} from "./faults";
import type { FaultKey } from "./faults";
import {
  addBrowserEvent,
  changeState,
  currentContext,
  inFlightCount,
  newRun,
  observeRequest,
  onContextChange,
  onJudged,
  onResource,
  screenState,
  SLOW_MS,
  snapshot,
  verdictsFor,
} from "./telemetry";
import { host as pc } from "./host";
import { market, news, popular, sections, tech, warmUp, weather } from "./providers";
import {
  feedFixture,
  marketFixture,
  popularFixture,
  sectionsFixture,
  techFixture,
  weatherFixture,
} from "./fixtures";
import {
  abandonRun,
  addTrial,
  allRuns,
  finishVerification,
  isRunning,
  loadRuns,
  startVerification,
  targets,
  withSummary,
} from "./verification";
import { addDefense, allDefenses, listDefenses, loadDefenses } from "./defense";
import { features, isFeature } from "./features";
import {
  abandonImpact,
  addImpactTrial,
  allImpacts,
  finishImpact,
  impactWithSummary,
  isImpactRunning,
  loadImpacts,
  startImpact,
} from "./impact";
import { exportWorkbook } from "./workbook";

const app = express();
const port = Number(process.env.PORT ?? 3000);
// 127.0.0.1 keeps the lab on this PC. Set HOST=0.0.0.0 to open it to other
// devices on the same network (Docker does this inside the container).
const host = process.env.HOST ?? "127.0.0.1";
// Built web app served by this same server, so one command runs everything.
const webDirectory =
  process.env.WEB_DIR ?? path.join(__dirname, "..", "frontend", "dist");
const dataDirectory = process.env.DATA_DIR ?? path.join(__dirname, "data");
const communityFile = path.join(dataDirectory, "community.json");
const sessions = new Map<string, number>();
type Post = {
  id: string;
  author: string;
  text: string;
  at: string;
  likes: string[];
  comments: { author: string; text: string; at: string }[];
};
let posts: Post[] = [];
let persistence: Promise<void> = Promise.resolve();

// Only the lab's own page (same host) or a local dev server may call the API.
// Other websites open in the same browser must not operate fault controls.
function allowedOrigin(origin: string, host: string | undefined) {
  let parsed: URL | undefined;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return (
    parsed.host === host ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1"
  );
}

// 이 PC에서만 쓰도록 열었을 때는 주소도 이 PC여야 한다. 다른 사이트가 자기 도메인을
// 이 PC로 돌려 놓고 장애를 조작하는 것(DNS 재바인딩)을 막는다.
const localOnly = host === "127.0.0.1" || host === "localhost";
const localName = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const allowedHost = (name: string | undefined) =>
  !localOnly || localName.test(name ?? "");

app.disable("x-powered-by");
app.use((request, response, next) => {
  if (!allowedHost(request.headers.host)) {
    response.status(403).json({ message: "이 PC의 주소로 접속해 주세요." });
    return;
  }
  const origin = request.headers.origin;
  if (origin) {
    if (!allowedOrigin(origin, request.headers.host)) {
      response
        .status(403)
        .json({ message: "실험 페이지에서만 사용할 수 있어요." });
      return;
    }
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Client-Request-Id",
    );
    response.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, DELETE, OPTIONS",
    );
    response.setHeader(
      "Access-Control-Expose-Headers",
      "X-Request-Id, X-Experiment-Run, X-Experiment-Segment, X-Experiment-Phase",
    );
  }
  response.setHeader("Cache-Control", "no-store");
  if (request.method === "OPTIONS") {
    response.sendStatus(204);
    return;
  }
  next();
});
app.use(express.json({ limit: "64kb" }));

// 통제된 측정 모드: 켜면 데이터 API가 외부 대신 고정 응답을 돌려준다(외부 변동
// 차단). 장애 미들웨어는 그대로 적용돼, 주입한 장애만 변수로 남는다.
let controlledMode = false;

// 화면 내용이 바뀌면 채널 번호를 올려 알린다. 브라우저는 그 칸만 다시 받는다.
// 시세는 거의 매초 바뀌어 화면이 1초마다 직접 받으므로 여기 없다.
const revisions: Record<string, number> = {
  feed: 0,
  weather: 0,
  tech: 0,
  popular: 0,
  sections: 0,
  community: 0,
};
const channelHash: Record<string, string> = {};
function markChannel(channel: string, data: unknown) {
  const hash = JSON.stringify(data);
  if (channelHash[channel] === hash) return false;
  channelHash[channel] = hash;
  revisions[channel] = (revisions[channel] ?? 0) + 1;
  return true;
}
function bumpCommunity() {
  revisions.community = (revisions.community ?? 0) + 1;
  pushChange();
}

// 실험이나 비교를 하는 창. 그 창이 사라지면 켜 둔 장애와 고정 데이터를 되돌린다.
const busy = new Set<WebSocket>();
const experimenting = () => busy.size > 0 || isRunning() || isImpactRunning();
const ABANDON_AFTER_MS = 5000;
function leave(socket: WebSocket) {
  if (!busy.delete(socket)) return;
  // 연결이 잠깐 끊긴 것일 수 있으므로 조금 기다린다.
  setTimeout(() => {
    if (busy.size) return;
    releaseAll();
    controlledMode = false;
    void Promise.allSettled([abandonRun(), abandonImpact()]).then(pushChange);
  }, ABANDON_AFTER_MS).unref();
}

// 제어·관찰 경로에는 장애를 걸지 않는다.
const settings = () => ({
  catalog: faultState(),
  controlled: controlledMode,
  revisions,
  host: pc,
  features,
  // 실험 중에는 열려 있는 모든 창의 화면 요청을 멈춘다.
  experimenting: experimenting(),
});
app.get("/api/lab", (_request, response) =>
  response.json({ ...snapshot(), ...settings() }),
);
// 실험 중에 자주 묻는 것만. 전체 상태는 기록이 쌓일수록 만드는 데 오래 걸린다.
app.get("/api/lab/status", (_request, response) =>
  response.json({ inFlight: inFlightCount(), catalog: faultState() }),
);

// 화면으로 보내는 알림. 처음 연결할 때만 전체를 보내고, 그 뒤로는 일이 생긴 순간
// 그 일만 보낸다.
//   lab       전체 상태(연결 직후, 새 기록을 시작했을 때)
//   change    장애를 켜고 끈 순간
//   judged    요청 하나의 판정이 나온 순간
//   resource  PC 자원을 잰 순간(1초마다)
const sockets = new Set<WebSocket>();
function send(message: unknown) {
  if (!sockets.size) return;
  const text = JSON.stringify(message);
  for (const socket of sockets)
    if (socket.readyState === WebSocket.OPEN) socket.send(text);
}
const fullState = () => ({ type: "lab", data: { ...screenState(), ...settings() } });
let sentRun = "";
let pendingChange: NodeJS.Immediate | undefined;
function pushChange() {
  // 여러 장애를 한꺼번에 끄면 알림 하나로 묶는다.
  if (pendingChange) return;
  pendingChange = setImmediate(() => {
    pendingChange = undefined;
    if (currentContext().runId !== sentRun) {
      const state = fullState();
      sentRun = state.data.runId;
      send(state);
    } else send({ type: "change", data: { ...changeState(), ...settings() } });
  });
}
onContextChange(pushChange);
onJudged((sample) => send({ type: "judged", data: sample }));
onResource((sample) =>
  send({ type: "resource", data: sample, host: pc, experimenting: experimenting() }),
);

// 외부 내용이 바뀌었는지 3초마다 확인해 알린다. 실제로 외부에 다시 묻는 주기는
// 공급자마다 정해져 있다(providers.ts). 보는 사람이 없거나 고정 데이터를 쓰는
// 동안에는 하지 않는다.
const watched: [string, () => Promise<unknown>][] = [
  ["feed", async () => (await news()).items],
  ["sections", sections],
  ["weather", weather],
  ["tech", tech],
  ["popular", popular],
];
async function refreshLive() {
  if (controlledMode || !sockets.size) return;
  let changed = false;
  for (const [channel, load] of watched) {
    try {
      changed = markChannel(channel, await load()) || changed;
    } catch {
      // 외부 실패는 화면이 다시 요청할 때 드러난다.
    }
  }
  if (changed) pushChange();
}
const refreshTimer = setInterval(refreshLive, 3000);
refreshTimer.unref();
// Lab commands, shared by the HTTP routes and the WebSocket.
type Result = { status: number; body: unknown };
function changeFault(keyInput: unknown, enabled: unknown, scopeInput: unknown): Result {
  const key = keyInput as FaultKey;
  const scope = scopeInput ?? null;
  if (!catalog.some((item) => item.key === key) || typeof enabled !== "boolean")
    return {
      status: 400,
      body: { message: "알 수 없는 장애이거나 켜기/끄기 값이 없어요." },
    };
  if (scope !== null && !(scopable(key) && isFeature(scope)))
    return {
      status: 400,
      body: { message: "이 장애를 걸 수 없는 기능이에요." },
    };
  setFault(key, enabled, "직접 변경", enabled ? (scope as string | null) : null);
  return { status: 200, body: { catalog: faultState() } };
}
function releaseFaults(): Result {
  releaseAll();
  return { status: 200, body: { catalog: faultState() } };
}
function startRun(): Result {
  if (faultState().some((fault) => fault.enabled))
    return { status: 409, body: { message: "켜진 장애를 먼저 끄세요." } };
  if (inFlightCount())
    return {
      status: 409,
      body: { message: "기다리는 요청이 끝난 뒤에 시작하세요." },
    };
  return { status: 200, body: { runId: newRun() } };
}
function setControlled(enabled: unknown): Result {
  if (typeof enabled !== "boolean")
    return { status: 400, body: { message: "켜기/끄기 값이 없어요." } };
  if (controlledMode !== enabled) {
    controlledMode = enabled;
    pushChange();
  }
  return { status: 200, body: { controlled: controlledMode } };
}
const reply = (response: express.Response, result: Result) =>
  response.status(result.status).json(result.body);

app.post("/api/lab/browser", (request, response) => {
  addBrowserEvent(request.body ?? {});
  response.sendStatus(204);
});
app.post("/api/lab/faults/:key", (request, response) =>
  reply(
    response,
    changeFault(request.params.key, request.body?.enabled, request.body?.scope),
  ),
);
app.post("/api/lab/release", (_request, response) =>
  reply(response, releaseFaults()),
);
app.post("/api/lab/runs", (_request, response) => reply(response, startRun()));
// 반복 실험: 브라우저가 보낸 요청 ID들에 대해 서버가 판정 결과를 돌려준다.
app.post("/api/lab/verdicts", (request, response) => {
  const ids: string[] = Array.isArray(request.body?.ids)
    ? request.body.ids
        .filter((id: unknown): id is string => typeof id === "string")
        .slice(0, 200)
    : [];
  response.json({ slowMs: SLOW_MS, verdicts: verdictsFor(ids) });
});
app.get("/api/lab/verifications", (_request, response) =>
  response.json({ targets, runs: allRuns().map(withSummary) }),
);
const another: Result = {
  status: 409,
  body: { message: "다른 실험이 진행 중이에요." },
};
app.post("/api/lab/verifications", (request, response) => {
  reply(response, isImpactRunning() ? another : startVerification(request.body ?? {}));
  pushChange();
});
app.post("/api/lab/verifications/:id/trials", (request, response) =>
  reply(response, addTrial(request.params.id, request.body ?? {})),
);
app.post("/api/lab/verifications/:id/finish", async (request, response) => {
  reply(
    response,
    await finishVerification(request.params.id, request.body?.completed),
  );
  pushChange();
});
// 영향 범위 실험: 일곱 기능 모두에 요청을 보내 어디까지 영향이 갔는지 본다.
app.get("/api/lab/impacts", (_request, response) =>
  response.json({ features, runs: allImpacts().map(impactWithSummary) }),
);
app.post("/api/lab/impacts", (request, response) => {
  reply(
    response,
    isRunning() || isImpactRunning() ? another : startImpact(request.body ?? {}),
  );
  pushChange();
});
app.post("/api/lab/impacts/:id/trials", (request, response) =>
  reply(response, addImpactTrial(request.params.id, request.body ?? {})),
);
app.post("/api/lab/impacts/:id/finish", async (request, response) => {
  reply(response, await finishImpact(request.params.id, request.body?.completed));
  pushChange();
});
// 대응 전후 비교의 결과를 보관한다.
app.get("/api/lab/defenses", (_request, response) =>
  response.json({ runs: listDefenses() }),
);
app.post("/api/lab/defenses", async (request, response) =>
  reply(response, await addDefense(request.body ?? {})),
);
app.post("/api/lab/measure", (request, response) =>
  reply(response, setControlled(request.body?.enabled)),
);
app.get("/api/lab/export", async (request, response) => {
  const data = snapshot(request.query.scope === "session");
  const buffer = await exportWorkbook(data, allRuns(), allImpacts(), allDefenses());
  response.setHeader(
    "Content-Disposition",
    `attachment; filename="resilience-${Date.now()}.xlsx"`,
  );
  response
    .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    .send(buffer);
});

// The lab's own web files are served here, before fault injection, so turning
// on a fault never breaks the lab page itself. Only /api paths are experiments.
const serveWeb = express.static(webDirectory);
app.use((request, response, next) => {
  if (request.path.startsWith("/api/")) {
    next();
    return;
  }
  serveWeb(request, response, () =>
    response
      .status(404)
      .type("text/plain; charset=utf-8")
      .send(
        "화면 파일이 없어요. 프로젝트 폴더에서 `npm run build`를 먼저 실행하세요. (개발 중이라면 frontend에서 `npm run dev`)",
      ),
  );
});

app.use(observeRequest, injectFault);

app.get("/api/pulse", (_request, response) =>
  response.json({
    serverAt: new Date().toISOString(),
    uptimeSeconds: process.uptime(),
  }),
);
app.get(["/api/feed", "/api/search"], async (request, response) => {
  if (controlledMode) {
    response.json(feedFixture);
    return;
  }
  response.json(
    await news(
      String(request.query.q ?? "")
        .trim()
        .slice(0, 200),
    ),
  );
});
app.get("/api/market", async (_request, response) => {
  if (controlledMode) {
    response.json(marketFixture);
    return;
  }
  const data = await market();
  if (!data.coins && !data.fx) {
    response.status(502).json({ message: data.errors.join(" / ") });
    return;
  }
  response.json(data);
});
app.get("/api/weather", async (_request, response) =>
  response.json(controlledMode ? weatherFixture : await weather()),
);
app.get("/api/tech", async (_request, response) =>
  response.json(controlledMode ? techFixture : await tech()),
);
app.get("/api/popular", async (_request, response) =>
  response.json(controlledMode ? popularFixture : await popular()),
);
app.get("/api/sections", async (_request, response) =>
  response.json(controlledMode ? sectionsFixture : await sections()),
);

app.get("/api/assets/portal.css", (_request, response) => {
  response.type("css").sendFile(path.join(__dirname, "public", "portal.css"));
});
app.get("/api/assets/cover.svg", (_request, response) => {
  response.type("svg").sendFile(path.join(__dirname, "public", "cover.svg"));
});
// 외부 기사 이미지를 서버가 중계한다(실제 포털이 이미지를 프록시하는 구조).
// SSRF를 막으려고 알려진 이미지 호스트(https)만 허용하고 image 응답만 통과시킨다.
const imageHosts = ["bbci.co.uk"];
app.get("/api/assets/img", async (request, response) => {
  let target: URL;
  try {
    target = new URL(String(request.query.src ?? ""));
  } catch {
    response.sendStatus(400);
    return;
  }
  const allowed =
    target.protocol === "https:" &&
    imageHosts.some(
      (host) => target.hostname === host || target.hostname.endsWith(`.${host}`),
    );
  if (!allowed) {
    response.sendStatus(400);
    return;
  }
  try {
    const upstream = await fetch(target, {
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": "ResilienceLocalLab/1.0" },
    });
    const type = upstream.headers.get("content-type") ?? "";
    if (!upstream.ok || !type.startsWith("image/")) {
      response.sendStatus(502);
      return;
    }
    response.type(type).send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    response.sendStatus(502);
  }
});

app.post("/api/auth/login", (request, response) => {
  if (
    request.body?.email !== "demo@resilience.local" ||
    request.body?.password !== "resilience"
  ) {
    response
      .status(401)
      .json({ message: "이메일 또는 비밀번호가 맞지 않아요." });
    return;
  }
  for (const [token, expires] of sessions)
    if (expires < Date.now()) sessions.delete(token);
  const session = randomUUID();
  sessions.set(session, Date.now() + 3600000);
  response.json({ name: "karylyuu", session });
});
app.post("/api/auth/logout", (request, response) => {
  sessions.delete(
    (request.headers.authorization ?? "").replace(/^Bearer /, ""),
  );
  response.sendStatus(204);
});

function authorize(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction,
) {
  const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
  if ((sessions.get(token) ?? 0) < Date.now()) {
    response
      .status(401)
      .json({ message: "로그인이 필요해요. 다시 로그인해 주세요." });
    return;
  }
  next();
}

function persist() {
  const content = JSON.stringify(posts, null, 2);
  const next = persistence
    .catch(() => {})
    .then(async () => {
      await mkdir(dataDirectory, { recursive: true });
      await writeFile(`${communityFile}.tmp`, content, "utf8");
      await rename(`${communityFile}.tmp`, communityFile);
    });
  persistence = next;
  return next;
}

app.get("/api/community", (_request, response) =>
  response.json({
    posts: posts.map((post) => ({ ...post, likes: post.likes.length })),
  }),
);
app.post("/api/community", authorize, async (request, response) => {
  const text = String(request.body?.text ?? "").trim();
  if (!text || text.length > 1000) {
    response.status(400).json({ message: "글은 1~1,000자로 써 주세요." });
    return;
  }
  if (posts.length >= 1000) {
    response
      .status(409)
      .json({ message: "글은 최대 1,000개까지 저장할 수 있어요." });
    return;
  }
  const post: Post = {
    id: randomUUID(),
    author: "karylyuu",
    text,
    at: new Date().toISOString(),
    likes: [],
    comments: [],
  };
  posts.unshift(post);
  try {
    await persist();
  } catch (error) {
    posts = posts.filter((item) => item.id !== post.id);
    throw error;
  }
  bumpCommunity();
  response.status(201).json({ ...post, likes: 0 });
});
app.post("/api/community/:id/:action", authorize, async (request, response) => {
  const post = posts.find((item) => item.id === request.params.id);
  if (!post) {
    response.sendStatus(404);
    return;
  }
  if (request.params.action === "like") {
    post.likes = post.likes.includes("karylyuu") ? [] : ["karylyuu"];
  } else if (request.params.action === "comment") {
    const text = String(request.body?.text ?? "").trim();
    if (!text || text.length > 500 || post.comments.length >= 200) {
      response
        .status(400)
        .json({ message: "댓글은 1~500자, 글 하나에 200개까지 달 수 있어요." });
      return;
    }
    post.comments.push({
      text,
      author: "karylyuu",
      at: new Date().toISOString(),
    });
  } else {
    response.sendStatus(404);
    return;
  }
  await persist();
  bumpCommunity();
  response.json({ ...post, likes: post.likes.length });
});

app.use((_request, response) =>
  response.status(404).json({ message: "없는 주소예요." }),
);
app.use(
  (
    error: Error & { status?: number },
    _request: express.Request,
    response: express.Response,
    _next: express.NextFunction,
  ) => {
    console.error(error.message);
    if (!response.headersSent)
      // 요청 자체가 잘못됐으면 그 코드, 아니면 외부 사이트 문제(502).
      response.status(error.status ?? 502).json({ message: error.message });
  },
);

/**
 * Lab control over a WebSocket. Browsers allow only ~6 HTTP connections per
 * address; when a delay fault holds service requests, an HTTP "turn off"
 * request queues behind them. WebSockets are not part of that pool, so the
 * lab stays in control even when the service is completely stuck.
 */
function attachLabSocket(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const origin = request.headers.origin;
    if (
      url.pathname !== "/api/lab/ws" ||
      !allowedHost(request.headers.host) ||
      (origin && !allowedOrigin(origin, request.headers.host))
    ) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) =>
      wss.emit("connection", ws),
    );
  });
  wss.on("connection", (ws: WebSocket) => {
    sockets.add(ws);
    const state = fullState();
    sentRun = state.data.runId;
    ws.send(JSON.stringify(state));
    ws.on("message", (raw) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      // 화면이 왕복 시간을 잴 때 쓴다.
      if (message.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", at: message.at }));
        return;
      }
      if (message.type === "busy") {
        if (message.enabled === true) busy.add(ws);
        else busy.delete(ws);
        pushChange();
        return;
      }
      if (message.type === "browser") {
        addBrowserEvent(message as never);
        return;
      }
      const result =
        message.type === "fault"
          ? changeFault(message.key, message.enabled, message.scope)
          : message.type === "release"
            ? releaseFaults()
            : message.type === "run"
              ? startRun()
              : message.type === "measure"
                ? setControlled(message.enabled)
                : { status: 400, body: { message: "알 수 없는 명령이에요." } };
      ws.send(JSON.stringify({ type: "reply", id: message.id, ...result }));
    });
    const gone = () => {
      sockets.delete(ws);
      leave(ws);
    };
    ws.on("close", gone);
    ws.on("error", gone);
  });
  return wss;
}

// 첫 실행(저장 파일이 없을 때)만 넣는 데모 글. 카페가 비어 보이지 않도록.
function demoPosts(): Post[] {
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60000).toISOString();
  return [
    {
      id: randomUUID(),
      author: "준서",
      text: "이번 주말에 한강 라이딩 같이 하실 분 있나요? 토요일 오전 여의도 쪽 생각 중이에요.",
      at: ago(12),
      likes: ["minji", "hana"],
      comments: [{ author: "하나", text: "저요! 몇 시 출발이에요?", at: ago(8) }],
    },
    {
      id: randomUUID(),
      author: "도윤",
      text: "기계식 키보드 적축으로 바꿨는데 타건감 괜찮네요. 입문용으로 추천합니다.",
      at: ago(41),
      likes: ["jun", "seoyeon", "min"],
      comments: [],
    },
    {
      id: randomUUID(),
      author: "서연",
      text: "요즘 시장 다들 어떻게 보세요? 저는 그냥 조금씩 분할로 모으는 중입니다.",
      at: ago(78),
      likes: ["doyun"],
      comments: [{ author: "준서", text: "저도 비슷해요. 길게 보려고요.", at: ago(63) }],
    },
  ];
}

async function start() {
  try {
    posts = JSON.parse(await readFile(communityFile, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    posts = demoPosts();
  }
  await loadRuns(dataDirectory);
  await loadDefenses(dataDirectory);
  await loadImpacts(dataDirectory);
  // 외부 사이트가 느리거나 막혀 있어도 3초 뒤에는 시작한다.
  await Promise.race([warmUp(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  const server = app.listen(port, host, () =>
    console.log(
      `re:silience → http://${host === "0.0.0.0" ? "localhost" : host}:${port}`,
    ),
  );
  server.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  const wss = attachLabSocket(server);
  // 브라우저는 localhost를 IPv6(::1)로 먼저 찾는다. 열려 있지 않으면 실패한 뒤 다시
  // 시도하느라 새 연결마다 시간이 더 걸리므로 같이 열어 둔다. IPv6가 없는 PC면 건너뛴다.
  const second = localOnly ? app.listen(port, "::1") : null;
  second?.on("error", () => undefined);
  const secondSocket = second ? attachLabSocket(second) : null;
  const shutdown = () => {
    releaseAll();
    for (const socket of sockets) socket.terminate();
    wss.close();
    secondSocket?.close();
    second?.close();
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
