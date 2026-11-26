// 통제된 측정 모드에서 쓰는 고정 응답.
//
// 이유: 실제 외부 API(연합·BBC·업비트 등)는 실시간이라 입력이 매번 바뀐다.
// 그 상태로 "장애 전/후"를 비교하면 외부 변동이 교란변수가 된다. 측정 모드에서는
// 외부 호출을 끄고 아래 고정 데이터를 돌려주어, 주입한 장애만 변수로 남긴다.
// (장애 미들웨어는 그대로 적용되므로, 고정 데이터 위에 지연·오류·손상이 얹힌다.)

const AT = "2026-01-01T00:00:00.000Z";

const story = (id: string, title: string, source: string, category: string) => ({
  id,
  title,
  url: `https://example.com/${id}`,
  publishedAt: AT,
  source,
  category,
  image: null,
});

export const feedFixture = {
  items: [
    story("fx-news-1", "통제 측정용 고정 기사 1", "샘플뉴스", "주요"),
    story("fx-news-2", "통제 측정용 고정 기사 2", "샘플뉴스", "주요"),
    story("fx-news-3", "통제 측정용 고정 기사 3", "샘플뉴스", "주요"),
    story("fx-news-4", "통제 측정용 고정 기사 4", "샘플뉴스", "주요"),
    story("fx-news-5", "통제 측정용 고정 기사 5", "샘플뉴스", "주요"),
    story("fx-news-6", "통제 측정용 고정 기사 6", "샘플뉴스", "주요"),
  ],
  providers: [
    { name: "샘플뉴스", source: "fixture", receivedAt: AT, stale: false, error: null },
  ],
};

export const marketFixture = {
  coins: {
    data: [
      { symbol: "KRW-BTC", price: 86000000, changePercent: 0.5, at: AT },
      { symbol: "KRW-ETH", price: 2440000, changePercent: 1.0, at: AT },
      { symbol: "KRW-XRP", price: 1330, changePercent: 0.7, at: AT },
    ],
    receivedAt: AT,
    source: "fixture",
    stale: false,
    error: null,
  },
  fx: {
    data: [
      { symbol: "USD/KRW", price: 1332.33, date: "2026-01-01" },
      { symbol: "JPY/KRW", price: 8.36, date: "2026-01-01" },
    ],
    receivedAt: AT,
    source: "fixture",
    stale: false,
    error: null,
  },
  errors: [] as string[],
};

export const weatherFixture = {
  data: {
    city: "서울",
    tempC: 1.5,
    humidity: 59,
    wind: 8,
    text: "맑음",
    icon: "sun",
    hourly: Array.from({ length: 6 }, (_, index) => ({
      at: new Date(Date.parse(AT) + (index + 1) * 3600000).toISOString(),
      tempC: 1 - index,
      text: "맑음",
      icon: "sun",
    })),
  },
  receivedAt: AT,
  source: "fixture",
  stale: false,
  error: null,
};

export const techFixture = {
  data: [
    story("fx-tech-1", "통제 측정용 테크 기사 1", "샘플테크", "테크"),
    story("fx-tech-2", "통제 측정용 테크 기사 2", "샘플테크", "테크"),
    story("fx-tech-3", "통제 측정용 테크 기사 3", "샘플테크", "테크"),
    story("fx-tech-4", "통제 측정용 테크 기사 4", "샘플테크", "테크"),
  ],
  receivedAt: AT,
  source: "fixture",
  stale: false,
  error: null,
};

export const popularFixture = {
  data: Array.from({ length: 6 }, (_, index) => ({
    id: `fx-hn-${index + 1}`,
    title: `통제 측정용 인기글 ${index + 1}`,
    url: `https://example.com/hn-${index + 1}`,
    points: 500 - index * 50,
    author: "샘플",
    comments: 20 - index,
  })),
  receivedAt: AT,
  source: "fixture",
  stale: false,
  error: null,
};

export const sectionsFixture = {
  sections: [
    {
      name: "경제",
      items: [
        story("fx-eco-1", "통제 측정용 경제 1", "샘플뉴스", "경제"),
        story("fx-eco-2", "통제 측정용 경제 2", "샘플뉴스", "경제"),
        story("fx-eco-3", "통제 측정용 경제 3", "샘플뉴스", "경제"),
      ],
      error: null,
    },
    {
      name: "스포츠",
      items: [
        story("fx-spo-1", "통제 측정용 스포츠 1", "샘플뉴스", "스포츠"),
        story("fx-spo-2", "통제 측정용 스포츠 2", "샘플뉴스", "스포츠"),
        story("fx-spo-3", "통제 측정용 스포츠 3", "샘플뉴스", "스포츠"),
      ],
      error: null,
    },
    {
      name: "연예",
      items: [
        story("fx-ent-1", "통제 측정용 연예 1", "샘플뉴스", "연예"),
        story("fx-ent-2", "통제 측정용 연예 2", "샘플뉴스", "연예"),
        story("fx-ent-3", "통제 측정용 연예 3", "샘플뉴스", "연예"),
      ],
      error: null,
    },
  ],
};
