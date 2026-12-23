INSERT INTO ledger_account (id,name,kind,opening_balance,active,color,created_at) VALUES
  (1,'Cuenta principal','checking',1200,1,'#3478F6','__NOW__'),
  (2,'Cuenta ahorro','savings',8500,1,'#34C759','__NOW__'),
  (3,'Cuenta diaria','checking',300,1,'#FF9500','__NOW__'),
  (4,'Cuenta viajes','savings',600,1,'#AF52DE','__NOW__');

INSERT INTO ledger_category (id,name,kind,color,sort_order,parent_id,icon,active,exclude_from_analytics,is_favorite) VALUES
  (1,'Casa','expense','#FF3B30',1,NULL,'',1,0,0),
  (2,'Vida','expense','#FF9500',2,NULL,'',1,0,0),
  (3,'Ocio','expense','#AF52DE',3,NULL,'',1,0,0),
  (4,'Salario','income','#34C759',4,NULL,'',1,0,0),
  (5,'Otros ingresos','income','#30D158',5,NULL,'',1,0,0),
  (6,'Casa fijo','expense','#8E8E93',1,1,'',1,0,0),
  (7,'Casa variable','expense','#8E8E93',2,1,'',1,0,0),
  (8,'Vida fijo','expense','#8E8E93',1,2,'',1,0,0),
  (9,'Vida variable','expense','#8E8E93',2,2,'',1,0,0),
  (10,'Ocio fijo','expense','#8E8E93',1,3,'',1,0,0),
  (11,'Ocio variable','expense','#8E8E93',2,3,'',1,0,0);

INSERT INTO ledger_importprofile (id,name,delimiter,date_format,date_column,description_column,amount_column,category_column,subcategory_column)
VALUES (1,'CSV benchmark',',','%Y-%m-%d','date','description','amount','category','subcategory');

INSERT INTO ledger_savingsgoal (id,percentage,minimum,active,updated_at)
VALUES (1,20,100,1,'__NOW__');

WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<11)
INSERT INTO ledger_recurringrule (id,name,kind,amount,account_id,category_id,frequency,day_of_month,start_date,active,notes)
SELECT i+1,printf('Regla recurrente %02d',i),'expense',42.50+i,i%4+1,
       CASE WHEN i%9<6 THEN i%9+6 ELSE i%9-5 END,'monthly',i+1,'__START__',1,''
FROM n;

INSERT INTO ledger_recurringoccurrence (rule_id,due_date,amount,status,reserve_consumed_amount,created_at)
SELECT id,CASE (id-1)%3 WHEN 0 THEN '__DUE_1__' WHEN 1 THEN '__DUE_2__' ELSE '__DUE_3__' END,
       amount,'pending',0,'__NOW__'
FROM ledger_recurringrule ORDER BY id;

INSERT INTO ledger_bankconnection (id,bank_name,bank_country,session_id,status,sync_status,last_error,created_at)
VALUES (1,'Banco benchmark','ES','perf-session','authorized','idle','','__NOW__');

INSERT INTO ledger_bankaccount (id,connection_id,account_id,remote_uid,display_name,remote_balance,last_transaction_date,
  currency,remote_balance_currency,remote_balance_type,identification_hash,verified_daily_closes) VALUES
  (1,1,1,'perf-remote-0','Cuenta bancaria 1',1000,'__LAST_BANK__','EUR','','','','{}'),
  (2,1,2,'perf-remote-1','Cuenta bancaria 2',1001,'__LAST_BANK__','EUR','','','','{}');

INSERT INTO ledger_importbatch (id,filename,account_id,profile_id,status,created_at)
VALUES (1,'benchmark.csv',1,1,'review','__NOW__');
