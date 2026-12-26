// Only the hosted tour uses this file. The gateway enforces read-only access.
(() => {
  const readOnly = new Map([
    ["es", "Demo de solo lectura"],
    ["fr", "Démo en lecture seule"],
    ["de", "Demo im Lesemodus"],
  ]);
  const note = () => readOnly.get(document.documentElement.lang) ?? "Read-only demo";
  const language = () => readOnly.has(document.documentElement.lang) ? document.documentElement.lang : "en";
  let shownLanguage;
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
    // The app retains whole screens. Refresh the current URL only after a saved switch.
    if (shownLanguage && shownLanguage !== language()) {
      shownLanguage = language();
      try {
        if (window.localStorage.getItem("app.locale.v1") === shownLanguage) window.location.reload();
      } catch {
        // A temporary language choice would be lost on reload.
      }
    }
    for (const input of document.querySelectorAll("input[type=file]:not(:disabled)")) input.disabled = true;
  };
  new MutationObserver(update).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["lang"],
  });
  update();

  const seed = exampleCategories();
  const list = value => Array.isArray(value) ? value : [];
  const display = (sample, lang) => sample.parent
    ? seed.get(sample.parent)[lang] + " · " + sample[lang] : sample[lang];
  const matches = (row, sample, compact = false) => sample && row.name === sample.es && row.display_name === display(sample, "es")
    && ((row.kind === sample.kind && row.parent_id === sample.parent)
      || (compact && row.kind === undefined && row.parent_id === undefined));
  const catalog = new Map();

  function bootstrap(data) {
    shownLanguage = language();
    catalog.clear();
    const rows = list(data?.categories);
    if (new Set(rows.map(row => row?.id)).size !== rows.length) return;
    for (const row of rows) {
      const sample = seed.get(row?.id);
      if (matches(row, sample)) catalog.set(row.id, sample);
    }
    for (const [id, sample] of catalog) {
      if (sample.parent && !catalog.has(sample.parent)) catalog.delete(id);
    }
    // This widget uses the full display name as its key. Only join a complete, verified catalog.
    const rise = data?.dashboard?.category_rise;
    if (rise && catalog.size === seed.size && rows.length === seed.size) {
      const hits = rows.filter(row => row.kind === "expense" && row.display_name === rise.category);
      if (hits.length === 1) rise.category = display(catalog.get(hits[0].id), shownLanguage);
    }
  }

  function search(data, lang) {
    if (!Array.isArray(data.groups) || typeof data.query !== "string" || [...data.query].length < 2) return;
    const group = data.groups.find(g => g?.id === "categories");
    const items = group ? group.items : [];
    if (!Array.isArray(items) || items.length > 5) return;
    const query = data.query.toLowerCase();
    const additions = [], fallback = [];
    for (const [id, sample] of catalog) {
      const key = "category:" + id;
      const item = items.find(row => row?.id === key);
      const title = display(sample, lang);
      const match = title.toLowerCase().includes(query);
      if (item) {
        if (item.title !== display(sample, "es")) continue;
        item.title = title;
        if (!match) fallback.push(item);
      } else if (match && additions.length < 5) {
        additions.push({id: key, title, detail: sample.kind === "income" ? "Ingreso" : "Gasto",
          href: "/?tab=settings&settings_section=classification&category=" + id});
      }
    }
    // Five hits in the source language can otherwise hide every local match.
    if (!additions.length) return;
    if (group) group.items = items.filter(item => !fallback.includes(item)).concat(additions, fallback).slice(0, 5);
    else data.groups.push({id: "categories", label: "Categorías", items: additions});
  }

  function statistics(data, lang) {
    for (const rows of [data.categories, data.income_categories, data.comparison?.category_drivers,
      data.comparison?.category_variations, data.analysis?.category_matrix?.rows,
      data.basis_reconciliation?.excluded_categories, data.insights?.spikes?.items]) {
      const kind = rows === data.income_categories ? "income" : "expense";
      for (const row of list(rows)) {
        const family = catalog.get(row?.family_id);
        if (!family || family.parent || family.kind !== kind || row.family_name !== family.es) continue;
        row.family_name = family[lang];
        for (const sub of list(row.subcategories)) {
          const sample = catalog.get(sub?.category_id);
          if (sample?.parent === row.family_id && sub.name === sample.es) sub.name = sample[lang];
        }
      }
    }
    for (const node of list(data.money_map?.nodes)) {
      if (node?.kind !== "category" || typeof node.id !== "string") continue;
      const sample = catalog.get(Number(/^category:([1-9]\d*)$/.exec(node.id)?.[1]));
      if (sample?.kind === "expense" && !sample.parent && node.label === sample.es) node.label = sample[lang];
    }
  }

  function present(path, data) {
    const lang = language();
    if (path === "/api/bootstrap/") bootstrap(data);
    if (lang === "es" || !catalog.size || !data || typeof data !== "object") return;
    if (path === "/api/search/") return search(data, lang);
    if (path.startsWith("/api/statistics/")) return statistics(data, lang);
    if (path === "/api/imports/") {
      const [profile, duplicate] = list(data.profiles).filter(row => row?.id === 1);
      if (!duplicate && data.default_profile_id === 1 && profile?.name === "CSV genérico" && profile.delimiter === ","
        && profile.date_format === "%Y-%m-%d" && profile.date_column === "date" && profile.description_column === "description"
        && profile.amount_column === "amount" && profile.category_column === "category" && profile.subcategory_column === "subcategory") {
        profile.name = {en: "Generic CSV", fr: "CSV générique", de: "Standard-CSV"}[lang];
      }
      return;
    }
    function category(row, compact = false) {
      const sample = catalog.get(row?.id);
      if (!matches(row, sample, compact)) return;
      row.name = sample[lang];
      row.display_name = display(sample, lang);
    }
    for (const rows of [data.categories, data.filters?.categories, data.roots]) {
      for (const row of list(rows)) {
        category(row);
        for (const child of list(row?.children)) {
          if (child?.parent_id === row.id) category(child);
        }
      }
    }
    for (const rows of [data.results, data.recent, data.refund_candidates, data.budget_items, data.budgets,
      data.budget_progress, data.dashboard?.subscriptions]) {
      for (const row of list(rows)) {
        category(row?.category);
        for (const part of list(row?.allocations)) category(part?.category);
      }
    }
    category(data.dashboard?.budget_risk?.category);
    for (const row of list(data.subscription_candidates)) category(row?.category, true);
    for (const rows of [data.signals, data.projection?.category_watchlist, data.metrics?.projection?.category_watchlist]) {
      for (const row of list(rows)) {
        const sample = catalog.get(row?.filters?.category);
        if (sample && row.filters.kind === sample.kind && row.filters.description === undefined
          && row.label === display(sample, "es")) row.label = display(sample, lang);
      }
    }
  }

  const examples = /^\/api\/(?:bootstrap|options|bank-review|categories(?:\/unused)?|planning|transactions|accounts\/\d+|imports|statistics(?:\/\d{4}\/\d{1,2})?|search)\/$/;
  const read = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const method = options?.method || input.method || "GET";
    if (method === "GET" || method === "HEAD" || (method === "POST" && input === "/api/search/")) {
      const response = await read(input, options);
      const path = typeof input === "string" && input.split("?", 1)[0];
      if (response.ok && method !== "HEAD" && path && examples.test(path)) {
        // Adapt only what the app reads. Keep the original bytes, headers and request intact.
        const json = response.json.bind(response);
        response.json = async () => {
          const data = await json();
          present(path, data);
          return data;
        };
      }
      return response;
    }
    // The sample ledger has no recurring rules to prepare.
    if (input === "/api/planning/prepare/" && method === "POST") return Response.json({ok: true, created: 0});
    return Response.json({error: note()}, {status: 405});
  };

  // seed_defaults.rs inserts each parent followed by its children in a fresh demo.
  function exampleCategories() {
    const rows = new Map();
    function family(id, kind, ...names) {
      for (const [offset, [es, en, fr, de]] of names.entries()) {
        rows.set(id + offset, {kind, parent: offset ? id : null, es, en, fr, de});
      }
    }
    family(1, "expense",
      ["Vivienda", "Housing", "Logement", "Wohnen"],
      ["Alquiler o hipoteca", "Rent or mortgage", "Loyer ou prêt immobilier", "Miete oder Baukredit"],
      ["Comunidad", "Building fees", "Charges de copropriété", "Hausgeld"],
      ["Electricidad", "Electricity", "Électricité", "Strom"],
      ["Agua", "Water", "Eau", "Wasser"],
      ["Gas", "Gas", "Gaz", "Gas"],
      ["Internet y teléfono", "Internet and phone", "Internet et téléphone", "Internet und Telefon"],
      ["Mantenimiento", "Home maintenance", "Entretien", "Instandhaltung"],
      ["Muebles y hogar", "Furniture and homeware", "Meubles et équipement", "Möbel und Haushalt"]);
    family(10, "expense",
      ["Comida", "Food", "Alimentation", "Essen und Trinken"],
      ["Supermercado", "Groceries", "Courses", "Lebensmittel"],
      ["Restaurantes", "Eating out", "Restaurants", "Restaurants"],
      ["Comida a domicilio", "Food delivery", "Livraison de repas", "Lieferdienste"],
      ["Café y aperitivos", "Coffee and snacks", "Café et en-cas", "Kaffee und Snacks"]);
    family(15, "expense",
      ["Transporte", "Transport", "Transports", "Mobilität"],
      ["Transporte público", "Public transport", "Transports en commun", "Bus und Bahn"],
      ["Combustible", "Fuel", "Carburant", "Kraftstoff"],
      ["Aparcamiento", "Parking", "Stationnement", "Parken"],
      ["Peajes", "Tolls", "Péages", "Maut"],
      ["Mantenimiento del vehículo", "Vehicle maintenance", "Entretien du véhicule", "Fahrzeugwartung"],
      ["Taxi y VTC", "Taxis and rideshares", "Taxis et VTC", "Taxi und Fahrdienste"]);
    family(22, "expense",
      ["Salud", "Health", "Santé", "Gesundheit"],
      ["Farmacia", "Pharmacy", "Pharmacie", "Apotheke"],
      ["Médico y dentista", "Doctor and dentist", "Médecin et dentiste", "Arzt und Zahnarzt"],
      ["Seguro médico", "Health insurance", "Assurance maladie", "Krankenversicherung"],
      ["Gimnasio", "Gym", "Salle de sport", "Fitnessstudio"],
      ["Óptica", "Eye care", "Optique", "Sehhilfen"]);
    family(28, "expense",
      ["Familia", "Family", "Famille", "Familie"],
      ["Hijos", "Children", "Enfants", "Kinder"],
      ["Mascotas", "Pets", "Animaux", "Haustiere"],
      ["Ayuda familiar", "Family support", "Aide à la famille", "Familienunterstützung"],
      ["Regalos", "Gifts", "Cadeaux", "Geschenke"]);
    family(33, "expense",
      ["Educación", "Education", "Éducation", "Bildung"],
      ["Cursos", "Courses", "Cours", "Kurse"],
      ["Libros", "Books", "Livres", "Bücher"],
      ["Material", "School supplies", "Fournitures scolaires", "Schulbedarf"],
      ["Matrículas", "Tuition fees", "Frais de scolarité", "Studiengebühren"]);
    family(38, "expense",
      ["Ocio", "Leisure", "Loisirs", "Freizeit"],
      ["Salidas", "Going out", "Sorties", "Ausgehen"],
      ["Viajes", "Travel", "Voyages", "Reisen"],
      ["Cine y espectáculos", "Cinema and shows", "Cinéma et spectacles", "Kino und Veranstaltungen"],
      ["Videojuegos", "Video games", "Jeux vidéo", "Videospiele"],
      ["Aficiones", "Hobbies", "Passe-temps", "Hobbys"],
      ["Suscripciones", "Subscriptions", "Abonnements", "Abos"]);
    family(45, "expense",
      ["Compras personales", "Shopping", "Achats personnels", "Einkäufe"],
      ["Ropa y calzado", "Clothes and shoes", "Vêtements et chaussures", "Kleidung und Schuhe"],
      ["Tecnología", "Electronics", "Électronique", "Elektronik"],
      ["Cuidado personal", "Personal care", "Soins personnels", "Körperpflege"]);
    family(49, "expense",
      ["Seguros", "Insurance", "Assurances", "Versicherungen"],
      ["Hogar", "Home", "Habitation", "Hausrat"],
      ["Vehículo", "Vehicle", "Auto", "Kfz"],
      ["Vida", "Life", "Vie", "Leben"],
      ["Otros seguros", "Other insurance", "Autres assurances", "Sonstige Versicherungen"]);
    family(54, "expense",
      ["Impuestos y tasas", "Taxes and fees", "Impôts et taxes", "Steuern und Gebühren"],
      ["Impuestos", "Taxes", "Impôts", "Steuern"],
      ["Tasas", "Fees", "Taxes", "Gebühren"],
      ["Multas", "Fines", "Amendes", "Bußgelder"]);
    family(58, "expense",
      ["Deudas", "Debt", "Dettes", "Schulden"],
      ["Préstamos", "Loans", "Prêts", "Kredite"],
      ["Tarjetas", "Credit cards", "Cartes de crédit", "Kreditkarten"],
      ["Intereses y comisiones", "Interest and fees", "Intérêts et frais", "Zinsen und Gebühren"]);
    family(62, "expense",
      ["Ahorro e inversión", "Saving and investing", "Épargne et placements", "Sparen und Anlegen"],
      ["Ahorro", "Savings", "Épargne", "Sparen"],
      ["Inversión", "Investments", "Placements", "Geldanlagen"],
      ["Fondo de emergencia", "Emergency fund", "Épargne de précaution", "Notgroschen"]);
    family(66, "expense", ["Donaciones", "Donations", "Dons", "Spenden"]);
    family(67, "expense", ["Efectivo", "Cash", "Espèces", "Bargeld"]);
    family(68, "expense", ["Otros gastos", "Other expenses", "Autres dépenses", "Sonstige Ausgaben"]);
    family(69, "income", ["Nómina", "Salary", "Salaire", "Gehalt"]);
    family(70, "income",
      ["Ingresos profesionales", "Work income", "Revenus professionnels", "Erwerbseinkommen"],
      ["Autónomo", "Self-employment", "Travail indépendant", "Selbstständigkeit"],
      ["Proyectos y trabajos extra", "Side jobs and projects", "Missions et projets", "Nebenjobs und Projekte"]);
    family(73, "income",
      ["Ingresos pasivos", "Passive income", "Revenus passifs", "Passives Einkommen"],
      ["Intereses", "Interest", "Intérêts", "Zinsen"],
      ["Dividendos", "Dividends", "Dividendes", "Dividenden"],
      ["Alquileres", "Rental income", "Loyers perçus", "Mieteinnahmen"]);
    family(77, "income",
      ["Prestaciones", "Benefits", "Prestations sociales", "Sozialleistungen"],
      ["Pensión", "Pension", "Pension", "Rente"],
      ["Ayudas y subsidios", "Grants and allowances", "Aides et allocations", "Beihilfen und Zuschüsse"]);
    family(80, "income", ["Reembolsos", "Refunds", "Remboursements", "Erstattungen"]);
    family(81, "income", ["Regalos recibidos", "Gifts received", "Cadeaux reçus", "Erhaltene Geschenke"]);
    family(82, "income", ["Venta de artículos", "Items sold", "Vente d’objets", "Verkauf von Gegenständen"]);
    family(83, "income", ["Otros ingresos", "Other income", "Autres revenus", "Sonstige Einnahmen"]);
    return rows;
  }
})();
