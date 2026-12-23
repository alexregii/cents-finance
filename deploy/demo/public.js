// Only the hosted tour uses this file. The gateway enforces read-only access.
(() => {
  const spanish = () => document.documentElement.lang === "es";
  const note = () => spanish() ? "Demo de solo lectura" : "Read-only demo";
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
    if (message.textContent !== note()) {
      message.textContent = note();
      source.href = "https://github.com/alexregii/cents-finance" + (spanish() ? "/blob/main/README.es.md" : "");
    }
    for (const input of document.querySelectorAll("input[type=file]:not(:disabled)")) input.disabled = true;
  };
  new MutationObserver(update).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["lang"],
  });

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
