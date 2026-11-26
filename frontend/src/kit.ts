import { labCommand } from "./api";
import type { Fault } from "./types";

/* 실험 화면들이 함께 쓰는 것. */

/** 장애를 끈 뒤 다음 회로 넘어가기 전에 쉬는 시간. */
export const SETTLE_MS = 500;

export type Step = { key: string; text: string; state: "now" | "ok" | "bad" };

export const clamp = (value: string, min: number, max: number, fallback: number) =>
  Math.min(max, Math.max(min, Math.round(Number(value) || fallback)));
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(data.message ?? `실험 요청 실패 (${response.status})`);
  return data as T;
}
export async function command(body: Record<string, unknown>) {
  const reply = await labCommand(body);
  if (reply.status >= 400) throw new Error(reply.body.message ?? "명령 거절");
}

type LabState = { inFlight: number; catalog: Fault[] };
export async function isReady(key: string) {
  const state = await request<LabState>("/api/lab/status");
  return state.catalog.find((item) => item.key === key)?.ready ?? false;
}
/** 이미 나가 있던 화면 요청이 끝날 때까지 기다린다. */
export async function waitForQuiet() {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!(await request<LabState>("/api/lab/status")).inFlight) return;
    await pause(300);
  }
}
/** 메모리는 목표량까지 채운 뒤부터 잰다. */
export async function waitUntilReady(key: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await isReady(key)) return;
    await pause(200);
  }
  throw new Error("장애가 준비되지 않음");
}
