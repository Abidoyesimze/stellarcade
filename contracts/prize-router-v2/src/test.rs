#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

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

    let info = client.payout_delay(&1);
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

    let id = client.enqueue_payout(&admin, &recipient, &500);
    assert_eq!(id, 1);

    let summary = client.route_pressure_summary();
    assert_eq!(summary.pending_count, 1);
    assert_eq!(summary.total_pending_amount, 500);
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
    let id = client.enqueue_payout(&admin, &recipient, &1000);

    let info = client.payout_delay(&id);
    assert!(info.found);
    assert!(!info.releasable);
    assert!(info.ledgers_remaining > 0);
}

#[test]
fn test_overloaded_flag() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    client.set_pressure_threshold(&admin, &2);
    client.set_delay(&admin, &1000);

    let r = Address::generate(&env);
    client.enqueue_payout(&admin, &r, &100);
    client.enqueue_payout(&admin, &r, &100);
    client.enqueue_payout(&admin, &r, &100);

    let summary = client.route_pressure_summary();
    assert!(summary.overloaded);
}

#[test]
fn test_stable_ids_across_removals_and_retry_cannot_retarget() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    let recipient_a = Address::generate(&env);
    let recipient_b = Address::generate(&env);
    let recipient_c = Address::generate(&env);

    let id_a = client.enqueue_payout(&admin, &recipient_a, &100);
    let id_b = client.enqueue_payout(&admin, &recipient_b, &200);
    let id_c = client.enqueue_payout(&admin, &recipient_c, &300);

    assert_eq!(id_a, 1);
    assert_eq!(id_b, 2);
    assert_eq!(id_c, 3);
    assert_eq!(client.queue_length(), 3);

    // Remove A — B and C retain their original IDs
    client.release_payout(&admin, &id_a);
    assert!(client.get_payout(&id_a).is_none());
    assert!(!client.payout_delay(&id_a).found);
    assert_eq!(client.get_payout(&id_b).unwrap().recipient, recipient_b);
    assert_eq!(client.get_payout(&id_c).unwrap().recipient, recipient_c);

    // Release original B identity — C must remain untouched
    client.release_payout(&admin, &id_b);
    assert!(client.get_payout(&id_b).is_none());
    assert_eq!(client.queue_length(), 1);

    let c_entry = client.get_payout(&id_c).unwrap();
    assert_eq!(c_entry.id, id_c);
    assert_eq!(c_entry.recipient, recipient_c);
    assert_eq!(c_entry.amount, 300);
    assert!(client.payout_delay(&id_c).found);

    // Retrying B's release must be rejected and cannot act on C
    assert_eq!(
        client.try_release_payout(&admin, &id_b),
        Err(Ok(Error::PayoutAlreadyReleased))
    );
    assert_eq!(client.queue_length(), 1);
    let c_after_retry = client.get_payout(&id_c).unwrap();
    assert_eq!(c_after_retry.recipient, recipient_c);
    assert_eq!(c_after_retry.amount, 300);

    // Unknown ID is rejected with PayoutNotFound
    assert_eq!(
        client.try_release_payout(&admin, &999),
        Err(Ok(Error::PayoutNotFound))
    );
}

#[test]
fn test_bounded_queue_enumeration() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin) = setup(&env);

    let r = Address::generate(&env);
    let id1 = client.enqueue_payout(&admin, &r, &10);
    let id2 = client.enqueue_payout(&admin, &r, &20);
    let id3 = client.enqueue_payout(&admin, &r, &30);
    let id4 = client.enqueue_payout(&admin, &r, &40);

    let page1 = client.list_pending_payouts(&0, &2);
    assert_eq!(page1.len(), 2);
    assert_eq!(page1.get_unchecked(0).id, id1);
    assert_eq!(page1.get_unchecked(1).id, id2);

    let page2 = client.list_pending_payouts(&2, &2);
    assert_eq!(page2.len(), 2);
    assert_eq!(page2.get_unchecked(0).id, id3);
    assert_eq!(page2.get_unchecked(1).id, id4);

    // Out-of-bounds offset or zero limit returns empty
    assert_eq!(client.list_pending_payouts(&10, &5).len(), 0);
    assert_eq!(client.list_pending_payouts(&0, &0).len(), 0);

    // Limit above MAX_ENUMERATION_LIMIT is clamped safely
    let all = client.list_pending_payouts(&0, &(MAX_ENUMERATION_LIMIT + 100));
    assert_eq!(all.len(), 4);
}

#[test]
fn test_legacy_queue_migration() {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let contract_id = env.register(PrizeRouterV2Contract, ());
    let client = PrizeRouterV2ContractClient::new(&env, &contract_id);

    let r1 = Address::generate(&env);
    let r2 = Address::generate(&env);

    // Seed legacy schema-v1 state directly
    env.as_contract(&contract_id, || {
        env.storage().instance().set(&DataKey::Admin, &admin);
        let mut legacy_queue = Vec::new(&env);
        legacy_queue.push_back(PendingPayout {
            recipient: r1.clone(),
            amount: 400,
            enqueued_at: 10,
            release_after: 110,
        });
        legacy_queue.push_back(PendingPayout {
            recipient: r2.clone(),
            amount: 600,
            enqueued_at: 12,
            release_after: 112,
        });
        env.storage().instance().set(&DataKey::Queue, &legacy_queue);
    });

    assert_eq!(client.storage_version(), STORAGE_VERSION_LEGACY);

    let migrated = client.migrate_legacy_queue(&admin);
    assert_eq!(migrated, 2);
    assert_eq!(client.storage_version(), STORAGE_VERSION_V2);
    assert_eq!(client.queue_length(), 2);

    let p1 = client.get_payout(&1).unwrap();
    assert_eq!(p1.recipient, r1);
    assert_eq!(p1.amount, 400);

    let p2 = client.get_payout(&2).unwrap();
    assert_eq!(p2.recipient, r2);
    assert_eq!(p2.amount, 600);

    // Release first migrated payout, second retains its stable ID 2
    client.release_payout(&admin, &1);
    assert!(client.get_payout(&1).is_none());
    assert_eq!(client.get_payout(&2).unwrap().recipient, r2);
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
