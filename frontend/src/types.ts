/** 서버 기록과 브라우저 기록을 비교한 판정. */
export type Verdict =
  | "normal"
  | "no-response"
  | "visible-error"
  | "hidden-mistake"
  | "visible-latency"
  | "cpu-latency"
  | "memory-latency"
  | "hidden-latency"
  | "unknown";
export type Phase = "baseline" | "active" | "recovery" | "mixed";
export type Scope = {
  runId: string;
  phase: Phase;
  segment: number;
  faults: string[];
  /** 기능 하나에만 건 장애와 그 기능. 여기 없는 장애는 전체에 걸린 것이다. */
  scopes: Record<string, string>;
};
/** 포털의 기능(화면의 칸)과 그 데이터 주소. */
export type Feature = { path: string; label: string };
export type RequestSample = Scope & {
  id: string;
  route: string;
  method: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: number | null;
  concurrent: number;
  outcome: string;
  /** 켜진 장애 중 이 요청에 실제로 걸린 것. */
  applied: string[];
  /** 사용자(브라우저)가 실제로 기다린 시간. */
  waitMs: number | null;
  /** 서버 접속 기록만 봤을 때 문제로 보이는가. */
  serverProblem: boolean;
  /** 사용자가 기다린 동안 서버가 멈춰 있던 시간: 계산 때문에 / 메모리 정리 때문에. */
  cpuStallMs: number;
  memoryStallMs: number;
  verdict: Verdict;
  reason: string;
};
export type ResourceSample = Scope & {
  at: string;
  cpuPercent: number;
  rssMiB: number;
  heapMiB: number;
  eventLoopDelayMs: number;
  /** Whole PC from the operating system: all cores, 100% = every core busy. */
  systemCpuPercent: number;
  systemMemoryUsedMiB: number;
  systemMemoryTotalMiB: number;
  cores: number;
  inFlight: number;
};
export type Fault = {
  key: string;
  group: string;
  label: string;
  /** 켜면 하는 일 / 실제로 생기는 상황 / 사용자가 겪는 것 / 서버 기록에 남는 것 */
  action: string;
  when: string;
  user: string;
  server: string;
  /** 탐지기가 내야 할 답. */
  expect: Verdict;
  ready: boolean;
  /** 기능을 골라 걸 수 있는가 / 지금 걸린 기능(없으면 전체). */
  scopable: boolean;
  scope: string | null;
  enabled: boolean;
  expiresAt: number | null;
};
/** 이 서버가 실행 중인 PC. */
export type Host = {
  cpu: string;
  cores: number;
  memoryTotalMiB: number;
  system: string;
  container: boolean;
  cpuBasis: "task-manager" | "time";
};
export type Transition = Scope & { at: string; reason: string };
/** 실험 패널이 쓰는 상태. 처음에 전체를 받고, 그 뒤로는 알림마다 조금씩 바뀐다. */
export type Diagnostic = Scope & {
  capturedAt: string;
  /** 이보다 오래 기다리면 지연으로 본다(ms). */
  slowMs: number;
  /** 외부 대신 고정 데이터를 쓰는 중인가. */
  controlled: boolean;
  /** 어느 창에서든 반복 실험이 진행 중인가. */
  experimenting: boolean;
  /** 화면 내용이 바뀌면 올라가는 채널 번호. */
  revisions: Record<string, number>;
  host: Host;
  features: Feature[];
  catalog: Fault[];
  requests: RequestSample[];
  resources: ResourceSample[];
  transitions: Transition[];
};
export type Story = {
  id: string;
  title: string;
  url: string;
  source: string;
  category: string;
  publishedAt: string | null;
  image: string | null;
};
export type NewsSection = { name: string; items: Story[]; error: string | null };
export type PopularStory = {
  id: string;
  title: string;
  url: string;
  points: number;
  author: string;
  comments: number;
};
export type Feed = {
  items: Story[];
  providers: {
    name: string;
    source: string;
    receivedAt: string | null;
    stale: boolean;
    error: string | null;
  }[];
};
export type Provider<T> = {
  data: T;
  receivedAt: string;
  source: string;
  stale: boolean;
  error: string | null;
};
export type MarketData = {
  coins: Provider<
    { symbol: string; price: number; changePercent: number; at: string }[]
  > | null;
  fx: Provider<{ symbol: string; price: number; date: string }[]> | null;
  errors: string[];
};
export type Weather = {
  city: string;
  tempC: number;
  humidity: number;
  wind: number;
  text: string;
  icon: string;
  hourly: { at: string; tempC: number; text: string; icon: string }[];
};
export type Profile = { name: string; session: string };
export type Post = {
  id: string;
  author: string;
  text: string;
  at: string;
  likes: number;
  comments: { text: string; author: string; at: string }[];
};
/** 대응 전후 비교 기록. */
export type DefenseSide = {
  count: number;
  ok: number;
  saved: number;
  meanMs: number | null;
  ageMs: number | null;
};
export type DefenseRun = {
  id: string;
  at: string;
  fault: string;
  label: string;
  limitMs: number;
  off: DefenseSide;
  on: DefenseSide;
  mismatched: number;
  foreign: number;
  hidden: boolean;
};
/** 반복 실험 기록(서버가 판정하고 보관). */
export type ExperimentOutcome =
  | "correct"
  | "missed"
  | "false-alarm"
  | "misclassified"
  | "undecided";
export type ExperimentReading = {
  id: string;
  status: number | null;
  serverMs: number | null;
  waitMs: number | null;
  verdict: Verdict;
  reason: string;
  serverProblem: boolean;
  cpuStallMs: number;
  memoryStallMs: number;
  corruption: string | null;
  asPlanned: boolean;
};
export type ExperimentSide = {
  requests: ExperimentReading[];
  verdict: Verdict;
  serverProblem: boolean;
  outcome: ExperimentOutcome;
};
export type ExperimentTrial = {
  at: string;
  control: ExperimentSide;
  treated: ExperimentSide;
  foreign: number;
  hidden: boolean;
};
export type SideSummary = {
  requests: number;
  waitMs: number | null;
  serverMs: number | null;
  cpuStallMs: number | null;
  memoryStallMs: number | null;
  failed: number;
  serverProblems: number;
  problems: number;
};
/** 실험한 PC와, 실험하는 동안 PC가 얼마나 바빴는가. */
export type Environment = {
  cpu: string;
  cores: number;
  memoryMiB: number;
  system: string;
  node: string;
  container: boolean;
};
export type Load = {
  cpuPercent: number | null;
  memoryUsedMiB: number | null;
  serverMiB: number | null;
};
export type ExperimentSummary = {
  trials: number;
  load: { control: Load; treated: Load };
  control: SideSummary;
  treated: SideSummary;
  /** 데이터 손상: 손상 종류마다 보낸 요청과 찾은 요청. */
  corruptions: { label: string; requests: number; found: number; serverFound: number }[];
  detected: number;
  serverDetected: number;
  falseAlarms: number;
  serverFalseAlarms: number;
};
export type ExperimentCondition = {
  key: string;
  label: string;
  expect: Verdict;
  /** 장애의 세기(이 값이 없던 때의 기록도 있다). */
  strength?: string;
  trials: ExperimentTrial[];
  summary: ExperimentSummary;
};
export type ExperimentRun = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  completed: boolean;
  target: string;
  repeats: number;
  perTrial: number;
  environment?: Environment;
  conditions: ExperimentCondition[];
};
/** 영향 범위 실험: 일곱 기능에 요청을 보내 어디까지 영향이 갔는지 본다. */
export type ImpactFeature = Feature & {
  /** 장애를 직접 건 기능인가(자원 부족은 모두). */
  direct: boolean;
  control: ImpactSide;
  treated: ImpactSide;
};
export type ImpactSide = {
  /** 영향받았다고 판정한 회 수. */
  affected: number;
  waitMs: number | null;
  failed: number;
  requests: number;
};
export type ImpactSummary = {
  trials: number;
  features: ImpactFeature[];
  reached: number;
  exact: number;
  clean: number;
};
export type ImpactTrial = {
  at: string;
  control: ImpactReading[];
  treated: ImpactReading[];
  exact: boolean;
  clean: boolean;
  foreign: number;
  hidden: boolean;
};
export type ImpactReading = {
  path: string;
  requests: ExperimentReading[];
  verdict: Verdict;
  affected: boolean;
};
export type ImpactCondition = {
  key: string;
  label: string;
  expect: Verdict;
  scope: string | null;
  strength: string;
  trials: ImpactTrial[];
  summary: ImpactSummary;
};
export type ImpactRun = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  completed: boolean;
  target: string;
  repeats: number;
  perFeature: number;
  environment: Environment;
  conditions: ImpactCondition[];
};
