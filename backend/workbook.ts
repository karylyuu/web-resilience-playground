import ExcelJS from "exceljs";
import JSZip from "jszip";
import { catalog, corruptionNames } from "./faults";
import type { Corruption } from "./faults";
import { host } from "./host";
import { snapshot } from "./telemetry";
import { summarizeDefense } from "./defense";
import type { DefenseRun } from "./defense";
import { features } from "./features";
import { summarizeImpact } from "./impact";
import type { ImpactRun } from "./impact";
import { outcomeNames, summarize, targets, verdictNames } from "./verification";
import type { Run } from "./verification";

/*
 * 엑셀은 네 장만 만든다.
 *   요약       반복 실험과 대응 비교의 결론과 그래프. 이 장만 봐도 결과를 알 수 있게.
 *   반복 실험   요청을 한 줄에 하나씩.
 *   요청 기록  서버 기록과 사용자 쪽 기록을 한 줄에 나란히.
 *   PC 자원    1초마다 잰 CPU·메모리와 꺾은선 그래프.
 */
type Snapshot = ReturnType<typeof snapshot>;
type Cell = ExcelJS.CellValue;

const BLUE = "2A78D6";
const ORANGE = "EB6834";
const GRAY = "A9B2BA";
const HEAD = "FF1F3A33";
const faultLabel = (key: string) =>
  catalog.find((item) => item.key === key)?.label ?? key;
const corruptionLabel = (kind: string | null) =>
  kind ? (corruptionNames[kind as Corruption] ?? kind) : "";
const targetLabel = (path: string) =>
  targets.find((item) => item.path === path)?.label ?? path;
const routeLabels: Record<string, string> = {
  "/api/market": "시세·환율",
  "/api/feed": "뉴스",
  "/api/sections": "분야별 뉴스",
  "/api/tech": "테크 뉴스",
  "/api/popular": "개발자 인기글",
  "/api/weather": "날씨",
  "/api/community": "카페",
  "/api/search": "검색",
  "/api/pulse": "연결 확인",
  "/api/assets/img": "기사 이미지",
  "/api/assets/portal.css": "화면 스타일",
};
const routeLabel = (route: string) => routeLabels[route] ?? route;
const pad = (value: number) => String(value).padStart(2, "0");
function localTime(value: string) {
  const at = new Date(value);
  return `${at.getMonth() + 1}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}
const gib = (mib: number) => Math.round((mib / 1024) * 100) / 100;
const round = (value: number | null | undefined, digits = 0) =>
  value === null || value === undefined
    ? null
    : Math.round(value * 10 ** digits) / 10 ** digits;

/* ---- 표 ---- */
function paintHead(row: ExcelJS.Row, count: number) {
  for (let column = 1; column <= count; column++) {
    const cell = row.getCell(column);
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD } };
    cell.alignment = { vertical: "middle", wrapText: true };
  }
  row.height = 32;
}
function listSheet(
  book: ExcelJS.Workbook,
  name: string,
  columns: { head: string; width: number; format?: string }[],
  rows: Cell[][],
) {
  const sheet = book.addWorksheet(name);
  columns.forEach((column, index) => {
    sheet.getColumn(index + 1).width = column.width;
    if (column.format) sheet.getColumn(index + 1).numFmt = column.format;
  });
  sheet.addRow(columns.map((column) => column.head));
  paintHead(sheet.getRow(1), columns.length);
  sheet.addRows(rows);
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.autoFilter = {
    from: "A1",
    to: { row: Math.max(1, rows.length + 1), column: columns.length },
  };
  return sheet;
}

/* ---- 그래프(엑셀에서 고칠 수 있는 기본 막대·꺾은선) ---- */
type Series = { name: string; color: string; column: string; values: (number | null)[] };
type Chart = {
  sheet: ExcelJS.Worksheet;
  kind: "column" | "line";
  title: string;
  unit: string;
  labelColumn: string;
  labels: string[];
  firstRow: number;
  series: Series[];
  max?: number;
  from: [column: number, row: number];
  to: [column: number, row: number];
};
const xml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[
        character
      ]!,
  );
const richText = (text: string, size: number, bold: boolean) =>
  `<c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}" b="${bold ? 1 : 0}"/></a:pPr><a:r><a:rPr lang="ko-KR" sz="${size}" b="${bold ? 1 : 0}"/><a:t>${xml(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/>`;
const fill = (color: string) => `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
const textStyle = (size: number) =>
  `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}">${fill("444444")}</a:defRPr></a:pPr><a:endParaRPr lang="ko-KR"/></a:p></c:txPr>`;

function chartXml(chart: Chart) {
  const last = chart.firstRow + chart.labels.length - 1;
  const ref = (column: string) =>
    xml(`'${chart.sheet.name}'!$${column}$${chart.firstRow}:$${column}$${last}`);
  const category = `<c:cat><c:strRef><c:f>${ref(chart.labelColumn)}</c:f><c:strCache><c:ptCount val="${chart.labels.length}"/>${chart.labels.map((label, index) => `<c:pt idx="${index}"><c:v>${xml(label)}</c:v></c:pt>`).join("")}</c:strCache></c:strRef></c:cat>`;
  const body = chart.series
    .map((series, index) => {
      const values = `<c:val><c:numRef><c:f>${ref(series.column)}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${series.values.length}"/>${series.values.map((value, point) => (value === null ? "" : `<c:pt idx="${point}"><c:v>${value}</c:v></c:pt>`)).join("")}</c:numCache></c:numRef></c:val>`;
      const start = `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:v>${xml(series.name)}</c:v></c:tx>`;
      return chart.kind === "column"
        ? `${start}<c:spPr>${fill(series.color)}</c:spPr><c:invertIfNegative val="0"/><c:dLbls><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:spPr><a:noFill/></c:spPr>${textStyle(1000)}<c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>${category}${values}</c:ser>`
        : `${start}<c:spPr><a:ln w="22225">${fill(series.color)}</a:ln></c:spPr><c:marker><c:symbol val="none"/></c:marker>${category}${values}<c:smooth val="0"/></c:ser>`;
    })
    .join("");
  const plot =
    chart.kind === "column"
      ? `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${body}<c:gapWidth val="70"/><c:overlap val="-8"/><c:axId val="10"/><c:axId val="20"/></c:barChart>`
      : `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${body}<c:marker val="1"/><c:axId val="10"/><c:axId val="20"/></c:lineChart>`;
  const skip =
    chart.kind === "line"
      ? `<c:tickLblSkip val="${Math.max(1, Math.ceil(chart.labels.length / 8))}"/><c:tickMarkSkip val="${Math.max(1, Math.ceil(chart.labels.length / 8))}"/>`
      : "";
  const line = `<c:spPr><a:ln w="9525">${fill("D9D9D9")}</a:ln></c:spPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:roundedCorners val="0"/><c:chart><c:title>${richText(chart.title, 1300, true)}</c:title><c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${plot}<c:catAx><c:axId val="10"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/>${line}${textStyle(1000)}<c:crossAx val="20"/><c:crosses val="autoZero"/><c:auto val="0"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/>${skip}<c:noMultiLvlLbl val="1"/></c:catAx><c:valAx><c:axId val="20"/><c:scaling><c:orientation val="minMax"/>${chart.max ? `<c:max val="${chart.max}"/>` : ""}<c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln w="6350">${fill("EAEAEA")}</a:ln></c:spPr></c:majorGridlines><c:title>${richText(chart.unit, 1000, false)}</c:title><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${textStyle(1000)}<c:crossAx val="10"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx></c:plotArea>${chart.series.length > 1 ? `<c:legend><c:legendPos val="b"/><c:overlay val="0"/>${textStyle(1000)}</c:legend>` : ""}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`;
}

async function addCharts(buffer: ExcelJS.Buffer, charts: Chart[]) {
  const zip = await JSZip.loadAsync(buffer as unknown as Uint8Array);
  let overrides = "";
  const sheets = [...new Set(charts.map((chart) => chart.sheet))];
  let number = 0;
  for (const [index, sheet] of sheets.entries()) {
    const drawingNumber = index + 1;
    let anchors = "";
    let relations = "";
    for (const chart of charts.filter((item) => item.sheet === sheet)) {
      number += 1;
      zip.file(`xl/charts/chart${number}.xml`, chartXml(chart));
      const point = ([column, row]: [number, number]) =>
        `<xdr:col>${column}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;
      anchors += `<xdr:twoCellAnchor><xdr:from>${point(chart.from)}</xdr:from><xdr:to>${point(chart.to)}</xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${number + 1}" name="${xml(chart.title)}" descr="${xml(chart.title)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId${number}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
      relations += `<Relationship Id="rId${number}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${number}.xml"/>`;
      overrides += `<Override PartName="/xl/charts/chart${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`;
    }
    zip.file(
      `xl/drawings/drawing${drawingNumber}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anchors}</xdr:wsDr>`,
    );
    zip.file(
      `xl/drawings/_rels/drawing${drawingNumber}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relations}</Relationships>`,
    );
    overrides += `<Override PartName="/xl/drawings/drawing${drawingNumber}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`;
    zip.file(
      `xl/worksheets/_rels/sheet${sheet.id}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdCharts" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawingNumber}.xml"/></Relationships>`,
    );
    const file = `xl/worksheets/sheet${sheet.id}.xml`;
    const content = await zip.file(file)!.async("string");
    zip.file(
      file,
      content.replace("</worksheet>", '<drawing r:id="rIdCharts"/></worksheet>'),
    );
  }
  const types = await zip.file("[Content_Types].xml")!.async("string");
  zip.file("[Content_Types].xml", types.replace("</Types>", `${overrides}</Types>`));
  return zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
}

/* ---- 요약 ---- */
const total = (run: Run, pick: (summary: ReturnType<typeof summarize>) => number) =>
  run.conditions.reduce((sum, item) => sum + pick(summarize(item)), 0);

function addSummary(
  book: ExcelJS.Workbook,
  data: Snapshot,
  runs: Run[],
  impacts: ImpactRun[],
  defenses: DefenseRun[],
  charts: Chart[],
) {
  const sheet = book.addWorksheet("요약");
  [22, 15, 14, 14, 14, 16, 16, 16, 16, 4].forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });
  const line = (text: string, style: Partial<ExcelJS.Font> = {}) => {
    const row = sheet.addRow([text]);
    row.getCell(1).font = { size: 11, ...style };
    return row.number;
  };
  const table = (head: string[], rows: Cell[][]) => {
    const headRow = sheet.addRow(head);
    paintHead(headRow, head.length);
    for (const values of rows) {
      const row = sheet.addRow(values);
      row.height = 20;
      values.forEach((value, index) => {
        const cell = row.getCell(index + 1);
        cell.border = { bottom: { style: "thin", color: { argb: "FFE3E6E4" } } };
        if (typeof value === "number")
          cell.numFmt = Number.isInteger(value) ? "#,##0" : "#,##0.0";
        cell.alignment = { vertical: "middle", horizontal: index ? "center" : "left" };
      });
    }
    return headRow.number + 1;
  };

  line("re:silience 측정 결과", { size: 18, bold: true });
  line(
    `저장 ${localTime(data.capturedAt)} · 측정 PC: ${host.cpu}, ${host.cores}코어, 메모리 ${gib(host.memoryTotalMiB)}GB${host.container ? " (Docker 안에서 실행)" : ""}`,
    { color: { argb: "FF666666" } },
  );
  sheet.addRow([]);

  const run = [...runs].reverse().find((item) => item.completed);
  line("1. 반복 실험: 장애를 끈 상태(대조군)와 켠 상태(실험군) 비교", {
    size: 13,
    bold: true,
  });
  if (run) {
    const rows = run.conditions.map((item) => ({
      label: item.label,
      ...summarize(item),
    }));
    const tried = total(run, (item) => item.trials);
    line(
      `${targetLabel(run.target)} 기능, 장애 ${rows.length}가지를 각각 ${run.repeats}회. 한 회마다 요청 ${run.perTrial}개를 장애를 끄고 한 번, 켜고 한 번 보냄.`,
    );
    line(
      `장애를 켠 ${tried}회 중 찾은 횟수: 서버 기록만 보면 ${total(run, (item) => item.serverDetected)}회, 서버와 브라우저 기록을 비교하면 ${total(run, (item) => item.detected)}회.`,
      { bold: true },
    );
    line(
      `장애를 끈 ${tried}회 중 잘못 찾은 횟수(오탐): 서버 기록만 보면 ${total(run, (item) => item.serverFalseAlarms)}회, 비교하면 ${total(run, (item) => item.falseAlarms)}회.`,
    );
    line(`${localTime(run.startedAt)} 측정`, { color: { argb: "FF666666" } });
    const gray = { color: { argb: "FF666666" } };
    if (run.environment)
      line(
        `측정 PC: ${run.environment.cpu}, ${run.environment.cores}코어, 메모리 ${gib(run.environment.memoryMiB)}GB, ${run.environment.system}, Node ${run.environment.node}`,
        gray,
      );
    for (const item of run.conditions)
      if (item.strength) line(`${item.label}의 세기: ${item.strength}`, gray);
    const first = table(
      [
        "켠 장애",
        "반복 (회)",
        "찾은 횟수: 서버 기록만",
        "찾은 횟수: 두 기록 비교",
        "오탐 (두 기록 비교)",
        "사용자 대기, 장애 끔 (ms)",
        "사용자 대기, 장애 켬 (ms)",
        "서버 기록, 장애 켬 (ms)",
        "못 쓴 요청, 장애 켬 (%)",
      ],
      rows.map((row) => [
        row.label,
        row.trials,
        row.serverDetected,
        row.detected,
        row.falseAlarms,
        round(row.control.waitMs, 1),
        round(row.treated.waitMs, 1),
        round(row.treated.serverMs, 1),
        row.treated.requests
          ? round((100 * row.treated.failed) / row.treated.requests)
          : null,
      ]),
    );
    const below = first + rows.length + 1;
    const labels = rows.map((row) => row.label);
    charts.push(
      {
        sheet,
        kind: "column",
        title: `장애를 찾은 횟수 (${run.repeats}회 중)`,
        unit: "횟수",
        labelColumn: "A",
        labels,
        firstRow: first,
        series: [
          {
            name: "서버 기록만",
            color: ORANGE,
            column: "C",
            values: rows.map((row) => row.serverDetected),
          },
          {
            name: "두 기록 비교",
            color: BLUE,
            column: "D",
            values: rows.map((row) => row.detected),
          },
        ],
        max: run.repeats,
        from: [0, below],
        to: [4, below + 17],
      },
      {
        sheet,
        kind: "column",
        title: "요청 하나에 걸린 시간 (평균)",
        unit: "밀리초(ms)",
        labelColumn: "A",
        labels,
        firstRow: first,
        series: [
          {
            name: "사용자 대기, 장애 끔",
            color: GRAY,
            column: "F",
            values: rows.map((row) => round(row.control.waitMs, 1)),
          },
          {
            name: "사용자 대기, 장애 켬",
            color: BLUE,
            column: "G",
            values: rows.map((row) => round(row.treated.waitMs, 1)),
          },
          {
            name: "서버 기록, 장애 켬",
            color: ORANGE,
            column: "H",
            values: rows.map((row) => round(row.treated.serverMs, 1)),
          },
        ],
        from: [4, below],
        to: [9, below + 17],
      },
    );
    for (let index = 0; index < 19; index++) sheet.addRow([]);
    const finished = runs.filter((item) => item.completed);
    if (finished.length > 1) {
      line("지금까지 한 반복 실험", { bold: true });
      table(
        [
          "언제",
          "기능",
          "요청 수",
          "장애를 켠 횟수",
          "찾음: 서버 기록만",
          "찾음: 두 기록 비교",
          "오탐 (두 기록 비교)",
        ],
        [...finished]
          .reverse()
          .map((item) => [
            localTime(item.startedAt),
            targetLabel(item.target),
            item.perTrial,
            total(item, (row) => row.trials),
            total(item, (row) => row.serverDetected),
            total(item, (row) => row.detected),
            total(item, (row) => row.falseAlarms),
          ]),
      );
      sheet.addRow([]);
    }
  } else {
    line("끝까지 실행한 반복 실험 없음");
    sheet.addRow([]);
  }

  addImpactSummary(sheet, line, table, impacts, charts);
  addDefenseSummary(sheet, line, table, defenses, charts);

  line("4. 이번 기록의 모든 요청", { size: 13, bold: true });
  const groups = new Map<
    string,
    { count: number; wait: number; waits: number; server: number; failed: number }
  >();
  const order: string[] = [];
  for (const segment of data.segments) {
    if (segment.phase === "mixed") continue;
    const name =
      segment.phase === "active"
        ? segment.applied.map(faultLabel).join(" + ") || "장애가 다른 기능에만 걸림"
        : segment.phase === "baseline"
          ? "장애 켜기 전"
          : "장애를 끈 뒤";
    if (!groups.has(name)) {
      groups.set(name, { count: 0, wait: 0, waits: 0, server: 0, failed: 0 });
      order.push(name);
    }
    const group = groups.get(name)!;
    group.count += segment.count;
    group.waits += segment.userCount;
    group.wait += (segment.userMeanMs ?? 0) * segment.userCount;
    group.server += (segment.meanMs ?? 0) * segment.count;
    group.failed += ((segment.failurePercent ?? 0) * segment.count) / 100;
  }
  const rank = (name: string) =>
    name === "장애 켜기 전"
      ? 0
      : name === "장애를 끈 뒤"
        ? 3
        : name === "장애가 다른 기능에만 걸림"
          ? 2
          : 1;
  order.sort((a, b) => rank(a) - rank(b));
  table(
    [
      "상황",
      "요청 수",
      "못 쓴 요청",
      "못 쓴 비율 (%)",
      "사용자 대기 (ms)",
      "서버 기록 (ms)",
    ],
    order.length
      ? order.map((name) => {
          const group = groups.get(name)!;
          return [
            name,
            group.count,
            Math.round(group.failed),
            group.count ? round((100 * group.failed) / group.count) : null,
            group.waits ? round(group.wait / group.waits, 1) : null,
            group.count ? round(group.server / group.count, 1) : null,
          ];
        })
      : [["기록 없음", null, null, null, null, null]],
  );
  return sheet;
}

/* ---- 요약: 영향 범위 실험 ---- */
function addImpactSummary(
  sheet: ExcelJS.Worksheet,
  line: (text: string, style?: Partial<ExcelJS.Font>) => number,
  table: (head: string[], rows: Cell[][]) => number,
  impacts: ImpactRun[],
  charts: Chart[],
) {
  line("2. 영향 범위 실험: 장애를 걸었을 때 어느 기능까지 영향이 갔는가", {
    size: 13,
    bold: true,
  });
  const run = [...impacts].reverse().find((item) => item.completed);
  if (!run) {
    line("끝까지 실행한 영향 범위 실험 없음");
    sheet.addRow([]);
    return;
  }
  const label = (path: string | null) =>
    features.find((item) => item.path === path)?.label ?? "서버 전체";
  const gray = { color: { argb: "FF666666" } };
  const columns = run.conditions.map((item) => ({
    item,
    summary: summarizeImpact(item),
  }));
  line(
    `일곱 기능 모두에 요청을 보냄. 한 회마다 기능당 ${run.perFeature}개, 장애를 끄고 한 번, 켜고 한 번. 장애마다 ${run.repeats}회.`,
  );
  line(
    `${localTime(run.startedAt)} 측정 · ${run.environment.cpu}, ${run.environment.cores}코어, 메모리 ${gib(run.environment.memoryMiB)}GB`,
    gray,
  );
  const first = table(
    [
      "켠 장애",
      "건 곳",
      "반복 (회)",
      "영향받은 기능 (7개 중)",
      "정확히 짚은 회",
      "장애를 끈 회의 오탐",
    ],
    columns.map(({ item, summary }) => [
      item.label,
      label(item.scope),
      summary.trials,
      summary.reached,
      summary.exact,
      summary.trials - summary.clean,
    ]),
  );
  const below = first + columns.length + 1;
  charts.push({
    sheet,
    kind: "column",
    title: "영향받은 기능 수 (7개 중)",
    unit: "기능",
    labelColumn: "A",
    labels: columns.map(({ item }) => item.label),
    firstRow: first,
    series: [
      {
        name: "영향받은 기능",
        color: BLUE,
        column: "D",
        values: columns.map(({ summary }) => summary.reached),
      },
    ],
    max: features.length,
    from: [0, below],
    to: [4, below + 15],
  });
  for (let index = 0; index < 17; index++) sheet.addRow([]);
  line("기능마다 영향을 받은 회 수와 사용자 대기", { bold: true });
  table(
    [
      "기능",
      ...columns.map(({ item }) => `${item.label} (회)`),
      ...columns.map(({ item }) => `${item.label} 사용자 대기 (ms)`),
    ],
    features.map((feature) => {
      const rows = columns.map(({ summary }) =>
        summary.features.find((row) => row.path === feature.path)!,
      );
      return [
        feature.label,
        ...rows.map((row) => row.treated.affected),
        ...rows.map((row) => round(row.treated.waitMs, 1)),
      ];
    }),
  );
  sheet.addRow([]);
}

/* ---- 요약: 대응 전후 비교 ---- */
function addDefenseSummary(
  sheet: ExcelJS.Worksheet,
  line: (text: string, style?: Partial<ExcelJS.Font>) => number,
  table: (head: string[], rows: Cell[][]) => number,
  defenses: DefenseRun[],
  charts: Chart[],
) {
  line("3. 대응 전후 비교: 대응을 끈 요청(대조군)과 켠 요청(실험군)", {
    size: 13,
    bold: true,
  });
  // 장애마다 가장 최근 결과 하나씩, 장애 목록 순서로.
  const latest = catalog.flatMap((item) => {
    const found = defenses.filter((run) => run.fault === item.key).at(-1);
    return found ? [found] : [];
  });
  if (!latest.length) {
    line("실행한 대응 비교 없음");
    sheet.addRow([]);
    return;
  }
  const seconds = (ms: number | null) => (ms === null ? null : round(ms / 1000, 1));
  const cells = (run: DefenseRun) => {
    const off = summarizeDefense(run.off);
    const on = summarizeDefense(run.on);
    return { run, off, on };
  };
  const rows = latest.map(cells);
  line(
    "같은 장애를 켜 두고 두 요청을 섞어 보냄. 대응을 켠 쪽은 한도까지만 기다리고, 쓸 수 있는 답이 없으면 직전에 받은 데이터(저장본)를 보여 줌.",
  );
  const first = table(
    [
      "켠 장애",
      "요청 수 (각각)",
      "쓸 수 있었던 요청, 대응 끔",
      "쓸 수 있었던 요청, 대응 켬",
      "그중 저장본",
      "사용자 대기, 대응 끔 (ms)",
      "사용자 대기, 대응 켬 (ms)",
      "저장본: 몇 초 전 데이터",
      "한도 (ms)",
    ],
    rows.map(({ run, off, on }) => [
      run.label,
      off.count,
      off.ok,
      on.ok,
      on.saved,
      round(off.meanMs, 1),
      round(on.meanMs, 1),
      seconds(on.ageMs),
      run.limitMs,
    ]),
  );
  const below = first + rows.length + 1;
  const labels = rows.map(({ run }) => run.label);
  const shared = {
    sheet,
    kind: "column" as const,
    labelColumn: "A",
    labels,
    firstRow: first,
  };
  charts.push(
    {
      ...shared,
      title: "쓸 수 있었던 요청",
      unit: "건",
      series: [
        {
          name: "대응 끔",
          color: GRAY,
          column: "C",
          values: rows.map(({ off }) => off.ok),
        },
        {
          name: "대응 켬",
          color: BLUE,
          column: "D",
          values: rows.map(({ on }) => on.ok),
        },
      ],
      max: Math.max(...rows.map(({ off }) => off.count)),
      from: [0, below],
      to: [4, below + 17],
    },
    {
      ...shared,
      title: "사용자 대기 (평균)",
      unit: "밀리초(ms)",
      series: [
        {
          name: "대응 끔",
          color: GRAY,
          column: "F",
          values: rows.map(({ off }) => round(off.meanMs, 1)),
        },
        {
          name: "대응 켬",
          color: BLUE,
          column: "G",
          values: rows.map(({ on }) => round(on.meanMs, 1)),
        },
      ],
      from: [4, below],
      to: [9, below + 17],
    },
  );
  for (let index = 0; index < 19; index++) sheet.addRow([]);
  if (defenses.length > 1) {
    line("지금까지 한 대응 비교", { bold: true });
    table(
      [
        "언제",
        "켠 장애",
        "요청 수 (각각)",
        "쓸 수 있었던 요청, 대응 끔",
        "쓸 수 있었던 요청, 대응 켬",
        "사용자 대기, 대응 끔 (ms)",
        "사용자 대기, 대응 켬 (ms)",
        "저장본: 몇 초 전 데이터",
        "장애 상태가 어긋난 요청",
      ],
      [...defenses].reverse().map((run) => {
        const { off, on } = cells(run);
        return [
          localTime(run.at),
          run.label,
          off.count,
          off.ok,
          on.ok,
          round(off.meanMs, 1),
          round(on.meanMs, 1),
          seconds(on.ageMs),
          run.mismatched,
        ];
      }),
    );
    sheet.addRow([]);
  }
}

export async function exportWorkbook(
  data: Snapshot,
  runs: Run[],
  impacts: ImpactRun[],
  defenses: DefenseRun[],
) {
  const book = new ExcelJS.Workbook();
  book.creator = "re:silience";
  book.created = new Date(data.capturedAt);
  const charts: Chart[] = [];
  addSummary(book, data, runs, impacts, defenses, charts);

  listSheet(
    book,
    "반복 실험",
    [
      { head: "언제", width: 16 },
      { head: "실험", width: 12 },
      { head: "기능", width: 14 },
      { head: "장애", width: 16 },
      { head: "회차", width: 8 },
      { head: "구분", width: 16 },
      { head: "요청 번호", width: 10 },
      { head: "사용자 대기 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 기록 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 멈춤: 계산 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 멈춤: 메모리 정리 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 기록만 본 판정", width: 14 },
      { head: "두 기록 비교 판정", width: 18 },
      { head: "근거", width: 56 },
      { head: "넣은 손상", width: 18 },
      { head: "이 회의 판정", width: 18 },
      { head: "결과", width: 12 },
    ],
    [
      ...runs.flatMap((run) =>
        run.conditions.flatMap((condition) =>
          condition.trials.flatMap((trial, trialIndex) =>
            (
              [
                ["대조군 (장애 끔)", trial.control],
                ["실험군 (장애 켬)", trial.treated],
              ] as const
            ).flatMap(([group, side]) =>
              side.requests.map((item, index) => [
                localTime(trial.at),
                "탐지",
                targetLabel(run.target),
                condition.label,
                trialIndex + 1,
                group,
                index + 1,
                item.waitMs,
                item.serverMs,
                item.cpuStallMs,
                item.memoryStallMs,
                item.serverProblem ? "문제" : "정상",
                verdictNames[item.verdict],
                item.reason,
                corruptionLabel(item.corruption),
                verdictNames[side.verdict],
                group.startsWith("대조군") && side.outcome === "correct"
                  ? "정상"
                  : outcomeNames[side.outcome],
              ]),
            ),
          ),
        ),
      ),
      ...impacts.flatMap((run) =>
        run.conditions.flatMap((condition) =>
          condition.trials.flatMap((trial, trialIndex) =>
            (
              [
                ["대조군 (장애 끔)", trial.control],
                ["실험군 (장애 켬)", trial.treated],
              ] as const
            ).flatMap(([group, readings]) =>
              readings.flatMap((reading) =>
                reading.requests.map((item, index) => [
                  localTime(trial.at),
                  "영향 범위",
                  features.find((feature) => feature.path === reading.path)?.label ??
                    reading.path,
                  condition.label,
                  trialIndex + 1,
                  group,
                  index + 1,
                  item.waitMs,
                  item.serverMs,
                  item.cpuStallMs,
                  item.memoryStallMs,
                  item.serverProblem ? "문제" : "정상",
                  verdictNames[item.verdict],
                  item.reason,
                  corruptionLabel(item.corruption),
                  verdictNames[reading.verdict],
                  reading.affected ? "영향" : "영향 없음",
                ]),
              ),
            ),
          ),
        ),
      ),
    ],
  );

  listSheet(
    book,
    "요청 기록",
    [
      { head: "언제", width: 16 },
      { head: "기능", width: 16 },
      { head: "켜진 장애", width: 18 },
      { head: "이 요청에 걸린 장애", width: 18 },
      { head: "서버 응답", width: 12 },
      { head: "사용자 대기 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 기록 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 멈춤: 계산 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 멈춤: 메모리 정리 (ms)", width: 13, format: "#,##0.0" },
      { head: "서버 기록만 본 판정", width: 14 },
      { head: "두 기록 비교 판정", width: 18 },
      { head: "근거", width: 56 },
      { head: "넣은 손상", width: 18 },
    ],
    data.requests.map((item) => [
      localTime(item.startedAt),
      routeLabel(item.route),
      item.faults.map(faultLabel).join(" + ") || "없음",
      item.applied.map(faultLabel).join(" + ") || "없음",
      item.status === null ? "응답 없음" : item.status,
      item.waitMs,
      item.durationMs,
      item.cpuStallMs,
      item.memoryStallMs,
      item.serverProblem ? "문제" : "정상",
      verdictNames[item.verdict],
      item.reason,
      corruptionLabel(item.corruption),
    ]),
  );

  const resources = data.resources.map((item) => ({
    at: localTime(item.at),
    cpu: round(item.systemCpuPercent, 1),
    serverCpu: round(item.cpuPercent / item.cores, 1),
    memory: gib(item.systemMemoryUsedMiB),
    serverMemory: gib(item.rssMiB),
    faults: item.faults.map(faultLabel).join(" + ") || "없음",
  }));
  const pc = listSheet(
    book,
    "PC 자원",
    [
      { head: "언제", width: 16 },
      { head: "PC 전체 CPU (%)", width: 14, format: "0.0" },
      { head: "그중 실험 서버 (%)", width: 14, format: "0.0" },
      { head: "PC 메모리 사용 (GB)", width: 14, format: "0.00" },
      { head: "그중 실험 서버 (GB)", width: 14, format: "0.00" },
      { head: "켜진 장애", width: 20 },
    ],
    resources.map((item) => [
      item.at,
      item.cpu,
      item.serverCpu,
      item.memory,
      item.serverMemory,
      item.faults,
    ]),
  );
  if (resources.length > 1) {
    const shared = {
      sheet: pc,
      kind: "line" as const,
      labelColumn: "A",
      labels: resources.map((item) => item.at.split(" ")[1]),
      firstRow: 2,
    };
    charts.push(
      {
        ...shared,
        title: "CPU 사용률",
        unit: "%",
        max: 100,
        series: [
          {
            name: "PC 전체",
            color: BLUE,
            column: "B",
            values: resources.map((item) => item.cpu),
          },
          {
            name: "그중 실험 서버",
            color: ORANGE,
            column: "C",
            values: resources.map((item) => item.serverCpu),
          },
        ],
        from: [7, 1],
        to: [17, 19],
      },
      {
        ...shared,
        title: `메모리 사용량 (전체 ${gib(host.memoryTotalMiB)}GB)`,
        unit: "GB",
        max: Math.ceil(host.memoryTotalMiB / 1024),
        series: [
          {
            name: "PC 전체",
            color: BLUE,
            column: "D",
            values: resources.map((item) => item.memory),
          },
          {
            name: "그중 실험 서버",
            color: ORANGE,
            column: "E",
            values: resources.map((item) => item.serverMemory),
          },
        ],
        from: [7, 20],
        to: [17, 38],
      },
    );
  }
  return addCharts(await book.xlsx.writeBuffer(), charts);
}
