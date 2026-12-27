import { Moon, Sun } from "lucide-react";

export default function ThemeToggle({ theme, onChangeTheme }) {
  const dark = theme === "dark";
  return (
    <button
      type="button"
      className="atlas-theme-toggle h-9 w-9 shrink-0 rounded-lg border border-border-subtle inline-flex items-center justify-center"
      aria-label="Dark mode"
      aria-pressed={dark}
      title={dark ? "Switch to warm light mode" : "Switch to midnight dark mode"}
      onClick={() => onChangeTheme(dark ? "light-warm" : "dark")}
    >
      {dark ? <Sun size={17} strokeWidth={1.75} aria-hidden="true" /> : <Moon size={17} strokeWidth={1.75} aria-hidden="true" />}
    </button>
  );
}
