-- Additional synthetic mobile-review fixtures.
INSERT INTO ledger_category ("id", "name", "kind", "color", "icon", "active", "exclude_from_analytics", "sort_order", "is_favorite", "parent_id", "deactivated_at", "merged_into_id") VALUES
  (7, 'Pico de gasto E2E', 'expense', '#ff453a', '', 1, 0, 4, 0, NULL, NULL, NULL);

INSERT INTO ledger_recurringrule ("id", "name", "kind", "amount", "frequency", "day_of_month", "start_date", "end_date", "active", "notes", "account_id", "category_id") VALUES
  (1, 'Seguro del hogar anual E2E', 'expense', 1200, 'yearly', 1, '__DUE__', NULL, 1, '', 1, 4),
  (2, 'Impuesto municipal anual E2E', 'expense', 240, 'yearly', 1, '__DUE__', NULL, 1, '', 1, 4);

INSERT INTO ledger_savingsobjective ("id", "name", "target_amount", "target_date", "priority", "assigned_amount", "archived", "idempotency_key", "revision", "create_digest", "recurring_rule_id") VALUES
  (1, 'Fondo de vacaciones E2E', 2500, '2027-08-01', 1, 600, 0, '9b32a04ec7285cb08c763c74f95da215', 1, '51ebed2d03a55fbdf8a77a0d8329d83356ea4f427cbe06c7db9d6787354a7091', NULL),
  (2, 'Reserva del seguro del hogar E2E', 1200, '__DUE__', 1, 300, 0, 'c61d9525ad064bd198c57cd46445d91f', 0, '', 1);

INSERT INTO ledger_transactionallocation ("id", "amount", "position", "category_id", "transaction_id") VALUES
  (1, 20, 0, 3, 41),
  (2, 22.35, 1, 5, 41);
