-- Synthetic seed_e2e fixture. Dynamic reconciliation and mobile dates are computed at runtime.
INSERT INTO ledger_account ("id", "name", "kind", "opening_balance", "active", "color", "created_at") VALUES
  (1, 'Cuenta diaria E2E', 'checking', 1250, 1, '#3478f6', '__NOW__'),
  (2, 'Ahorro E2E', 'savings', 4500, 1, '#30d158', '__NOW__');

INSERT INTO ledger_category ("id", "name", "kind", "color", "icon", "active", "exclude_from_analytics", "sort_order", "is_favorite", "parent_id", "deactivated_at", "merged_into_id") VALUES
  (1, 'Nómina E2E', 'income', '#30d158', '', 1, 0, 1, 0, NULL, NULL, NULL),
  (2, 'Reembolsos E2E', 'income', '#30d158', '', 1, 0, 2, 0, NULL, NULL, NULL),
  (3, 'Comida E2E', 'expense', '#ff9f0a', '', 1, 0, 1, 0, NULL, NULL, NULL),
  (4, 'Vivienda E2E', 'expense', '#af52de', '', 1, 0, 2, 0, NULL, NULL, NULL),
  (5, 'Ocio E2E', 'expense', '#5856d6', '', 1, 0, 3, 0, NULL, NULL, NULL),
  (6, 'Salidas E2E', 'expense', '#5856d6', '', 1, 0, 1, 0, 5, NULL, NULL);

INSERT INTO ledger_importprofile ("id", "name", "delimiter", "date_format", "date_column", "description_column", "amount_column", "category_column", "subcategory_column") VALUES
  (1, 'CSV E2E', ',', '%Y-%m-%d', 'date', 'description', 'amount', 'category', 'subcategory');

INSERT INTO ledger_savingsgoal ("id", "percentage", "minimum", "active", "updated_at") VALUES
  (1, 20, 300, 1, '__NOW__');

INSERT INTO ledger_bankconnection ("id", "bank_name", "bank_country", "session_id", "status", "authorized_until", "last_synced_at", "last_error", "created_at", "sync_status", "sync_started_at") VALUES
  (1, 'Banco E2E', 'ES', 'bank-e2e', 'authorized', NULL, NULL, '', '__NOW__', 'idle', NULL);

INSERT INTO ledger_bankaccount ("id", "remote_uid", "display_name", "currency", "remote_balance", "balance_updated_at", "last_transaction_date", "account_id", "connection_id", "balance_provenance_updated_at", "remote_balance_currency", "remote_balance_reference_date", "remote_balance_type", "identification_hash", "verified_daily_closes") VALUES
  (1, 'account-e2e', 'Cuenta diaria E2E', 'EUR', NULL, NULL, NULL, 1, 1, NULL, '', NULL, '', '', '{}');

INSERT INTO ledger_transaction ("id", "kind", "amount", "date", "description", "notes", "source", "transfer_group", "fingerprint", "archived", "created_at", "updated_at", "account_id", "category_id", "recurring_occurrence_id", "allocation_revision", "refund_for_id") VALUES
  (1, 'income', 2200, '2025-08-02', 'Nómina mensual E2E', '', 'manual', NULL, '98a308b89cd0f686e2c76810e6aec894eda8686ce91f20907316bd8982e1a8f3', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (2, 'expense', 320, '2025-08-08', 'Compra supermercado E2E', '', 'manual', NULL, 'f5ad2f24a648d8497ac056815ef4eb421b0cf0479983ae0fa14ef73c64187f12', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (3, 'expense', 700, '2025-08-05', 'Alquiler mensual E2E', '', 'manual', NULL, '13e1528ea26d980a9516efe7a366da711ec68848a7e3051937cf0335e27c1dd7', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (4, 'income', 2210, '2025-09-02', 'Nómina mensual E2E', '', 'manual', NULL, '2d51ce6502aaa215dcfe85a5e6494dcdc4a3fcfea06100f9c670f55c61757e03', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (5, 'expense', 323, '2025-09-08', 'Compra supermercado E2E', '', 'manual', NULL, '16fa436a35350180d2e34d022d69de8893c976c4e7cfa935aed464218bd26801', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (6, 'expense', 700, '2025-09-05', 'Alquiler mensual E2E', '', 'manual', NULL, 'aef99b66e2806d82c9d0cc69afe53f5d8df1e3435140e7b282d3d324f2a643a1', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (7, 'income', 2220, '2025-10-02', 'Nómina mensual E2E', '', 'manual', NULL, '3ad0ab4490d2398f3afbf60732e3eaac70ae72150812e95e7cab22513575092d', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (8, 'expense', 326, '2025-10-08', 'Compra supermercado E2E', '', 'manual', NULL, '329585cd2bfa7dad6879f12cdf6882ad7657efe9ccb99325f214e69ccad8fe7d', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (9, 'expense', 700, '2025-10-05', 'Alquiler mensual E2E', '', 'manual', NULL, '087fbfff723909b814f8f9b0b181c3bfe63d5d3d9d70422d8276f55195c79595', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (10, 'income', 2230, '2025-11-02', 'Nómina mensual E2E', '', 'manual', NULL, 'c40926ebecb81ab86eb237783c0c61b0c58c84496cb438abcdedfac22fddd7ea', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (11, 'expense', 329, '2025-11-08', 'Compra supermercado E2E', '', 'manual', NULL, '95d2812c1b3ae7f1e91018ed216ba073c88cdaeb3a44eb507e749d925cff0542', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (12, 'expense', 700, '2025-11-05', 'Alquiler mensual E2E', '', 'manual', NULL, '8a08c29e269524828747ae32b8f3894b240571a70ed1792f7abf0b7165c0bb1b', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (13, 'income', 2240, '2025-12-02', 'Nómina mensual E2E', '', 'manual', NULL, '9fcb41d486e74fe9deece97604aad8d6b216225a984323c8d803eac316eed13f', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (14, 'expense', 332, '2025-12-08', 'Compra supermercado E2E', '', 'manual', NULL, '6126d0dc0f71434dfdf1a3f2d0015b28381782d8f31c53f7f059615f52af6948', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (15, 'expense', 700, '2025-12-05', 'Alquiler mensual E2E', '', 'manual', NULL, '2f92e9c69b974decd7e190bf172166c95740e147d2cedf40c3b1d60bb932c9a5', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (16, 'income', 2250, '2026-01-02', 'Nómina mensual E2E', '', 'manual', NULL, '8896ad10189955437b9f721383c2921875b6965fa81dd972d5fbefbb95e30c7d', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (17, 'expense', 335, '2026-01-08', 'Compra supermercado E2E', '', 'manual', NULL, '523dad174ac98b353161e84b0166e065a12ebfe224513d6de1f97df8048ebc06', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (18, 'expense', 700, '2026-01-05', 'Alquiler mensual E2E', '', 'manual', NULL, '504e2d42864c8d78289caafb89feb0ea559a25d05363856e768b7c83203f0fe9', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (19, 'income', 2260, '2026-02-02', 'Nómina mensual E2E', '', 'manual', NULL, '69d094029eaf6725dd5f65da294c673711a0522292b22d6f2a6fb6918b12f9ac', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (20, 'expense', 338, '2026-02-08', 'Compra supermercado E2E', '', 'manual', NULL, '3ddf975becf4ce6cf6c5de71ebf6cc5741484daa526b01061775dfb1908527cf', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (21, 'expense', 700, '2026-02-05', 'Alquiler mensual E2E', '', 'manual', NULL, 'c78dc2c8e032da52d5ace12e7ce5e152f2c5e8286ded53de4a162e4cd2fbb8db', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (22, 'income', 2270, '2026-03-02', 'Nómina mensual E2E', '', 'manual', NULL, '080be9097184dc6a026b0f54dade8aff8b104200a68a718e9f9b8519251cf7bf', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (23, 'expense', 341, '2026-03-08', 'Compra supermercado E2E', '', 'manual', NULL, '7be26dbac6488c624950e14c1e4fc74ac96b4d3c91b47bdd8951ad4e40471986', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (24, 'expense', 700, '2026-03-05', 'Alquiler mensual E2E', '', 'manual', NULL, '3e7c2b869515416b817d4635f58f612a4a7a89b8125c1ff44dc9b05eb908cfab', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (25, 'income', 2280, '2026-04-02', 'Nómina mensual E2E', '', 'manual', NULL, '9223822f95d34e202e31c14a765d6ccdf88e8b7a333fd641026fd1f2a2073ac5', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (26, 'expense', 344, '2026-04-08', 'Compra supermercado E2E', '', 'manual', NULL, '1ce0e623255f202f83651b3204147966c9d2177ce96010a5d12c0e76e201b165', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (27, 'expense', 700, '2026-04-05', 'Alquiler mensual E2E', '', 'manual', NULL, 'fa64b7f48d8ed79156320e62066ac455103ad497f6a0d071b25b18a11c00b01e', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (28, 'income', 2290, '2026-05-02', 'Nómina mensual E2E', '', 'manual', NULL, '0c18be67e0c2647086b27edd6a711e60f02741695f05541412a6fbbbefa7bf7b', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (29, 'expense', 347, '2026-05-08', 'Compra supermercado E2E', '', 'manual', NULL, '88ce77212eeaf27385ed7a4281999e708ad6ef6334619de3f672d9e0568fa16e', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (30, 'expense', 700, '2026-05-05', 'Alquiler mensual E2E', '', 'manual', NULL, '1a07536d3e29243387a476f2dfc81c79c9298c411bb7f6accb51ae2994d78be7', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (31, 'income', 2300, '2026-06-02', 'Nómina mensual E2E', '', 'manual', NULL, 'a4d3f42079e92457c975d74980e1db7fe1e39ed9525a26454aec54fecc2eb9fb', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (32, 'expense', 350, '2026-06-08', 'Compra supermercado E2E', '', 'manual', NULL, 'a220f7491e24b0f4769fab7c5a60d443ba9354c0c9f6bbcd62d6dd74b1cf1f61', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (33, 'expense', 700, '2026-06-05', 'Alquiler mensual E2E', '', 'manual', NULL, '3263de1b141dc6804c3f58dad6d72d403a30c17e23100da0b7672bf6306c1e1e', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (34, 'income', 2310, '2026-07-02', 'Nómina mensual E2E', '', 'manual', NULL, '6af7d2b6a877163884ef69b2816b7464daca49c77fc5e6b67a6d442033668f2c', 0, '__NOW__', '__NOW__', 1, 1, NULL, 0, NULL),
  (35, 'expense', 353, '2026-07-08', 'Compra supermercado E2E', '', 'manual', NULL, 'd461f12ac316aa157e982b59cc267a90f14e4789cc09d4762eece11cabc662c0', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (36, 'expense', 700, '2026-07-05', 'Alquiler mensual E2E', '', 'manual', NULL, 'aa5f478f0a2d0fe38b8e6c2fd837cb3f41fdd258c1d85b4a7e696c81c51c569e', 0, '__NOW__', '__NOW__', 1, 4, NULL, 0, NULL),
  (37, 'expense', 100, '2026-06-14', 'Compra con reembolso parcial E2E', '', 'manual', NULL, '2ba127e18343065dfe55c4fbfa7d57c522cd2fc5c8782fa0fdcbbb180d5318fd', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (38, 'income', 30, '2026-07-15', 'Reembolso parcial posterior E2E', '', 'manual', NULL, 'f4be19b39306574d7764e5838cba9a087c1c6c7e04ba4c5b250baec9571cbf43', 0, '__NOW__', '__NOW__', 1, 2, NULL, 0, 37),
  (39, 'transfer_out', 999, '2026-06-18', 'Traspaso neutral estadístico E2E', '', 'manual', 'c596e62b777c4b96a48db2a7e9ef6a1e', '8acc81b76b424953c24c569ae978b59901679e5bb8ea9cc8f5904cc53c585483', 0, '__NOW__', '__NOW__', 1, NULL, NULL, 0, NULL),
  (40, 'transfer_in', 999, '2026-06-18', 'Traspaso neutral estadístico E2E', '', 'manual', 'c596e62b777c4b96a48db2a7e9ef6a1e', 'b1f6d427fff42ba15919e51047377913f0d876b9f63094c8e4c512f7c7e079e7', 0, '__NOW__', '__NOW__', 2, NULL, NULL, 0, NULL),
  (41, 'expense', 42.35, '2026-07-11', 'Movimiento manual editable E2E', '', 'manual', NULL, 'f586e55b057b9e2860560566dd4746e6ccae949490ac22a5feb3797be3d68874', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (42, 'expense', 18, '2026-07-12', 'Ocio directo E2E', '', 'manual', NULL, 'a11dacc07ec90196389673aa04b189c2417cce1fd0cc24a7ce3e03532fc64871', 0, '__NOW__', '__NOW__', 1, 5, NULL, 0, NULL),
  (43, 'expense', 27, '2026-07-12', 'Salida hija E2E', '', 'manual', NULL, '1f88dd98c61b0be9f53d3205de578931714dd42e81e5b15f3ec8761916c2a801', 0, '__NOW__', '__NOW__', 1, 6, NULL, 0, NULL),
  (44, 'expense', 24.75, '2026-07-13', 'Compra con adjuntos E2E', '', 'manual', NULL, 'c8e0a0886857438e9f246dffb911a65922f71b0c621353815d68aac2c5b662a5', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL),
  (45, 'expense', 19.95, '2026-07-10', 'Compra CSV reabrible E2E', '', 'csv', NULL, 'f7047ea33c80414166b4ca17ed8d5f76c475fb4e28c2aee822607f307fa480b5', 0, '__NOW__', '__NOW__', 1, 3, NULL, 0, NULL);

INSERT INTO ledger_attachment ("id", "file", "original_name", "content_type", "uploaded_at", "transaction_id") VALUES
  (1, 'tickets/2026/07/ticket-e2e.pdf', 'ticket-e2e.pdf', 'application/pdf', '__NOW__', 44);

INSERT INTO ledger_banktransaction ("id", "remote_id", "booking_date", "description", "amount", "kind", "currency", "fingerprint", "possible_duplicate", "possible_transfer", "status", "raw_summary", "created_at", "bank_account_id", "category_id", "transaction_id", "fee_transaction_id", "balance_after_amount", "balance_after_currency", "balance_after_conflicted") VALUES
  (1, 'review-triage-signal-e2e', '2026-07-16', 'Compra bancaria con señal E2E', 24.5, 'expense', 'EUR', 'review-triage-signal-e2e', 0, 1, 'pending', '{}', '__NOW__', 1, 3, NULL, NULL, NULL, '', 0),
  (2, 'review-triage-confirm-e2e', '2026-07-17', 'Compra bancaria confirmable E2E', 12.5, 'expense', 'EUR', 'review-triage-confirm-e2e', 0, 0, 'pending', '{}', '__NOW__', 1, 3, NULL, NULL, NULL, '', 0);

INSERT INTO ledger_importbatch ("id", "filename", "status", "created_at", "account_id", "profile_id") VALUES
  (1, 'reapertura-e2e.csv', 'completed', '__EARLIER__', 1, 1),
  (2, 'revision-csv-e2e.csv', 'review', '__NOW__', 1, 1);

INSERT INTO ledger_importrow ("id", "row_number", "date", "description", "amount", "kind", "fingerprint", "possible_duplicate", "status", "batch_id", "category_id", "transaction_id") VALUES
  (1, 1, '2026-07-10', 'Compra CSV reabrible E2E', -19.95, 'expense', 'e2e-csv-reopen-row', 0, 'imported', 1, 3, 45),
  (2, 1, '2026-07-17', 'Compra CSV pendiente E2E', 12.5, 'expense', 'e2e-csv-review-pending', 0, 'pending', 2, NULL, NULL),
  (3, 2, '2026-07-18', 'Compra CSV duplicada E2E', 8.75, 'expense', 'e2e-csv-review-duplicate', 1, 'pending', 2, 3, NULL);
