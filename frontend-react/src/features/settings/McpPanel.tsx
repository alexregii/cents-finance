import {useState, type FormEvent} from "react";
import {SectionHeader} from "../../shared/components/ui";
import {FormField, Input, Select} from "../../ui/controls/FormField";
import {errorMessage} from "../../shared/lib/errors";
import {Button} from "../../ui/controls/Button";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useI18n} from "../../shared/i18n/catalog";
import {formatDateTime} from "../../format";
import {settingsApi, type McpClient} from "./api";

export function McpPanel() {
  const {t} = useI18n();
  const [busy, run] = useAsyncAction();
  const [clients, setClients] = useState<McpClient[]>();
  const [key, setKey] = useState<{id: string; token: string}>();
  const [error, setError] = useState("");
  const act = (work: () => Promise<void>) => void run(async () => {
    setError("");
    try {await work();} catch (reason) {setError(errorMessage(reason, t("mcp.error")));}
  });
  const refresh = async () => setClients((await settingsApi.mcpClients()).clients);

  function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const name = String(values.get("client")).trim();
    (form.elements.namedItem("password") as HTMLInputElement).value = "";
    if (!name) return setError(t("mcp.nameRequired"));
    act(async () => {
      const result = await settingsApi.mcpIssue({
        name, password: String(values.get("password")),
        months: Number(values.get("months")), days: Number(values.get("days")),
      });
      form.reset();
      setKey(result);
      await refresh();
    });
  }

  return <section className="settings-mcp">
    <SectionHeader title={t("settings.section.mcp.title")} detail={t("mcp.note")} />
    <div className="recovery-actions">
      <Button variant="secondary" disabled={busy} onClick={() => act(async () => {
        const report = await settingsApi.mcpExport();
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([JSON.stringify(report)], {type: "application/json"}));
        link.download = "cents-summary.json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      })}>{t("mcp.export")}</Button>
      <Button variant="secondary" disabled={busy} aria-expanded={!!clients}
        onClick={() => act(async () => clients ? setClients(undefined) : refresh())}>{t("mcp.manage")}</Button>
    </div>
    {clients && <>
      <h3>{t("mcp.guide")}</h3>
      <p>{t("mcp.instructions")}</p>
      <p>{t("mcp.reset")}</p>
      {clients.map((client) => <div key={client.id} className="settings-preference-row">
        <div className="settings-preference-copy">
          <strong>{client.name}</strong>
          <span>{t("mcp.until", {count: client.months, date: formatDateTime(new Date(client.expires * 1000))})}</span>
        </div>
        <Button variant="secondary" disabled={busy} aria-label={t("mcp.revokeClient", {name: client.name})} onClick={() => act(async () => {
          await settingsApi.mcpRevoke(client.id);
          if (key?.id === client.id) setKey(undefined);
          await refresh();
        })}>{t("mcp.revoke")}</Button>
      </div>)}
      {key ? <div role="status">
        <p>{t("mcp.secret")}</p>
        <input aria-label={t("mcp.secret")} className="ui-input" readOnly value={key.token} autoComplete="off" spellCheck={false} onFocus={(event) => event.target.select()} />
        <Button variant="secondary" onClick={() => setKey(undefined)}>{t("mcp.clear")}</Button>
      </div> : <form onSubmit={issue}>
        <FormField label={t("mcp.client")}>
          <Input name="client" required maxLength={48} autoComplete="off" />
        </FormField>
        <FormField label={t("mcp.range")}>
          <Select name="months" defaultValue="3">
            {[1, 3, 6, 12].map((n) => <option key={n}>{n}</option>)}
          </Select>
        </FormField>
        <FormField label={t("mcp.days")}>
          <Select name="days" defaultValue="7">
            {[1, 7, 30].map((n) => <option key={n}>{n}</option>)}
          </Select>
        </FormField>
        <FormField label={t("auth.password")}>
          <Input name="password" type="password" autoComplete="current-password" required />
        </FormField>
        <Button type="submit" variant="primary" disabled={busy}>{t("mcp.issue")}</Button>
      </form>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
