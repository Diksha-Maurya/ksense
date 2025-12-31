// demomed.js (Node 18+ required for global fetch)
const BASE_URL = process.env.BASE_URL || "https://assessment.ksensetech.com/api";
const API_KEY = process.env.X_API_KEY; // set this in your terminal
const DO_SUBMIT = process.argv.includes("--submit"); // dry-run by default

if (!API_KEY) {
  console.error("Missing X_API_KEY env var.");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jitterMs(max = 250) {
  return Math.floor(Math.random() * max);
}

async function fetchJsonWithRetry(path, { method = "GET", body } = {}) {
  const url = `${BASE_URL}${path}`;
  const maxAttempts = 6;
  let attempt = 0;

  while (true) {
    attempt++;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          "x-api-key": API_KEY,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if ([429, 500, 503].includes(res.status) && attempt < maxAttempts) {
        const retryAfter = res.headers.get("retry-after");
        let waitMs = 500 * Math.pow(2, attempt - 1) + jitterMs();

        if (retryAfter) {
          const seconds = Number(retryAfter);
          if (Number.isFinite(seconds)) waitMs = Math.max(waitMs, seconds * 1000);
        }

        await sleep(Math.min(waitMs, 5000));
        continue;
      }

      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} @ ${url} :: ${text?.slice(0, 200)}`);
      }

      return json;
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      await sleep(Math.min(500 * Math.pow(2, attempt - 1) + jitterMs(), 5000));
    } finally {
      clearTimeout(timeout);
    }
  }
}

function parseNumber(x) {
  if (x === null || x === undefined) return { ok: false, value: null };
  const n = typeof x === "number" ? x : Number(String(x).trim());
  if (!Number.isFinite(n)) return { ok: false, value: null };
  return { ok: true, value: n };
}

function parseBloodPressure(bp) {
  if (bp === null || bp === undefined) return { ok: false, sys: null, dia: null };

  const s = String(bp).trim();
  if (!s || !s.includes("/")) return { ok: false, sys: null, dia: null };

  const [sysRaw, diaRaw] = s.split("/").map((p) => p.trim());
  if (!sysRaw || !diaRaw) return { ok: false, sys: null, dia: null };

  const sys = Number(sysRaw);
  const dia = Number(diaRaw);

  if (!Number.isFinite(sys) || !Number.isFinite(dia)) return { ok: false, sys: null, dia: null };

  return { ok: true, sys, dia };
}

function bpScore(sys, dia) {

  let sysStage = 1;
  if (sys >= 140) sysStage = 4;
  else if (sys >= 130) sysStage = 3;
  else if (sys >= 120) sysStage = 2;

  let diaStage = 1;
  if (dia >= 90) diaStage = 4;
  else if (dia >= 80) diaStage = 3;

  return Math.max(sysStage, diaStage);
}

function tempScore(temp) {
  if (temp <= 99.5) return 0;
  if (temp <= 100.9) return 1;
  return 2;
}

function ageScore(age) {

  return age > 65 ? 2 : 1;
}


async function fetchAllPatients() {
  const limit = 20;
  let page = 1;
  const all = [];

  while (true) {
    const res = await fetchJsonWithRetry(`/patients?page=${page}&limit=${limit}`);

    let data = [];
    let pagination = null;

    if (Array.isArray(res)) {
      data = res;
    } else if (res && Array.isArray(res.data)) {
      data = res.data;
      pagination = res.pagination ?? null;
    } else if (res && Array.isArray(res.patients)) {
      data = res.patients;
      pagination = res.pagination ?? null;
    }

    all.push(...data);

    const hasNextFromPagination =
      pagination &&
      (pagination.hasNext === true ||
        (Number.isFinite(Number(pagination.page)) &&
          Number.isFinite(Number(pagination.totalPages)) &&
          Number(pagination.page) < Number(pagination.totalPages)));

    const hasNextFromLength = !pagination && data.length === limit;

    if (hasNextFromPagination === false) break;
    if (!hasNextFromPagination && !hasNextFromLength) break;

    page += 1;

    if (page > 100) break;
    await sleep(150 + jitterMs(100));
  }

  return all;
}


function computeLists(patients) {
  const highRisk = new Set();
  const fever = new Set();
  const dataQuality = new Set();

  const riskDist = new Map();
  const risk4 = []; 
  const risk5 = [];

  for (const p of patients) {
    const id = p?.patient_id ?? p?.id ?? p?.patientId;
    if (!id) continue;

    // BP
    const bp = parseBloodPressure(p?.blood_pressure);
    const bpValid = bp.ok;
    const bpPts = bpValid ? bpScore(bp.sys, bp.dia) : 0;

    // Temp
    const t = parseNumber(p?.temperature);
    const tempValid = t.ok;
    const tempPts = tempValid ? tempScore(t.value) : 0;

    // Age
    const a = parseNumber(p?.age);
    const ageValid = a.ok;
    const agePts = ageValid ? ageScore(a.value) : 0;

    const totalRisk = bpPts + tempPts + agePts;
    if (totalRisk === 5) {
    risk5.push({
    id: String(id),
    bp: p?.blood_pressure,
    bpPts,
    temp: p?.temperature,
    tempPts,
    age: p?.age,
    agePts,
    dataIssue: (!bpValid || !tempValid || !ageValid)
    });
    }

    riskDist.set(totalRisk, (riskDist.get(totalRisk) || 0) + 1);
    if (totalRisk === 4) risk4.push(String(id));

    const isHighRisk =
    (totalRisk >= 6) ||
    (
    totalRisk === 5 &&
    bpValid && tempValid && ageValid &&
    (bpPts === 4 || agePts === 2 || tempPts === 2)
    );

    if (isHighRisk) highRisk.add(String(id));


    if (tempValid && t.value >= 99.6) fever.add(String(id));
    if (!bpValid || !tempValid || !ageValid) dataQuality.add(String(id));
  }


  const toSortedArray = (set) => Array.from(set).sort();
  return {
    high_risk_patients: toSortedArray(highRisk),
    fever_patients: toSortedArray(fever),
    data_quality_issues: toSortedArray(dataQuality),
  };
}

async function main() {
  const patients = await fetchAllPatients();
  const payload = computeLists(patients);

  console.log("Patients fetched:", patients.length);
  console.log("high_risk_patients:", payload.high_risk_patients.length);
  console.log("fever_patients:", payload.fever_patients.length);
  console.log("data_quality_issues:", payload.data_quality_issues.length);
  console.log("\nPayload preview:\n", JSON.stringify(payload, null, 2));

  if (!DO_SUBMIT) {
    console.log("\nDry run only. Add --submit to POST your results.");
    return;
  }

  const res = await fetchJsonWithRetry("/submit-assessment", {
    method: "POST",
    body: payload,
  });

  console.log("\nSubmission response:\n", JSON.stringify(res, null, 2));
}

main().catch((e) => {
  console.error("ERROR:", e?.message || e);
  process.exit(1);
});
