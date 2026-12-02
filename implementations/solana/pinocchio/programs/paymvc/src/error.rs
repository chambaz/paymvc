use codama_macros::CodamaErrors;
use pinocchio::error::ProgramError;

/// The canonical PayMVC errors. The codes start at 6000, so they cannot be confused with
/// the small codes of SPL Token and the System Program, which a CPI failure reports at
/// the same instruction. The canonical `InvalidPage` is absent: there is no read
/// instruction, so no instruction takes a page limit.
#[derive(CodamaErrors, Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum PayError {
    #[codama(error(message = "This account is already registered."))]
    AlreadyRegistered = 6000,
    #[codama(error(message = "A participant is not registered."))]
    NotRegistered,
    #[codama(error(message = "Choose a different registered account."))]
    InvalidParticipants,
    #[codama(error(message = "Use a whole amount from 1 to 1,000,000."))]
    InvalidAmount,
    #[codama(error(message = "Use a nonzero operation ID."))]
    InvalidOperation,
    #[codama(error(message = "This sender already used this operation ID."))]
    OperationUsed,
    #[codama(error(message = "No entry has this sender and operation ID."))]
    NotFound,
    #[codama(error(message = "Only the intended payer can approve or decline this request."))]
    Unauthorized,
    #[codama(error(message = "This request is not pending."))]
    NotPending,
}

impl From<PayError> for ProgramError {
    fn from(error: PayError) -> Self {
        ProgramError::Custom(error as u32)
    }
}
