import {
  ClockCounterClockwise,
  Moon,
  Plug,
  Robot,
  Sun,
  TerminalWindow,
  Wrench,
} from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { AgentsPage } from "./pages/AgentsPage";
import { ApiConsolePage } from "./pages/ApiConsolePage";
import { ChatPage } from "./pages/ChatPage";
import { SessionsPage } from "./pages/SessionsPage";
import { applyTheme, loadTheme, toggleTheme, type Theme } from "./theme";

type Route = "api" | "chat" | "agents" | "sessions";

function routeFromHash(): Route {
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (hash.startsWith("agents")) return "agents";
  if (hash.startsWith("sessions")) return "sessions";
  if (hash.startsWith("chat")) return "chat";
  return "api";
}

interface NavEntry {
  id: Route;
  href: string;
  label: string;
  icon: typeof Wrench;
}

const NAV_CONSOLE: NavEntry[] = [
  { id: "api", href: "#/api", label: "API 控制台", icon: Wrench },
  { id: "chat", href: "#/chat", label: "连通性测试", icon: Plug },
];

const NAV_RESOURCES: NavEntry[] = [
  { id: "agents", href: "#/agents", label: "Agents", icon: Robot },
  { id: "sessions", href: "#/sessions", label: "历史会话", icon: ClockCounterClockwise },
];

export function App() {
  const [route, setRoute] = useState<Route>(routeFromHash());
  const [theme, setTheme] = useState<Theme>("light");

  useEffect(() => {
    const initial = loadTheme();
    applyTheme(initial);
    setTheme(initial);
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener("hashchange", onHash);
    if (!window.location.hash) window.location.hash = "#/api";
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const onToggleTheme = () => setTheme((t) => toggleTheme(t));
  const themeLabel = theme === "light" ? "切换到深色主题" : "切换到浅色主题";

  const navItem = (item: NavEntry) => {
    const Icon = item.icon;
    const active = route === item.id;
    return (
      <a
        key={item.id}
        href={item.href}
        className={`nav-item ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
      >
        <Icon size={16} aria-hidden="true" />
        <span className="nav-label">{item.label}</span>
      </a>
    );
  };

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        跳到主内容
      </a>

      <aside className="sidebar">
        <div className="brand">
          <span className="brand-glyph" aria-hidden="true">
            <TerminalWindow size={14} weight="bold" />
          </span>
          <span className="brand-name">Agent Gateway</span>
        </div>

        <nav className="nav" aria-label="主导航">
          <p className="nav-section" id="nav-console" aria-hidden="true">
            控制台
          </p>
          <div className="nav-group" aria-labelledby="nav-console">
            {NAV_CONSOLE.map(navItem)}
          </div>
          <p className="nav-section" id="nav-resources" aria-hidden="true">
            资源
          </p>
          <div className="nav-group" aria-labelledby="nav-resources">
            {NAV_RESOURCES.map(navItem)}
          </div>
        </nav>

        <div className="sidebar-footer">
          <button
            className="theme-toggle"
            onClick={onToggleTheme}
            aria-label={themeLabel}
            title={themeLabel}
          >
            {theme === "light" ? <Moon size={15} aria-hidden="true" /> : <Sun size={15} aria-hidden="true" />}
          </button>
        </div>
      </aside>

      <main id="main" className="main" tabIndex={-1}>
        {route === "api" && <ApiConsolePage />}
        {route === "chat" && <ChatPage />}
        {route === "agents" && <AgentsPage />}
        {route === "sessions" && <SessionsPage />}
      </main>
    </div>
  );
}
