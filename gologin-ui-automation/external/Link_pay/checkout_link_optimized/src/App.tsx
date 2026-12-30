import { useEffect, useMemo, useRef, useState } from "react";
import { RAW_DATASET_TEXT } from "./data/linksData";
import { CURRENT_RESULTS_TEXT } from "./currentResults";
import {
  assessPriority,
  evaluate,
  explain,
  fitDecision,
  legacyAudit,
  parseLines,
  parseOutcomes,
  probability,
  wilson,
} from "./model";
import type { Observation } from "./model";

const STORAGE = "checkout-rank-v1-forecasts";
const DATA = "checkout-rank-v1-data";
const LOCAL_SERVER =
  ["http:", "https:"].includes(location.protocol) &&
  ["localhost", "127.0.0.1"].includes(location.hostname);
const pct = (n: number | null | undefined) =>
  typeof n === "number" && Number.isFinite(n)
    ? `${(n * 100).toFixed(1)}%`
    : "—";
const dec = (n: number | null | undefined) =>
  typeof n === "number" && Number.isFinite(n) ? n.toFixed(4) : "—";
interface Forecast {
  id: string;
  p: number;
  algorithm: string;
  family: string;
  revision: string;
  created_at: string;
  actual?: boolean;
}
interface Dataset {
  rows: Observation[];
  known: string[];
  revision: string;
  source: string;
}
function stored<T>(key: string, fallback: T): T {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    if (
      key === DATA &&
      value &&
      Array.isArray(value.rows) &&
      Array.isArray(value.known) &&
      typeof value.revision === "string" &&
      typeof value.source === "string" &&
      value.rows.every(
        (r: Observation) =>
          /^[0-9a-f]{32}$/.test(r.id) && typeof r.actual === "boolean",
      ) &&
      value.known.every((id: string) => /^[0-9a-f]{32}$/.test(id))
    )
      return value as T;
    if (
      key === STORAGE &&
      Array.isArray(value) &&
      value.every(
        (r: Forecast) =>
          /^[0-9a-f]{32}$/.test(r.id) &&
          Number.isFinite(r.p) &&
          r.p >= 0 &&
          r.p <= 1 &&
          r.algorithm === "honest-rank-v1" &&
          ["baseline", "logistic"].includes(r.family) &&
          (r.actual === undefined || typeof r.actual === "boolean"),
      )
    )
      return value as T;
  } catch {
    /* A corrupted browser cache falls back to the packaged snapshot. */
  }
  return fallback;
}
const original = parseOutcomes(RAW_DATASET_TEXT).rows;
const zipSeed: Dataset = {
  rows: original,
  known: original.map((r) => r.id),
  revision: "zip104",
  source: "Bộ mẫu ZIP gốc",
};
const current = parseOutcomes(CURRENT_RESULTS_TEXT).rows;
const seed: Dataset = {
  rows: current,
  known: current.map((r) => r.id),
  revision: "current108",
  source: "Kết quả hiện tại đóng gói cùng bản tối ưu",
};
function bins(logs: Forecast[], family: string) {
  return Array.from({ length: 5 }, (_, i) => {
    const lower = i / 5,
      upper = (i + 1) / 5;
    const group = logs.filter(
      (r) =>
        r.family === family &&
        r.algorithm === "honest-rank-v1" &&
        typeof r.actual === "boolean" &&
        r.p >= lower &&
        (i === 4 ? r.p <= upper : r.p < upper),
    );
    const success = group.filter((r) => r.actual).length;
    const interval = wilson(success, group.length);
    return {
      lower,
      upper,
      n: group.length,
      success,
      rate: group.length ? success / group.length : null,
      wilsonLow: interval?.low ?? null,
      wilsonHigh: interval?.high ?? null,
    };
  });
}
export function App() {
  const [dataset, setDataset] = useState<Dataset>(() => stored(DATA, seed));
  const [forecasts, setForecasts] = useState<Forecast[]>(() =>
    stored(STORAGE, []),
  );
  const [tab, setTab] = useState("scorer");
  const [input, setInput] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [threshold, setThreshold] = useState(60);
  const [filter, setFilter] = useState("all");
  const [message, setMessage] = useState("");
  const [sourceStatus, setSourceStatus] = useState("Đang dùng dữ liệu cục bộ.");
  const [ready, setReady] = useState(true);
  const [followBackend, setFollowBackend] = useState(LOCAL_SERVER);
  const file = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const predicting = useRef(false);
  const revision = useRef(dataset.revision);
  const model = useMemo(() => fitDecision(dataset.rows), [dataset.rows]);
  const evaluation = useMemo(() => evaluate(dataset.rows), [dataset.rows]);
  const legacy = useMemo(() => legacyAudit(original), []);
  const [run, setRun] = useState<{
    model: ReturnType<typeof fitDecision>;
    revision: string;
  } | null>(null);
  const resultModel = run?.model || model;
  const known = useMemo(() => new Set(dataset.known), [dataset.known]);
  const evidence = useMemo(
    () => bins(forecasts, resultModel.family),
    [forecasts, resultModel.family],
  );
  const prediction = useMemo(
    () =>
      parseLines(submitted, false).map((row, index) => {
        const p =
          row.id && !row.error ? probability(resultModel, row.id) : null;
        return {
          ...row,
          index: index + 1,
          p,
          priority: assessPriority(p, evidence),
        };
      }),
    [submitted, resultModel, evidence],
  );
  const sorted = [...prediction]
    .filter((r) =>
      filter === "qualified"
        ? ["S", "A"].includes(r.priority.tier)
        : filter === "threshold"
          ? r.p !== null && r.p > threshold / 100
          : true,
    )
    .sort((a, b) => (b.p ?? -1) - (a.p ?? -1));
  function saveLogs(next: Forecast[]) {
    setForecasts(next);
    try {
      localStorage.setItem(STORAGE, JSON.stringify(next));
    } catch {
      setMessage(
        "Trình duyệt chưa lưu được nhật ký. Dự đoán hiện vẫn xem được.",
      );
    }
  }
  function accept(next: Dataset) {
    revision.current = next.revision;
    setDataset(next);
    try {
      localStorage.setItem(DATA, JSON.stringify(next));
    } catch {
      setMessage("Chưa lưu được dữ liệu cho lần mở sau.");
    }
    setForecasts((previous) => {
      const truth = new Map(next.rows.map((r) => [r.id, r.actual]));
      const updated = previous.map((r) =>
        truth.has(r.id) ? { ...r, actual: truth.get(r.id) } : r,
      );
      try {
        localStorage.setItem(STORAGE, JSON.stringify(updated));
      } catch {
        setMessage("Chưa lưu được nhật ký kết quả.");
      }
      return updated;
    });
  }
  useEffect(() => {
    if (!followBackend) return;
    let stopped = false,
      busy = false;
    async function poll() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const response = await fetch("/api/dataset", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok)
          throw new Error("Bộ xử lý chưa cung cấp dữ liệu đồng bộ.");
        const data = await response.json();
        if (!Array.isArray(data.records) || !Array.isArray(data.known_ids))
          throw new Error("Dữ liệu đồng bộ không hợp lệ.");
        if (stopped) return;
        const valid =
          data.sync?.state === "ready" && data.source_verified === true;
        setReady(valid);
        setSourceStatus(data.sync?.message || "Đã kết nối bộ xử lý.");
        if (data.revision !== revision.current)
          accept({
            rows: data.records,
            known: data.known_ids,
            revision: data.revision,
            source: data.source_path,
          });
      } catch (error) {
        if (!stopped) {
          setReady(false);
          setSourceStatus(`${String(error)} Có thể nhập TXT để dùng độc lập.`);
        }
      } finally {
        busy = false;
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [followBackend]);
  async function importFile(event: React.ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    if (!chosen) return;
    if (chosen.size > 2_000_000) {
      setMessage("File vượt 2 MB.");
      return;
    }
    let text: string;
    try {
      text = await chosen.text();
    } catch {
      setMessage("Không đọc được file. Hãy chọn lại file TXT.");
      return;
    }
    const parsed = parseOutcomes(text);
    if (parsed.errors.length) {
      setMessage(parsed.errors.join(" "));
      return;
    }
    if (!parsed.rows.length) {
      setMessage("File chưa có kết quả hoàn tất để học.");
      return;
    }
    setFollowBackend(false);
    accept({
      rows: parsed.rows,
      known: [...new Set([...dataset.known, ...parsed.rows.map((r) => r.id)])],
      revision: `file-${Date.now()}`,
      source: chosen.name,
    });
    setReady(true);
    setSourceStatus(
      `Đã đọc ${parsed.rows.length} kết quả; ${parsed.pending} link đang chờ.`,
    );
    setMessage("Đã cập nhật dữ liệu học.");
    event.target.value = "";
  }
  async function predict() {
    if (!input.trim()) {
      inputRef.current?.focus();
      setMessage("Nhập ít nhất một link hoặc ID.");
      return;
    }
    if (input.length > 262144 || input.split(/\r?\n/).length > 1000) {
      setMessage("Tối đa 1.000 dòng và 256 KB mỗi lần dự đoán.");
      return;
    }
    if (predicting.current) return;
    predicting.current = true;
    const frozenModel = model;
    const frozenRevision = dataset.revision;
    let eligible = ready;
    let currentKnown = new Set(dataset.known);
    if (followBackend) {
      try {
        const response = await fetch("/api/dataset", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error();
        const live = await response.json();
        eligible =
          live.sync?.state === "ready" &&
          live.source_verified === true &&
          Array.isArray(live.known_ids);
        if (eligible) currentKnown = new Set(live.known_ids);
      } catch {
        eligible = false;
      }
    }
    predicting.current = false;
    setRun({ model: frozenModel, revision: frozenRevision });
    setSubmitted(input);
    setMessage("Đã tính dự đoán.");
    if (!eligible) {
      setMessage(
        "Dự đoán dùng snapshot đã nhận gần nhất. Chưa ghi nhật ký mới vì dữ liệu chưa đồng bộ.",
      );
      return;
    }
    const seen = new Set(forecasts.map((r) => r.id));
    const added: Forecast[] = [];
    for (const row of parseLines(input, false)) {
      if (!row.id || row.error || currentKnown.has(row.id) || seen.has(row.id))
        continue;
      const p = probability(frozenModel, row.id);
      if (p === null) continue;
      seen.add(row.id);
      added.push({
        id: row.id,
        p,
        algorithm: "honest-rank-v1",
        family: frozenModel.family,
        revision: frozenRevision,
        created_at: new Date().toISOString(),
      });
    }
    if (added.length) saveLogs([...forecasts, ...added]);
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        sorted
          .filter((r) => r.id && !r.error)
          .map((r) => `oaics_${r.id}`)
          .join("\n"),
      );
      setMessage(
        `Đã sao chép ${sorted.filter((r) => r.id && !r.error).length} ID đang hiển thị.`,
      );
    } catch {
      setMessage("Chưa sao chép được. Hãy dùng xuất CSV.");
    }
  }
  function csv() {
    const safe = (v: unknown) =>
      '"' +
      String(v ?? "")
        .replace(/^[=+\-@\t\r]/, "'$&")
        .replace(/"/g, '""') +
      '"';
    const rows = [
      [
        "ID",
        "Input",
        "Xac_suat_0to1",
        "Hang_kiem_chung",
        "So_mau_kiem_chung",
        "Family",
        "Revision",
      ],
      ...sorted.map((r) => [
        r.id,
        r.input,
        r.p,
        r.priority.tier,
        r.priority.n,
        resultModel.family,
        run?.revision || dataset.revision,
      ]),
    ];
    const url = URL.createObjectURL(
      new Blob(
        ["\ufeff" + rows.map((r) => r.map(safe).join(",")).join("\r\n")],
        { type: "text/csv;charset=utf-8" },
      ),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "checkout_predictions.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const matched = forecasts.filter((r) => typeof r.actual === "boolean");
  const wins = matched.filter((r) => r.actual).length;
  const sumLegacy = (value: typeof legacy.inSample) => ({
    n: value.S.n + value.A.n,
    success: value.S.success + value.A.success,
  });
  const same = sumLegacy(legacy.inSample),
    held = sumLegacy(legacy.heldOut);
  return (
    <main className="app-shell">
      <header>
        <div className="brand">OAICS · KIỂM CHỨNG DỰ ĐOÁN</div>
        <h1>Chọn link theo bằng chứng.</h1>
        <p>
          Ước tính từ kết quả đã ghi nhận, cùng số mẫu kiểm chứng của từng nhóm.
        </p>
      </header>
      <section
        className={`source-panel ${ready ? "" : "warning"}`}
        aria-live="polite"
      >
        <strong id="source-status">{sourceStatus}</strong>
        <p className="path">{dataset.source}</p>
        <div className="source-actions">
          <button onClick={() => file.current?.click()}>
            Đọc kết quả từ TXT
          </button>
          <input
            id="load-results"
            ref={file}
            type="file"
            accept=".txt,text/plain"
            onChange={(e) => void importFile(e)}
            hidden
          />
          <button
            className="secondary"
            onClick={() => {
              setFollowBackend(false);
              accept(zipSeed);
              setReady(true);
              setSourceStatus("Đang xem bộ mẫu ZIP gốc.");
            }}
          >
            Bộ mẫu ZIP gốc
          </button>
          {LOCAL_SERVER && !followBackend && (
            <button
              className="secondary"
              onClick={() => {
                setReady(false);
                setFollowBackend(true);
              }}
            >
              Theo dõi file Link Pay
            </button>
          )}
        </div>
      </section>
      <div className="metrics">
        <div>
          <span>Kết quả đang học</span>
          <b>{dataset.rows.length}</b>
        </div>
        <div>
          <span>Thành công / thất bại</span>
          <b>
            {model.success} / {model.n - model.success}
          </b>
        </div>
        <div>
          <span>Mô hình được chọn</span>
          <b className="small-value">
            {model.family === "logistic" ? "Trọng số L2" : "Tỷ lệ chung"}
          </b>
        </div>
        <div>
          <span>Nhật ký đã có kết quả</span>
          <b>
            {wins}/{matched.length}
          </b>
        </div>
      </div>
      <nav aria-label="Chức năng">
        {[
          ["scorer", "Dự đoán link"],
          ["analysis", "Kiểm chứng & tiêu chí"],
          ["positions", "32 vị trí ID"],
          ["dataset", "Dữ liệu kết quả"],
        ].map(([key, label]) => (
          <button
            key={key}
            data-tab={key}
            aria-current={tab === key ? "page" : undefined}
            className={tab === key ? "active" : ""}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </nav>
      {tab === "scorer" && (
        <>
          <section className="panel">
            <label htmlFor="links">Link hoặc ID cần dự đoán</label>
            <textarea
              id="links"
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.ctrlKey && e.key === "Enter") predict();
              }}
              placeholder="Mỗi dòng một link hoặc oaics_…"
              rows={6}
            />
            <div className="actions">
              <button id="predict" onClick={predict}>
                Xem dự đoán
              </button>
              <button
                className="secondary"
                onClick={() => {
                  setInput("");
                  setSubmitted("");
                  setMessage("");
                }}
              >
                Xóa nội dung
              </button>
            </div>
            <p className="help">
              Gửi yêu cầu chỉ ghi dự đoán đầu tiên cho ID chưa có kết quả. Nhật
              ký cục bộ được đối chiếu khi nhập kết quả mới.
            </p>
          </section>
          <p className="notice">
            Hạng A/S chỉ xuất hiện khi nhóm xác suất đã có ít nhất 20 kết quả
            trong nhật ký dự đoán và cận dưới Wilson 95% đạt 60% / 80%. Đây là
            tiêu chuẩn kiểm chứng được chọn cho ứng dụng. Điểm cao đơn lẻ chưa
            đủ để nhận hạng.
          </p>
          <div className="toolbar">
            <label htmlFor="filter">
              Hiển thị{" "}
              <select
                id="filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="all">Tất cả</option>
                <option value="qualified">Hạng A/S có bằng chứng</option>
                <option value="threshold">Vượt ngưỡng ước tính</option>
              </select>
            </label>
            <label htmlFor="threshold">
              Ngưỡng %{" "}
              <input
                id="threshold"
                type="number"
                min={0}
                max={100}
                value={threshold}
                onChange={(e) =>
                  setThreshold(
                    Math.max(0, Math.min(100, Number(e.target.value))),
                  )
                }
              />
            </label>
            <button
              className="secondary"
              onClick={() => void copy()}
              disabled={!sorted.length}
            >
              Sao chép đang hiện
            </button>
            <button
              className="secondary"
              onClick={csv}
              disabled={!sorted.length}
            >
              Xuất CSV
            </button>
          </div>
          <div role="status" className="message">
            {message}
            {run && run.revision !== dataset.revision && (
              <p>
                Dữ liệu đã cập nhật. Bảng giữ dự đoán từ {run.revision}; bấm Xem
                dự đoán để tính lại.
              </p>
            )}
          </div>
          {!sorted.length ? (
            <div className="empty">
              {submitted
                ? filter === "qualified"
                  ? "Chưa có nhóm đủ bằng chứng cho hạng A/S. Chọn Tất cả để xem ước tính."
                  : "Không có kết quả phù hợp bộ lọc."
                : "Dán link và chọn Xem dự đoán."}
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Ước tính thành công</th>
                    <th>ID / trạng thái</th>
                    <th>Hạng kiểm chứng</th>
                    <th>Căn cứ</th>
                  </tr>
                </thead>
                <tbody id="results-body">
                  {sorted.map((r) => (
                    <tr key={r.index}>
                      <td>
                        <strong className="probability">{pct(r.p)}</strong>
                        <small>
                          {resultModel.family === "logistic"
                            ? "Trọng số L2"
                            : "Tỷ lệ chung có làm trơn"}
                        </small>
                      </td>
                      <td>
                        <code>{r.id || r.input}</code>
                        {r.error && <p className="error">{r.error}</p>}
                        {r.id && known.has(r.id) && (
                          <p className="tag">
                            Đã có trong lịch sử ·{" "}
                            {dataset.rows.find((x) => x.id === r.id)?.actual ===
                            true
                              ? "thành công"
                              : dataset.rows.find((x) => x.id === r.id)
                                    ?.actual === false
                                ? "thất bại"
                                : "đã loại khỏi tập học"}
                          </p>
                        )}
                      </td>
                      <td>
                        <span className={`grade grade-${r.priority.tier}`}>
                          {r.priority.label}
                        </span>
                        <small>
                          {r.priority.n} mẫu trong nhật ký cùng nhóm
                        </small>
                        {r.priority.n > 0 && (
                          <small>
                            Thành công {r.priority.success}/{r.priority.n} · {pct(r.priority.rate)}
                            <br />
                            Wilson 95% {pct(r.priority.low)} – {pct(r.priority.high)}
                          </small>
                        )}
                      </td>
                      <td>
                        <p>{r.priority.reason}</p>
                        {r.id && !r.error && (
                          <details>
                            <summary>Xem tiêu chí tính</summary>
                            <p>Hệ số nền {dec(resultModel.intercept)}</p>
                            {explain(resultModel, r.id).map((term) => (
                              <p key={term.label}>
                                {term.label} · {dec(term.contribution)}
                              </p>
                            ))}
                          </details>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="help">
            Nhật ký có {forecasts.length} dự đoán, {matched.length} đã có kết
            quả. Các trường hợp đang chờ được giữ riêng. Hạng hiện tại dùng bằng
            chứng của cùng thuật toán và nhóm xác suất.
          </p>
        </>
      )}
      {tab === "analysis" && (
        <>
          <section className="panel">
            <h2>Kết quả giữ riêng dữ liệu</h2>
            <p>{model.selection.reason}</p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Phép đo</th>
                    <th>Phương pháp đang chạy</th>
                    <th>Tỷ lệ chung</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Brier ↓</td>
                    <td>{dec(evaluation.brier)}</td>
                    <td>{dec(evaluation.baselineBrier)}</td>
                  </tr>
                  <tr>
                    <td>Log loss ↓</td>
                    <td>{dec(evaluation.logLoss)}</td>
                    <td>{dec(evaluation.baselineLogLoss)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="help">
              {evaluation.n} mẫu · {evaluation.folds} fold. Việc chọn mô hình
              nằm trong phần huấn luyện của từng fold. Đây là kiểm tra hồi cứu
              trên các link đã được chọn thử.
            </p>
          </section>
          <section className="panel">
            <h2>Kiểm tra hạng S/A trên bộ mẫu ZIP gốc · 104 link</h2>
            <p>
              Luật cũ tạo danh sách ký tự tốt/xấu từ chính dữ liệu đối chiếu.
              Khi học lại mà không nhìn kết quả của mẫu kiểm tra, mức phân tách
              thay đổi.
            </p>
            <div className="comparison">
              <div>
                <span>Chấm lại dữ liệu đã tạo luật</span>
                <b>
                  {same.success}/{same.n}
                </b>
                <small>Thành công trong S/A</small>
              </div>
              <div>
                <span>Ẩn từng link rồi học lại luật</span>
                <b>
                  {held.success}/{held.n}
                </b>
                <small>Thành công trong S/A</small>
              </div>
            </div>
            <p className="help">
              Các ngưỡng của luật cũ cũng được nghĩ ra sau khi nhìn dữ liệu.
              Phép thử này dùng để phát hiện độ lạc quan, chưa xác nhận hiệu quả
              tương lai.
            </p>
          </section>
          <section className="panel">
            <h2>Nhóm dự đoán trong kiểm tra hồi cứu</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Nhóm %</th>
                    <th>Mẫu</th>
                    <th>Thành công</th>
                    <th>Tỷ lệ</th>
                    <th>Khoảng Wilson 95%</th>
                  </tr>
                </thead>
                <tbody>
                  {evaluation.bins.map((b) => (
                    <tr key={b.lower}>
                      <td>
                        {pct(b.lower)} – {pct(b.upper)}
                      </td>
                      <td>{b.n}</td>
                      <td>{b.success}</td>
                      <td>{pct(b.rate)}</td>
                      <td>
                        {pct(b.wilsonLow)} – {pct(b.wilsonHigh)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="help">
              Hạng mới lấy bằng chứng từ nhật ký phát sinh sau khi phát hành.
              Bảng hồi cứu giúp theo dõi độ tin cậy của các nhóm ước tính.
            </p>
          </section>
        </>
      )}
      {tab === "positions" && (
        <section className="panel">
          <h2>Thống kê 32 vị trí</h2>
          <p>
            Số liệu mô tả trên {dataset.rows.length} kết quả. Ký tự ít mẫu có tỷ
            lệ dao động lớn.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Vị trí</th>
                  <th>Ký tự quan sát</th>
                  <th>Ghi chú</th>
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: 32 }, (_, i) => (
                  <tr key={i}>
                    <td>{i + 1}</td>
                    <td className="position-values">
                      {[..."0123456789abcdef"].map((c) => {
                        const group = dataset.rows.filter((r) => r.id[i] === c);
                        return group.length ? (
                          <span key={c}>
                            <code>{c}</code>{" "}
                            {group.filter((r) => r.actual).length}/
                            {group.length}
                          </span>
                        ) : null;
                      })}
                    </td>
                    <td>
                      {i === 12
                        ? "Vị trí định dạng UUID thường cố định"
                        : i === 5
                          ? "Đặc điểm ứng viên trong mô hình trọng số"
                          : "Thống kê mô tả"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {tab === "dataset" && (
        <section className="panel">
          <h2>Kết quả đang dùng để học</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Kết quả</th>
                </tr>
              </thead>
              <tbody>
                {dataset.rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <code>{r.id}</code>
                    </td>
                    <td>{r.actual ? "Thành công" : "Thất bại"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <footer>
        <p>
          X = thành công · không dấu = thất bại · PENDING hoặc ? = chưa có kết
          quả. Mỗi ID có một kết quả cuối cùng.
        </p>
        <p>
          Dự đoán được lưu trước khi kết quả được nhập. Ứng dụng chưa xác nhận
          thời điểm thanh toán thực tế.
        </p>
      </footer>
    </main>
  );
}
export default App;
