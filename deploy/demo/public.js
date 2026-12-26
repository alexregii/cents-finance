// Only the hosted tour uses this file. The gateway enforces read-only access.
(() => {
  const readOnly = new Map([
    ["es", "Demo de solo lectura"],
    ["fr", "Démo en lecture seule"],
    ["de", "Demo im Lesemodus"],
  ]);
  const note = () => readOnly.get(document.documentElement.lang) ?? "Read-only demo";
  const message = document.createElement("span");
  const source = document.createElement("a");
  source.target = "_blank";
  source.rel = "noopener noreferrer";
  source.style.cssText = "color:inherit;text-decoration:underline;white-space:nowrap;margin-left:auto;padding-block:12px";
  source.textContent = "GitHub ↗";
  const bar = document.createElement("aside");
  bar.className = "app-demo-banner";
  bar.style.cssText = "display:flex;align-items:center;gap:8px;margin:auto;padding:0 16px;max-width:var(--app-width);background:var(--accent-surface);color:var(--ink);font-size:.875rem;font-weight:560";
  bar.append(message, source);

  const update = () => {
    if (!bar.isConnected && document.querySelector(".app-shell")) document.body.prepend(bar);
    const text = note();
    if (message.textContent !== text) {
      message.textContent = text;
      source.href = "https://github.com/alexregii/cents-finance"
        + (document.documentElement.lang === "es" ? "/blob/main/README.es.md" : "");
    }
    for (const input of document.querySelectorAll("input[type=file]:not(:disabled)")) input.disabled = true;
  };
  new MutationObserver(update).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["lang"],
  });
  update();

  const read = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const method = options?.method || input.method || "GET";
    if (method === "GET" || method === "HEAD" || (method === "POST" && input === "/api/search/")) {
      return read(input, options);
    }
    // The sample ledger has no recurring rules to prepare.
    if (input === "/api/planning/prepare/" && method === "POST") return Response.json({ok: true, created: 0});
    return Response.json({error: note()}, {status: 405});
  };
})();
