import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  api,
  recordBrowser,
  useFaultRevision,
  useLabStream,
} from "./api";
import { Boundary } from "./Boundary";
import { Lab } from "./Lab";
import { HomeBoard } from "./Home";
import { Community, MapView, Market, News, VideoView } from "./Portal";
import type { Profile } from "./types";
import "./App.css";

const navigation = [
  ["home", "홈"],
  ["news", "뉴스"],
  ["market", "시세·환율"],
  ["map", "지도"],
  ["video", "영상"],
  ["community", "카페"],
];
function currentPage() {
  return window.location.hash.slice(1) || "home";
}

function App() {
  const [page, setPage] = useState(currentPage);
  const [now, setNow] = useState(() => new Date());
  const [query, setQuery] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [styleMessage, setStyleMessage] = useState("");
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      return localStorage.getItem("theme") === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  });
  const [labOpen, setLabOpen] = useState(() => {
    try {
      return localStorage.getItem("labOpen") !== "false";
    } catch {
      return true;
    }
  });
  const lab = useLabStream();
  const faultRevision = useFaultRevision();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("theme", theme);
    } catch {
      // 비공개 모드 등에서 저장이 막혀도 동작은 유지한다.
    }
  }, [theme]);
  useEffect(() => {
    try {
      localStorage.setItem("labOpen", String(labOpen));
    } catch {
      // 저장 실패는 무시.
    }
  }, [labOpen]);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    const change = () => setPage(currentPage());
    window.addEventListener("hashchange", change);
    return () => {
      clearInterval(timer);
      window.removeEventListener("hashchange", change);
    };
  }, []);
  useEffect(() => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.dataset.portalStyle = "";
    const requestId = crypto.randomUUID();
    link.href = `/api/assets/portal.css?rid=${requestId}`;
    const start = performance.now();
    // Keep the current stylesheet until the new request settles, so a reload
    // that succeeds does not flash an unstyled page.
    const settle = () =>
      document
        .querySelectorAll("link[data-portal-style]")
        .forEach((other) => other !== link && other.remove());
    link.onload = () => {
      settle();
      setStyleMessage("");
      recordBrowser(
        "style-loaded",
        "/api/assets/portal.css",
        "link load 이벤트 · 포털 CSS 적용",
        performance.now() - start,
        requestId,
      );
    };
    link.onerror = () => {
      settle();
      setStyleMessage(
        "CSS 로드 실패 · 브라우저 기본 스타일로 표시 중",
      );
      recordBrowser(
        "style-error",
        "/api/assets/portal.css",
        "link error 이벤트 · 스타일을 적용하지 못함",
        performance.now() - start,
        requestId,
      );
    };
    document.head.append(link);
    return () => {
      link.onload = null;
      link.onerror = null;
    };
  }, []);
  useEffect(
    () => () =>
      document
        .querySelectorAll("link[data-portal-style]")
        .forEach((link) => link.remove()),
    [],
  );

  const navigate = (next: string) => {
    window.location.hash = next;
    setPage(next);
  };
  const search = (event: FormEvent) => {
    event.preventDefault();
    if (!query.trim()) return;
    setSearchQuery(query.trim());
    navigate("search");
  };
  const logout = async () => {
    try {
      await api("/api/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${profile?.session}` },
      });
      setProfile(null);
    } catch (error) {
      setStyleMessage(
        error instanceof Error ? error.message : "로그아웃 실패",
      );
    }
  };

  return (
    <main>
      <header className="site-header">
        <button
          className="wordmark"
          onClick={() => navigate("home")}
          aria-label="RESILIENCE 홈"
        >
          re<span>:</span>silience
        </button>
        <nav aria-label="서비스 메뉴">
          {navigation.map(([id, label]) => (
            <button
              key={id}
              className={page === id ? "selected" : ""}
              onClick={() => navigate(id)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="header-account">
          <button
            className="chip"
            onClick={() => setTheme((value) => (value === "dark" ? "light" : "dark"))}
            aria-label="밝게/어둡게 전환"
          >
            {theme === "dark" ? "라이트" : "다크"}
          </button>
          <button
            className="chip"
            onClick={() => setLabOpen((value) => !value)}
            aria-pressed={labOpen}
          >
            {labOpen ? "계측기 닫기" : "계측기 열기"}
          </button>
          <time>{now.toLocaleTimeString("ko-KR", { hour12: false })}</time>
          {profile ? (
            <>
              <span>{profile.name}</span>
              <button onClick={logout}>로그아웃</button>
            </>
          ) : (
            <button onClick={() => setLoginOpen(true)}>로그인</button>
          )}
        </div>
      </header>
      <div className={`workspace${labOpen ? "" : " lab-closed"}`}>
        <div className="service-column">
          <div className="service-boundary">
            <span>
              <i /> 실험 대상 서비스
            </span>
          </div>
          <div className="service-toolbar">
            <form className="search" onSubmit={search}>
              <span aria-hidden="true">⌕</span>
              <input
                aria-label="뉴스 검색"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="뉴스 검색"
              />
              <button aria-label="검색 실행">검색</button>
            </form>
          </div>
          {styleMessage && (
            <p className="asset-warning" role="status">
              {styleMessage}
            </p>
          )}
          <div className="portal-skin" key={page}>
            <Boundary resetKey={`${page} ${faultRevision}`}>
              {page === "home" && (
                <>
                  <HomeBoard navigate={navigate} />
                  <nav className="quick-links" aria-label="바로가기">
                    {navigation.slice(1).map(([id, label]) => (
                      <button key={id} onClick={() => navigate(id)}>
                        <span>{label}</span>
                      </button>
                    ))}
                  </nav>
                </>
              )}
              {page === "news" && <News />}
              {page === "search" && (
                <News key={searchQuery} query={searchQuery} />
              )}
              {page === "market" && <Market />}
              {page === "map" && <MapView />}
              {page === "video" && <VideoView />}
              {page === "community" && (
                <Community
                  profile={profile}
                  openLogin={() => setLoginOpen(true)}
                />
              )}
              {!navigation.some(([id]) => id === page) && page !== "search" && (
                <section>
                  <h2>페이지 없음</h2>
                  <button onClick={() => navigate("home")}>홈으로</button>
                </section>
              )}
            </Boundary>
            <footer className="portal-footer">
              <span>re:silience</span>
              <p>웹 복원력 실험실 · 2026 CLP</p>
            </footer>
          </div>
        </div>
        <Boundary resetKey="lab">
          <Lab data={lab.data} error={lab.error} delayMs={lab.delayMs} />
        </Boundary>
      </div>
      {loginOpen && (
        <LoginDialog
          close={() => setLoginOpen(false)}
          complete={(value) => {
            setProfile(value);
            setLoginOpen(false);
          }}
        />
      )}
    </main>
  );
}

function LoginDialog({
  close,
  complete,
}: {
  close: () => void;
  complete: (profile: Profile) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [email, setEmail] = useState("demo@resilience.local");
  const [password, setPassword] = useState("resilience");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      complete(
        await api<Profile>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ email, password }),
        }),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "로그인 실패");
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog
      className="login-dialog"
      ref={dialog}
      onCancel={close}
      aria-label="로그인"
    >
      <button className="dialog-close" onClick={close} aria-label="로그인 닫기">
        ×
      </button>
      <p className="eyebrow">YOUR PERSONAL SPACE</p>
      <h2>로그인</h2>
      <p className="muted">데모 계정</p>
      <form onSubmit={submit}>
        <label>
          이메일
          <input
            autoFocus
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label>
          비밀번호
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {error && (
          <p className="alert" role="alert">
            {error}
          </p>
        )}
        <button className="login-submit" disabled={busy}>
          {busy ? "로그인 중…" : "로그인"}
        </button>
      </form>
      <small>
        demo@resilience.local / resilience
        <br />
        표시 이름 karylyuu · 세션 유효시간 1시간
        <br />
        개인정보 입력 금지
      </small>
    </dialog>
  );
}

export default App;
