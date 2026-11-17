import os
import sys

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8787"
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
    # default route is now the API console
    page.wait_for_selector("text=统一 Agent API", timeout=20000)
    page.wait_for_selector("text=发送消息", timeout=20000)
    page.screenshot(path=f"{OUT}/00-api-console.png", full_page=True)

    # Protocol switcher: OpenAI <-> A2A
    page.click("button[role='tab']:has-text('A2A')")
    page.wait_for_selector("text=发送任务", timeout=20000)
    page.wait_for_selector("text=列出任务", timeout=20000)
    page.screenshot(path=f"{OUT}/00b-api-a2a.png", full_page=True)

    page.click("button[role='tab']:has-text('OpenAI 兼容')")
    page.wait_for_selector("text=发送消息", timeout=20000)

    page.click("a[href='#/chat']")
    page.wait_for_selector("text=连通性测试", timeout=20000)
    page.screenshot(path=f"{OUT}/01-setup.png", full_page=True)

    page.select_option("select", "mock")
    assert page.input_value("input"), "workspace was not prefilled"
    page.click("button:has-text('创建会话')")
    page.wait_for_selector("text=结束测试", timeout=20000)

    page.fill("textarea", "hello from browser")
    page.click("button:has-text('发送')")

    page.wait_for_selector("text=需要你确认", timeout=20000)
    page.wait_for_timeout(350)
    page.screenshot(path=f"{OUT}/02-approval.png", full_page=True)
    page.click("button:has-text('允许一次')")

    page.wait_for_selector(".turn-end", timeout=20000)
    page.wait_for_selector("text=完成。", timeout=20000)
    page.screenshot(path=f"{OUT}/03-chat.png", full_page=True)

    page.click("button:has-text('结束测试')")
    page.wait_for_selector("text=连通性测试", timeout=20000)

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

    browser.close()

if errors:
    print("CONSOLE ERRORS:")
    for error in errors:
        print(" -", error)
    sys.exit(1)

print("UI E2E PASSED")
