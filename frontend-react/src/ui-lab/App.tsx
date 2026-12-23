import {useState, useSyncExternalStore} from "react";
import {useInputModality} from "../ui/foundations/useInputModality";
import {defaultScenarioId, findScenario, scenarios} from "./scenarios/registry";

const themes = [
  {id: "mineral", label: "Mineral", mode: "LIGHT"},
  {id: "basalt", label: "Basalt", mode: "DARK"},
] as const;

type ThemeId = typeof themes[number]["id"];

function subscribeToScenario(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function currentScenario() {
  return findScenario(window.location.hash.slice(1)) ?? findScenario(defaultScenarioId)!;
}

export function UiLabApp() {
  const inputModalityRef = useInputModality();
  const [theme, setTheme] = useState<ThemeId>("mineral");
  const activeScenario = useSyncExternalStore(subscribeToScenario, currentScenario);
  const ActiveScenario = activeScenario.component;

  return (
    <main ref={inputModalityRef} className="ui-lab" data-theme={theme}>
      <header>
        <h1>UI Lab</h1>
        <p>Catálogo aislado para diseñar y comprobar objetos visuales de Mis cuentas sin backend, routing ni CSS de features.</p>
        <label className="ui-lab-palette-picker">Tema del experimento
          <select value={theme} onChange={(event) => setTheme(event.target.value as ThemeId)}>
            {themes.map(({id, mode, label}) => (
              <optgroup key={id} label={mode}>
                <option value={id}>{label}</option>
              </optgroup>
            ))}
          </select>
        </label>
      </header>
      <div className="ui-lab-catalog-layout">
        <nav className="ui-lab-catalog" aria-label="Catálogo de escenarios">
          {scenarios.map((scenario) => <a key={scenario.id} href={`#${scenario.id}`} aria-current={scenario.id === activeScenario.id ? "page" : undefined}><small>{scenario.group}</small>{scenario.label}</a>)}
        </nav>
        <label className="ui-lab-scenario-picker">Escenario
          <select value={activeScenario.id} onChange={(event) => { window.location.hash = event.target.value; }}>
            {scenarios.map((scenario) => <option key={scenario.id} value={scenario.id}>{scenario.group} · {scenario.label}</option>)}
          </select>
        </label>
        <div className="ui-lab-active-scenario"><ActiveScenario /></div>
      </div>
    </main>
  );
}
