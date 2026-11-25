import {
  ClockCounterClockwise,
  Moon,
  Stack,
  Sun,
  Terminal,
} from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { AgentsPage } from "./pages/AgentsPage";
import { ApiConsolePage } from "./pages/ApiConsolePage";
import { SessionsPage } from "./pages/SessionsPage";
import { applyTheme, loadTheme, toggleTheme, type Theme } from "./theme";

type Route = "api" | "agents" | "sessions";

function routeFromHash(): Route {
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (hash.startsWith("agents")) return "agents";
  if (hash.startsWith("sessions")) return "sessions";
  if (hash.startsWith("chat")) return "api"; // removed route, fall back
  return "api";
}

interface NavEntry {
  id: Route;
  href: string;
  label: string;
  icon: typeof Terminal;
}

const NAV: NavEntry[] = [
  { id: "api", href: "#/api", label: "API 控制台", icon: Terminal },
  { id: "agents", href: "#/agents", label: "Agents", icon: Stack },
  { id: "sessions", href: "#/sessions", label: "历史会话", icon: ClockCounterClockwise },
];

const MODE: Record<Route, string> = {
  api: "CONSOLE",
  agents: "AGENTS",
  sessions: "HISTORY",
};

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
  const current = NAV.find((item) => item.id === route);

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        跳到主内容
      </a>

      <nav className="rail" aria-label="主导航">
        <span className="rail-logo" aria-hidden="true">
          &gt;_
        </span>
        {NAV.map((item) => {
          const Icon = item.icon;
          const active = route === item.id;
          return (
            <a
              key={item.id}
              href={item.href}
              aria-current={active ? "page" : undefined}
              aria-label={item.label}
              title={item.label}
            >
              <Icon size={18} aria-hidden="true" />
            </a>
          );
        })}
        <span className="rail-fill" />
        <button
          className="theme-toggle"
          onClick={onToggleTheme}
          aria-label={themeLabel}
          title={themeLabel}
        >
          {theme === "light" ? <Moon size={17} aria-hidden="true" /> : <Sun size={17} aria-hidden="true" />}
        </button>
      </nav>

      <main id="main" className="stage" tabIndex={-1}>
        {route === "api" && <ApiConsolePage />}
        {route === "agents" && <AgentsPage />}
        {route === "sessions" && <SessionsPage />}
      </main>

      <footer className="statusbar">
        <span className="mode">{MODE[route]}</span>
        <span>{current?.label ?? ""}</span>
        <span className="sep">|</span>
        <span>127.0.0.1:8787</span>
        <span className="right">
          <span>loopback</span>
        </span>
      </footer>
    </div>
  );
}
