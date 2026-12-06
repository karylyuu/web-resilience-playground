import { XMLParser } from "fast-xml-parser";
import { createHash } from "node:crypto";

type Cached<T> = {
  data: T;
  receivedAt: string;
  source: string;
  stale: boolean;
  error: string | null;
};
const cache = new Map<string, Cached<unknown>>();
const pending = new Map<string, Promise<Cached<unknown>>>();
const retryAt = new Map<string, number>();

async function source<T>(
  key: string,
  url: string,
  ttl: number,
  parse: (response: Response) => Promise<T>,
): Promise<Cached<T>> {
  const previous = cache.get(key) as Cached<T> | undefined;
  if (
    previous &&
    Date.now() - Date.parse(previous.receivedAt) < ttl &&
    !previous.stale
  )
    return previous;
  if ((retryAt.get(key) ?? 0) > Date.now()) {
    if (previous) return previous;
    throw new Error(`${key}: 외부 공급자 재시도 대기 중`);
  }
  const running = pending.get(key);
  // 한 번 받아 둔 값이 있으면 그것을 먼저 주고 뒤에서 새로 받는다. 외부 사이트가
  // 느린 것이 이 서버의 지연으로 섞여 들어오지 않게 한다.
  if (running) return previous ?? (running as Promise<Cached<T>>);
  const task = (async () => {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": "ResilienceLocalLab/1.0" },
      });
      if (!response.ok) throw new Error(`${key}: HTTP ${response.status}`);
      const data = await parse(response);
      const result = {
        data,
        receivedAt: new Date().toISOString(),
        source: url,
        stale: false,
        error: null,
      };
      cache.set(key, result);
      return result;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "외부 데이터 수신 실패";
      retryAt.set(key, Date.now() + 30000);
      if (!previous) throw new Error(message);
      const result = { ...previous, stale: true, error: message };
      cache.set(key, result);
      return result;
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, task);
  if (previous) {
    task.catch(() => undefined);
    return previous;
  }
  return task;
}

/** 서버를 켤 때 미리 한 번 받아 둔다. 첫 화면이 외부 사이트를 기다리지 않게. */
export const warmUp = () =>
  Promise.allSettled([news(), market(), weather(), tech(), popular(), sections()]);

export type Story = {
  id: string;
  title: string;
  url: string;
  publishedAt: string | null;
  source: string;
  category: string;
  image: string | null;
};
type FeedMeta = { name: string; category: string; url: string };
const feeds: FeedMeta[] = [
  {
    name: "연합뉴스",
    category: "주요",
    url: "https://www.yna.co.kr/rss/news.xml",
  },
  {
    name: "BBC Technology",
    category: "테크",
    url: "https://feeds.bbci.co.uk/news/technology/rss.xml",
  },
  {
    name: "CoinDesk",
    category: "디지털 자산",
    url: "https://www.coindesk.com/arc/outboundfeeds/rss/",
  },
];

// RSS 한 건에서 썸네일 이미지 URL을 뽑는다(매체마다 태그가 달라 여러 곳을 본다).
function rssImage(item: Record<string, unknown>): string | null {
  const pick = (node: unknown): string | null => {
    const one = Array.isArray(node) ? node.at(-1) : node;
    const url =
      one && typeof one === "object"
        ? (one as Record<string, unknown>)["@_url"]
        : one;
    return typeof url === "string" && /^https:\/\//.test(url) ? url : null;
  };
  return (
    pick(item["media:thumbnail"]) ??
    pick(item["media:content"]) ??
    pick(item.enclosure) ??
    null
  );
}

function rssStories(xmlText: string, feed: FeedMeta): Story[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    processEntities: false,
  });
  const parsed = parser.parse(xmlText);
  const raw = parsed?.rss?.channel?.item;
  if (!raw) throw new Error(`${feed.name}: RSS 항목 없음`);
  return (Array.isArray(raw) ? raw : [raw])
    .slice(0, 12)
    .flatMap((item): Story[] => {
      const url = String(item.link ?? "").replace(/&amp;/g, "&");
      if (!/^https:\/\//.test(url)) return [];
      const timestamp = Date.parse(String(item.pubDate ?? ""));
      return [
        {
          id: createHash("sha256").update(url).digest("hex").slice(0, 16),
          title: String(item.title ?? "")
            .replace(/<[^>]*>/g, "")
            .slice(0, 250),
          url,
          publishedAt: Number.isFinite(timestamp)
            ? new Date(timestamp).toISOString()
            : null,
          source: feed.name,
          category: feed.category,
          image: rssImage(item),
        },
      ];
    });
}

export async function news(query = "") {
  const results = await Promise.allSettled(
    feeds.map((feed) =>
      source(feed.name, feed.url, 60000, async (response) =>
        rssStories(await response.text(), feed),
      ),
    ),
  );
  const providers = results.map((result, index) =>
    result.status === "fulfilled"
      ? { name: feeds[index].name, ...result.value, data: undefined }
      : {
          name: feeds[index].name,
          source: feeds[index].url,
          receivedAt: null,
          stale: true,
          error: String(result.reason?.message ?? result.reason),
        },
  );
  const items = results
    .flatMap((result) =>
      result.status === "fulfilled" ? result.value.data : [],
    )
    .filter((item) =>
      `${item.title} ${item.category} ${item.source}`
        .toLowerCase()
        .includes(query.toLowerCase()),
    )
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  if (results.every((result) => result.status === "rejected"))
    throw new Error(providers.map((provider) => provider.error).join(" / "));
  return { items, providers };
}

export async function market() {
  const coins = source(
    "Upbit",
    "https://api.upbit.com/v1/ticker?markets=KRW-BTC,KRW-ETH,KRW-XRP",
    1000,
    async (response) => {
      const values = (await response.json()) as Array<{
        market: string;
        trade_price: number;
        signed_change_rate: number;
        timestamp: number;
      }>;
      if (
        !Array.isArray(values) ||
        !values.every((value) => Number.isFinite(value.trade_price))
      )
        throw new Error("Upbit: 시세 형식 오류");
      return values.map((value) => ({
        symbol: value.market,
        price: value.trade_price,
        changePercent: value.signed_change_rate * 100,
        at: new Date(value.timestamp).toISOString(),
      }));
    },
  );
  const fx = source(
    "Frankfurter ECB",
    "https://api.frankfurter.dev/v2/rates?base=EUR&quotes=USD,JPY,KRW&providers=ecb",
    3600000,
    async (response) => {
      const values = (await response.json()) as Array<{
        date: string;
        base: string;
        quote: string;
        rate: number;
      }>;
      if (
        !Array.isArray(values) ||
        values.length !== 3 ||
        !values.every((value) => value.rate > 0 && value.base === "EUR") ||
        new Set(values.map((value) => value.date)).size !== 1
      )
        throw new Error("Frankfurter: 환율 형식 오류");
      const won = values.find((value) => value.quote === "KRW");
      if (
        !won ||
        !values.some((value) => value.quote === "USD") ||
        !values.some((value) => value.quote === "JPY")
      )
        throw new Error("Frankfurter: 통화 누락");
      return values
        .filter((value) => value.quote !== "KRW")
        .map((value) => ({
          symbol: `${value.quote}/KRW`,
          price: won.rate / value.rate,
          date: value.date,
        }));
    },
  );
  const [coinResult, fxResult] = await Promise.allSettled([coins, fx]);
  return {
    coins: coinResult.status === "fulfilled" ? coinResult.value : null,
    fx: fxResult.status === "fulfilled" ? fxResult.value : null,
    errors: [coinResult, fxResult].flatMap((result) =>
      result.status === "rejected"
        ? [String(result.reason?.message ?? result.reason)]
        : [],
    ),
  };
}

// 날씨: Open-Meteo 공개 API(키 불필요). 서울 기준 현재 + 6시간 예보.
const weatherText = (code: number) => {
  if (code === 0) return { text: "맑음", icon: "sun" };
  if (code <= 2) return { text: "구름 조금", icon: "part" };
  if (code === 3) return { text: "흐림", icon: "cloud" };
  if (code <= 48) return { text: "안개", icon: "fog" };
  if (code <= 57) return { text: "이슬비", icon: "rain" };
  if (code <= 67) return { text: "비", icon: "rain" };
  if (code <= 77) return { text: "눈", icon: "snow" };
  if (code <= 82) return { text: "소나기", icon: "rain" };
  if (code <= 86) return { text: "눈", icon: "snow" };
  return { text: "뇌우", icon: "storm" };
};

export async function weather() {
  return source(
    "Open-Meteo 서울",
    "https://api.open-meteo.com/v1/forecast?latitude=37.5665&longitude=126.9780&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&hourly=temperature_2m,weather_code&forecast_hours=7&timezone=Asia%2FSeoul",
    600000,
    async (response) => {
      const raw = (await response.json()) as {
        current?: {
          temperature_2m: number;
          relative_humidity_2m: number;
          weather_code: number;
          wind_speed_10m: number;
        };
        hourly?: { time: string[]; temperature_2m: number[]; weather_code: number[] };
      };
      const current = raw.current;
      if (!current || !Number.isFinite(current.temperature_2m))
        throw new Error("Open-Meteo: 날씨 형식 오류");
      const times = raw.hourly?.time ?? [];
      const hourly = times.slice(1, 7).map((at, index) => ({
        at,
        tempC: raw.hourly!.temperature_2m[index + 1],
        ...weatherText(raw.hourly!.weather_code[index + 1]),
      }));
      return {
        city: "서울",
        tempC: current.temperature_2m,
        humidity: current.relative_humidity_2m,
        wind: current.wind_speed_10m,
        ...weatherText(current.weather_code),
        hourly,
      };
    },
  );
}

// 테크 뉴스(BBC) — 썸네일 이미지가 있어 카드형으로 보여준다. 뉴스 캐시와
// 겹치지 않도록 별도 키를 쓴다.
export async function tech() {
  const url = "https://feeds.bbci.co.uk/news/technology/rss.xml";
  return source("BBC 테크 카드", url, 60000, async (response) =>
    rssStories(await response.text(), {
      name: "BBC Technology",
      category: "테크",
      url,
    }),
  );
}

export type PopularStory = {
  id: string;
  title: string;
  url: string;
  points: number;
  author: string;
  comments: number;
};

// 해커뉴스 인기글(Algolia front_page) — 실제 외부 링크로 연결되는 목록.
export async function popular() {
  return source(
    "Hacker News",
    "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=12",
    120000,
    async (response) => {
      const raw = (await response.json()) as {
        hits?: Array<{
          objectID: string;
          title?: string;
          url?: string;
          points?: number;
          author?: string;
          num_comments?: number;
        }>;
      };
      const hits = raw.hits;
      if (!Array.isArray(hits) || !hits.length)
        throw new Error("Hacker News: 형식 오류");
      return hits
        .filter((hit) => hit.title)
        .slice(0, 9)
        .map((hit): PopularStory => ({
          id: hit.objectID,
          title: String(hit.title).slice(0, 200),
          url:
            hit.url && /^https?:\/\//.test(hit.url)
              ? hit.url
              : `https://news.ycombinator.com/item?id=${hit.objectID}`,
          points: hit.points ?? 0,
          author: hit.author ?? "",
          comments: hit.num_comments ?? 0,
        }));
    },
  );
}

// 분야별 뉴스(연합뉴스 경제·스포츠·연예) — 네이버 뉴스스탠드처럼 카테고리로 묶는다.
const sectionFeeds: FeedMeta[] = [
  { name: "경제", category: "경제", url: "https://www.yna.co.kr/rss/economy.xml" },
  { name: "스포츠", category: "스포츠", url: "https://www.yna.co.kr/rss/sports.xml" },
  { name: "연예", category: "연예", url: "https://www.yna.co.kr/rss/entertainment.xml" },
];

export async function sections() {
  const results = await Promise.allSettled(
    sectionFeeds.map((feed) =>
      source(`연합 ${feed.name}`, feed.url, 120000, async (response) =>
        rssStories(await response.text(), feed),
      ),
    ),
  );
  return {
    sections: sectionFeeds.map((feed, index) => {
      const result = results[index];
      return {
        name: feed.name,
        items: result.status === "fulfilled" ? result.value.data.slice(0, 5) : [],
        error:
          result.status === "rejected"
            ? String(result.reason?.message ?? result.reason)
            : null,
      };
    }),
  };
}
