export type Theme = "light" | "dark";

const STORAGE_KEY = "agent-gateway-theme";

export function loadTheme(): Theme {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* storage unavailable */
  }
  return "light";
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* storage unavailable */
  }
}

export function toggleTheme(current: Theme): Theme {
  const next = current === "light" ? "dark" : "light";
  applyTheme(next);
  return next;
}
