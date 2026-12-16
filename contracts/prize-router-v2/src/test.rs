#![cfg(test)]
use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, Env,
};

fn setup(env: &Env) -> (PrizeRouterV2ContractClient<'_>, Address) {
    let admin = Address::generate(env);
    let id = env.register(PrizeRouterV2Contract, ());
    let client = PrizeRouterV2ContractClient::new(env, &id);
    client.init(&admin);
    (client, admin)
}

#[test]
fn test_route_pressure_empty_queue() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _) = setup(&env);

    let summary = client.route_pressure_summary();
    assert_eq!(summary.pending_count, 0);
    assert_eq!(summary.total_pending_amount, 0);
    assert_eq!(summary.releasable_count, 0);
    assert!(!summary.overloaded);
}

#[test]
fn test_payout_delay_not_found() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _) = setup(&env);

    let info = client.payout_delay(&0);
    assert!(!info.found);
    assert!(!info.releasable);
    assert_eq!(info.ledgers_remaining, 0);
}

#[test]
fn test_enqueue_and_pressure_summary() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    let recipient = Address::generate(&env);
    client.set_delay(&admin, &10);

    let idx = client.enqueue_payout(&admin, &recipient, &500);
    assert_eq!(idx, 0);

    let summary = client.route_pressure_summary();
    assert_eq!(summary.pending_count, 1);
    assert_eq!(summary.total_pending_amount, 500);
    // Not yet releasable because delay=10 ledgers hasn't elapsed
    assert_eq!(summary.releasable_count, 0);
    assert!(!summary.overloaded);
}

#[test]
fn test_payout_delay_pending() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    client.set_delay(&admin, &100);
    let recipient = Address::generate(&env);
    let idx = client.enqueue_payout(&admin, &recipient, &1000);

    let info = client.payout_delay(&idx);
    assert!(info.found);
    assert!(!info.releasable);
    assert!(info.ledgers_remaining > 0);
}

#[test]
fn test_overloaded_flag() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    // Set threshold to 2 so 3 payouts trigger overloaded
    client.set_pressure_threshold(&admin, &2);
    client.set_delay(&admin, &1000);

    let r = Address::generate(&env);
    client.enqueue_payout(&admin, &r, &100);
    client.enqueue_payout(&admin, &r, &100);
    client.enqueue_payout(&admin, &r, &100);

    let summary = client.route_pressure_summary();
    assert!(summary.overloaded);
}

// ---------------------------------------------------------------------------
// fee_slippage and routing_paths_summary tests
// ---------------------------------------------------------------------------

#[test]
fn test_fee_slippage_getter_setter() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    assert_eq!(client.fee_slippage(), 0);

    client.set_fee_slippage(&admin, &250);
    assert_eq!(client.fee_slippage(), 250);
}

#[test]
fn test_routing_paths_summary() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    let summary = client.routing_paths_summary();
    assert!(summary.is_initialized);
    assert_eq!(summary.admin, Some(admin.clone()));
    assert_eq!(summary.queue_length, 0);
    assert_eq!(summary.fee_slippage, 0);
    assert!(!summary.is_paused);

    client.set_fee_slippage(&admin, &150);
    client.set_paused(&admin, &true);
    let summary_updated = client.routing_paths_summary();
    assert_eq!(summary_updated.fee_slippage, 150);
    assert!(summary_updated.is_paused);
}

// ---------------------------------------------------------------------------
// release_after enforcement regression tests (#1756)
// ---------------------------------------------------------------------------

#[test]
fn test_release_rejected_before_release_after_preserves_state() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(100);
    let (client, admin) = setup(&env);

    client.set_delay(&admin, &50);
    let recipient_a = Address::generate(&env);
    let recipient_b = Address::generate(&env);

    let idx_a = client.enqueue_payout(&admin, &recipient_a, &500);
    let idx_b = client.enqueue_payout(&admin, &recipient_b, &750);
    assert_eq!(idx_a, 0);
    assert_eq!(idx_b, 1);

    // Advance to release_after - 1 (100 + 50 - 1 = 149)
    env.ledger().set_sequence_number(149);
    let delay_before = client.payout_delay(&idx_a);
    assert!(delay_before.found);
    assert!(!delay_before.releasable);
    assert_eq!(delay_before.ledgers_remaining, 1);

    let result = client.try_release_payout(&admin, &idx_a);
    assert_eq!(result, Err(Ok(Error::PayoutNotReleasable)));

    // Pressure totals and all queue contents must remain intact after early failure
    assert_eq!(client.queue_length(), 2);
    let summary = client.route_pressure_summary();
    assert_eq!(summary.pending_count, 2);
    assert_eq!(summary.total_pending_amount, 1250);
    assert_eq!(summary.releasable_count, 0);

    let info_a = client.payout_delay(&0);
    let info_b = client.payout_delay(&1);
    assert!(info_a.found && !info_a.releasable && info_a.ledgers_remaining == 1);
    assert!(info_b.found && !info_b.releasable && info_b.ledgers_remaining == 1);
}

#[test]
fn test_release_succeeds_at_exact_release_after_and_afterwards() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(200);
    let (client, admin) = setup(&env);

    client.set_delay(&admin, &20);
    let recipient_a = Address::generate(&env);
    let recipient_b = Address::generate(&env);
    let recipient_c = Address::generate(&env);

    // Entry 0: release_after = 220
    client.enqueue_payout(&admin, &recipient_a, &300);

    // Advance to 205, enqueue entry 1 (release_after = 225) and entry 2 (release_after = 225)
    env.ledger().set_sequence_number(205);
    client.enqueue_payout(&admin, &recipient_b, &400);
    client.enqueue_payout(&admin, &recipient_c, &500);

    // At ledger 219 (release_after - 1 for entry 0): rejected
    env.ledger().set_sequence_number(219);
    assert_eq!(
        client.try_release_payout(&admin, &0),
        Err(Ok(Error::PayoutNotReleasable))
    );
    assert_eq!(client.queue_length(), 3);

    // At ledger 220 (exact release_after for entry 0): entry 0 succeeds, entry 1 still rejected
    env.ledger().set_sequence_number(220);
    assert!(client.payout_delay(&0).releasable);
    assert!(!client.payout_delay(&1).releasable);
    assert_eq!(
        client.try_release_payout(&admin, &1),
        Err(Ok(Error::PayoutNotReleasable))
    );

    client.release_payout(&admin, &0);
    assert_eq!(client.queue_length(), 2);
    let summary_after_first = client.route_pressure_summary();
    assert_eq!(summary_after_first.pending_count, 2);
    assert_eq!(summary_after_first.total_pending_amount, 900);
    assert_eq!(summary_after_first.releasable_count, 0);

    // Remaining entries shifted to indices 0 (400) and 1 (500), both maturing at 225
    assert_eq!(client.payout_delay(&0).ledgers_remaining, 5);
    assert_eq!(client.payout_delay(&1).ledgers_remaining, 5);

    // At ledger 230 (after release_after = 225): release index 1 (entry C, 500)
    // and verify index 0 (entry B, 400) is preserved
    env.ledger().set_sequence_number(230);
    client.release_payout(&admin, &1);
    assert_eq!(client.queue_length(), 1);
    let summary_after_second = client.route_pressure_summary();
    assert_eq!(summary_after_second.pending_count, 1);
    assert_eq!(summary_after_second.total_pending_amount, 400);
    assert_eq!(summary_after_second.releasable_count, 1);

    // Release final entry afterwards
    client.release_payout(&admin, &0);
    assert_eq!(client.queue_length(), 0);
    let summary_empty = client.route_pressure_summary();
    assert_eq!(summary_empty.pending_count, 0);
    assert_eq!(summary_empty.total_pending_amount, 0);
    assert_eq!(summary_empty.releasable_count, 0);
}
