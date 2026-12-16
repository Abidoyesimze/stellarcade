#![cfg(test)]

use soroban_sdk::{testutils::Address as _, Address, Env};

use super::*;

fn setup_bracket(env: &Env) -> (ChallengeLadderClient<'_>, Address) {
    let admin = Address::generate(env);
    let contract_id = env.register(ChallengeLadder, ());
    let client = ChallengeLadderClient::new(env, &contract_id);
    env.mock_all_auths();
    client.init(&admin);
    (client, admin)
}

fn assert_views_consistent(
    client: &ChallengeLadderClient<'_>,
    bracket_id: u32,
    expected: &BracketData,
) {
    let health = client.bracket_health_summary(&bracket_id);
    let snapshot = client.ladder_ranking_snapshot(&bracket_id);
    let tier = client.tier_cutoff(&bracket_id);
    let promo = client.promotion_cutoff(&bracket_id);

    assert!(health.exists);
    assert!(snapshot.exists);
    assert!(tier.exists);
    assert!(promo.exists);

    // Shared fields match across all views
    assert_eq!(health.player_count, expected.player_count);
    assert_eq!(snapshot.player_count, expected.player_count);

    assert_eq!(health.active_games, expected.active_games);
    assert_eq!(snapshot.active_games, expected.active_games);

    assert_eq!(health.promotion_threshold, expected.promotion_threshold);
    assert_eq!(snapshot.promotion_threshold, expected.promotion_threshold);
    assert_eq!(tier.promotion_threshold, expected.promotion_threshold);

    // Cutoff fields match across snapshot, tier, and promo views
    assert_eq!(snapshot.cutoff_score, expected.cutoff_score);
    assert_eq!(tier.cutoff_score, expected.cutoff_score);
    assert_eq!(promo.cutoff_score, expected.cutoff_score);

    assert_eq!(snapshot.cutoff_rank, expected.cutoff_rank);
    assert_eq!(tier.cutoff_rank, expected.cutoff_rank);
    assert_eq!(promo.cutoff_rank, expected.cutoff_rank);

    assert_eq!(snapshot.next_promotion_time, expected.next_promotion_time);
    assert_eq!(promo.next_promotion_time, expected.next_promotion_time);

    assert_eq!(
        tier.has_capacity,
        expected.player_count < expected.cutoff_rank
    );
}

#[test]
fn test_bracket_health_summary_empty() {
    let env = Env::default();
    let contract_id = env.register(ChallengeLadder, ());
    let client = ChallengeLadderClient::new(&env, &contract_id);

    let summary = client.bracket_health_summary(&1);
    assert_eq!(summary.bracket_id, 1);
    assert!(!summary.exists);
    assert_eq!(summary.player_count, 0);
    assert_eq!(summary.active_games, 0);
    assert_eq!(summary.promotion_threshold, 0);
}

#[test]
fn test_promotion_cutoff_empty() {
    let env = Env::default();
    let contract_id = env.register(ChallengeLadder, ());
    let client = ChallengeLadderClient::new(&env, &contract_id);

    let cutoff = client.promotion_cutoff(&1);
    assert_eq!(cutoff.bracket_id, 1);
    assert!(!cutoff.exists);
    assert_eq!(cutoff.cutoff_score, 0);
    assert_eq!(cutoff.cutoff_rank, 0);
    assert_eq!(cutoff.next_promotion_time, 0);
}

#[test]
fn test_ladder_ranking_snapshot_empty() {
    let env = Env::default();
    let (client, _admin) = setup_bracket(&env);
    let snapshot = client.ladder_ranking_snapshot(&5);
    assert_eq!(snapshot.bracket_id, 5);
    assert!(!snapshot.exists);
    assert_eq!(snapshot.player_count, 0);
    assert_eq!(snapshot.active_games, 0);
    assert_eq!(snapshot.cutoff_score, 0);
    assert_eq!(snapshot.cutoff_rank, 0);
    assert_eq!(snapshot.next_promotion_time, 0);
}

#[test]
fn test_tier_cutoff_empty() {
    let env = Env::default();
    let (client, _admin) = setup_bracket(&env);
    let tc = client.tier_cutoff(&3);
    assert_eq!(tc.bracket_id, 3);
    assert!(!tc.exists);
    assert_eq!(tc.cutoff_score, 0);
    assert_eq!(tc.cutoff_rank, 0);
    assert_eq!(tc.promotion_threshold, 0);
    assert!(!tc.has_capacity);
}

#[test]
fn test_interleaved_bracket_and_health_updates_stay_consistent() {
    let env = Env::default();
    let (client, admin) = setup_bracket(&env);

    let initial = BracketData {
        player_count: 10,
        active_games: 4,
        promotion_threshold: 1200,
        cutoff_score: 1500,
        cutoff_rank: 20,
        next_promotion_time: 10_000,
    };
    client.set_bracket(&admin, &1, &initial);
    assert_views_consistent(&client, 1, &initial);

    // Update health only — ranking snapshot and tier cutoff must reflect new health values
    let health_update = BracketHealthData {
        player_count: 20,
        active_games: 9,
        promotion_threshold: 1350,
    };
    client.update_bracket_health(&admin, &1, &health_update);

    let expected_after_health = BracketData {
        player_count: 20,
        active_games: 9,
        promotion_threshold: 1350,
        cutoff_score: 1500,
        cutoff_rank: 20,
        next_promotion_time: 10_000,
    };
    assert_views_consistent(&client, 1, &expected_after_health);
    assert!(!client.tier_cutoff(&1).has_capacity);

    // Update full bracket — health summary must also reflect new shared values
    let updated_bracket = BracketData {
        player_count: 15,
        active_games: 6,
        promotion_threshold: 1400,
        cutoff_score: 1600,
        cutoff_rank: 30,
        next_promotion_time: 20_000,
    };
    client.set_bracket(&admin, &1, &updated_bracket);
    assert_views_consistent(&client, 1, &updated_bracket);
    assert!(client.tier_cutoff(&1).has_capacity);
}

#[test]
fn test_health_update_without_existing_bracket_rejected() {
    let env = Env::default();
    let (client, admin) = setup_bracket(&env);

    let health = BracketHealthData {
        player_count: 5,
        active_games: 2,
        promotion_threshold: 1000,
    };
    assert_eq!(
        client.try_update_bracket_health(&admin, &99, &health),
        Err(Ok(Error::BracketNotFound))
    );

    assert!(!client.bracket_health_summary(&99).exists);
    assert!(!client.ladder_ranking_snapshot(&99).exists);
    assert!(!client.tier_cutoff(&99).exists);
    assert!(!client.promotion_cutoff(&99).exists);
}

#[test]
fn test_unauthorized_and_invalid_updates_leave_views_unchanged() {
    let env = Env::default();
    let (client, admin) = setup_bracket(&env);
    let intruder = Address::generate(&env);

    let baseline = BracketData {
        player_count: 8,
        active_games: 3,
        promotion_threshold: 1000,
        cutoff_score: 1200,
        cutoff_rank: 16,
        next_promotion_time: 5_000,
    };
    client.set_bracket(&admin, &1, &baseline);
    assert_views_consistent(&client, 1, &baseline);

    // Unauthorized set_bracket and update_bracket_health are rejected
    let tampered = BracketData {
        player_count: 1,
        active_games: 0,
        promotion_threshold: 9999,
        cutoff_score: 9999,
        cutoff_rank: 50,
        next_promotion_time: 99_999,
    };
    assert_eq!(
        client.try_set_bracket(&intruder, &1, &tampered),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(
        client.try_update_bracket_health(
            &intruder,
            &1,
            &BracketHealthData {
                player_count: 2,
                active_games: 1,
                promotion_threshold: 500,
            }
        ),
        Err(Ok(Error::Unauthorized))
    );
    assert_views_consistent(&client, 1, &baseline);

    // Invalid bracket configs: cutoff_rank == 0, player_count > cutoff_rank, active_games > 0 with 0 players
    assert_eq!(
        client.try_set_bracket(
            &admin,
            &1,
            &BracketData {
                cutoff_rank: 0,
                ..baseline.clone()
            }
        ),
        Err(Ok(Error::InvalidBracketConfig))
    );
    assert_eq!(
        client.try_set_bracket(
            &admin,
            &1,
            &BracketData {
                player_count: 17,
                ..baseline.clone()
            }
        ),
        Err(Ok(Error::InvalidBracketConfig))
    );
    assert_eq!(
        client.try_set_bracket(
            &admin,
            &1,
            &BracketData {
                player_count: 0,
                active_games: 1,
                ..baseline.clone()
            }
        ),
        Err(Ok(Error::InvalidBracketConfig))
    );

    // Invalid health update exceeding existing cutoff_rank or active games with 0 players
    assert_eq!(
        client.try_update_bracket_health(
            &admin,
            &1,
            &BracketHealthData {
                player_count: 17,
                active_games: 3,
                promotion_threshold: 1000,
            }
        ),
        Err(Ok(Error::InvalidBracketConfig))
    );
    assert_eq!(
        client.try_update_bracket_health(
            &admin,
            &1,
            &BracketHealthData {
                player_count: 0,
                active_games: 2,
                promotion_threshold: 1000,
            }
        ),
        Err(Ok(Error::InvalidBracketConfig))
    );

    // Both views remain completely unchanged
    assert_views_consistent(&client, 1, &baseline);
}
