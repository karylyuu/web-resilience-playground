import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { number, useLive, useNow } from "./api";
import type { FailKind } from "./api";
import { formatMs } from "./phases";
import type {
  Feed,
  MarketData,
  NewsSection,
  PopularStory,
  Post,
  Provider,
  Story,
  Weather,
} from "./types";

type Live = Pick<
  ReturnType<typeof useLive<unknown>>,
  "data" | "error" | "loading" | "waitingSince" | "receivedAt" | "lastMs"
>;
type Status = "loading" | "ok" | "slow" | "waiting" | "fail" | "saved";

const WAITING_AFTER_MS = 220;
const SLOW_MS = 100;
const failNames: Record<FailKind, string> = {
  unreachable: "연결 끊김",
  broken: "데이터 손상",
  status: "서버 오류",
  timeout: "응답 없음",
};

function statusOf(live: Live, now: number): Status {
  if (live.error) return live.data ? "saved" : "fail";
  if (live.loading && live.waitingSince && now - live.waitingSince > WAITING_AFTER_MS)
    return "waiting";
  if (live.data) return (live.lastMs ?? 0) >= SLOW_MS ? "slow" : "ok";
  return "loading";
}

/** 칸 오른쪽 위: 이 칸의 데이터를 받는 데 걸린 시간, 또는 무엇이 잘못됐는지. */
function StatusPill({ status, live, now }: { status: Status; live: Live; now: number }) {
  if (status === "loading") return null;
  const text = {
    ok: formatMs(live.lastMs),
    slow: `${formatMs(live.lastMs)} 걸림`,
    waiting: `기다리는 중 ${number((now - (live.waitingSince ?? now)) / 1000, 1)}초`,
    fail: live.error ? failNames[live.error.kind] : "",
    saved: `저장본 · ${number(Math.max(0, (now - (live.receivedAt ?? now)) / 1000), 0)}초 전`,
  }[status];
  return <span className={`pill ${status}`}>{text}</span>;
}

function Tile({
  title,
  live,
  className = "",
  onOpen,
  openHref,
  openLabel = "더보기",
  children,
}: {
  title: string;
  live?: Live;
  className?: string;
  onOpen?: () => void;
  openHref?: string;
  openLabel?: string;
  children: ReactNode;
}) {
  const now = useNow(100, Boolean(live?.loading || live?.error));
  const status = live ? statusOf(live, now) : "ok";
  // 내용이 사라져도 칸 크기는 그대로 두어 화면이 튀지 않게 한다.
  const body = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    if (status !== "fail" && status !== "loading" && body.current)
      setHeight(body.current.offsetHeight);
  }, [status, live?.receivedAt]);
  return (
    <article className={`tile ${status} ${className}`}>
      <header>
        <h3>{title}</h3>
        {live && <StatusPill status={status} live={live} now={now} />}
      </header>
      {status === "fail" ? (
        <div className="tile-broken" style={{ minHeight: height }}>
          <b>내용을 볼 수 없음</b>
          <span>{live?.error?.message}</span>
        </div>
      ) : (
        <div className="tile-body" ref={body}>
          {children}
        </div>
      )}
      {onOpen && (
        <button className="tile-open" onClick={onOpen}>
          {openLabel}
        </button>
      )}
      {!onOpen && openHref && (
        <a className="tile-open" href={openHref} target="_blank" rel="noreferrer">
          {openLabel}
        </a>
      )}
    </article>
  );
}

// 이미지 로드 실패(이미지 전달 장애) 때 깨진 아이콘 대신 깔끔한 안내를 보인다.
function Thumb({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="thumb-broken" aria-label={`${alt} 실패`} />;
  return <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />;
}

function WeatherIcon({ icon }: { icon: string }) {
  const cloud = (
    <path
      d="M7 17h9a3.2 3.2 0 0 0 .2-6.4A4.3 4.3 0 0 0 8 9.6 3.4 3.4 0 0 0 7 17Z"
      fill="#aab3bd"
    />
  );
  return (
    <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">
      {icon === "sun" && (
        <>
          {[...Array(8)].map((_, index) => (
            <line
              key={index}
              x1="12"
              y1="12"
              x2={12 + 9 * Math.cos((index * Math.PI) / 4)}
              y2={12 + 9 * Math.sin((index * Math.PI) / 4)}
              stroke="#f5a623"
              strokeWidth="1.4"
            />
          ))}
          <circle cx="12" cy="12" r="5" fill="#f5a623" />
        </>
      )}
      {icon === "part" && (
        <>
          <circle cx="9" cy="9" r="3.6" fill="#f5a623" />
          {cloud}
        </>
      )}
      {(icon === "cloud" || icon === "fog") && cloud}
      {icon === "rain" && (
        <>
          {cloud}
          {[8, 12, 16].map((x) => (
            <line key={x} x1={x} y1="18" x2={x - 1.5} y2="22" stroke="#4a8fe0" strokeWidth="1.6" />
          ))}
        </>
      )}
      {icon === "snow" && (
        <>
          {cloud}
          {[8, 12, 16].map((x) => (
            <circle key={x} cx={x} cy="20" r="1.2" fill="#8fb4e8" />
          ))}
        </>
      )}
      {icon === "storm" && (
        <>
          {cloud}
          <polygon points="12,17 9,22 11.5,22 10.5,25 14,20 11.5,20" fill="#f5c518" />
        </>
      )}
    </svg>
  );
}

const hourOf = (at: string) => `${new Date(at).getHours()}시`;
const UPBIT = "https://upbit.com/exchange?code=CRIX.UPBIT.";
const WEATHER_SITE = "https://www.weather.go.kr/w/weather/forecast/short-term.do";
const SHOP_SEARCH = "https://search.shopping.naver.com/search/all?query=";
const WEBTOON = "https://comic.naver.com/webtoon?tab=";

const shopCats = ["패션", "디지털·가전", "식품", "리빙", "뷰티", "스포츠"];
const webtoonDays = [
  ["mon", "월"],
  ["tue", "화"],
  ["wed", "수"],
  ["thu", "목"],
  ["fri", "금"],
  ["sat", "토"],
  ["sun", "일"],
];

/** 홈: 외부에서 실시간으로 받아오는 콘텐츠를 모아 보여주고, 누르면 원래 매체로 연결된다. */
export function HomeBoard({ navigate }: { navigate: (page: string) => void }) {
  const feed = useLive<Feed>("/api/feed", 3000, "feed");
  const board = useLive<{ sections: NewsSection[] }>("/api/sections", 3000, "sections");
  const techFeed = useLive<Provider<Story[]>>("/api/tech", 3000, "tech");
  const market = useLive<MarketData>("/api/market", 1000);
  const community = useLive<{ posts: Post[] }>("/api/community", 3000, "community");
  const popular = useLive<Provider<PopularStory[]>>("/api/popular", 3000, "popular");
  const forecast = useLive<Provider<Weather>>("/api/weather", 3000, "weather");

  const stories = feed.data?.items ?? [];
  const lead = stories[0];
  const cats = board.data?.sections ?? [];
  const tech = techFeed.data?.data ?? [];
  const hot = popular.data?.data ?? [];
  const sky = forecast.data?.data;

  return (
    <section className="board">
      <div className="home">
        <div className="home-main">
          <Tile
            title="주요 뉴스"
            live={feed}
            className="news"
            onOpen={() => navigate("news")}
            openLabel="뉴스 전체 보기"
          >
            {lead ? (
              <>
                <a className="lead" href={lead.url} target="_blank" rel="noreferrer">
                  <small>
                    {lead.category} · {lead.source}
                  </small>
                  <strong>{lead.title}</strong>
                </a>
                <ol className="ranked">
                  {stories.slice(1, 6).map((story, index) => (
                    <li key={story.id}>
                      <span className="rank">{index + 2}</span>
                      <a href={story.url} target="_blank" rel="noreferrer">
                        {story.title}
                      </a>
                      <span className="src">{story.source}</span>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="muted">뉴스를 불러오는 중…</p>
            )}
          </Tile>

          <Tile title="분야별 뉴스" live={board} onOpen={() => navigate("news")} openLabel="뉴스 전체 보기">
            <div className="news-cats">
              {cats.map((section) => (
                <div className="news-cat" key={section.name}>
                  <h4>{section.name}</h4>
                  <ul>
                    {section.items.map((story) => (
                      <li key={story.id}>
                        <a href={story.url} target="_blank" rel="noreferrer">
                          {story.title}
                        </a>
                      </li>
                    ))}
                    {!section.items.length && (
                      <li className="muted">{section.error ? "불러오기 실패" : "—"}</li>
                    )}
                  </ul>
                </div>
              ))}
              {!cats.length && <p className="muted">불러오는 중…</p>}
            </div>
          </Tile>

          <Tile title="테크" live={techFeed} openHref="https://www.bbc.com/news/technology" openLabel="BBC 테크">
            <ul className="tech-list">
              {tech.slice(0, 4).map((story) => (
                <li key={story.id}>
                  <a href={story.url} target="_blank" rel="noreferrer">
                    {story.image ? (
                      <Thumb
                        key={story.id}
                        src={`/api/assets/img?src=${encodeURIComponent(story.image)}`}
                        alt={story.title}
                      />
                    ) : (
                      <span className="thumb-blank" />
                    )}
                    <span className="tech-text">
                      <span className="t">{story.title}</span>
                      <small>{story.source}</small>
                    </span>
                  </a>
                </li>
              ))}
              {!tech.length && <li className="muted">불러오는 중…</li>}
            </ul>
          </Tile>
        </div>

        <div className="home-side">
          <Tile title="날씨" live={forecast} openHref={WEATHER_SITE} openLabel="기상청에서 보기">
            {sky ? (
              <div className="weather">
                <div className="weather-now">
                  <WeatherIcon icon={sky.icon} />
                  <b>{number(sky.tempC, 1)}°</b>
                  <span>
                    {sky.city} · {sky.text}
                  </span>
                  <small>
                    습도 {number(sky.humidity, 0)}% · 바람 {number(sky.wind, 0)} km/h
                  </small>
                </div>
                <ul className="weather-hours">
                  {sky.hourly.slice(0, 5).map((hour) => (
                    <li key={hour.at}>
                      <small>{hourOf(hour.at)}</small>
                      <WeatherIcon icon={hour.icon} />
                      <b>{number(hour.tempC, 0)}°</b>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="muted">날씨를 불러오는 중…</p>
            )}
          </Tile>

          <Tile title="시세·환율" live={market} onOpen={() => navigate("market")}>
            <ul className="prices">
              {market.data?.coins?.data.map((coin) => (
                <li key={coin.symbol}>
                  <a
                    className="price-name"
                    href={`${UPBIT}${coin.symbol}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {coin.symbol.replace("KRW-", "")}
                  </a>
                  <b>₩{number(coin.price, 0)}</b>
                  <i className={coin.changePercent >= 0 ? "positive" : "negative"}>
                    {coin.changePercent >= 0 ? "+" : ""}
                    {number(coin.changePercent, 2)}%
                  </i>
                </li>
              )) ?? <li className="muted">—</li>}
            </ul>
            {market.data?.fx?.data && (
              <ul className="rates">
                {market.data.fx.data.map((fx) => (
                  <li key={fx.symbol}>
                    <span>{fx.symbol}</span>
                    <b>{number(fx.price, 2)}</b>
                  </li>
                ))}
              </ul>
            )}
          </Tile>

          <Tile
            title="개발자 인기글"
            live={popular}
            openHref="https://news.ycombinator.com/"
            openLabel="Hacker News"
          >
            <ol className="hn">
              {hot.slice(0, 6).map((item, index) => (
                <li key={item.id}>
                  <span className="rank">{index + 1}</span>
                  <a href={item.url} target="_blank" rel="noreferrer">
                    {item.title}
                  </a>
                  <small>▲ {number(item.points, 0)}</small>
                </li>
              ))}
              {!hot.length && <li className="muted">불러오는 중…</li>}
            </ol>
          </Tile>

          <Tile title="쇼핑 바로가기">
            <div className="chips">
              {shopCats.map((label) => (
                <a
                  key={label}
                  href={`${SHOP_SEARCH}${encodeURIComponent(label)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {label}
                </a>
              ))}
            </div>
          </Tile>

          <Tile title="웹툰 바로가기">
            <div className="chips">
              {webtoonDays.map(([tab, label]) => (
                <a key={tab} href={`${WEBTOON}${tab}`} target="_blank" rel="noreferrer">
                  {label}
                </a>
              ))}
            </div>
          </Tile>

          <Tile title="카페" live={community} onOpen={() => navigate("community")}>
            <ul className="posts">
              {community.data?.posts.slice(0, 3).map((post) => (
                <li key={post.id}>
                  <p>{post.text}</p>
                  <small>
                    {post.author} · 공감 {post.likes} · 댓글 {post.comments.length}
                  </small>
                </li>
              ))}
              {community.data && !community.data.posts.length && (
                <li className="muted">게시글 없음</li>
              )}
            </ul>
          </Tile>
        </div>
      </div>
    </section>
  );
}
