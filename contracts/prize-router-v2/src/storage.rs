use soroban_sdk::contracttype;

pub const STORAGE_VERSION_LEGACY: u32 = 1;
pub const STORAGE_VERSION_V2: u32 = 2;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    /// Legacy `Vec<PendingPayout>` retained solely for explicit migration
    Queue,
    /// u32 — payout delay in ledgers applied to every new enqueue
    DelayLedgers,
    /// u32 — pending_count threshold at which overloaded=true
    PressureThreshold,
    Paused,
    FeeSlippage,
    /// u32 — storage schema version (1 = legacy Vec queue, 2 = stable payout IDs)
    StorageVersion,
    /// u64 — monotonically increasing next payout ID
    NextPayoutId,
    /// Vec<u64> — ordered list of active (pending) payout IDs
    PendingPayoutIds,
    /// PayoutEntry — pending payout stored by immutable ID
    Payout(u64),
    /// bool — tombstone marking a payout ID as already released
    ReleasedPayout(u64),
}
