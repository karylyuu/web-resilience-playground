/** 포털의 기능(화면의 칸)과 그 데이터 주소. 장애를 걸고 영향을 재는 단위다. */
export const features = [
  { path: "/api/feed", label: "뉴스" },
  { path: "/api/sections", label: "분야별 뉴스" },
  { path: "/api/tech", label: "테크" },
  { path: "/api/weather", label: "날씨" },
  { path: "/api/market", label: "시세·환율" },
  { path: "/api/popular", label: "개발자 인기글" },
  { path: "/api/community", label: "카페" },
];
export const isFeature = (path: unknown): path is string =>
  features.some((item) => item.path === path);

/** 이 주소가 그 기능에 속하는가. 검색은 뉴스를, 글쓰기·공감은 카페를 쓴다. */
export const inScope = (scope: string, path: string) =>
  path === scope ||
  path.startsWith(`${scope}/`) ||
  (scope === "/api/feed" && path === "/api/search");
