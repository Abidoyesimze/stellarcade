#![cfg(test)]

use super::*;
use soroban_sdk::{symbol_short, testutils::Address as _, Address, Env};

fn setup_contract(
    env: &Env,
) -> (
    QuestLedgerV2Client<'_>,
    Address,
    Address,
    Address,
    Address,
    Address,
) {
    let contract_id = env.register(QuestLedgerV2, ());
    let client = QuestLedgerV2Client::new(env, &contract_id);
    let admin = Address::generate(env);
    let authority = Address::generate(env);
    let player1 = Address::generate(env);
    let player2 = Address::generate(env);
    let token = Address::generate(env);

    env.mock_all_auths();
    client.init(&admin);
    client.set_completion_authority(&admin, &authority);

    (client, admin, authority, player1, player2, token)
}

#[test]
fn test_two_players_complete_same_quest_independently() {
    let env = Env::default();
    let (client, admin, authority, player1, player2, token) = setup_contract(&env);

    client.configure_quest(&admin, &1, &250, &token, &true);

    client.complete_quest(&authority, &player1, &1);
    client.complete_quest(&authority, &player2, &1);

    let c1 = client.get_quest_completion(&1, &player1);
    assert_eq!(c1.quest_id, 1);
    assert_eq!(c1.player, player1);
    assert_eq!(c1.reward_amount, 250);
    assert_eq!(c1.reward_token, token);
    assert_eq!(c1.status, symbol_short!("PENDING"));

    let c2 = client.get_quest_completion(&1, &player2);
    assert_eq!(c2.quest_id, 1);
    assert_eq!(c2.player, player2);
    assert_eq!(c2.reward_amount, 250);
    assert_eq!(c2.reward_token, token);
    assert_eq!(c2.status, symbol_short!("PENDING"));

    let metrics = client.get_queue_metrics();
    assert_eq!(metrics.total_completions, 2);

    // Updating one player's status does not affect the other player
    client.update_completion_status(&admin, &1, &player1, &symbol_short!("COMPLETE"));
    assert_eq!(
        client.get_quest_completion(&1, &player1).status,
        symbol_short!("COMPLETE")
    );
    assert_eq!(
        client.get_quest_completion(&1, &player2).status,
        symbol_short!("PENDING")
    );
}

#[test]
fn test_forged_inputs_and_duplicate_completion_rejected_without_counter_changes() {
    let env = Env::default();
    let (client, admin, authority, player1, player2, token) = setup_contract(&env);
    let attacker = Address::generate(&env);
    let forged_token = Address::generate(&env);

    client.configure_quest(&admin, &1, &100, &token, &true);

    // Forged authority / self-attestation by player or attacker is rejected
    assert_eq!(
        client.try_complete_quest(&player1, &player1, &1),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(
        client.try_complete_quest(&attacker, &player1, &1),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(client.get_queue_metrics().total_completions, 0);

    // Non-admin cannot forge quest reward configuration
    assert_eq!(
        client.try_configure_quest(&attacker, &1, &999_999, &forged_token, &true),
        Err(Ok(Error::Unauthorized))
    );
    let cfg = client.get_quest_config(&1);
    assert_eq!(cfg.reward_amount, 100);
    assert_eq!(cfg.reward_token, token);

    // Unconfigured quest and inactive quest are rejected without counter changes
    assert_eq!(
        client.try_complete_quest(&authority, &player1, &42),
        Err(Ok(Error::QuestNotFound))
    );
    client.configure_quest(&admin, &2, &500, &token, &false);
    assert_eq!(
        client.try_complete_quest(&authority, &player1, &2),
        Err(Ok(Error::QuestNotFound))
    );
    assert_eq!(client.get_queue_metrics().total_completions, 0);

    // Legitimate completion records authorized reward terms and increments counter
    client.complete_quest(&authority, &player1, &1);
    assert_eq!(client.get_queue_metrics().total_completions, 1);

    // Duplicate completion for the same player is rejected without counter change
    assert_eq!(
        client.try_complete_quest(&authority, &player1, &1),
        Err(Ok(Error::QuestAlreadyCompleted))
    );
    assert_eq!(client.get_queue_metrics().total_completions, 1);

    // Another player can still complete quest 1
    client.complete_quest(&authority, &player2, &1);
    assert_eq!(client.get_queue_metrics().total_completions, 2);
}

#[test]
fn test_legacy_completion_migration_and_isolation() {
    let env = Env::default();
    let contract_id = env.register(QuestLedgerV2, ());
    let client = QuestLedgerV2Client::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let authority = Address::generate(&env);
    let player1 = Address::generate(&env);
    let player2 = Address::generate(&env);
    let token = Address::generate(&env);

    env.mock_all_auths();
    client.init(&admin);
    client.set_completion_authority(&admin, &authority);
    client.configure_quest(&admin, &7, &300, &token, &true);

    // Seed a legacy quest-only completion record for player1
    env.as_contract(&contract_id, || {
        let legacy = QuestCompletion {
            quest_id: 7,
            player: player1.clone(),
            completed_at: 1000,
            reward_amount: 300,
            reward_token: token.clone(),
            status: symbol_short!("PENDING"),
        };
        env.storage()
            .persistent()
            .set(&DataKey::QuestCompletion(7), &legacy);
        Storage::set_total_quests(&env, 1);
    });

    // Legacy record is visible to player1, prevents duplicate for player1, but does not block player2
    let p1_record = client.get_quest_completion(&7, &player1);
    assert_eq!(p1_record.player, player1);
    assert_eq!(
        client.try_complete_quest(&authority, &player1, &7),
        Err(Ok(Error::QuestAlreadyCompleted))
    );
    assert_eq!(
        client.try_get_quest_completion(&7, &player2),
        Err(Ok(Error::CompletionNotFound))
    );

    client.complete_quest(&authority, &player2, &7);
    assert_eq!(client.get_queue_metrics().total_completions, 2);

    // Explicit migration moves legacy key to per-player key and clears legacy key
    client.migrate_legacy_completion(&admin, &7);

    env.as_contract(&contract_id, || {
        assert!(!Storage::has_legacy_quest_completion(&env, 7));
        assert!(Storage::has_player_quest_completion(&env, 7, &player1));
        assert!(Storage::has_player_quest_completion(&env, 7, &player2));
    });

    // Migrating again fails because legacy key is gone
    assert_eq!(
        client.try_migrate_legacy_completion(&admin, &7),
        Err(Ok(Error::CompletionNotFound))
    );
}

#[test]
fn test_completion_queue_snapshot() {
    let env = Env::default();
    let (client, admin, authority, player1, player2, token) = setup_contract(&env);

    client.configure_quest(&admin, &1, &100, &token, &true);
    client.configure_quest(&admin, &2, &200, &token, &true);

    client.complete_quest(&authority, &player1, &1);
    client.complete_quest(&authority, &player2, &2);

    let snapshot = client.get_completion_queue_snapshot();
    assert_eq!(snapshot.total_pending, 2);
    assert!(snapshot.oldest_pending.is_some());
    assert!(snapshot.newest_pending.is_some());
    assert_eq!(snapshot.average_processing_time, 1800);
}

#[test]
fn test_reward_delay_accessor() {
    let env = Env::default();
    let (client, admin, _, _, _, _) = setup_contract(&env);

    client.set_reward_delay(&admin, &1, &3600, &symbol_short!("REVIEW"));

    let accessor = client.get_reward_delay_accessor(&1);
    assert_eq!(accessor.quest_id, 1);
    assert_eq!(accessor.base_delay, 3600);
    assert_eq!(accessor.current_delay, 3600);
    assert_eq!(accessor.delay_reason, symbol_short!("REVIEW"));
    assert_eq!(accessor.estimated_processing_time, 7200);
    assert_eq!(accessor.priority_level, 3);
    assert!(accessor.can_expedite);

    let default_accessor = client.get_reward_delay_accessor(&999);
    assert_eq!(default_accessor.quest_id, 999);
    assert_eq!(default_accessor.base_delay, 0);
    assert_eq!(default_accessor.delay_reason, symbol_short!("NONE"));
}

#[test]
fn test_paused_state_behavior() {
    let env = Env::default();
    let (client, admin, authority, player1, _, token) = setup_contract(&env);

    client.configure_quest(&admin, &1, &100, &token, &true);
    client.pause(&admin);

    assert_eq!(
        client.try_complete_quest(&authority, &player1, &1),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        client.try_set_reward_delay(&admin, &1, &3600, &symbol_short!("TEST")),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        client.try_update_completion_status(&admin, &1, &player1, &symbol_short!("COMPLETE")),
        Err(Ok(Error::Paused))
    );

    assert!(client.try_get_completion_queue_snapshot().is_ok());
    assert!(client.try_get_queue_metrics().is_ok());

    client.unpause(&admin);
    client.complete_quest(&authority, &player1, &1);
    assert_eq!(client.get_queue_metrics().total_completions, 1);
}

#[test]
fn test_invalid_input_and_uninitialized_handling() {
    let env = Env::default();
    let contract_id = env.register(QuestLedgerV2, ());
    let client = QuestLedgerV2Client::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let player = Address::generate(&env);
    let token = Address::generate(&env);

    env.mock_all_auths();

    // Uninitialized contract rejects operations
    assert_eq!(
        client.try_complete_quest(&admin, &player, &1),
        Err(Ok(Error::NotInitialized))
    );
    assert_eq!(
        client.try_get_queue_metrics(),
        Err(Ok(Error::NotInitialized))
    );

    client.init(&admin);

    // Invalid quest ID and amounts
    assert_eq!(
        client.try_configure_quest(&admin, &0, &100, &token, &true),
        Err(Ok(Error::InvalidQuestId))
    );
    assert_eq!(
        client.try_configure_quest(&admin, &1, &0, &token, &true),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        client.try_configure_quest(&admin, &1, &-50, &token, &true),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        client.try_complete_quest(&admin, &player, &0),
        Err(Ok(Error::InvalidQuestId))
    );
}
