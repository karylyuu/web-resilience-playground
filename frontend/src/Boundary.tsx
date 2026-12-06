import { Component } from "react";
import type { ReactNode } from "react";
import { recordBrowser } from "./api";

/** 그리다가 오류가 나도 그 자리만 멈추고, 나머지 화면은 남게 한다. */
export class Boundary extends Component<
  { resetKey: string; children: ReactNode },
  { failed: boolean; key: string }
> {
  state = { failed: false, key: this.props.resetKey };

  static getDerivedStateFromError() {
    return { failed: true };
  }
  // 메뉴를 옮기거나 장애를 바꾸면 다시 그려 본다.
  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { failed: boolean; key: string },
  ) {
    return props.resetKey === state.key ? null : { failed: false, key: props.resetKey };
  }
  componentDidCatch(error: Error) {
    recordBrowser("render-error", window.location.hash || "#home", error.message);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="service-error" role="alert">
        <strong>화면을 그릴 수 없음</strong>
        <button onClick={() => this.setState({ failed: false })}>다시 그리기</button>
      </div>
    );
  }
}
