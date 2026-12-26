INSERT INTO ledger_account(id,name,kind,opening_balance,active,color,created_at)
VALUES(1,'Restore','checking',0,1,'',datetime('now'));
INSERT INTO ledger_transaction(id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,updated_at,account_id,allocation_revision)
VALUES(1,'expense',12,'2026-07-14','restore','','manual','fixture',0,datetime('now'),datetime('now'),1,0);
INSERT INTO ledger_attachment(file,original_name,content_type,uploaded_at,transaction_id)
VALUES('missing.pdf','missing.pdf','application/pdf',datetime('now'),1);
