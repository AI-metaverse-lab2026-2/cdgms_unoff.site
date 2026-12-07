// NEIS 교육정보 개방 포털에서 급식·학사일정·시간표를 받아 각 폴더의 JSON 파일로 저장합니다.
// GitHub Actions(.github/workflows/update-data.yml)에서 실행되며, API 키는 환경변수로만 전달받습니다.
//   NEIS_KEY / ATPT_CODE / SCHOOL_CODE : GitHub Secrets에서 전달
//   GRADES / CLASSES                   : 학년·반 목록 (예: "1 2 3")
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const { NEIS_KEY, ATPT_CODE, SCHOOL_CODE } = process.env;
const GRADES = (process.env.GRADES || "1 2 3").split(/\s+/).filter(Boolean);
const CLASSES = (process.env.CLASSES || "1 2 3").split(/\s+/).filter(Boolean);
const OUT_DIR = process.env.OUT_DIR || ".";                 // 저장 기준 폴더 (보통 저장소 최상위)
const RETRY_MS = Number(process.env.RETRY_MS ?? 3000);      // 요청 실패 시 다시 시도하기 전 기다리는 시간
const BASE = "https://open.neis.go.kr/hub";

if (!NEIS_KEY || !ATPT_CODE || !SCHOOL_CODE) {
  console.error("::error::NEIS_KEY, ATPT_CODE, SCHOOL_CODE 가 설정되지 않았습니다. 저장소의 Secrets를 확인하세요.");
  process.exit(1);
}

/* ---------- 날짜 도구: 한국시간 기준 (UTC 필드에 한국시간을 담아 사용) ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = new Date(Date.now() + 9 * 3600 * 1000);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const ymd = (d) => d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, "0") + String(d.getUTCDate()).padStart(2, "0");
const monday = addDays(today, -((today.getUTCDay() + 6) % 7));          // 이번 주 월요일
const firstOfMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
const updated = today.toISOString().replace("Z", "+09:00").replace(/\.\d{3}/, "");

/* ---------- NEIS 요청: 실패하면 3번까지 다시 시도, 키가 담긴 주소는 로그에 남기지 않음 ---------- */
async function neisGet(service, params) {
  const qs = new URLSearchParams({
    KEY: NEIS_KEY, Type: "json", pIndex: "1", pSize: "1000",
    ATPT_OFCDC_SC_CODE: ATPT_CODE, SD_SCHUL_CODE: SCHOOL_CODE, ...params
  });
  let lastError;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${BASE}/${service}?${qs}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const code = json.RESULT && json.RESULT.CODE;
      if (code === "INFO-200") return [];                                  // 해당 기간 자료 없음 (정상: 방학 등)
      if (code) throw new Error(`NEIS 응답 오류 ${code} ${json.RESULT.MESSAGE || ""}`.trim());
      const block = json[service];
      return (block && block[1] && block[1].row) || [];
    } catch (e) {
      lastError = e;
      if (i < 2) await sleep(RETRY_MS * (i + 1));
    }
  }
  throw new Error(`${service} 요청 실패 (${lastError.message})`);
}

/* ---------- 1) 급식: 이번 주 월요일부터 30일 ---------- */
async function buildMeal() {
  const rows = await neisGet("mealServiceDietInfo", { MLSV_FROM_YMD: ymd(monday), MLSV_TO_YMD: ymd(addDays(today, 30)) });
  return {
    updated,
    meals: rows.map((r) => ({
      date: r.MLSV_YMD,
      type: r.MMEAL_SC_NM,
      calories: r.CAL_INFO,
      menu: String(r.DDISH_NM || "").split(/<br\s*\/?>/i).map((s) => s.trim()).filter(Boolean)   // "<br/>"로 이어진 메뉴를 배열로
    }))
  };
}

/* ---------- 2) 학사일정: 이번 달 1일부터 150일 ---------- */
async function buildSchedule() {
  const from = ymd(firstOfMonth), to = ymd(addDays(today, 150));
  const rows = await neisGet("SchoolSchedule", { AA_FROM_YMD: from, AA_TO_YMD: to });
  return { updated, range: { from, to }, schedule: rows.map((r) => ({ date: r.AA_YMD, event: r.EVENT_NM })) };
}

/* ---------- 3) 시간표: 학년·반마다 따로 요청, 이번 주 월요일부터 4주 ---------- */
async function buildTimetable() {
  const from = ymd(monday), to = ymd(addDays(today, 28));
  const classes = {};
  for (const g of GRADES) {
    for (const c of CLASSES) {
      const rows = await neisGet("misTimetable", { GRADE: g, CLASS_NM: c, TI_FROM_YMD: from, TI_TO_YMD: to });
      const byDay = {};                                                    // { 날짜: { 교시: Set(과목) } }
      for (const r of rows) {
        const day = (byDay[r.ALL_TI_YMD] = byDay[r.ALL_TI_YMD] || {});
        const p = Number(r.PERIO);
        (day[p] = day[p] || new Set()).add(String(r.ITRT_CNTNT || "").trim());
      }
      classes[`${g}-${c}`] = Object.fromEntries(
        Object.keys(byDay).sort().map((d) => [
          d,
          Object.keys(byDay[d]).map(Number).sort((a, b) => a - b).map((p) => ({
            period: p,
            subject: [...byDay[d][p]].filter(Boolean).join(" / ")          // 같은 교시에 수업이 둘이면 " / "로 합침
          }))
        ])
      );
      await sleep(300);                                                    // NEIS 서버에 부담을 주지 않도록 간격 두기
    }
  }
  if (Object.values(classes).every((cl) => Object.keys(cl).length === 0)) {
    console.warn("모든 학급의 시간표가 비어 있습니다. 방학이거나 아직 시간표가 등록되지 않았을 수 있습니다.");
  }
  return { updated, range: { from, to }, classes };
}

/* ---------- 저장: 한 항목이 실패해도 나머지는 계속 진행 (실패한 항목은 기존 파일 유지) ---------- */
async function writeJson(path, obj) {
  const full = join(OUT_DIR, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, JSON.stringify(obj, null, 2) + "\n", "utf-8");
}

const JOBS = [
  ["급식", buildMeal, "meal/data/meal.json"],
  ["학사일정", buildSchedule, "schedule/data/schedule.json"],
  ["시간표", buildTimetable, "timetable/data/timetable.json"]
];
let failed = 0;
for (const [name, build, path] of JOBS) {
  try {
    await writeJson(path, await build());
    console.log(`${name} 갱신 완료 -> ${path}`);
  } catch (e) {
    failed++;
    console.error(`::error::${name} 갱신 실패: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
