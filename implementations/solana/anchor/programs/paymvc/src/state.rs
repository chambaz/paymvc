use anchor_lang::prelude::*;

/// Activity records per activity account.
pub const ACTIVITY_PAGE: u64 = 32;
/// Registered owners per directory account.
pub const DIRECTORY_PAGE: u64 = 32;

/// One per registered account, at `[b"profile", owner]`.
#[account]
#[derive(InitSpace)]
pub struct Profile {
    pub owner: Pubkey,
    /// The number of activity records, and the index of the next one.
    pub activity_count: u64,
    pub bump: u8,
}

/// The directory count, at `[b"directory"]`.
#[account]
#[derive(InitSpace)]
pub struct Directory {
    pub count: u64,
    pub bump: u8,
}

/// Up to `DIRECTORY_PAGE` registered owners, at `[b"members", page]`. Owner `i` is
/// `owners[i % DIRECTORY_PAGE]` in page `i / DIRECTORY_PAGE`, and never moves.
#[account]
#[derive(InitSpace)]
pub struct Members {
    pub owners: [Pubkey; DIRECTORY_PAGE as usize],
}

/// One transfer or request, at `[b"entry", from, operation]`.
#[account]
#[derive(InitSpace)]
pub struct Entry {
    pub from: Pubkey,
    pub to: Pubkey,
    pub operation: [u8; 32],
    pub amount: u64,
    pub kind: Kind,
    pub state: State,
    pub bump: u8,
}

/// Up to `ACTIVITY_PAGE` activity records of one account, at `[b"activity", owner, page]`.
/// Record `i` is entry address `entries[i % ACTIVITY_PAGE]` in page `i / ACTIVITY_PAGE`.
///
/// A transaction names every account before it is signed, and an account has a fixed
/// size. A page keeps the next record's address the same for 32 records, so a count
/// that the client read before signing goes stale only when another write crosses a
/// page boundary. Pages do not let writes run in parallel: every write to an account's
/// activity also writes its profile, so they take turns on that profile's write lock.
#[account]
#[derive(InitSpace)]
pub struct Activity {
    pub entries: [Pubkey; ACTIVITY_PAGE as usize],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum Kind {
    Transfer,
    Request,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum State {
    Pending,
    Paid,
    Declined,
}
