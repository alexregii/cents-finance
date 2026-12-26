import type {Account} from "../shared/model/accounts";
import type {Category} from "../shared/model/categories";

export function createAccountAndCategory() {
  const account: Account = {
    id: 1,
    name: "Cuenta diaria",
    kind: "checking",
    kind_display: "Cuenta corriente",
    balance: 1250,
    opening_balance: 1000,
    color: "#3478f6",
    active: true,
    bank_link: null,
  };

  const category: Category = {
    id: 2,
    name: "Comida",
    display_name: "Comida",
    kind: "expense",
    color: "#ff9500",
    icon: "",
    active: true,
    parent_id: null,
    exclude_from_analytics: false,
    sort_order: 1,
    is_favorite: false,
  };
  return {account, category};
}
