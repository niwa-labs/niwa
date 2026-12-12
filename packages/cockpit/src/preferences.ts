export function readPreference(key: string) {
  try {
    return window.localStorage.getItem("niwa.cockpit." + key);
  } catch {
    return null;
  }
}

export function savePreference(key: string, value: string) {
  try {
    window.localStorage.setItem("niwa.cockpit." + key, value);
  } catch {
    // Storage can be disabled. Changes still apply to this document.
  }
}

export function applyTheme(dark: boolean) {
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.dataset.theme = dark ? "dark" : "light";
}
