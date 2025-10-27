/**
 * DemoMed Healthcare API Assessment — End-to-End Script (TypeScript)
 * - Robust fetch with retries (429/500/503)
 * - Pagination (default page size 5, supports up to 20)
 * - Inconsistent data handling (missing/non-numeric fields)
 * - Risk scoring per spec
 * - Submits results to the API
 *
 * Usage:
 *   1) Set API key:  export KSENSE_API_KEY="ak_***"
 *   2) Run:          npx ts-node assessment.ts
 */

import fetch, { Response, RequestInit as NodeFetchRequestInit } from "node-fetch";

// ---------- Config ----------
const BASE_URL = "https://assessment.ksensetech.com/api";
const API_KEY = process.env.KSENSE_API_KEY || ""; // <-- DO NOT hardcode keys; use env var.
const PAGE_LIMIT = 20; // max per spec
const MAX_PAGES = 100; // safety limit to avoid infinite loops
const MAX_RETRIES = 5;
const BASE_DELAY_MS = 400;

// ---------- Types ----------
type Patient = {
  patient_id?: string;
  name?: string;
  age?: unknown;
  gender?: string;
  blood_pressure?: unknown; // e.g., "120/80", "150/", "/90", "INVALID"
  temperature?: unknown;    // e.g., 98.6, "99.8", "TEMP_ERROR"
  visit_date?: string;
  diagnosis?: string;
  medications?: string;
};

type PatientsResponse = {
  data?: Patient[];
  pagination?: {
    page?: number;
    limit?: number;
    total?: number;
    totalPages?: number;
    hasNext?: boolean;
    hasPrevious?: boolean;
  };
  metadata?: Record<string, unknown>;
};

// ---------- HTTP helpers with retry ----------
function sleep(ms: number) {
  return new Promise((res) => setTimeout(res, ms));
}

function getRetryDelay(attempt: number) {
  const jitter = Math.random() * 100;
  return BASE_DELAY_MS * Math.pow(2, attempt) + jitter; // exp backoff + jitter
}

async function safeFetch(url: string, init?: NodeFetchRequestInit, attempt = 0): Promise<Response> {
  const requestInit: NodeFetchRequestInit = {
    ...init,
    headers: {
      ...(init?.headers as Record<string, string> || {}),
      "x-api-key": API_KEY,
      "Content-Type": "application/json",
    },
  };
  
  const res = await fetch(url, requestInit);

  if ([429, 500, 503].includes(res.status)) {
    if (attempt < MAX_RETRIES) {
      const delay = getRetryDelay(attempt);
      await sleep(delay);
      return safeFetch(url, init, attempt + 1);
    }
  }

  return res;
}

// ---------- Parsing helpers ----------
function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseBloodPressure(bp: unknown): { sys: number; dia: number } | null {
  if (typeof bp !== "string") return null;
  const raw = bp.trim();
  const parts = raw.split("/");
  if (parts.length !== 2) return null;
  const [sStr, dStr] = parts;
  const sNum = Number(sStr);
  const dNum = Number(dStr);
  // Both systolic and diastolic must be valid numbers
  if (!Number.isFinite(sNum) || !Number.isFinite(dNum) || sStr.trim() === "" || dStr.trim() === "") return null;
  return { sys: sNum, dia: dNum };
}

function parseTemperature(temp: unknown): number | null {
  return toNumber(temp);
}

function parseAge(age: unknown): number | null {
  return toNumber(age);
}

// ---------- Scoring ----------
function scoreBP(bp: unknown): { score: number; valid: boolean } {
  const parsed = parseBloodPressure(bp);
  if (!parsed) return { score: 0, valid: false };
  const { sys, dia } = parsed;

  const sysScore =
    sys >= 140 ? 4 :
    sys >= 130 ? 3 :
    sys >= 120 ? 2 :
    1;

  const diaScore =
    dia >= 90 ? 4 :
    dia > 80 ? 3 :
    1;

  return { score: Math.max(sysScore, diaScore), valid: true };
}

function scoreTemp(temp: unknown): { score: number; valid: boolean; numericTemp: number | null } {
  const t = parseTemperature(temp);
  if (t === null) return { score: 0, valid: false, numericTemp: null };
  if (t <= 99.5) return { score: 0, valid: true, numericTemp: t };
  if (t >= 99.6 && t <= 100.9) return { score: 1, valid: true, numericTemp: t };
  if (t >= 101.0) return { score: 2, valid: true, numericTemp: t };
  return { score: 0, valid: true, numericTemp: t };
}

function scoreAge(age: unknown): { score: number; valid: boolean } {
  const a = parseAge(age);
  if (a === null) return { score: 0, valid: false };
  if (a < 40) return { score: 1, valid: true };
  if (a <= 65) return { score: 1, valid: true };
  return { score: 2, valid: true };
}

function totalRiskScore(p: Patient) {
  const bp = scoreBP(p.blood_pressure);
  const tp = scoreTemp(p.temperature);
  const ag = scoreAge(p.age);
  const total = bp.score + tp.score + ag.score;
  const hasDataIssue = !bp.valid || !tp.valid || !ag.valid;
  return { total, hasDataIssue, numericTemp: tp.numericTemp };
}

// ---------- Data flow ----------
async function fetchAllPatients(): Promise<Patient[]> {
  if (!API_KEY) {
    throw new Error("Missing API key. Set KSENSE_API_KEY environment variable.");
  }

  const patients: Patient[] = [];
  let page = 1;

  for (let i = 0; i < 100; i++) {
    const url = `${BASE_URL}/patients?page=${page}&limit=${PAGE_LIMIT}`;
    const res = await safeFetch(url, { method: "GET" });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET /patients failed [${res.status}]: ${text}`);
    }
    const json = (await res.json()) as PatientsResponse;
    const batch = json.data ?? [];
    patients.push(...batch);

    const hasNext =
      json.pagination?.hasNext ??
      ((json.pagination?.page ?? page) < (json.pagination?.totalPages ?? 0));

    if (!hasNext) break;
    page += 1;
  }

  return patients;
}

function buildAlerts(patients: Patient[]) {
  const high_risk_patients: string[] = [];
  const fever_patients: string[] = [];
  const data_quality_issues: string[] = [];

  for (const p of patients) {
    const id = p.patient_id ?? "";
    if (!id) continue;

    const { total, hasDataIssue, numericTemp } = totalRiskScore(p);

    if (total >= 4 && !hasDataIssue) high_risk_patients.push(id);
    if (numericTemp !== null && numericTemp >= 99.6) fever_patients.push(id);
    if (hasDataIssue) data_quality_issues.push(id);
  }

  const dedup = (arr: string[]) => Array.from(new Set(arr));
  return {
    high_risk_patients: dedup(high_risk_patients),
    fever_patients: dedup(fever_patients),
    data_quality_issues: dedup(data_quality_issues),
  };
}

async function submitAssessment(payload: {
  high_risk_patients: string[];
  fever_patients: string[];
  data_quality_issues: string[];
}) {
  const res = await safeFetch(`${BASE_URL}/submit-assessment`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Submission failed [${res.status}]: ${text}`);
  }
  console.log("Submission response:");
  console.log(text);
}

async function main() {
  try {
    console.log("Fetching patients...");
    const patients = await fetchAllPatients();
    console.log(`Fetched ${patients.length} patients.`);

    console.log("Scoring & building alert lists...");
    const alerts = buildAlerts(patients);

    console.log("Alert sizes:", {
      high_risk: alerts.high_risk_patients.length,
      fever: alerts.fever_patients.length,
      data_quality: alerts.data_quality_issues.length,
    });

    console.log("Sample:", {
      high_risk: alerts.high_risk_patients.slice(0, 5),
      fever: alerts.fever_patients.slice(0, 5),
      data_quality: alerts.data_quality_issues.slice(0, 5),
    });

    console.log("Submitting assessment...");
    await submitAssessment(alerts);
  } catch (err: any) {
    console.error("Error:", err?.message || err);
    process.exit(1);
  }
}

main();