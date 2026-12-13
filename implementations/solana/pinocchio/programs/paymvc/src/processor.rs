//! The instruction handlers. A framework would check the accounts before the handler
//! runs; here each handler checks them itself, in this order:
//!
//! 1. Signers, and the arguments that need no accounts.
//! 2. Program accounts: the owner and discriminator prove that this program wrote the
//!    data, and the stored identity fields (owner, page, sender, operation ID) prove
//!    which account it is. No address is derived again.
//! 3. New program accounts: the address must be the canonical PDA of its seeds. The
//!    canonical bump makes the address unique, so an existing account blocks a second one.
//! 4. Token accounts: the token program owns them, and they hold the demo mint and
//!    belong to the expected owner. A payment's recipient account must also be the
//!    recipient's associated token account, the account whose balance the app shows.

use crate::{
    error::PayError,
    instructions::{Payment, Resolution},
    state::{
        self, init, load_mut, Activity, Directory, Entry, Kind, Layout, Members, Profile, State,
        ACTIVITY_PAGE, DIRECTORY_PAGE,
    },
    AUTHORITY_BUMP, DIRECTORY, ID, MINT, MINT_BUMP,
};
use pinocchio::{
    account::RefMut,
    cpi::{Seed, Signer},
    error::ProgramError,
    AccountView, Address, ProgramResult,
};
use pinocchio_system::instructions::CreateAccountAllowPrefund;
use pinocchio_token::{
    instructions::{InitializeMint2, MintTo, Transfer},
    state::Account as TokenAccount,
};

/// Credits that each registration allocates.
const ALLOCATION: u64 = 100;
/// The largest amount of one payment or request.
const MAX_AMOUNT: u64 = 1_000_000;
/// The packed size of an SPL Token mint.
const MINT_LEN: u64 = 82;

/// Creates the account at `address`, owned by `owner`, and signs for it with `seeds` and
/// `bump`. The account may already hold lamports: anyone can send lamports to an address,
/// so a plain create would let them block it.
fn create(
    payer: &AccountView,
    account: &AccountView,
    space: u64,
    owner: &Address,
    seeds: &[&[u8]],
    bump: u8,
) -> ProgramResult {
    let bump = [bump];
    let signer: [Seed; 4] =
        core::array::from_fn(|i| Seed::from(seeds.get(i).copied().unwrap_or(&bump)));
    CreateAccountAllowPrefund::with_minimum_balance(payer, account, space, owner, None)?
        .invoke_signed(&[Signer::from(&signer[..=seeds.len()])])
}

/// Creates a program account of type `T` at the canonical PDA of `seeds`.
fn create_pda<'a, T: Layout>(
    payer: &AccountView,
    account: &'a mut AccountView,
    seeds: &[&[u8]],
) -> Result<RefMut<'a, T>, ProgramError> {
    let (address, bump) = Address::find_program_address(seeds, &ID);
    if account.address() != &address {
        return Err(ProgramError::InvalidSeeds);
    }
    create(payer, account, T::LEN as u64, &ID, seeds, bump)?;
    init(account)
}

/// Borrows the profile of `owner`. A missing profile means that `owner` is not registered.
fn profile<'a>(
    account: &'a mut AccountView,
    owner: &Address,
) -> Result<RefMut<'a, Profile>, ProgramError> {
    if !state::is::<Profile>(account)? {
        return Err(PayError::NotRegistered.into());
    }
    let profile = load_mut::<Profile>(account)?;
    if &profile.owner != owner {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(profile)
}

/// Borrows the activity page of `owner` that holds record `index`. The record that
/// starts a page creates it, paid by `payer`.
fn activity<'a>(
    payer: &AccountView,
    account: &'a mut AccountView,
    owner: &Address,
    index: u64,
) -> Result<RefMut<'a, Activity>, ProgramError> {
    let page = index / ACTIVITY_PAGE;
    if !account.owned_by(&ID) {
        let seeds: &[&[u8]] = &[b"activity", owner.as_ref(), &page.to_le_bytes()];
        let mut activity = create_pda::<Activity>(payer, account, seeds)?;
        activity.owner = *owner;
        activity.page = page.to_le_bytes();
    }
    let activity = load_mut::<Activity>(account)?;
    // A count that another transaction moved across a page boundary names a full page.
    if &activity.owner != owner || activity.page() != page {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(activity)
}

/// Borrows the directory page that holds directory index `index`. The registration that
/// starts a page creates it, paid by `payer`.
fn members<'a>(
    payer: &AccountView,
    account: &'a mut AccountView,
    index: u64,
) -> Result<RefMut<'a, Members>, ProgramError> {
    let page = index / DIRECTORY_PAGE;
    if !account.owned_by(&ID) {
        let seeds: &[&[u8]] = &[b"members", &page.to_le_bytes()];
        create_pda::<Members>(payer, account, seeds)?.page = page.to_le_bytes();
    }
    let members = load_mut::<Members>(account)?;
    if members.page() != page {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(members)
}

/// The Associated Token Account program.
mod associated_token {
    pinocchio::address::declare_id!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
}

/// Checks that `account` is a token account of the demo mint that `owner` owns. A payer
/// can pay from any such account: only the payer's own credits move.
fn credits(account: &AccountView, owner: &Address) -> ProgramResult {
    if !account.owned_by(&pinocchio_token::ID) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let token = TokenAccount::from_account_view(account)?;
    if token.mint() != &MINT || token.owner() != owner {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

/// Checks that `account` is `owner`'s associated token account of the demo mint. Credits
/// that a payment sends to any other account of `owner` would not show in the app, which
/// reads only this one.
fn receiving_credits(account: &AccountView, owner: &Address) -> ProgramResult {
    let seeds: &[&[u8]] = &[owner.as_ref(), pinocchio_token::ID.as_ref(), MINT.as_ref()];
    if account.address() != &Address::find_program_address(seeds, &associated_token::ID).0 {
        return Err(ProgramError::InvalidSeeds);
    }
    // SPL Token lets an owner hand an account to someone else, so check the owner too.
    credits(account, owner)
}

fn signer(account: &AccountView) -> ProgramResult {
    if !account.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    Ok(())
}

/// Creates the directory and the demo mint, once.
pub fn initialize(accounts: &mut [AccountView]) -> ProgramResult {
    let [payer, directory, mint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    signer(payer)?;
    if directory.owned_by(&ID) {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    if directory.address() != &DIRECTORY || mint.address() != &MINT {
        return Err(ProgramError::InvalidSeeds);
    }
    create_pda::<Directory>(payer, directory, &[b"directory"])?;
    create(
        payer,
        mint,
        MINT_LEN,
        &pinocchio_token::ID,
        &[b"mint"],
        MINT_BUMP,
    )?;
    // The mint authority is a PDA with no data. Only `register` signs for it.
    InitializeMint2::new(mint, 0, &crate::AUTHORITY, None).invoke()
}

/// The caller registers itself: one profile, one directory entry, and 100 credits.
pub fn register(accounts: &mut [AccountView]) -> ProgramResult {
    let [owner, profile, directory, members_page, mint, authority, token, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    signer(owner)?;
    let key = *owner.address();
    if state::is::<Profile>(profile)? {
        // Another owner's profile is the wrong account, not a second registration.
        return Err(if state::load::<Profile>(profile)?.owner == key {
            PayError::AlreadyRegistered.into()
        } else {
            ProgramError::InvalidSeeds
        });
    }
    if directory.address() != &DIRECTORY
        || mint.address() != &MINT
        || authority.address() != &crate::AUTHORITY
    {
        return Err(ProgramError::InvalidSeeds);
    }
    credits(token, &key)?;
    create_pda::<Profile>(owner, profile, &[b"profile", key.as_ref()])?.owner = key;
    let mut directory = load_mut::<Directory>(directory)?;
    let index = directory.count();
    members(owner, members_page, index)?.owners[(index % DIRECTORY_PAGE) as usize] = key;
    directory.count = (index + 1).to_le_bytes();
    MintTo::new(mint, token, authority, ALLOCATION).invoke_signed(&[Signer::from(&[
        Seed::from(b"authority"),
        Seed::from(&[AUTHORITY_BUMP]),
    ])])
}

/// Checks the arguments of a new entry.
fn validate(payment: &Payment, from: &Address) -> ProgramResult {
    if payment.operation == [0; 32] {
        return Err(PayError::InvalidOperation.into());
    }
    if !(1..=MAX_AMOUNT).contains(&payment.amount) {
        return Err(PayError::InvalidAmount.into());
    }
    if &payment.counterparty == from {
        return Err(PayError::InvalidParticipants.into());
    }
    Ok(())
}

/// Creates the entry of a transfer or request, and adds it to both participants' activity.
/// `accounts` starts with the sender, the two profiles, the entry, and the two activity
/// pages.
fn create_entry(accounts: &mut [AccountView], payment: &Payment, kind: Kind) -> ProgramResult {
    let [from, from_profile, to_profile, entry, from_page, to_page, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    signer(from)?;
    let key = *from.address();
    validate(payment, &key)?;
    let mut from_profile = profile(from_profile, &key)?;
    let mut to_profile = profile(to_profile, &payment.counterparty)?;
    if state::is::<Entry>(entry)? {
        // Another sender's or another operation's entry is the wrong account.
        let existing = state::load::<Entry>(entry)?;
        return Err(
            if existing.from == key && existing.operation == payment.operation {
                PayError::OperationUsed.into()
            } else {
                ProgramError::InvalidSeeds
            },
        );
    }
    let address = *entry.address();
    let seeds: &[&[u8]] = &[b"entry", key.as_ref(), &payment.operation];
    let mut entry = create_pda::<Entry>(from, entry, seeds)?;
    entry.from = key;
    entry.to = payment.counterparty;
    entry.operation = payment.operation;
    entry.amount = payment.amount.to_le_bytes();
    entry.kind = kind;
    entry.state = match kind {
        Kind::Transfer => State::Paid,
        Kind::Request => State::Pending,
    };
    let mut page = activity(from, from_page, &key, from_profile.activity_count())?;
    from_profile.add_activity(&mut page, &address);
    let index = to_profile.activity_count();
    let mut page = activity(from, to_page, &payment.counterparty, index)?;
    to_profile.add_activity(&mut page, &address);
    Ok(())
}

/// The caller pays `to`. The entry is created Paid, and the credits move in the same
/// instruction.
pub fn send(accounts: &mut [AccountView], payment: Payment) -> ProgramResult {
    create_entry(accounts, &payment, Kind::Transfer)?;
    let [from, _, _, _, _, _, from_credits, to_credits, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    credits(from_credits, from.address())?;
    receiving_credits(to_credits, &payment.counterparty)?;
    // The token program fails the whole instruction when `from` holds too few credits.
    Transfer::new(from_credits, to_credits, from, payment.amount).invoke()
}

/// The caller asks `payer` for credits. The entry is created Pending and reserves no funds.
pub fn request(accounts: &mut [AccountView], payment: Payment) -> ProgramResult {
    create_entry(accounts, &payment, Kind::Request)
}

/// Borrows the Pending request that `payer` may resolve.
fn pending<'a>(
    payer: &AccountView,
    entry: &'a mut AccountView,
    resolution: &Resolution,
) -> Result<RefMut<'a, Entry>, ProgramError> {
    signer(payer)?;
    if !state::is::<Entry>(entry)? {
        return Err(PayError::NotFound.into());
    }
    let entry = load_mut::<Entry>(entry)?;
    // The entry's identity is its sender and operation ID.
    if entry.from != resolution.from || entry.operation != resolution.operation {
        return Err(ProgramError::InvalidSeeds);
    }
    if &entry.to != payer.address() {
        return Err(PayError::Unauthorized.into());
    }
    if entry.kind != Kind::Request || entry.state != State::Pending {
        return Err(PayError::NotPending.into());
    }
    Ok(entry)
}

/// The intended payer pays a Pending request. If the transfer fails, the request stays
/// Pending.
pub fn approve(accounts: &mut [AccountView], resolution: Resolution) -> ProgramResult {
    let [payer, entry, payer_credits, from_credits, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mut entry = pending(payer, entry, &resolution)?;
    credits(payer_credits, payer.address())?;
    receiving_credits(from_credits, &entry.from)?;
    Transfer::new(payer_credits, from_credits, payer, entry.amount()).invoke()?;
    entry.state = State::Paid;
    Ok(())
}

/// The intended payer declines a Pending request. No credits move.
pub fn decline(accounts: &mut [AccountView], resolution: Resolution) -> ProgramResult {
    let [payer, entry, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    pending(payer, entry, &resolution)?.state = State::Declined;
    Ok(())
}
