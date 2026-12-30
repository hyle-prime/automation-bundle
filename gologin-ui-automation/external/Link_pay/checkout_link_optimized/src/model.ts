export const VERSION = "honest-rank-v1";
export interface Observation {
  id: string;
  actual: boolean;
  campaign?: string;
}
export interface ParsedLine {
  input: string;
  id?: string;
  actual: boolean | null;
  error?: string;
  campaign?: string;
}
export interface BinEvidence {
  lower: number;
  upper: number;
  n: number;
  success: number;
  rate: number | null;
  wilsonLow: number | null;
  wilsonHigh: number | null;
}
export interface Selection {
  folds: number;
  baselineBrier: number | null;
  logisticBrier: number | null;
  gain: number | null;
  standardError: number | null;
  reason: string;
}
export interface FittedDecision {
  family: "baseline" | "logistic";
  n: number;
  success: number;
  intercept: number;
  coefficients: number[];
  selection: Selection;
}
export interface Evaluation {
  n: number;
  success: number;
  folds: number;
  brier: number | null;
  logLoss: number | null;
  baselineBrier: number | null;
  baselineLogLoss: number | null;
  meanProbability: number | null;
  observedRate: number | null;
  bins: BinEvidence[];
  predictions: {
    id: string;
    actual: boolean;
    p: number;
    family: "baseline" | "logistic";
  }[];
  selectedFamilies: {
    baseline: number;
    logistic: number;
  };
  limitations: string[];
}
const HEX = "0123456789abcdef";
const mean = (values: number[]) =>
  values.reduce((a, b) => a + b, 0) / values.length;
const sigmoid = (z: number) =>
  z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
export function parseLines(text: string, outcomes = false): ParsedLine[] {
  const lines = text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (text.length > 2000000 || lines.length > (outcomes ? 5000 : 1000))
    return [{ input: "", actual: null, error: "Danh sách quá lớn." }];
  return lines.map((input) => {
    let value = input.replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, "");
    const marker = /\s+(X|SUCCESS|FAIL|0|PENDING|\?)$/i.exec(value);
    const actual = marker
      ? /^(X|SUCCESS)$/i.test(marker[1])
        ? true
        : /^(FAIL|0)$/i.test(marker[1])
          ? false
          : null
      : outcomes
        ? false
        : null;
    if (marker) value = value.slice(0, marker.index).trim();
    const direct = /^(?:oaics_)?([a-f0-9]{32})$/i.exec(value);
    if (direct)
      return {
        input,
        id: direct[1].toLowerCase(),
        actual,
        campaign: "unknown",
      };
    try {
      const url = new URL(value);
      const match = /^\/checkout\/openai_llc\/oaics_([a-f0-9]{32})\/?$/i.exec(
        url.pathname,
      );
      if (
        url.protocol !== "https:" ||
        url.hostname !== "chatgpt.com" ||
        url.username ||
        url.password ||
        (url.port && url.port !== "443") ||
        !match
      )
        throw new Error();
      return {
        input,
        id: match[1].toLowerCase(),
        actual,
        campaign: url.searchParams.get("promo_campaign") || "unknown",
      };
    } catch {
      return {
        input,
        actual,
        error:
          "Cần ID 32 ký tự hex hoặc link HTTPS checkout đúng tên miền chatgpt.com.",
      };
    }
  });
}
export function parseOutcomes(text: string): {
  rows: Observation[];
  pending: number;
  errors: string[];
} {
  const seen = new Map<string, ParsedLine>();
  const errors: string[] = [];
  parseLines(text, true).forEach((row, i) => {
    if (row.error || !row.id) {
      errors.push(`Dòng ${i + 1}: ${row.error}`);
      return;
    }
    const previous = seen.get(row.id);
    if (previous && previous.actual !== row.actual)
      errors.push(`Dòng ${i + 1}: ID có nhãn xung đột.`);
    seen.set(row.id, row);
  });
  return {
    rows: [...seen.values()]
      .filter((r) => r.actual !== null)
      .map((r) => ({ id: r.id!, actual: r.actual!, campaign: r.campaign })),
    pending: [...seen.values()].filter((r) => r.actual === null).length,
    errors,
  };
}
export function featureVector(id: string): number[] {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("ID không hợp lệ.");
  const digits = [...id.slice(0, 8)].filter((c) => /[0-9]/.test(c)).length;
  const longest = Math.max(
    0,
    ...(id.match(/[0-9]+/g) || []).map((s) => s.length),
  );
  return [...HEX]
    .map((c) => Number(c === id[5]))
    .concat([
      Number(/[0-9]/.test(id[0])),
      Number(digits >= 6 && digits <= 7),
      Number("9cef".includes(id[31])),
      Number(longest >= 5 && longest <= 7),
    ]);
}
function solve(matrix: number[][], vector: number[]): number[] {
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let j = 0; j < vector.length; j++) {
    let pivot = j;
    for (let i = j + 1; i < a.length; i++)
      if (Math.abs(a[i][j]) > Math.abs(a[pivot][j])) pivot = i;
    [a[j], a[pivot]] = [a[pivot], a[j]];
    if (Math.abs(a[j][j]) < 1e-12) throw new Error("Không thể giải hệ số.");
    const scale = a[j][j];
    for (let k = j; k <= vector.length; k++) a[j][k] /= scale;
    for (let i = 0; i < a.length; i++)
      if (i !== j) {
        const factor = a[i][j];
        for (let k = j; k <= vector.length; k++) a[i][k] -= factor * a[j][k];
      }
  }
  return a.map((row) => row[vector.length]);
}
function fitLogistic(rows: Observation[]): number[] {
  const x = rows.map((r) => [1, ...featureVector(r.id)]);
  let weights = Array(21).fill(0) as number[];
  const successes = rows.filter((r) => r.actual).length;
  weights[0] = Math.log((successes + 1) / (rows.length - successes + 1));
  const objective = (w: number[]) =>
    rows.reduce((loss, r, i) => {
      const z = x[i].reduce((sum, v, j) => sum + v * w[j], 0);
      return (
        loss +
        Math.max(z, 0) +
        Math.log1p(Math.exp(-Math.abs(z))) -
        Number(r.actual) * z
      );
    }, 0) +
    5 * w.slice(1).reduce((sum, v) => sum + v * v, 0);
  for (let iteration = 0; iteration < 60; iteration++) {
    const gradient = weights.map((v, j) => (j ? 10 * v : 0));
    const hessian = weights.map((_, j) =>
      weights.map((__, k) => (j === k ? (j ? 10 : 0) + 1e-9 : 0)),
    );
    rows.forEach((r, i) => {
      const p = sigmoid(x[i].reduce((sum, v, j) => sum + v * weights[j], 0));
      for (let j = 0; j < 21; j++) {
        gradient[j] += x[i][j] * (p - Number(r.actual));
        for (let k = 0; k < 21; k++)
          hessian[j][k] += x[i][j] * x[i][k] * p * (1 - p);
      }
    });
    if (Math.max(...gradient.map(Math.abs)) < 1e-7) return weights;
    const step = solve(hessian, gradient);
    const oldLoss = objective(weights);
    let scale = 1;
    let next = weights;
    while (scale >= 1 / 65536) {
      next = weights.map((v, j) => v - scale * step[j]);
      if (objective(next) <= oldLoss) break;
      scale /= 2;
    }
    if (scale < 1 / 65536) throw new Error("Mô hình chưa hội tụ.");
    weights = next;
  }
  throw new Error("Mô hình chưa hội tụ.");
}
function hash(id: string): number {
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}
function foldsFor(rows: Observation[]): number[][] {
  const positives = rows
    .map((r, i) => (r.actual ? i : -1))
    .filter((i) => i >= 0);
  const negatives = rows
    .map((r, i) => (!r.actual ? i : -1))
    .filter((i) => i >= 0);
  const count = Math.min(5, positives.length, negatives.length);
  if (count < 2) return [];
  const folds: number[][] = Array.from({ length: count }, () => []);
  for (const indexes of [positives, negatives])
    indexes
      .sort(
        (a, b) =>
          hash(rows[a].id) - hash(rows[b].id) ||
          rows[a].id.localeCompare(rows[b].id),
      )
      .forEach((index, i) => folds[i % count].push(index));
  return folds;
}
function baseline(rows: Observation[]): number {
  return (rows.filter((r) => r.actual).length + 1) / (rows.length + 2);
}
function logisticProbability(w: number[], id: string): number {
  return sigmoid(
    featureVector(id).reduce((sum, v, j) => sum + v * w[j + 1], w[0]),
  );
}
export function fitDecision(rows: Observation[]): FittedDecision {
  const n = rows.length;
  const success = rows.filter((r) => r.actual).length;
  const folds = foldsFor(rows);
  const selection: Selection = {
    folds: folds.length,
    baselineBrier: null,
    logisticBrier: null,
    gain: null,
    standardError: null,
    reason: "Ít dữ liệu hai lớp; dùng tỷ lệ chung có làm trơn.",
  };
  const fallback: FittedDecision = {
    family: "baseline",
    n,
    success,
    intercept: Math.log((success + 1) / (n - success + 1)),
    coefficients: Array(20).fill(0),
    selection,
  };
  if (!folds.length) return fallback;
  const differences: number[] = [];
  const baselineLoss: number[] = [];
  const logisticLoss: number[] = [];
  try {
    for (const held of folds) {
      const test = new Set(held);
      const train = rows.filter((_, i) => !test.has(i));
      const w = fitLogistic(train);
      const p0 = baseline(train);
      held.forEach((i) => {
        const y = Number(rows[i].actual);
        const a = (p0 - y) ** 2;
        const b = (logisticProbability(w, rows[i].id) - y) ** 2;
        baselineLoss.push(a);
        logisticLoss.push(b);
        differences.push(a - b);
      });
    }
    selection.baselineBrier = mean(baselineLoss);
    selection.logisticBrier = mean(logisticLoss);
    selection.gain = mean(differences);
    selection.standardError = Math.sqrt(
      differences.reduce((sum, d) => sum + (d - selection.gain!) ** 2, 0) /
        (n - 1) /
        n,
    );
    if (selection.gain <= selection.standardError || selection.gain <= 0) {
      selection.reason =
        "Lợi ích logistic trong kiểm tra giữ riêng chưa vượt sai số chuẩn; dùng tỷ lệ chung.";
      return fallback;
    }
    const weights = fitLogistic(rows);
    selection.reason =
      "Logistic cải thiện Brier hơn một sai số chuẩn trong kiểm tra giữ riêng.";
    return {
      family: "logistic",
      n,
      success,
      intercept: weights[0],
      coefficients: weights.slice(1),
      selection,
    };
  } catch {
    selection.reason = "Không fit ổn định; dùng tỷ lệ chung có làm trơn.";
    return fallback;
  }
}
export function probability(model: FittedDecision, id: string): number | null {
  featureVector(id);
  if (!model.n) return null;
  return model.family === "baseline"
    ? (model.success + 1) / (model.n + 2)
    : sigmoid(
        model.coefficients.reduce(
          (sum, coefficient, j) => sum + coefficient * featureVector(id)[j],
          model.intercept,
        ),
      );
}
export function modelKey(model: FittedDecision): string {
  return VERSION + ":" + model.family;
}
export function explain(
  model: FittedDecision,
  id: string,
): {
  label: string;
  value: number;
  contribution: number;
}[] {
  const labels = [...HEX]
    .map((c) => "Ký tự thứ 6 = " + c)
    .concat([
      "Ký tự đầu là số",
      "8 ký tự đầu có 6–7 số",
      "Ký tự cuối thuộc 9/c/e/f",
      "Cụm số dài nhất có 5–7 ký tự",
    ]);
  return featureVector(id).map((value, i) => ({
    label: labels[i],
    value,
    contribution: value * model.coefficients[i],
  }));
}
export function wilson(
  success: number,
  n: number,
): {
  low: number;
  high: number;
} | null {
  if (!n) return null;
  const z2 = 1.96 ** 2;
  const p = success / n;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const radius =
    (1.96 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return {
    low: Math.max(0, center - radius),
    high: Math.min(1, center + radius),
  };
}
export function binsFromPredictions(
  predictions: {
    p: number;
    actual: boolean;
  }[],
): BinEvidence[] {
  return Array.from({ length: 5 }, (_, i) => {
    const lower = i / 5;
    const upper = (i + 1) / 5;
    const selected = predictions.filter(
      (r) => r.p >= lower && (r.p < upper || (i === 4 && r.p <= 1)),
    );
    const n = selected.length;
    const success = selected.filter((r) => r.actual).length;
    const interval = wilson(success, n);
    return {
      lower,
      upper,
      n,
      success,
      rate: n ? success / n : null,
      wilsonLow: interval?.low ?? null,
      wilsonHigh: interval?.high ?? null,
    };
  });
}
function brier(
  predictions: {
    p: number;
    actual: boolean;
  }[],
): number | null {
  return predictions.length
    ? mean(predictions.map((r) => (r.p - Number(r.actual)) ** 2))
    : null;
}
function loss(
  predictions: {
    p: number;
    actual: boolean;
  }[],
): number | null {
  return predictions.length
    ? mean(
        predictions.map(
          (r) => -Math.log(Math.max(1e-15, r.actual ? r.p : 1 - r.p)),
        ),
      )
    : null;
}
export function evaluate(rows: Observation[]): Evaluation {
  const folds = foldsFor(rows);
  const predictions: Evaluation["predictions"] = [];
  const reference: {
    p: number;
    actual: boolean;
  }[] = [];
  const selectedFamilies = { baseline: 0, logistic: 0 };
  for (const held of folds) {
    const indexes = new Set(held);
    const train = rows.filter((_, i) => !indexes.has(i));
    const model = fitDecision(train);
    const p0 = baseline(train);
    selectedFamilies[model.family]++;
    held.forEach((i) => {
      predictions.push({
        id: rows[i].id,
        actual: rows[i].actual,
        p: probability(model, rows[i].id)!,
        family: model.family,
      });
      reference.push({ p: p0, actual: rows[i].actual });
    });
  }
  return {
    n: rows.length,
    success: rows.filter((r) => r.actual).length,
    folds: folds.length,
    brier: brier(predictions),
    logLoss: loss(predictions),
    baselineBrier: brier(reference),
    baselineLogLoss: loss(reference),
    meanProbability: predictions.length
      ? mean(predictions.map((r) => r.p))
      : null,
    observedRate: rows.length
      ? rows.filter((r) => r.actual).length / rows.length
      : null,
    bins: binsFromPredictions(predictions),
    predictions,
    selectedFamilies,
    limitations: [
      "Các lượt kiểm tra tái sử dụng cùng tập dữ liệu đã chọn thử.",
      "Kiểm tra chéo là chẩn đoán hồi cứu; nhãn xếp hạng cần kết quả phát sinh sau dự đoán.",
      "Một sai số chuẩn là quy tắc chọn độ phức tạp, chưa chứng minh ưu thế với mọi link mới.",
    ],
  };
}
interface Metric {
  n: number;
  success: number;
  rate: number | null;
}
type Grades = Record<"S" | "A" | "B" | "F", Metric>;
function legacyGrade(row: Observation, train: Observation[]): keyof Grades {
  let hi = 0;
  let lo = 0;
  for (let j = 0; j < 32; j++) {
    if (j === 12) continue;
    const matches = train.filter((r) => r.id[j] === row.id[j]);
    const s = matches.filter((r) => r.actual).length;
    const f = matches.length - s;
    if (s > f && s >= 2) hi++;
    else if (s === 0 && f >= 2) lo++;
  }
  const team = row.campaign === "team-1-month-free";
  const forbidden = /^4[0-9]5[0-9]$/.test(row.id.slice(12, 16));
  if (!team && lo === 0 && hi >= 4 && !forbidden)
    return hi >= 7 && /[0-9]/.test(row.id[0]) ? "S" : "A";
  return !team && lo <= 1 && hi >= 5 && !forbidden ? "B" : "F";
}
function gradeMetrics(rows: Observation[], held: boolean): Grades {
  const groups: Grades = {
    S: { n: 0, success: 0, rate: null },
    A: { n: 0, success: 0, rate: null },
    B: { n: 0, success: 0, rate: null },
    F: { n: 0, success: 0, rate: null },
  };
  rows.forEach((row, i) => {
    const grade = legacyGrade(
      row,
      held ? rows.filter((_, j) => j !== i) : rows,
    );
    groups[grade].n++;
    groups[grade].success += Number(row.actual);
  });
  Object.values(groups).forEach((g) => {
    g.rate = g.n ? g.success / g.n : null;
  });
  return groups;
}
export function legacyAudit(rows: Observation[]): {
  inSample: Grades;
  heldOut: Grades;
  method: string;
} {
  return {
    inSample: gradeMetrics(rows, false),
    heldOut: gradeMetrics(rows, true),
    method:
      "Ẩn từng ID và học lại toàn bộ vùng ký tự từ phần còn lại. Các điều kiện gốc vẫn được chọn hồi cứu.",
  };
}
export function assessPriority(
  p: number | null,
  evidence: BinEvidence[],
): {
  tier: "S" | "A" | "U";
  label: string;
  n: number;
  success: number;
  rate: number | null;
  low: number | null;
  high: number | null;
  reason: string;
} {
  const bin =
    p === null
      ? undefined
      : evidence.find(
          (b) => p >= b.lower && (p < b.upper || (b.upper === 1 && p <= 1)),
        );
  const n = bin?.n || 0;
  const low = bin?.wilsonLow ?? null;
  const tier =
    n >= 20 && low !== null && low >= 0.8
      ? "S"
      : n >= 20 && low !== null && low >= 0.6
        ? "A"
        : "U";
  return {
    tier,
    label: tier === "U" ? "Chưa đủ bằng chứng" : "Hạng " + tier,
    n,
    success: bin?.success || 0,
    rate: bin?.rate ?? null,
    low,
    high: bin?.wilsonHigh ?? null,
    reason:
      tier === "U"
        ? "Cần tối thiểu 20 kết quả sau dự đoán trong cùng nhóm xác suất và cận dưới Wilson đạt mức yêu cầu."
        : "Đạt chính sách kiểm chứng theo nhóm: cận dưới Wilson ít nhất " +
          (tier === "S" ? "80%" : "60%") +
          ". Tỷ lệ tương lai còn phụ thuộc dữ liệu.",
  };
}
