//! Follow the actual links from a March report, including an April refund.
use super::{Connection, Server, Value, get, ids, with_ledger};

fn march_report(server: &Server, db: &Connection, extra: &str) -> Value {
    db.execute_batch(&format!(
        "INSERT INTO ledger_transaction
           (id,kind,amount,date,description,notes,source,fingerprint,archived,created_at,
            updated_at,account_id,allocation_revision,category_id,refund_for_id) VALUES
           (1,'expense',10,'2026-03-01','Tienda','','manual','a',0,'2026-03-01','2026-03-01',1,0,2,NULL),
           (2,'income',4,'2026-04-01','Abono','','manual','b',0,'2026-04-01','2026-04-01',1,0,5,1),
           {extra};"
    )).unwrap();
    get(
        server,
        "/api/statistics/?period=custom&date_from=2026-03-01&date_to=2026-03-31",
        200,
    )
}

fn detail(server: &Server, row: &Value) -> Value {
    let url = row["movements_url"].as_str().unwrap();
    let path = url.replace("/?tab=transactions&", "/api/transactions/?");
    let page = get(server, &path, 200);
    assert_eq!(
        page["statistics_attribution"]["net_expense"], row["net_expense"],
        "{url}"
    );
    page
}

fn merchant<'a>(report: &'a Value, name: &str) -> &'a Value {
    report["analysis"]["merchants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["description"] == name)
        .unwrap()
}

#[test]
fn march_purchases_do_not_subtract_a_february_purchase_refunded_in_march() {
    with_ledger(|server, db| {
        let report = march_report(server, db,
            "(3,'expense',50,'2026-02-13','Tienda','','manual','c',0,'2026-02-13','2026-02-13',1,0,2,NULL),
             (4,'income',30,'2026-03-02','Abono antiguo','','manual','d',0,'2026-03-02','2026-03-02',1,0,5,3)");
        assert_eq!(report["summary"]["net_expense"], 6.0);
        for row in [
            merchant(&report, "Tienda"),
            &report["categories"][0],
            &report["categories"][0]["subcategories"][0],
        ] {
            assert_eq!(ids(&detail(server, row)["results"]), [2, 1]);
        }
    });
}

#[test]
fn an_unlinked_income_with_the_same_name_is_not_a_purchase() {
    with_ledger(|server, db| {
        let report = march_report(
            server,
            db,
            "(3,'income',500,'2026-03-10','Tienda','','manual','c',0,'2026-03-10','2026-03-10',1,0,5,NULL)",
        );
        let page = detail(server, merchant(&report, "Tienda"));
        assert_eq!(page["summary"]["income"], 0.0);
        assert_eq!(ids(&page["results"]), [2, 1]);
    });
}

#[test]
fn merchant_links_use_the_same_spelling_as_each_report_group() {
    with_ledger(|server, db| {
        let report = march_report(
            server,
            db,
            "(3,'expense',50,'2026-03-10','TIENDA','','manual','c',0,'2026-03-10','2026-03-10',1,0,2,NULL)",
        );
        assert_eq!(
            ids(&detail(server, merchant(&report, "Tienda"))["results"]),
            [2, 1]
        );
        assert_eq!(
            ids(&detail(server, merchant(&report, "TIENDA"))["results"]),
            [3]
        );
    });
}

#[test]
fn the_refund_description_cannot_move_a_refund_to_another_merchant() {
    with_ledger(|server, db| {
        let report = march_report(server, db,
            "(3,'expense',50,'2026-03-10','Tren','','manual','c',0,'2026-03-10','2026-03-10',1,0,4,NULL),
             (4,'income',5,'2026-03-12','Tienda','','manual','d',0,'2026-03-12','2026-03-12',1,0,5,3)");
        assert_eq!(
            ids(&detail(server, merchant(&report, "Tienda"))["results"]),
            [2, 1]
        );
        assert_eq!(
            ids(&detail(server, merchant(&report, "Tren"))["results"]),
            [4, 3]
        );
    });
}
