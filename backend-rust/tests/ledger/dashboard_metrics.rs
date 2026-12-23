use crate::native;

use backend_rust::dashboard_metrics::dashboard_metrics;

#[test]
fn dashboard_attributes_refunds_to_the_purchase_and_only_the_excess_to_income() {
    let db = native::split_purchase_with_refund();
    let metrics = |month| dashboard_metrics(&db, Some(month), "2025-03-31").unwrap();
    let february = metrics("2025-02");
    assert_eq!(february.gross_expense, 3_003);
    assert_eq!(february.refunds, 701);
    assert_eq!(february.expense, 2_302);
    assert_eq!(february.net_savings, -302);
    assert_eq!(metrics("2025-03").income, 0);

    // The first refund already used 7.01 of the 30.03 purchase.
    native::refund(&db, 4, "24.00", "2025-03-03", Some(3), 1);
    let february = metrics("2025-02");
    assert_eq!(february.refunds, 3_003);
    assert_eq!(february.expense, 0);
    let march = metrics("2025-03");
    assert_eq!(march.income, 98);
    assert_eq!(march.total_balance, 2_098);
    assert_eq!(march.summary_metrics().net_savings, 98);
    assert_eq!(march.api_metrics_json()["income"], 0.98);
}
