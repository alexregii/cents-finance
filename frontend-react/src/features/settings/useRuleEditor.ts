import {useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {sessionLifetime} from "../../shared/api/client";
import {t} from "../../shared/i18n/catalog";
import {consumeCategoryRuleDraftHandoff} from "../../shared/lib/categoryRuleDraftHandoff";
import {settingsApi as api} from "./api";
import {emptyRule, hasCategoryRuleDraftContent, ruleFormValues, sameCategoryRuleDraft, type CategoryRuleFormValues, type CategorySettingsPanelsProps} from "./CategorySettingsModel";
import {finishRuleSave, restoreCategoryRuleDrafts, watchRuleDrafts, type RuleDrafts} from "./categoryRuleDraftStorage";
import type {CategoryRule} from "./types";

type Editor = {id: number | null; form: CategoryRuleFormValues; open: boolean; error?: string; notice?: string};

export function useRuleEditor({
  rules, accounts = [], load, setStatus, openRule = false, openRuleList, selectedRuleId = null, newRuleRoute,
}: CategorySettingsPanelsProps) {
  const [editor, setEditor] = useState<Editor>({id: null, form: emptyRule, open: openRule});
  const [saving, save, isSaving] = useAsyncAction();
  const [lastSavedId, setLastSavedId] = useState<number | null>(null);
  const drafts = useRef<RuleDrafts>(new Map());
  const {id, form, open} = editor;
  const key = id ?? "new";
  const accountUnavailable = !!form.account && !accounts.some((item) => item.active && String(item.id) === form.account);
  const previousAccount = accountUnavailable && (accounts.find((item) => String(item.id) === form.account)
    ?? rules.find((item) => item.id === id)?.account);

  const onSavedElsewhere = useEffectEvent((saved: number | "new", submitted: CategoryRuleFormValues) => {
    const matches = sameCategoryRuleDraft(drafts.current.get(saved), submitted);
    if (matches) {
      drafts.current.delete(saved);
      if (key === saved && sameCategoryRuleDraft(form, submitted)) {
        setEditor({id: null, form: drafts.current.get("new") ?? emptyRule, open: false});
      }
    }
    void load().then(() => setStatus(t(matches
      ? "settings.rules.savedUpdated"
      : "settings.rules.savedKeptDraft")), () => setStatus(t("settings.rules.errRefresh")));
  });

  useLayoutEffect(() => {
    const restored = restoreCategoryRuleDrafts();
    const draft = restored.get("new");
    if (draft && !drafts.current.has("new")) {
      setEditor((current) => ({...current, id: null, form: draft}));
      setStatus(t("settings.rules.draftRestored"));
    }
    drafts.current = restored;
    return watchRuleDrafts(restored, onSavedElsewhere, () => setEditor({id: null, form: emptyRule, open: false}));
  }, []);

  const edit = (rule: CategoryRule) => {
    setEditor({id: rule.id, form: drafts.current.get(rule.id) ?? ruleFormValues(rule), open: true});
  };
  const followRoute = useEffectEvent(() => {
    const selected = rules.find((rule) => rule.id === selectedRuleId);
    if (selected) return edit(selected);
    if (openRuleList || selectedRuleId !== null) {
      setEditor((current) => ({...current, open: false}));
    } else if (openRule) {
      let next = drafts.current.get("new") ?? emptyRule;
      const suggestion = consumeCategoryRuleDraftHandoff();
      if (suggestion && hasCategoryRuleDraftContent(next)) {
        setEditor({id: null, form: next, open: true,
          notice: t("settings.rules.draftKeptNotice")});
        return;
      } else if (suggestion) {
        next = ruleFormValues(suggestion);
        drafts.current.set("new", next);
        setStatus(t("settings.rules.suggestionPrepared"));
      }
      setEditor((current) => current.open && current.form === next ? current : {id: null, form: next, open: true});
    }
  });
  useEffect(() => {
    followRoute();
  }, [openRule, openRuleList, selectedRuleId, newRuleRoute]);

  const toggle = () => {
    if (isSaving()) return;
    setEditor({id: null, form: drafts.current.get("new") ?? emptyRule, open: !open});
  };
  const change = (patch: Partial<CategoryRuleFormValues>) => {
    const next = {...(drafts.current.get(key) ?? form), ...patch};
    drafts.current.set(key, next);
    setEditor({id, form: next, open});
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (accountUnavailable) return;
    const submitted = event.currentTarget;
    submitted.querySelector<HTMLButtonElement>("button[type=submit]")?.focus({preventScroll: true});
    return save(async () => {
      const origin = drafts.current;
      const session = sessionLifetime();
      const response = await (id === null ? api.createCategoryRule(form) : api.updateCategoryRule(id, form)).catch(() => null);
      if (session.aborted) return;
      if (!response) {
        setEditor((current) => current.id === id ? {...current, error: t("settings.rules.errSave")} : current);
        return;
      }
      if (!finishRuleSave(origin, key, form)) return;
      const next = origin.get("new") ?? emptyRule;
      setLastSavedId(response.rule.id);
      setEditor((current) => current.id === id && sameCategoryRuleDraft(current.form, form)
        ? {id: null, form: next, open: false} : current);
      setStatus(t(id === null ? "settings.rules.created" : "settings.rules.updated"));
      submitted.dispatchEvent(new Event("miscuentas:form-saved", {bubbles: true}));
      await load({saved: response.rule}).catch(() => setStatus(t("settings.rules.errRefresh")));
    });
  };

  const accountName = previousAccount && String(previousAccount.id) === form.account ? previousAccount.name : undefined;
  return {...editor, accountUnavailable, accountName, saving, lastSavedId, edit, toggle, change, submit};
}
