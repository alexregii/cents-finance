import {useCallback, useEffect, useState, type FormEvent} from "react";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {AlertTriangle, KeyRound, ShieldCheck, Trash2} from "lucide-react";
import {ApiError} from "../../shared/api/client";
import {ErrorBanner, LoadingPanel, SectionHeader} from "../../shared/components/ui";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {t, useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import {classifyWebAuthnError, createPasskeyCredential, isWebAuthnSupported} from "../../shared/lib/webauthn";
import {Button} from "../../ui/controls/Button";
import {useRequestScope} from "../../shared/hooks/useLatestRead";
import {formatDateTime} from "../../format";
import {settingsApi, type PasskeyItem, type PasskeysPayload} from "./api";

function formatKeyDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? t("common.unknownDate") : formatDateTime(date);
}

export function SecurityPanel({setStatus}: {setStatus: (message: string) => void}) {
  const {t: tr} = useI18n();
  const [data, setData] = useState<PasskeysPayload>();
  const [loadError, setLoadError] = useState("");
  const [loading, runLoad] = useAsyncAction();
  const [registering, runRegister] = useAsyncAction();
  const [keyName, setKeyName] = useState("");
  const registration = useRequestScope();
  const [registerError, setRegisterError] = useState("");
  const [registerNotice, setRegisterNotice] = useState("");
  const [pendingDelete, setPendingDelete] = useState<PasskeyItem | null>(null);
  const webAuthnSupported = isWebAuthnSupported();

  const refresh = useCallback(() => runLoad(async () => {
    setLoadError("");
    try {
      setData(await settingsApi.passkeys());
    } catch (reason) {
      setLoadError(errorMessage(reason, tr("settings.security.loadError")));
    }
  }), [runLoad, tr]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRegister = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setRegisterError("");
    setRegisterNotice("");
    const name = keyName.trim();
    if (!name) {
      setRegisterError(tr("settings.security.nameRequired"));
      return;
    }
    const field = event.currentTarget.elements.namedItem("password") as HTMLInputElement;
    const password = field.value;
    field.value = "";
    if (!password) {
      setRegisterError(tr("auth.passwordRequired"));
      return;
    }
    if (!webAuthnSupported) {
      setRegisterError(tr("settings.security.passkeysUnsupported"));
      return;
    }
    void runRegister(async () => {
      const current = registration.begin();
      try {
        const start = await settingsApi.passkeyRegisterStart({name, password});
        if (!current()) return;
        const credential = await createPasskeyCredential(start.publicKey, registration.signal);
        if (!current()) return;
        await settingsApi.passkeyRegisterFinish({challenge_id: start.challenge_id, credential});
        if (!current()) return;
        setKeyName("");
        setStatus(tr("settings.security.registered"));
        await refresh();
      } catch (reason) {
        if (!current()) return;
        if (reason instanceof ApiError) {
          setRegisterError(errorMessage(reason, tr("settings.security.registerError")));
          return;
        }
        const kind = classifyWebAuthnError(reason);
        if (kind === "cancelled") setRegisterNotice(tr("settings.security.registerCancelled"));
        else if (kind === "already_registered") setRegisterError(tr("settings.security.alreadyRegistered"));
        else if (kind === "unsupported") setRegisterError(tr("settings.security.passkeysUnsupported"));
        else setRegisterError(tr("settings.security.registerError"));
      }
    });
  };

  const handleDelete = async (currentPassword: string) => {
    if (!pendingDelete) return;
    await settingsApi.deletePasskey({id: pendingDelete.id, password: currentPassword});
    setStatus(tr("settings.security.deleted"));
    await refresh();
  };

  if (!data && !loadError) {
    return (
      <section className="settings-security" tabIndex={-1}>
        <SectionHeader title={tr("settings.security.title")} detail={tr("settings.security.detail")} />
        <LoadingPanel label={tr("settings.security.loading")} />
      </section>
    );
  }

  if (!data && loadError) {
    return (
      <section className="settings-security" tabIndex={-1}>
        <SectionHeader title={tr("settings.security.title")} detail={tr("settings.security.detail")} />
        <ErrorBanner message={loadError} />
        <div className="recovery-actions">
          <Button variant="secondary" disabled={loading} onClick={() => void refresh()}>{tr("common.retry")}</Button>
        </div>
      </section>
    );
  }

  const encrypted = Boolean(data?.encrypted);
  const EncryptionIcon = encrypted ? ShieldCheck : AlertTriangle;

  return (
    <section className="settings-security" tabIndex={-1}>
      <SectionHeader title={tr("settings.security.title")} detail={tr("settings.security.detail")} />

      <div
        className="settings-security-status"
        data-state={encrypted ? "available" : "attention"}
        role="status"
      >
        <EncryptionIcon aria-hidden="true" />
        <div className="settings-security-status__body">
          <strong>{tr("settings.security.encryptionLabel")}</strong>
          <span>{tr(encrypted ? "settings.security.encryptionActive" : "settings.security.encryptionInactive")}</span>
          <small>{tr(encrypted ? "settings.security.encryptionActiveDetail" : "settings.security.encryptionInactiveDetail")}</small>
        </div>
      </div>

      <div className="settings-security-passkeys">
        <h3>{tr("settings.security.passkeysTitle")}</h3>
        {loadError ? <ErrorBanner message={loadError} /> : null}
        {!data?.enabled ? (
          <p className="settings-security-notice" role="status">{tr("settings.security.passkeysDisabled")}</p>
        ) : !webAuthnSupported ? (
          <p className="settings-security-notice" role="status">{tr("settings.security.passkeysUnsupported")}</p>
        ) : null}

        {data?.keys.length ? (
          <ul className="settings-passkey-list">
            {data.keys.map((key) => (
              <li key={key.id} className="settings-passkey-item">
                <div className="settings-passkey-item__meta">
                  <KeyRound aria-hidden="true" />
                  <div>
                    <strong>{key.name}</strong>
                    <small>{tr("settings.security.createdAt", {date: formatKeyDate(key.created_at)})}</small>
                  </div>
                </div>
                <Button
                  variant="secondary"
                  aria-label={tr("settings.security.deleteAction", {name: key.name})}
                  disabled={registering}
                  onClick={() => setPendingDelete(key)}
                >
                  <Trash2 aria-hidden="true" />
                  {tr("common.delete")}
                </Button>
              </li>
            ))}
          </ul>
        ) : data?.enabled ? (
          <p className="settings-security-empty">{tr("settings.security.noPasskeys")}</p>
        ) : null}

        {data?.enabled && webAuthnSupported ? (
          <form className="settings-passkey-form" onSubmit={handleRegister}>
            <h4>{tr("settings.security.addTitle")}</h4>
            <label className="ui-field">
              <span className="ui-field__label">{tr("settings.security.keyName")}</span>
              <input
                className="ui-input"
                name="name"
                value={keyName}
                onChange={(event) => setKeyName(event.target.value)}
                placeholder={tr("settings.security.keyNamePlaceholder")}
                maxLength={64}
                autoComplete="off"
                required
                disabled={registering}
              />
            </label>
            <label className="ui-field">
              <span className="ui-field__label">{tr("settings.security.currentPassword")}</span>
              <input
                className="ui-input"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                disabled={registering}
              />
            </label>
            {registerError ? <p role="alert" className="message error">{registerError}</p> : null}
            {registerNotice ? <p role="status" className="settings-security-notice">{registerNotice}</p> : null}
            <Button type="submit" variant="primary" loading={registering} loadingLabel={tr("settings.security.registering")}>
              <KeyRound aria-hidden="true" />
              {tr("settings.security.addPasskey")}
            </Button>
          </form>
        ) : null}
      </div>

      {pendingDelete ? (
        <ConfirmDialog
          title={tr("settings.security.deleteTitle")}
          description={tr("settings.security.deleteConfirm", {name: pendingDelete.name})}
          confirmLabel={tr("settings.security.deleteButton")}
          passwordLabel={tr("settings.security.currentPassword")}
          onConfirm={handleDelete}
          onCancel={() => setPendingDelete(null)}
        />
      ) : null}
    </section>
  );
}
