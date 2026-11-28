// PROTOTYPE, throwaway: ← → switch variants (not while typing), and the
// command palette mock of variant B (⌘K or Ctrl+K, Esc, / to search,
// g then a letter to go to a screen).

function typing(target) {
  return (
    target instanceof HTMLElement &&
    target.closest("input, textarea, select, [contenteditable]") !== null
  );
}

function palette() {
  return document.querySelector("[data-palette]");
}

function openPalette(open) {
  const box = palette();
  if (!box) return false;
  box.hidden = !open;
  if (open) box.querySelector("input")?.focus();
  return true;
}

let goPending = false;

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    const box = palette();
    if (box && openPalette(box.hidden)) event.preventDefault();
    return;
  }
  if (event.key === "Escape" && palette() && !palette().hidden) {
    openPalette(false);
    return;
  }
  if (
    (event.key === "ArrowDown" || event.key === "ArrowUp") &&
    palette() &&
    !palette().hidden
  ) {
    const links = [...palette().querySelectorAll("li:not([hidden]) a")];
    const at = links.indexOf(document.activeElement);
    const next =
      event.key === "ArrowDown"
        ? Math.min(at + 1, links.length - 1)
        : Math.max(at - 1, 0);
    links[next]?.focus();
    event.preventDefault();
    return;
  }
  if (typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) {
    return;
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const link = document.querySelector(
      `[data-proto="${event.key === "ArrowLeft" ? "previous" : "next"}"]`,
    );
    if (link) window.location.assign(link.getAttribute("href"));
    return;
  }
  if (event.key === "/" && palette()) {
    event.preventDefault();
    openPalette(true);
    return;
  }
  if (goPending) {
    goPending = false;
    const link = document.querySelector(`[data-go="${event.key}"]`);
    if (link) window.location.assign(link.getAttribute("href"));
    return;
  }
  if (event.key === "g" && document.querySelector("[data-go]")) {
    goPending = true;
    setTimeout(() => {
      goPending = false;
    }, 1200);
  }
});

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (target.closest("[data-palette-open]")) {
    event.preventDefault();
    openPalette(true);
  } else if (target.matches("[data-palette]")) {
    openPalette(false);
  }
});

document.addEventListener("input", (event) => {
  const input = event.target;
  if (
    !(input instanceof HTMLInputElement) ||
    !input.closest("[data-palette]")
  ) {
    return;
  }
  const query = input.value.trim().toLowerCase();
  for (const item of input.closest("[data-palette]").querySelectorAll("li")) {
    item.hidden =
      query !== "" && !item.textContent.toLowerCase().includes(query);
  }
});
