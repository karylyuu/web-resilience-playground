import { josa } from "./phases";

/*
 * 받은 데이터를 화면에 쓸 수 있는지 검사한다. 화면이 쓰는 값이 있는지, 종류가 맞는지만
 * 본다. 값이 맞는지(가격이 정말 그 가격인지)는 알 수 없다.
 * 문제가 없으면 null, 있으면 처음 찾은 문제를 돌려준다("가격이 없음").
 */
type Check = (value: unknown, label: string) => string | null;

const missing = (value: unknown) => value === undefined || value === null;
const say = (label: string, text: string) =>
  `${label}${josa(label, "이", "가")} ${text}`;

const text: Check = (value, label) =>
  missing(value)
    ? say(label, "없음")
    : typeof value === "string"
      ? null
      : say(label, "글자가 아님");
const amount: Check = (value, label) =>
  missing(value)
    ? say(label, "없음")
    : typeof value === "number" && Number.isFinite(value)
      ? null
      : say(label, "숫자가 아님");
/** 서버가 비워 보낼 수 있는 값(null). 아예 빠지면(undefined) 문제다. */
const orNull =
  (check: Check): Check =>
  (value, label) =>
    value === null ? null : check(value, label);
const list =
  (check: Check): Check =>
  (value, label) => {
    if (missing(value)) return say(label, "없음");
    if (!Array.isArray(value)) return say(label, "목록이 아님");
    for (const item of value) {
      const problem = check(item, label);
      if (problem) return problem;
    }
    return null;
  };
const fields =
  (spec: Record<string, [label: string, check: Check]>): Check =>
  (value, label) => {
    if (missing(value)) return say(label, "없음");
    if (typeof value !== "object" || Array.isArray(value))
      return say(label, "형식에 안 맞음");
    for (const [key, [name, check]] of Object.entries(spec)) {
      const problem = check((value as Record<string, unknown>)[key], name);
      if (problem) return problem;
    }
    return null;
  };

const story = fields({
  id: ["기사 번호", text],
  title: ["제목", text],
  url: ["주소", text],
  source: ["출처", text],
  category: ["분류", text],
  publishedAt: ["발행 시각", orNull(text)],
  image: ["사진", orNull(text)],
});
const news = fields({
  items: ["기사 목록", list(story)],
  providers: [
    "출처 목록",
    list(fields({ name: ["출처 이름", text], source: ["출처 주소", text] })),
  ],
});
const specs: Record<string, Check> = {
  "/api/feed": news,
  "/api/search": news,
  "/api/sections": fields({
    sections: [
      "분야 목록",
      list(fields({ name: ["분야 이름", text], items: ["기사 목록", list(story)] })),
    ],
  }),
  "/api/tech": fields({ data: ["기사 목록", list(story)] }),
  "/api/market": fields({
    coins: [
      "시세",
      orNull(
        fields({
          data: [
            "시세 목록",
            list(
              fields({
                symbol: ["종목", text],
                price: ["가격", amount],
                changePercent: ["등락률", amount],
                at: ["시각", text],
              }),
            ),
          ],
        }),
      ),
    ],
    fx: [
      "환율",
      orNull(
        fields({
          data: [
            "환율 목록",
            list(
              fields({
                symbol: ["통화", text],
                price: ["환율 값", amount],
                date: ["날짜", text],
              }),
            ),
          ],
        }),
      ),
    ],
    errors: ["오류 목록", list(text)],
  }),
  "/api/community": fields({
    posts: [
      "글 목록",
      list(
        fields({
          id: ["글 번호", text],
          author: ["작성자", text],
          text: ["글 내용", text],
          at: ["작성 시각", text],
          likes: ["공감 수", amount],
          comments: [
            "댓글 목록",
            list(fields({ text: ["댓글", text], author: ["댓글 작성자", text] })),
          ],
        }),
      ),
    ],
  }),
  "/api/popular": fields({
    data: [
      "인기글 목록",
      list(
        fields({
          id: ["글 번호", text],
          title: ["제목", text],
          url: ["주소", text],
          points: ["점수", amount],
        }),
      ),
    ],
  }),
  "/api/weather": fields({
    data: [
      "날씨",
      fields({
        city: ["도시", text],
        tempC: ["기온", amount],
        humidity: ["습도", amount],
        wind: ["바람", amount],
        text: ["날씨 설명", text],
        icon: ["날씨 그림", text],
        hourly: [
          "시간별 날씨",
          list(
            fields({
              at: ["시각", text],
              tempC: ["기온", amount],
              icon: ["날씨 그림", text],
            }),
          ),
        ],
      }),
    ],
  }),
};

export function shapeProblem(path: string, data: unknown) {
  const check = specs[path.split("?")[0]];
  return check ? check(data, "내용") : null;
}
