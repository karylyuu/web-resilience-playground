import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";

/*
 * 이 서버가 실행 중인 PC의 정보와 CPU 사용률.
 * Windows 작업 관리자는 "% Processor Utility"(부스트 클럭까지 반영)를 보여 준다.
 * Node의 os.cpus()는 시간 기준이라 같은 순간에도 값이 더 낮게 나온다. 그래서
 * Windows에서는 작업 관리자와 같은 카운터를 읽고, 읽을 수 없으면
 * 운영체제 시간 기준으로 계산한다.
 */
const container = existsSync("/.dockerenv");
export const host = {
  cpu: (os.cpus()[0]?.model ?? "알 수 없음").replace(/\((R|TM)\)/g, "").replace(/\s+/g, " ").trim(),
  cores: os.cpus().length,
  memoryTotalMiB: os.totalmem() / 1024 / 1024,
  system: `${os.type() === "Windows_NT" ? "Windows" : os.type()} ${os.release()}`,
  container,
  cpuBasis: "time" as "task-manager" | "time",
};

let utility: number | null = null;
let utilityAt = 0;
// 카운터 이름은 언어와 상관없이 영어로 찾을 수 있는 .NET 카운터를 쓴다(한국어 Windows 포함).
const reader = `
  $ErrorActionPreference = 'Stop'
  $counter = New-Object Diagnostics.PerformanceCounter('Processor Information', '% Processor Utility', '_Total')
  while ($true) {
    [Console]::Out.WriteLine($counter.NextValue().ToString([Globalization.CultureInfo]::InvariantCulture))
    [Console]::Out.Flush()
    Start-Sleep -Milliseconds 1000
  }
`;
if (process.platform === "win32") {
  try {
    const counter = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", reader],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    let first = true;
    counter.on("error", () => undefined);
    counter.stdout.on("data", (chunk) => {
      const lines = String(chunk).trim().split(/\r?\n/);
      const value = Number(lines[lines.length - 1]);
      // 첫 값은 비교할 앞 표본이 없어 항상 0이다.
      if (first || !Number.isFinite(value)) {
        first = false;
        return;
      }
      utility = Math.min(100, Math.max(0, value));
      utilityAt = Date.now();
      host.cpuBasis = "task-manager";
    });
    counter.unref();
    (counter.stdout as unknown as { unref?: () => void }).unref?.();
    process.on("exit", () => counter.kill());
  } catch {
    // 읽을 수 없으면 아래의 시간 기준을 쓴다.
  }
}

function cpuTimes() {
  let busy = 0;
  let total = 0;
  for (const core of os.cpus()) {
    const { user, nice, sys, irq, idle } = core.times;
    busy += user + nice + sys + irq;
    total += user + nice + sys + irq + idle;
  }
  return { busy, total };
}
let previous = cpuTimes();

/** 이 PC 전체 CPU 사용률(모든 코어를 다 쓰면 100%). */
export function systemCpuPercent() {
  const current = cpuTimes();
  const total = current.total - previous.total;
  const busy = current.busy - previous.busy;
  previous = current;
  if (utility !== null && Date.now() - utilityAt < 5000) return utility;
  host.cpuBasis = "time";
  return total ? (busy / total) * 100 : 0;
}
