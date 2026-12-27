import {Archive, Copy, FolderSync, Pencil, Tag, type LucideIcon} from "lucide-react";
import {uiText} from "../foundations/locale";
import type {LedgerItemCapabilities} from "./LedgerItem";

const actionDetails = {
  edit: {get label() { return uiText("edit"); }, Icon: Pencil},
  repeat: {get label() { return uiText("repeatExpense"); }, Icon: Copy},
  reopen: {get label() { return uiText("reopen"); }, Icon: FolderSync},
  allocate: {get label() { return uiText("splitCategories"); }, Icon: Tag},
  archive: {get label() { return uiText("archive"); }, Icon: Archive},
} satisfies Record<keyof LedgerItemCapabilities, {label: string; Icon: LucideIcon}>;

export type TransactionRowAction = keyof LedgerItemCapabilities;

const actionOrder = ["edit", "repeat", "archive", "reopen", "allocate"] as const;

export function transactionActions(capabilities: LedgerItemCapabilities) {
  return actionOrder.filter((action) => capabilities[action]).map((action) => ({action, ...actionDetails[action]}));
}
