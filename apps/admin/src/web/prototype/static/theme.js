// PROTOTYPE, throwaway: variant F's theme. Light or dark as chosen, kept in
// localStorage; by default, the system's preference. Loaded before the page
// paints, so it never flashes the other theme.

const THEME_KEY = "metered-theme";

function applyTheme(choice) {
  if (choice === "light" || choice === "dark") {
    document.documentElement.dataset.theme = choice;
  } else {
    delete document.documentElement.dataset.theme;
  }
  for (const button of document.querySelectorAll("[data-theme-set]")) {
    button.setAttribute(
      "aria-pressed",
      button.dataset.themeSet === (choice || "system") ? "true" : "false",
    );
  }
}

applyTheme(localStorage.getItem(THEME_KEY));

document.addEventListener("DOMContentLoaded", () =>
  applyTheme(localStorage.getItem(THEME_KEY)),
);

document.addEventListener("click", (event) => {
  const button =
    event.target instanceof Element
      ? event.target.closest("[data-theme-set]")
      : null;
  if (!button) return;
  const choice = button.dataset.themeSet;
  if (choice === "system") localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, choice);
  applyTheme(choice === "system" ? null : choice);
});
