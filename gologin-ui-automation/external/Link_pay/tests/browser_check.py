"""Real-backend UI check. All append operations use a separate scratch fixture."""
from __future__ import annotations

from datetime import datetime
import csv
import io
import json
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
from urllib.request import ProxyHandler, build_opener

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pay_learning import Engine, parse_line
from pay_server import LearningApplication, create_server
from playwright.sync_api import expect, sync_playwright


def fresh_id(character, number):
    return f"00000{character}00000040008000{number:012x}"


def run():
    output = ROOT / "scratch" / "qa"
    output.mkdir(parents=True, exist_ok=True)
    fixture = Path(tempfile.mkdtemp(prefix="browser-", dir=output))
    source = fixture / "link_result.txt"
    # Keep QA deterministic as the real file grows or users remove examples.
    # V4's frozen historical fixture is read only, never used as new validation.
    html = (ROOT / "xac_suat_link_v4.html").read_text(encoding="utf-8-sig")
    frozen = json.loads(re.search(r'<script id="analysis-data"[^>]*>([\s\S]*?)</script>', html).group(1))
    original = "".join("oaics_" + row["id"] + (" X" if row["actual"] else "") + "\n"
                       for row in frozen["historical"]["predictions"])
    initial_outcomes = dict(parse_line(line) for line in original.splitlines() if line.strip())
    initial_count = len(initial_outcomes)
    initial_success = sum(initial_outcomes.values())
    source.write_text(original, encoding="utf-8")
    state = fixture / "state"
    app = LearningApplication(Engine(source, state, stable_seconds=0.05), poll_interval=0.05)
    server = create_server(app, state, 0)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.02), daemon=True)
    thread.start()
    app.start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    opener = build_opener(ProxyHandler({}))

    def await_state(predicate):
        deadline = time.monotonic() + 12
        last = None
        while time.monotonic() < deadline:
            with opener.open(url + "/api/status", timeout=3) as response:
                last = json.load(response)
            if predicate(last):
                return last
            time.sleep(0.05)
        raise AssertionError(last)

    report = {"checks": [], "page_errors": [], "browser": None}
    try:
        with sync_playwright() as p:
            installed = next((candidate for candidate in (
                Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
                Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
                Path(p.chromium.executable_path),
            ) if candidate.exists()), None)
            browser = p.chromium.launch(headless=True, executable_path=str(installed) if installed else None)
            report["browser"] = browser.version
            context = browser.new_context(viewport={"width": 1440, "height": 1000}, accept_downloads=True)
            page = context.new_page()
            page.on("pageerror", lambda error: report["page_errors"].append(str(error)))
            page.goto(url + "/classic", wait_until="networkidle")
            expect(page.locator("#trained-count")).to_have_text(str(initial_count))
            expect(page.locator("#success-count")).to_have_text(str(initial_success))
            expect(page.locator("#fail-count")).to_have_text(str(initial_count - initial_success))
            expect(page.locator("#sync-title")).to_have_text("Đã đồng bộ kết quả")
            expect(page.locator("#evaluation-empty")).to_be_visible()
            report["checks"].append(f"frozen QA fixture bootstrap{initial_count}/{initial_success}/{initial_count-initial_success}; no in-sample validation metric")

            known = next(line.strip() for line in original.splitlines() if line.strip())
            text = "\n".join([fresh_id("2", 101), fresh_id("1", 102), fresh_id("b", 103), known, "=1+1"])
            page.locator("#links").fill(text)
            page.locator("#links").press("Control+Enter")
            expect(page.locator("#prediction-body tr")).to_have_count(5)
            expected_rows = app.engine.predict(text)["rows"]
            primary_probability = expected_rows[0]["primary_probability"]
            primary_display = f"{100 * primary_probability:.1f}%".replace(".", ",")
            expect(page.locator("#prediction-model")).to_have_value("primary")
            expect(page.locator("#prediction-body tr").nth(0).locator("td").first).to_contain_text(primary_display)
            expect(page.locator("#prediction-body tr").nth(0).locator("td").first).not_to_contain_text("Khoảng 95%")
            expect(page.locator("#model-title")).to_contain_text("Trọng số")
            expect(page.locator("#prediction-body")).to_contain_text("Đã có kết quả lịch sử")
            expect(page.locator("#prediction-body")).to_contain_text("Sai định dạng")
            initial_forecasts = app.engine.status()["evaluation"]["ui_forecasts"]
            assert initial_forecasts["created_count"] == 3
            assert initial_forecasts["matched_count"] == 0
            assert initial_forecasts["pending_count"] == 3
            expect(page.locator("#forecast-summary")).to_contain_text("3 link đã ghi")
            report["checks"].append("primary logistic default, exact serialized probability, no borrowed V4 interval, Ctrl+Enter, known/invalid rows")

            with page.expect_download() as download_info:
                page.locator("#export-csv").click()
            download = download_info.value
            csv_path = output / "predictions.csv"
            download.save_as(csv_path)
            content = csv_path.read_bytes()
            assert content.startswith(b"\xef\xbb\xbf")
            assert "'=1+1" in content.decode("utf-8-sig")
            primary_export = list(csv.DictReader(io.StringIO(content.decode("utf-8-sig"))))
            primary_export_row = next(row for row in primary_export if row["ID"] == fresh_id("2", 101))
            assert primary_export_row["Mo_hinh_dang_xem"] == "primary"
            assert primary_export_row["Chinh_sach_chinh"] == "lr20-v2"
            assert primary_export_row["Thuat_toan_chinh"] == "logistic"
            assert abs(float(primary_export_row["Xac_suat_dang_xem_0to1"]) - primary_probability) < 1e-12
            report["checks"].append("CSV download with UTF8 BOM and spreadsheet-formula escaping")

            page.locator("#only-selected").check()
            selected_rows = [row for row in expected_rows if row["valid"] and row["primary_probability"] is not None and row["primary_probability"] > .6]
            expect(page.locator("#prediction-body tr")).to_have_count(len(selected_rows))
            page.locator("#sort-order").select_option("probability")
            expect(page.locator("#prediction-body tr").first).to_contain_text(max(selected_rows, key=lambda row: row["primary_probability"])["id"])
            page.locator("#only-selected").uncheck()

            # Model selection is a view of the same response, with the correct
            # probability used consistently and without borrowing V4 intervals.
            logistic_probability = expected_rows[0]["logistic_probability"]
            page.locator("#prediction-model").select_option("logistic")
            expected_display = f"{100 * logistic_probability:.1f}%".replace(".", ",")
            logistic_row = page.locator("#prediction-body tr").filter(has_text=fresh_id("2", 101))
            expect(logistic_row.locator("td").first).to_contain_text(expected_display)
            expect(logistic_row.locator("td").first).to_contain_text("Chưa có khoảng bất định")
            expect(logistic_row.locator("td").first).not_to_contain_text("Khoảng 95%")
            expect(page.locator("#prediction-model-badge")).to_contain_text("THAM CHIẾU")
            with page.expect_download() as logistic_download:
                page.locator("#export-csv").click()
            logistic_path = output / "logistic_predictions.csv"
            logistic_download.value.save_as(logistic_path)
            csv_text = logistic_path.read_text(encoding="utf-8-sig")
            exported = list(csv.DictReader(io.StringIO(csv_text)))
            exported_row = next(row for row in exported if row["ID"] == fresh_id("2", 101))
            assert exported_row["Mo_hinh_dang_xem"] == "logistic"
            assert abs(float(exported_row["Xac_suat_dang_xem_0to1"]) - logistic_probability) < 1e-12
            assert exported_row["Khoang95_V4_duoi"] == exported_row["Khoang95_V4_tren"] == ""
            page.locator("#only-selected").check()
            page.locator("#selection-threshold").fill("100")
            page.locator("#selection-threshold").press("Tab")
            expect(page.locator("#results-empty")).to_be_visible()
            expect(page.locator("#copy-selected")).to_be_disabled()
            page.locator("#selection-threshold").fill("60")
            page.locator("#selection-threshold").press("Tab")
            page.locator("#only-selected").uncheck()
            page.locator("#prediction-model").select_option("adaptive_v4")
            v4_row = page.locator("#prediction-body tr").filter(has_text=fresh_id("2", 101))
            expect(v4_row.locator("td").first).to_contain_text("83,3%")
            expect(v4_row.locator("td").first).to_contain_text("Khoảng 95%")
            page.locator("#prediction-model").select_option("primary")
            assert app.engine.status()["model"]["version"] == 1
            page.screenshot(path=str(output / "desktop.png"), full_page=True)
            report["checks"].append("primary/reference model-view/filter/threshold/sort consistently use chosen probability; LR CSV has no V4 interval; V4 retains own interval; no training side effect")

            before = await_state(lambda s: s["model"] and s["model"]["trained_count"] == initial_count)
            addition = fresh_id("2", 201) + "\n" + fresh_id("2", 202) + " X\n"
            source.write_text(original + addition, encoding="utf-8")
            after = await_state(lambda s: s["model"]["trained_count"] == initial_count + 2)
            assert after["evaluation"]["count"] == 2
            assert after["weights"]["features"] != before["weights"]["features"]
            assert abs(after["evaluation"]["models"]["adaptive_v4"]["brier"] - 13 / 36) < 1e-12
            page.locator("#refresh-status").click()
            expect(page.locator("#model-version")).to_have_text("v2")
            expect(page.locator("#prediction-warning")).to_contain_text("Bảng dưới vẫn giữ dự đoán từ v1")
            expect(page.locator("#prediction-body tr").filter(has_text=fresh_id("2", 101)).locator("td").first).to_contain_text(primary_display)
            expect(page.locator("#evaluation-body tr")).to_have_count(5)
            assert after["evaluation"]["models"]["primary_lr20_v2"]["n"] == 2
            report["checks"].append("append two; logistic weights changed; both fresh rows scored with old p=5/6; stale result version retained")

            # Deleting a failed example changes training, never erases its
            # recorded evaluation. Restoring it is not a new test sample.
            source.write_text(original + fresh_id("2", 202) + " X\n", encoding="utf-8")
            removed = await_state(lambda s: s["evaluation"].get("removed_event_count") == 1)
            assert removed["model"]["trained_count"] == initial_count + 1
            assert removed["evaluation"]["count"] == 2
            assert removed["evaluation"]["excluded_evaluation_count"] == 1
            assert abs(removed["evaluation"]["current_label_models"]["adaptive_v4"]["brier"] - 13/36) < 1e-12
            page.locator("#refresh-status").click()
            expect(page.locator("#model-version")).to_have_text("v3")
            expect(page.locator("#trained-count")).to_have_text(str(initial_count + 1))
            expect(page.locator("#dataset-membership-notice")).to_contain_text("1 link đang được loại")
            expect(page.locator("#evaluation-label-mode")).to_contain_text("gồm cả link đã loại")
            expect(page.locator("#evaluation-body tr[data-model-key='adaptive_v4'] td").nth(4)).to_have_text("0,3611")
            page.locator("#dataset-events-details summary").click()
            expect(page.locator("#dataset-events-body")).to_contain_text("Loại khỏi dữ liệu học")
            removed_prediction = app.engine.predict(fresh_id("2", 201))["rows"][0]
            assert removed_prediction["excluded_history"] is True
            assert removed_prediction["known_outcome"] is None
            report["checks"].append("deleting failed ID excludes training only; full evaluation denominator and Brier unchanged; event visible")

            # The same ID's final label changes: re-score immutable predictions
            # for display, retain the original labels/metrics in the audit view.
            corrected_addition = fresh_id("2", 201) + " X\n" + fresh_id("2", 202) + " X\n"
            source.write_text(original + corrected_addition, encoding="utf-8")
            corrected = await_state(lambda s: s["evaluation"]["label_revision_count"] == 1)
            assert corrected["model"]["trained_count"] == initial_count + 2
            assert corrected["evaluation"]["count"] == 2
            assert abs(corrected["evaluation"]["current_label_models"]["adaptive_v4"]["brier"] - 1/36) < 1e-12
            assert abs(corrected["evaluation"]["models"]["adaptive_v4"]["brier"] - 13/36) < 1e-12
            addition = corrected_addition
            page.locator("#refresh-status").click()
            expect(page.locator("#model-version")).to_have_text("v4")
            expect(page.locator("#success-count")).to_have_text(str(initial_success + 2))
            assert corrected["evaluation"]["restored_event_count"] == 1
            assert corrected["evaluation"]["excluded_training_count"] == 0
            expect(page.locator("#dataset-events-body")).to_contain_text("Khôi phục vào dữ liệu học")
            expect(page.locator("#label-revision-notice")).to_contain_text("1 lần cập nhật nhãn")
            expect(page.locator("#evaluation-label-mode")).to_contain_text("nhãn hiện tại")
            v4_evaluation = page.locator("#evaluation-body tr[data-model-key='adaptive_v4']")
            expect(v4_evaluation.locator("td").nth(4)).to_have_text("0,0278")
            page.locator("#original-labels").check()
            expect(page.locator("#evaluation-label-mode")).to_contain_text("nhãn lúc tiếp nhận")
            expect(v4_evaluation.locator("td").nth(4)).to_have_text("0,3611")
            page.locator("#original-labels").uncheck()
            expect(v4_evaluation.locator("td").nth(4)).to_have_text("0,0278")
            page.locator("#revisions-details summary").click()
            expect(page.locator("#revisions-body tr")).to_have_count(1)
            expect(page.locator("#revisions-body")).to_contain_text("Thất bại")
            expect(page.locator("#revisions-body")).to_contain_text("Thành công")
            page.screenshot(path=str(output / "correction-audit.png"), full_page=True)
            report["checks"].append("final-label correction refits without extra test samples; effective vs original Brier1/36 vs13/36")

            source.write_text(original + addition + "not-a-link\n", encoding="utf-8")
            await_state(lambda s: s["sync"]["state"] == "error")
            page.locator("#refresh-status").click()
            expect(page.locator("#sync-title")).to_have_text("File chưa được tiếp nhận")
            expect(page.locator("#prediction-warning")).to_be_visible()
            expect(page.locator("#trained-count")).to_have_text(str(initial_count + 2))
            page.locator("#links").fill(fresh_id("2", 404))
            page.locator("#predict-button").click()
            expect(page.locator("#prediction-body tr")).to_have_count(1)
            expect(page.locator("#forecast-warning")).to_be_visible()
            expect(page.locator("#forecast-warning")).to_contain_text("chưa được xác minh")
            assert app.engine.status()["evaluation"]["ui_forecasts"]["created_count"] == 3
            page.screenshot(path=str(output / "sync-error.png"), full_page=True)
            source.write_text(original + addition + fresh_id("3", 300), encoding="utf-8")
            await_state(lambda s: s["sync"]["pending_tail"] and s["model"]["trained_count"] == initial_count + 2)
            page.locator("#refresh-status").click()
            expect(page.locator("#sync-message")).to_contain_text("dòng cuối")
            source.write_text(original + addition, encoding="utf-8")
            await_state(lambda s: s["sync"]["state"] == "ready")
            report["checks"].append("malformed file keeps model with visible error; incomplete tail waits; restore recovers")

            mobile = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, device_scale_factor=1)
            phone = mobile.new_page()
            phone.on("pageerror", lambda error: report["page_errors"].append(str(error)))
            phone.goto(url + "/classic", wait_until="networkidle")
            expect(phone.locator("#trained-count")).to_have_text(str(initial_count + 2))
            phone.locator("#links").fill(fresh_id("2", 400))
            phone.locator("#predict-button").click()
            expect(phone.locator("#prediction-body tr")).to_have_count(1)
            assert phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
            wrap = phone.locator("#prediction-table-wrap")
            wrap.evaluate("e => { e.scrollLeft = 500; }")
            sticky = phone.locator("#prediction-body td").first.bounding_box()
            container = wrap.bounding_box()
            assert sticky and container and abs(sticky["x"] - container["x"]) < 3
            phone.screenshot(path=str(output / "mobile.png"), full_page=True)
            report["checks"].append("mobile390 real API, no document overflow, probability column sticky while scrolling")
            phone.locator("#clear-input").click()
            expect(phone.locator("#links")).to_have_value("")
            expect(phone.locator("#results-empty")).to_be_visible()

            # A marker for an unfinished NEW outcome cannot train a temporary
            # failure. Completing it later creates exactly one new observation.
            pending_id = fresh_id("2", 900)
            prior_pending = app.engine.status()
            source.write_text(original + addition + pending_id + " PENDING\n", encoding="utf-8")
            pending = await_state(lambda s: s["sync"].get("pending_results") == 1)
            assert pending["model"] == prior_pending["model"]
            assert pending["evaluation"]["count"] == 2
            assert app.engine.predict(pending_id)["rows"][0]["known_outcome"] is None
            phone.locator("#refresh-status").click()
            expect(phone.locator("#duplicate-count")).to_contain_text("1 link PENDING chưa học")
            phone.locator("#links").fill(pending_id + " PENDING")
            phone.locator("#selection-threshold").fill("50")
            phone.locator("#selection-threshold").press("Tab")
            phone.locator("#predict-button").click()
            expect(phone.locator("#prediction-body tr")).to_have_count(1)
            phone.locator("#selection-threshold").fill("0")
            phone.locator("#selection-threshold").press("Tab")
            phone.evaluate("Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async value => { window.__qaCopied = value; }}})")
            phone.locator("#copy-selected").click()
            assert phone.evaluate("window.__qaCopied") == pending_id
            source.write_text(original + addition + pending_id + " X\n", encoding="utf-8")
            finished = await_state(lambda s: s["model"]["trained_count"] == initial_count + 3)
            assert finished["sync"]["pending_results"] == 0
            assert finished["evaluation"]["count"] == 3
            assert finished["evaluation"]["models"]["primary_lr20_v2"]["n"] == 3
            assert app.engine.predict(pending_id)["rows"][0]["known_outcome"] is True
            logged = finished["evaluation"]["ui_forecasts"]
            assert logged["created_count"] == 5  # Includes the mobile's earlier new ID.
            assert logged["matched_count"] == 1
            assert logged["latest_labels"]["success_rate"] == 1
            phone.locator("#refresh-status").click()
            expect(phone.locator("#forecast-summary")).to_contain_text("1 đã có kết quả")
            expect(phone.locator("#forecast-table-wrap")).to_be_visible()
            expect(phone.locator("#forecast-body tr")).to_have_count(1)
            expect(phone.locator("#forecast-body td").nth(1)).to_have_text("1")
            assert logged["recent"][0]["threshold"] == .5
            report["checks"].append("PENDING never trains failure; final X ingested once; pending-copy removes marker without touching system clipboard")

            # Complete a link first queried at v1. Metrics must use its v1
            # request-time probability, not the model after all these updates.
            source.write_text(original + addition + pending_id + " X\n" + fresh_id("2", 101) + "\n", encoding="utf-8")
            evaluated = await_state(lambda s: s["evaluation"]["ui_forecasts"]["matched_count"] == 2)
            logs = evaluated["evaluation"]["ui_forecasts"]
            assert logs["created_count"] == 5
            assert logs["latest_labels"]["success_rate"] == .5
            first_forecast = next(row for row in logs["recent"] if row["masked_id"] == '…' + fresh_id("2", 101)[-8:])
            assert first_forecast["model_version"] == 1
            assert first_forecast["probability"] == primary_probability
            phone.locator("#refresh-status").click()
            expect(phone.locator("#forecast-summary")).to_contain_text("2 đã có kết quả")
            expect(phone.locator("#forecast-selected-summary")).to_be_visible()
            phone.screenshot(path=str(output / "forecast-audit.png"), full_page=True)
            report["checks"].append("request-time forecast log starts empty, records all unknown IDs once, matches later labels using frozen original probability/view/threshold, UI separate cohort")
            assert not report["page_errors"], report["page_errors"]
            report["checks"].append("clear and empty state; no browser JavaScript errors under production CSP")
            mobile.close()
            context.close()
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.close()
    report["checked_at"] = datetime.now().astimezone().isoformat()
    report["fixture"] = str(fixture)
    (output / "browser_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    run()
