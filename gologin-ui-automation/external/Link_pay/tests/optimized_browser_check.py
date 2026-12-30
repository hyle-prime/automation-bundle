"""Exercise the corrected ZIP and local integration using isolated fixtures."""
from __future__ import annotations

import csv
from hashlib import sha256
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from urllib.request import ProxyHandler, build_opener

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pay_learning import Engine
from pay_server import LearningApplication, create_server
from playwright.sync_api import expect, sync_playwright


def run():
    output = ROOT / "scratch" / "optimized_qa"
    output.mkdir(parents=True, exist_ok=True)
    fixture = Path(tempfile.mkdtemp(prefix="source-", dir=output))
    source = fixture / "link_result.txt"
    original = (ROOT / "link_result.txt").read_bytes()
    source.write_bytes(original)
    initial_n = len({line.split("?")[0] for line in original.decode("utf-8-sig").splitlines() if line.strip()})
    state = fixture / "state"
    app = LearningApplication(Engine(source, state, stable_seconds=0.03), 0.03)
    server = create_server(app, state, 0)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    app.start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    opener = build_opener(ProxyHandler({}))
    errors = []
    checks = []

    def status():
        with opener.open(url + "/api/status", timeout=3) as response:
            return json.load(response)

    def wait_count(count):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            current = status()
            if current["model"] and current["model"]["trained_count"] == count:
                return current
            time.sleep(0.05)
        raise AssertionError(current)

    def ident(n):
        return "f7e12a" + f"{n:026x}"

    try:
        wait_count(initial_n)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
            context = browser.new_context(viewport={"width": 1440, "height": 1000}, accept_downloads=True)
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
            response = page.goto(url, wait_until="networkidle")
            assert "'sha256-" in response.headers["content-security-policy"]
            expect(page.locator("#source-status")).to_contain_text(f"{initial_n} link")
            assert not page.locator("text=100% Separation Verified").count()
            page.locator("#links").fill(ident(101) + "\n" + ident(102) + " PENDING\n=1+1\nhttps://evil.example/checkout/openai_llc/oaics_" + ident(103))
            page.locator("#predict").click()
            expect(page.locator("#results-body tr")).to_have_count(4)
            expect(page.locator("#results-body")).to_contain_text("Chưa đủ bằng chứng")
            row = page.locator("#results-body tr").filter(has_text=ident(101))
            old_probability = row.locator(".probability").inner_text()
            row.locator("summary").click()
            expect(row).to_contain_text("Hệ số nền")
            page.locator("#filter").select_option("qualified")
            expect(page.locator(".empty")).to_contain_text("Chưa có nhóm đủ bằng chứng")
            page.locator("#filter").select_option("all")
            with page.expect_download() as download:
                page.get_by_role("button", name="Xuất CSV", exact=True).click()
            path = output / "predictions.csv"
            download.value.save_as(path)
            assert path.read_bytes().startswith(b"\xef\xbb\xbf")
            csv_text = path.read_text(encoding="utf-8-sig")
            exported = list(csv.DictReader(io.StringIO(csv_text)))
            assert any(row["Input"] == "'=1+1" for row in exported)
            logs = page.evaluate("JSON.parse(localStorage.getItem('checkout-rank-v1-forecasts'))")
            assert len(logs) == 2
            page.screenshot(path=str(output / "desktop.png"), full_page=True)
            checks.append("local read-only synchronization; strict parsing; unverified grades; filter; frozen local forecast; safe CSV; real CSP")

            page.locator("button[data-tab='analysis']").click()
            expect(page.locator(".comparison")).to_contain_text("37/37")
            expect(page.locator(".comparison")).to_contain_text("0/3")
            page.locator("button[data-tab='positions']").click()
            expect(page.locator("tbody tr")).to_have_count(32)
            page.locator("button[data-tab='dataset']").click()
            expect(page.locator("tbody tr")).to_have_count(initial_n)
            page.locator("button[data-tab='scorer']").click()
            checks.append("all four tabs; original104 in-sample vs held-out grade audit;32-position descriptive statistics")

            with source.open("a", encoding="utf-8") as stream:
                stream.write(ident(101) + " X\n")
            wait_count(initial_n + 1)
            expect(page.locator("#source-status")).to_contain_text(f"{initial_n + 1} link", timeout=12000)
            expect(row.locator(".probability")).to_have_text(old_probability)
            expect(page.locator(".message")).to_contain_text("Bảng giữ dự đoán")
            expect(row).to_contain_text("thành công")
            logs = page.evaluate("JSON.parse(localStorage.getItem('checkout-rank-v1-forecasts'))")
            assert len(logs) == 2 and next(log for log in logs if log["id"] == ident(101))["actual"] is True
            checks.append("append updates learning; old prediction/CSV model stays frozen; final outcome associates once")

            # Simulate an outcome already saved while the watcher is paused.
            app.stop_event.set()
            app.thread.join(timeout=5)
            with source.open("a", encoding="utf-8") as stream:
                stream.write(ident(104) + " X\n")
            page.locator("#links").fill(ident(104))
            page.locator("#predict").click()
            expect(page.locator("#results-body tr")).to_have_count(1)
            logs = page.evaluate("JSON.parse(localStorage.getItem('checkout-rank-v1-forecasts'))")
            assert ident(104) not in {log["id"] for log in logs}
            checks.append("fresh source truth prevents false pre-outcome forecast while watcher lags")
            page.set_viewport_size({"width": 390, "height": 844})
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
            page.screenshot(path=str(output / "mobile.png"), full_page=True)

            # Standalone file requires no service and can import current results.
            standalone = browser.new_context(viewport={"width": 1280, "height": 900})
            local = standalone.new_page()
            local.on("pageerror", lambda error: errors.append(str(error)))
            requests = []
            local.on("request", lambda request: requests.append(request.url))
            local.goto((ROOT / "checkout_link_optimized/dist/index.html").as_uri(), wait_until="networkidle")
            local.locator("#load-results").set_input_files(source)
            expect(local.locator("#source-status")).to_contain_text(f"{initial_n + 2} kết quả")
            local.locator("#links").fill(ident(105))
            local.locator("#predict").click()
            expect(local.locator("#results-body tr")).to_have_count(1)
            assert not any(url.startswith(("https:", "http:")) for url in requests)
            local.screenshot(path=str(output / "standalone.png"), full_page=True)
            checks.append("standalone file works offline; TXT import; no external requests; mobile has no document overflow")
            assert not errors, errors
            standalone.close()
            context.close()
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.close()
    report = {"checks": checks, "errors": errors, "source_sha256": sha256(original).hexdigest(), "fixture": str(fixture)}
    (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    run()
