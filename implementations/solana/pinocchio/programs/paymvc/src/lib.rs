//! PayMVC on Solana, without a framework. See the README for the account model and the
//! checks that each instruction does.
#![no_std]

use instructions::{Payment, Resolution};
use pinocchio::{address::declare_id, error::ProgramError, AccountView, Address, ProgramResult};

pub mod error;
pub mod instructions;
pub mod processor;
pub mod state;

declare_id!("7tpbJdRZCmVDRSYdTrtsJxSWWHZponxcKNb2RWokYPPw");

/// The canonical bumps of the three fixed PDAs. A test checks each one against
/// `find_program_address`, so a new program address fails the tests until they match.
pub const DIRECTORY_BUMP: u8 = 255;
pub const MINT_BUMP: u8 = 255;
pub const AUTHORITY_BUMP: u8 = 255;

/// The directory count, at `["directory"]`.
pub const DIRECTORY: Address =
    Address::derive_address_const(&[b"directory"], Some(DIRECTORY_BUMP), &ID);
/// The demo mint, at `["mint"]`.
pub const MINT: Address = Address::derive_address_const(&[b"mint"], Some(MINT_BUMP), &ID);
/// The mint authority, at `["authority"]`. It holds no data; only `register` signs for it.
pub const AUTHORITY: Address =
    Address::derive_address_const(&[b"authority"], Some(AUTHORITY_BUMP), &ID);

#[cfg(not(feature = "no-entrypoint"))]
mod entrypoint {
    // The largest instruction, `send`, takes 10 accounts. Extra accounts are ignored.
    pinocchio::program_entrypoint!(super::process_instruction, 16);
    pinocchio::no_allocator!();
    pinocchio::nostd_panic_handler!();

    solana_security_txt::security_txt! {
        name: "PayMVC",
        project_url: "https://paymvc.com",
        contacts: "link:https://github.com/chambaz/paymvc/security/advisories/new",
        policy: "https://github.com/chambaz/paymvc/blob/main/SECURITY.md",
        source_code: "https://github.com/chambaz/paymvc"
    }
}

/// Reads the 1-byte discriminator, then runs the instruction with its arguments.
pub fn process_instruction(
    _program_id: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    let (discriminator, args) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let no_args = || {
        if args.is_empty() {
            Ok(())
        } else {
            Err(ProgramError::InvalidInstructionData)
        }
    };
    match discriminator {
        0 => no_args().and_then(|()| processor::initialize(accounts)),
        1 => no_args().and_then(|()| processor::register(accounts)),
        2 => processor::send(accounts, Payment::parse(args)?),
        3 => processor::request(accounts, Payment::parse(args)?),
        4 => processor::approve(accounts, Resolution::parse(args)?),
        5 => processor::decline(accounts, Resolution::parse(args)?),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}
