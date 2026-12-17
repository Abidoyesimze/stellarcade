extern crate std;

use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env,
};

use crate::{BonusRotator, BonusRotatorClient, CycleState, Error, MAX_BONUS_BPS};

fn setup() -> (Env, Address, BonusRotatorClient<'static>) {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();
    client.init(&admin);
    (env, admin, client)
}

fn set_now(env: &Env, now: u64) {
    env.ledger().with_mut(|l| l.timestamp = now);
}

#[test]
fn cycle_snapshot_and_rollover_success_path() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();

    client.init(&admin);
    client.set_active_cycle(&admin, &5, &1250, &100, &600);
    // Inside the window 100 <= now < 600 (#1752).
    env.ledger().with_mut(|l| l.timestamp = 300);
    let snap = client.active_bonus_cycle_snapshot();
    assert!(snap.has_active_cycle);
    assert!(snap.is_configured);
    assert_eq!(snap.state, CycleState::Active);
    assert_eq!(snap.cycle_id, 5);
    assert_eq!(client.next_rollover_at(), 600);
}

#[test]
fn empty_cycle_returns_zero_rollover() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();
    client.init(&admin);

    let snap = client.active_bonus_cycle_snapshot();
    assert!(!snap.has_active_cycle);
    assert_eq!(client.next_rollover_at(), 0);
}

#[test]
fn rotator_status_summary_with_active_cycle() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();

    client.init(&admin);
    client.set_active_cycle(&admin, &3, &500, &200, &800);
    let summary = client.rotator_status_summary();
    assert!(summary.is_configured);
    assert!(!summary.is_paused);
    assert_eq!(summary.active_cycle_id, 3);
    assert_eq!(summary.bonus_bps, 500);
    assert_eq!(summary.cycle_ends_at, 800);
}

#[test]
fn rotator_status_summary_unconfigured_state() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();
    client.init(&admin);

    let summary = client.rotator_status_summary();
    assert!(!summary.is_configured);
    assert_eq!(summary.active_cycle_id, 0);
    assert_eq!(summary.bonus_bps, 0);
}

#[test]
fn cycle_delay_with_future_end() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();

    client.init(&admin);
    // ledger timestamp defaults to 0 in test env; ends_at=1000 → 1000s remaining
    client.set_active_cycle(&admin, &1, &100, &0, &1000);
    let delay = client.cycle_delay();
    assert!(delay.has_active_cycle);
    assert_eq!(delay.seconds_until_end, 1000);
}

#[test]
fn cycle_delay_no_cycle_returns_zero() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(BonusRotator, ());
    let client = BonusRotatorClient::new(&env, &id);
    env.mock_all_auths();
    client.init(&admin);

    let delay = client.cycle_delay();
    assert!(!delay.has_active_cycle);
    assert_eq!(delay.seconds_until_end, 0);
}

// ── #1752: reject malformed cycles ──────────────────────────────────────────

#[test]
fn rejects_inverted_or_empty_window() {
    let (_env, admin, client) = setup();
    assert_eq!(
        client.try_set_active_cycle(&admin, &1, &100, &600, &100),
        Err(Ok(Error::InvalidWindow))
    );
    assert_eq!(
        client.try_set_active_cycle(&admin, &1, &100, &600, &600),
        Err(Ok(Error::InvalidWindow))
    );
    assert!(!client.active_bonus_cycle_snapshot().is_configured);
}

#[test]
fn rejects_out_of_range_bonus_bps() {
    let (_env, admin, client) = setup();
    assert_eq!(
        client.try_set_active_cycle(&admin, &1, &0, &0, &100),
        Err(Ok(Error::InvalidBonusBps))
    );
    assert_eq!(
        client.try_set_active_cycle(&admin, &1, &(MAX_BONUS_BPS + 1), &0, &100),
        Err(Ok(Error::InvalidBonusBps))
    );
    // The upper bound itself is allowed.
    client.set_active_cycle(&admin, &1, &MAX_BONUS_BPS, &0, &100);
    assert_eq!(
        client.active_bonus_cycle_snapshot().bonus_bps,
        MAX_BONUS_BPS
    );
}

#[test]
fn rejects_zero_cycle_id() {
    let (_env, admin, client) = setup();
    assert_eq!(
        client.try_set_active_cycle(&admin, &0, &100, &0, &100),
        Err(Ok(Error::InvalidCycleId))
    );
}

#[test]
fn rejects_cycle_that_has_already_ended() {
    let (env, admin, client) = setup();
    set_now(&env, 1_000);
    assert_eq!(
        client.try_set_active_cycle(&admin, &1, &100, &100, &900),
        Err(Ok(Error::CycleAlreadyEnded))
    );
    assert_eq!(
        client.try_set_active_cycle(&admin, &1, &100, &100, &1_000),
        Err(Ok(Error::CycleAlreadyEnded))
    );
}

#[test]
fn rejected_cycle_does_not_overwrite_existing_cycle() {
    let (_env, admin, client) = setup();
    client.set_active_cycle(&admin, &7, &500, &0, &1_000);
    assert!(client
        .try_set_active_cycle(&admin, &8, &500, &900, &100)
        .is_err());

    let snap = client.active_bonus_cycle_snapshot();
    assert_eq!(snap.cycle_id, 7);
    assert_eq!(snap.ends_at, 1_000);
}

// ── #1752: active-window semantics ─────────────────────────────────────────

#[test]
fn future_cycle_is_configured_but_not_active() {
    let (env, admin, client) = setup();
    set_now(&env, 50);
    client.set_active_cycle(&admin, &2, &300, &100, &600);

    let snap = client.active_bonus_cycle_snapshot();
    assert!(snap.is_configured);
    assert!(!snap.has_active_cycle);
    assert_eq!(snap.state, CycleState::Scheduled);

    let delay = client.cycle_delay();
    assert!(!delay.has_active_cycle);
    assert_eq!(delay.state, CycleState::Scheduled);
    assert_eq!(delay.seconds_until_end, 550);
}

#[test]
fn window_is_half_open_start_inclusive_end_exclusive() {
    let (env, admin, client) = setup();
    client.set_active_cycle(&admin, &2, &300, &100, &600);

    set_now(&env, 99);
    assert_eq!(
        client.active_bonus_cycle_snapshot().state,
        CycleState::Scheduled
    );

    set_now(&env, 100);
    let at_start = client.active_bonus_cycle_snapshot();
    assert!(at_start.has_active_cycle);
    assert_eq!(at_start.state, CycleState::Active);

    set_now(&env, 599);
    assert!(client.active_bonus_cycle_snapshot().has_active_cycle);

    set_now(&env, 600);
    let at_end = client.active_bonus_cycle_snapshot();
    assert!(!at_end.has_active_cycle);
    assert!(at_end.is_configured);
    assert_eq!(at_end.state, CycleState::Ended);
}

#[test]
fn elapsed_cycle_reports_ended_with_zero_delay() {
    let (env, admin, client) = setup();
    client.set_active_cycle(&admin, &2, &300, &0, &600);
    set_now(&env, 900);

    let delay = client.cycle_delay();
    assert!(!delay.has_active_cycle);
    assert_eq!(delay.state, CycleState::Ended);
    assert_eq!(delay.seconds_until_end, 0);

    // Configuration is still visible, but no longer reported as active.
    let summary = client.rotator_status_summary();
    assert!(summary.is_configured);
    assert!(!client.active_bonus_cycle_snapshot().has_active_cycle);
}

#[test]
fn unconfigured_snapshot_reports_not_configured_state() {
    let (_env, _admin, client) = setup();
    let snap = client.active_bonus_cycle_snapshot();
    assert!(!snap.is_configured);
    assert!(!snap.has_active_cycle);
    assert_eq!(snap.state, CycleState::NotConfigured);
    assert_eq!(client.cycle_delay().state, CycleState::NotConfigured);
}

#[test]
fn pausing_does_not_change_window_state() {
    let (env, admin, client) = setup();
    client.set_active_cycle(&admin, &2, &300, &0, &600);
    client.set_paused(&admin, &true);
    set_now(&env, 10);

    let snap = client.active_bonus_cycle_snapshot();
    assert!(snap.paused);
    assert!(snap.has_active_cycle);
    assert_eq!(snap.state, CycleState::Active);
}
