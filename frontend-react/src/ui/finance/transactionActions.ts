import {Archive, FolderSync, Pencil, Tag, type LucideIcon} from "lucide-react";
import {uiText} from "../foundations/locale";
import type {LedgerItemCapabilities} from "./LedgerItem";

const actionDetails = {
  edit: {get label() { return uiText("Editar", "Edit"); }, Icon: Pencil},
  reopen: {get label() { return uiText("Reabrir", "Reopen"); }, Icon: FolderSync},
  allocate: {get label() { return uiText("Distribuir categorías", "Split categories"); }, Icon: Tag},
  archive: {get label() { return uiText("Archivar", "Archive"); }, Icon: Archive},
} satisfies Record<keyof LedgerItemCapabilities, {label: string; Icon: LucideIcon}>;

export type TransactionRowAction = keyof LedgerItemCapabilities;

const actionOrder = ["edit", "archive", "reopen", "allocate"] as const;

export function transactionActions(capabilities: LedgerItemCapabilities) {
  return actionOrder.filter((action) => capabilities[action]).map((action) => ({action, ...actionDetails[action]}));
}
