//! The instruction interface. The enum describes each instruction's accounts and
//! arguments for the Codama IDL; the program reads the arguments with the parsers below.
//! Instruction data is a 1-byte discriminator (the variant index), then the arguments.

use codama_macros::CodamaInstructions;
use pinocchio::{error::ProgramError, Address};

#[derive(CodamaInstructions)]
#[repr(u8)]
pub enum Instruction {
    /// Create the directory and the demo mint. No caller receives mint authority.
    #[codama(account(name = "payer", signer, writable))]
    #[codama(account(name = "directory", writable, default_value = pda("directory", [])))]
    #[codama(account(name = "mint", writable))]
    #[codama(account(name = "token_program", default_value = program("token")))]
    #[codama(account(name = "system_program", default_value = program("system")))]
    Initialize,

    /// The caller registers itself: one profile, one directory entry, and 100 credits.
    /// `credits` is a token account of the demo mint that the caller owns.
    #[codama(account(name = "owner", signer, writable))]
    #[codama(account(name = "profile", writable, default_value = pda("profile", [seed("owner", account("owner"))])))]
    #[codama(account(name = "directory", writable, default_value = pda("directory", [])))]
    #[codama(account(name = "members", writable))]
    #[codama(account(name = "mint", writable))]
    #[codama(account(name = "authority"))]
    #[codama(account(name = "credits", writable))]
    #[codama(account(name = "token_program", default_value = program("token")))]
    #[codama(account(name = "system_program", default_value = program("system")))]
    Register,

    /// The caller pays `to`. The entry is created Paid, and the credits move in the same
    /// instruction.
    #[codama(account(name = "from", signer, writable))]
    #[codama(account(name = "from_profile", writable, default_value = pda("profile", [seed("owner", account("from"))])))]
    #[codama(account(name = "to_profile", writable, default_value = pda("profile", [seed("owner", argument("to"))])))]
    #[codama(account(name = "entry", writable, default_value = pda("entry", [seed("from", account("from")), seed("operation", argument("operation"))])))]
    #[codama(account(name = "from_activity", writable))]
    #[codama(account(name = "to_activity", writable))]
    #[codama(account(name = "from_credits", writable))]
    #[codama(account(name = "to_credits", writable))]
    #[codama(account(name = "token_program", default_value = program("token")))]
    #[codama(account(name = "system_program", default_value = program("system")))]
    Send {
        to: Address,
        amount: u64,
        #[codama(type = fixed_size(bytes, 32))]
        operation: [u8; 32],
    },

    /// The caller asks `payer` for credits. The entry is created Pending and reserves no
    /// funds.
    #[codama(account(name = "from", signer, writable))]
    #[codama(account(name = "from_profile", writable, default_value = pda("profile", [seed("owner", account("from"))])))]
    #[codama(account(name = "payer_profile", writable, default_value = pda("profile", [seed("owner", argument("payer"))])))]
    #[codama(account(name = "entry", writable, default_value = pda("entry", [seed("from", account("from")), seed("operation", argument("operation"))])))]
    #[codama(account(name = "from_activity", writable))]
    #[codama(account(name = "payer_activity", writable))]
    #[codama(account(name = "system_program", default_value = program("system")))]
    Request {
        payer: Address,
        amount: u64,
        #[codama(type = fixed_size(bytes, 32))]
        operation: [u8; 32],
    },

    /// The intended payer pays a Pending request. If the transfer fails, the request
    /// stays Pending.
    #[codama(account(name = "payer", signer))]
    #[codama(account(name = "entry", writable, default_value = pda("entry", [seed("from", argument("from")), seed("operation", argument("operation"))])))]
    #[codama(account(name = "payer_credits", writable))]
    #[codama(account(name = "from_credits", writable))]
    #[codama(account(name = "token_program", default_value = program("token")))]
    Approve {
        from: Address,
        #[codama(type = fixed_size(bytes, 32))]
        operation: [u8; 32],
    },

    /// The intended payer declines a Pending request. No credits move, so it takes no
    /// token accounts.
    #[codama(account(name = "payer", signer))]
    #[codama(account(name = "entry", writable, default_value = pda("entry", [seed("from", argument("from")), seed("operation", argument("operation"))])))]
    Decline {
        from: Address,
        #[codama(type = fixed_size(bytes, 32))]
        operation: [u8; 32],
    },
}

/// The arguments of `send` and `request`: the other participant, the amount, and the
/// operation ID.
pub struct Payment {
    pub counterparty: Address,
    pub amount: u64,
    pub operation: [u8; 32],
}

/// The arguments of `approve` and `decline`: the requester and the operation ID.
pub struct Resolution {
    pub from: Address,
    pub operation: [u8; 32],
}

/// Reads `N` bytes at `at`. The callers check the total length first.
fn bytes<const N: usize>(data: &[u8], at: usize) -> [u8; N] {
    let mut out = [0; N];
    out.copy_from_slice(&data[at..at + N]);
    out
}

impl Payment {
    pub fn parse(data: &[u8]) -> Result<Self, ProgramError> {
        if data.len() != 72 {
            return Err(ProgramError::InvalidInstructionData);
        }
        Ok(Self {
            counterparty: Address::new_from_array(bytes(data, 0)),
            amount: u64::from_le_bytes(bytes(data, 32)),
            operation: bytes(data, 40),
        })
    }
}

impl Resolution {
    pub fn parse(data: &[u8]) -> Result<Self, ProgramError> {
        if data.len() != 64 {
            return Err(ProgramError::InvalidInstructionData);
        }
        Ok(Self {
            from: Address::new_from_array(bytes(data, 0)),
            operation: bytes(data, 32),
        })
    }
}
