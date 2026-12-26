/// Dark / Light UI theme controller shared by app.bundle.js, Cockpit, and Vitals.
///
/// Sets `data-theme="dark" | "light"` and `color-scheme` on <html>, persists in
/// localStorage under `robonix.theme`, updates `#themeSwitch`, and broadcasts
/// a `robonix:theme` window event so 2D/3D canvases can re-read CSS tokens.
(function () {
  "use strict";

  const STORAGE_KEY = "robonix.theme";
  const VALID = new Set(["dark", "light"]);

  function detectTheme() {
    try {
      const params = new URLSearchParams(window.location.search);
      const queryTheme = String(params.get("theme") || "").toLowerCase();
      if (VALID.has(queryTheme)) return queryTheme;
    } catch (_) {}
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (VALID.has(saved)) return saved;
    } catch (_) {}
    const attr = document.documentElement.getAttribute("data-theme");
    if (VALID.has(attr)) return attr;
    return "dark";
  }

  let current = detectTheme();

  function applyDocument(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.style.colorScheme = theme;
  }

  function renderToggle() {
    const group = document.getElementById("themeSwitch");
    if (!group) return;
    group.dataset.active = current;
    group.querySelectorAll("[data-theme-opt]").forEach((option) => {
      const selected = option.dataset.themeOpt === current;
      option.classList.toggle("active", selected);
      option.setAttribute("aria-pressed", String(selected));
    });
    const t = window.RobonixI18N?.t || ((k) => k);
    group.title = t("Switch theme");
  }

  function setTheme(nextTheme, { persist = true } = {}) {
    const next = nextTheme === "light" ? "light" : "dark";
    const changed = next !== current;
    current = next;
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEY, current);
      } catch (_) {}
    }
    applyDocument(current);
    renderToggle();
    if (changed) {
      window.dispatchEvent(new CustomEvent("robonix:theme", { detail: { theme: current } }));
    }
  }

  function bindToggle() {
    const group = document.getElementById("themeSwitch");
    if (group && !group.dataset.bound) {
      group.dataset.bound = "1";
      group.addEventListener("click", (event) => {
        const option = event.target.closest("[data-theme-opt]");
        if (option) setTheme(option.dataset.themeOpt);
      });
    }
    renderToggle();
  }

  applyDocument(current);
  window.RobonixTheme = {
    theme: () => current,
    isLight: () => current === "light",
    setTheme,
    toggle: () => setTheme(current === "light" ? "dark" : "light"),
    renderToggle,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindToggle, { once: true });
  } else {
    bindToggle();
  }
  window.addEventListener("robonix:i18n", renderToggle);
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    if (VALID.has(event.newValue)) {
      setTheme(event.newValue, { persist: false });
    }
  });
})();
