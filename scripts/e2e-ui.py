import os
import sys

from playwright.sync_api import sync_playwright

BASE = os.environ.get("AGW_BASE", "http://127.0.0.1:8787")
OUT = os.path.join("data", "e2e")
os.makedirs(OUT, exist_ok=True)

errors = []


def cleanup_active(page):
    response = page.request.get(f"{BASE}/v1/sessions")
    if not response.ok:
        return
    for session in response.json().get("sessions", []):
        if session.get("state") in ("ready", "busy", "waiting_approval", "starting"):
            page.request.delete(
                f"{BASE}/v1/sessions/{session['id']}",
                headers={"x-requested-with": "agent-gateway"},
            )


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, channel="msedge")
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.on(
        "console",
        lambda msg: errors.append(f"console {msg.type}: {msg.text}")
        if msg.type == "error"
        else None,
    )
    page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))

    cleanup_active(page)
    page.goto(BASE, wait_until="networkidle")
    # default route is the workbench-style API console
    page.wait_for_selector(".wtabs", timeout=20000)
    page.wait_for_selector("text=发送消息", timeout=20000)
    page.screenshot(path=f"{OUT}/00-api-console.png", full_page=True)

    # Protocol switcher: OpenAI <-> A2A
    page.click("button[role='tab']:has-text('A2A')")
    page.wait_for_selector("text=发送任务", timeout=20000)
    page.wait_for_selector("text=列出任务", timeout=20000)
    page.screenshot(path=f"{OUT}/00b-api-a2a.png", full_page=True)

    page.click("button[role='tab']:has-text('OpenAI 兼容')")
    page.wait_for_selector("text=发送消息", timeout=20000)

    # Console flow: pick the mock agent, execute a real OpenAI turn end-to-end
    page.fill("input[aria-label='搜索 agent']", "mock")
    page.click(".ctx-item:has-text('mock')")
    # Manual model discovery: probes the agent (nothing is live yet) and fills
    # the selector from the fresh ACP answer instead of the stale cache.
    page.click("button:has-text('获取模型')")
    page.wait_for_selector("text=已获取 2 个模型", timeout=40000)
    page.fill("textarea[aria-label='消息内容']", "hello from browser")

    # Agent picker: grouped (可用 / 未就绪) and searchable instead of a native
    # 46-row <select>.
    page.click("button[aria-label^='选择 Agent']")
    page.wait_for_selector(".picker-menu", timeout=10000)
    page.wait_for_selector(".picker-group-head:has-text('可用')", timeout=5000)
    page.wait_for_selector(".picker-group-head:has-text('未就绪')", timeout=5000)
    page.fill(".picker-search input", "claude")
    page.wait_for_selector(".picker-option:has-text('Claude Agent')", timeout=5000)
    page.keyboard.press("Escape")
    page.wait_for_selector(".picker-menu", state="detached", timeout=5000)

    # Model selector: only models the agent advertised are offered, grouped by
    # provider, and the sample body must carry the choice.
    page.click("button[aria-label^='选择模型']")
    page.wait_for_selector(".picker-menu", timeout=10000)
    page.wait_for_selector(".picker-group-head:has-text('内置')", timeout=5000)
    page.wait_for_function(
        "document.activeElement?.classList.contains('picker-option')", timeout=5000
    )
    # mock only exposes two models, so the search box is intentionally hidden
    # (it appears at 8+ options). Navigate with the keyboard: the selected
    # "默认" row has focus, two ArrowDowns land on mock-pro.
    page.keyboard.press("ArrowDown")
    page.keyboard.press("ArrowDown")
    focused = page.evaluate("document.activeElement?.textContent ?? ''")
    assert "mock-pro" in focused, f"keyboard focus did not reach mock-pro: {focused}"
    page.keyboard.press("Enter")
    page.wait_for_selector(".picker-menu", state="detached", timeout=5000)
    page.wait_for_selector(".req-pane pre:has-text('\"model\": \"mock-pro\"')", timeout=10000)
    page.screenshot(path=f"{OUT}/01-setup.png", full_page=True)
    page.click("button:has-text('执行')")

    page.wait_for_selector("text=流程结束", timeout=30000)
    page.wait_for_timeout(800)
    page.screenshot(path=f"{OUT}/02-run.png", full_page=True)
    page.wait_for_selector("text=chat.completion", timeout=20000)
    # The gateway echoes the requested model, proving it reached the request.
    page.wait_for_selector(".resp-pane pre:has-text('\"model\": \"mock-pro\"')", timeout=20000)

    # Same selection must show up in A2A's metadata.model and run there too.
    page.click("button[role='tab']:has-text('A2A')")
    page.wait_for_selector("text=发送任务", timeout=20000)
    page.wait_for_selector(
        ".req-pane pre:has-text('\"model\": \"mock-pro\"')", timeout=10000
    )
    page.screenshot(path=f"{OUT}/02b-a2a-model.png", full_page=True)
    page.click("button:has-text('执行')")
    page.wait_for_selector("text=流程结束", timeout=30000)
    page.wait_for_selector(".resp-pane pre:has-text('TASK_STATE_COMPLETED')", timeout=20000)
    page.click("button[role='tab']:has-text('OpenAI 兼容')")
    page.wait_for_selector("text=发送消息", timeout=20000)

    # Close-process action: the newest session is live, so its row exposes the
    # power button. Closing must stop the agent but keep the archive record.
    page.click("a[href='#/sessions']")
    page.wait_for_selector(".sessions tbody tr", timeout=20000)
    page.wait_for_selector("button[aria-label*='Agent 进程']", timeout=10000)
    power = page.locator(".sessions tbody tr:first-child button[aria-label*='Agent 进程']")
    assert power.is_enabled(), "close-process button should be enabled for a live session"
    power.click()
    page.wait_for_selector(".toast:has-text('已关闭')", timeout=15000)
    page.screenshot(path=f"{OUT}/05b-close-process.png", full_page=True)
    page.click("a[href='#/api']")
    page.wait_for_selector(".wtabs", timeout=20000)

    # cleanup: remove the console-created session
    cleanup_active(page)

    page.click("a[href='#/agents']")
    page.wait_for_selector(".agent-row:has-text('Mock Agent')", timeout=20000)
    page.click(".agent-row:has-text('Mock Agent')")
    page.wait_for_selector("text=调用方式", timeout=20000)
    page.wait_for_selector("text=chatCompletion", timeout=20000)
    page.screenshot(path=f"{OUT}/04-agents.png", full_page=True)

    page.click("a[href='#/sessions']")
    page.wait_for_selector("text=历史会话", timeout=20000)
    page.wait_for_selector(".sessions tbody tr", timeout=20000)
    page.screenshot(path=f"{OUT}/05-sessions.png", full_page=True)

    # Session detail must expose runtime facts: agent, model, messages.
    page.click(".sessions tbody tr:first-child button[aria-label^='查看会话']")
    page.wait_for_selector(".session-modal", timeout=20000)
    page.wait_for_timeout(400)  # let the modal-in animation finish
    page.wait_for_selector(".session-meta:has-text('mock-pro')", timeout=10000)
    page.wait_for_selector(".bubble.user-bubble:has-text('hello from browser')", timeout=10000)
    page.screenshot(path=f"{OUT}/06-session-detail.png", full_page=True)
    page.keyboard.press("Escape")
    page.wait_for_selector(".session-modal", state="detached", timeout=5000)

    browser.close()

if errors:
    print("CONSOLE ERRORS:")
    for error in errors:
        print(" -", error)
    sys.exit(1)

print("UI E2E PASSED")
