#![allow(dead_code)]

use soroban_sdk::{contracterror, contracttype};

/// Upper bound for `bonus_bps`: 10_000 bps = a 100% bonus.
pub const MAX_BONUS_BPS: u32 = 10_000;

/// Contract errors. Append-only: never renumber or reuse a discriminant.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// `ends_at` is not strictly after `starts_at` (empty or inverted window).
    InvalidWindow = 1,
    /// `bonus_bps` is zero or above [`MAX_BONUS_BPS`].
    InvalidBonusBps = 2,
    /// `cycle_id` is zero, which is reserved for "no cycle".
    InvalidCycleId = 3,
    /// `ends_at` is not in the future, so the cycle could never be active.
    CycleAlreadyEnded = 4,
}

/// Where the configured cycle sits relative to the ledger time (#1752).
///
/// The active window is half-open: a cycle is `Active` while
/// `starts_at <= now < ends_at`, `Scheduled` before `starts_at` and `Ended`
/// from `ends_at` onwards. Pausing does not change the state; it is reported
/// separately.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CycleState {
    NotConfigured,
    Scheduled,
    Active,
    Ended,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BonusCycle {
    pub cycle_id: u64,
    pub bonus_bps: u32,
    pub starts_at: u64,
    pub ends_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActiveBonusCycleSnapshot {
    /// True only while `starts_at <= now < ends_at`; see [`CycleState`].
    pub has_active_cycle: bool,
    pub paused: bool,
    pub now: u64,
    pub cycle_id: u64,
    pub bonus_bps: u32,
    pub starts_at: u64,
    pub ends_at: u64,
    /// True whenever a cycle record exists, active or not.
    pub is_configured: bool,
    pub state: CycleState,
}

/// Summary of the rotator's current operational state.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RotatorStatusSummary {
    pub is_configured: bool,
    pub is_paused: bool,
    pub active_cycle_id: u64,
    pub bonus_bps: u32,
    pub cycle_starts_at: u64,
    pub cycle_ends_at: u64,
}

/// Delay until the configured cycle ends, in seconds. Zero when no cycle is
/// configured or the cycle has ended.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CycleDelay {
    pub seconds_until_end: u64,
    /// True only while `starts_at <= now < ends_at`; see [`CycleState`].
    pub has_active_cycle: bool,
    pub state: CycleState,
}
