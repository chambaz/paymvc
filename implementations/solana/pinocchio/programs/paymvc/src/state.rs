//! Account layouts. Each account starts with a 1-byte discriminator, then fixed fields.
//! Numbers are little-endian byte arrays, so every field has alignment 1 and the program
//! reads account data in place, without copies.

use codama_macros::{CodamaAccount, CodamaType};
use pinocchio::{
    account::{Ref, RefMut},
    error::ProgramError,
    AccountView, Address,
};

/// Activity records per activity account.
pub const ACTIVITY_PAGE: u64 = 32;
/// Registered owners per directory account.
pub const DIRECTORY_PAGE: u64 = 32;

/// An account layout that this program owns.
///
/// # Safety
///
/// The type is `#[repr(C)]` with alignment 1, and every byte pattern that this program
/// writes, including all zeros, is a valid value.
pub unsafe trait Layout: Sized {
    /// The first byte of the account data.
    const DISCRIMINATOR: u8;
    const LEN: usize = core::mem::size_of::<Self>();
}

/// Is `account` an account of type `T` that this program created? Fails when the
/// instruction already borrows the account mutably, for example when a caller passes the
/// same account twice.
pub fn is<T: Layout>(account: &AccountView) -> Result<bool, ProgramError> {
    Ok(account.owned_by(&crate::ID)
        && account.data_len() == T::LEN
        && account.try_borrow()?[0] == T::DISCRIMINATOR)
}

/// Borrows `account` as `T`. Only this program writes its accounts, so the owner and
/// discriminator prove that the data is a `T` that this program wrote.
pub fn load<T: Layout>(account: &AccountView) -> Result<Ref<'_, T>, ProgramError> {
    if !is::<T>(account)? {
        return Err(ProgramError::InvalidAccountData);
    }
    // SAFETY: `is` checked the length, and `Layout` guarantees alignment 1 and valid bytes.
    Ok(Ref::map(account.try_borrow()?, |data| unsafe {
        &*(data.as_ptr() as *const T)
    }))
}

/// Borrows `account` mutably as `T`. See [`load`].
pub fn load_mut<T: Layout>(account: &mut AccountView) -> Result<RefMut<'_, T>, ProgramError> {
    if !is::<T>(account)? {
        return Err(ProgramError::InvalidAccountData);
    }
    // SAFETY: as in `load`.
    Ok(RefMut::map(account.try_borrow_mut()?, |data| unsafe {
        &mut *(data.as_mut_ptr() as *mut T)
    }))
}

/// Writes the discriminator of a new account and borrows it as `T`. Use it only on an
/// account that this program has just created with `T::LEN` zeroed bytes.
pub(crate) fn init<T: Layout>(account: &mut AccountView) -> Result<RefMut<'_, T>, ProgramError> {
    {
        let mut data = account.try_borrow_mut()?;
        data[0] = T::DISCRIMINATOR;
    }
    load_mut(account)
}

/// The directory count, at `["directory"]`.
#[derive(CodamaAccount)]
#[codama(discriminator(field = "discriminator"))]
#[codama(seed(type = string(utf8), value = "directory"))]
#[repr(C)]
pub struct Directory {
    #[codama(default_value = 1)]
    pub discriminator: u8,
    #[codama(type = number(u64))]
    pub count: [u8; 8],
}

/// One per registered account, at `["profile", owner]`.
#[derive(CodamaAccount)]
#[codama(discriminator(field = "discriminator"))]
#[codama(seed(type = string(utf8), value = "profile"))]
#[codama(seed(name = "owner", type = public_key))]
#[repr(C)]
pub struct Profile {
    #[codama(default_value = 2)]
    pub discriminator: u8,
    pub owner: Address,
    /// The number of activity records, and the index of the next one.
    #[codama(type = number(u64))]
    pub activity_count: [u8; 8],
}

/// Up to `DIRECTORY_PAGE` registered owners, at `["members", page]`. Owner `i` is
/// `owners[i % DIRECTORY_PAGE]` in page `i / DIRECTORY_PAGE`, and never moves.
#[derive(CodamaAccount)]
#[codama(discriminator(field = "discriminator"))]
#[codama(seed(type = string(utf8), value = "members"))]
#[codama(seed(name = "page", type = number(u64)))]
#[repr(C)]
pub struct Members {
    #[codama(default_value = 3)]
    pub discriminator: u8,
    #[codama(type = number(u64))]
    pub page: [u8; 8],
    #[codama(type = array(public_key, count = 32))]
    pub owners: [Address; DIRECTORY_PAGE as usize],
}

/// One transfer or request, at `["entry", from, operation]`.
#[derive(CodamaAccount)]
#[codama(discriminator(field = "discriminator"))]
#[codama(seed(type = string(utf8), value = "entry"))]
#[codama(seed(name = "from", type = public_key))]
#[codama(seed(name = "operation", type = fixed_size(bytes, 32)))]
#[repr(C)]
pub struct Entry {
    #[codama(default_value = 4)]
    pub discriminator: u8,
    pub from: Address,
    pub to: Address,
    #[codama(type = fixed_size(bytes, 32))]
    pub operation: [u8; 32],
    #[codama(type = number(u64))]
    pub amount: [u8; 8],
    pub kind: Kind,
    pub state: State,
}

/// Up to `ACTIVITY_PAGE` activity records of one account, at `["activity", owner, page]`.
/// Record `i` is entry address `entries[i % ACTIVITY_PAGE]` in page `i / ACTIVITY_PAGE`.
///
/// A transaction names every account before it is signed, and an account has a fixed
/// size. A page keeps the next record's address the same for 32 records, so a count
/// that the client read before signing goes stale only when another write crosses a
/// page boundary. Pages do not let writes run in parallel: every write to an account's
/// activity also writes its profile, so they take turns on that profile's write lock.
#[derive(CodamaAccount)]
#[codama(discriminator(field = "discriminator"))]
#[codama(seed(type = string(utf8), value = "activity"))]
#[codama(seed(name = "owner", type = public_key))]
#[codama(seed(name = "page", type = number(u64)))]
#[repr(C)]
pub struct Activity {
    #[codama(default_value = 5)]
    pub discriminator: u8,
    pub owner: Address,
    #[codama(type = number(u64))]
    pub page: [u8; 8],
    #[codama(type = array(public_key, count = 32))]
    pub entries: [Address; ACTIVITY_PAGE as usize],
}

#[derive(CodamaType, Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Kind {
    Transfer,
    Request,
}

#[derive(CodamaType, Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum State {
    Pending,
    Paid,
    Declined,
}

// SAFETY: each type is `#[repr(C)]` of byte arrays, addresses, and `u8` enums whose
// zero value is valid. The program writes only valid `Kind` and `State` values.
unsafe impl Layout for Directory {
    const DISCRIMINATOR: u8 = 1;
}
unsafe impl Layout for Profile {
    const DISCRIMINATOR: u8 = 2;
}
unsafe impl Layout for Members {
    const DISCRIMINATOR: u8 = 3;
}
unsafe impl Layout for Entry {
    const DISCRIMINATOR: u8 = 4;
}
unsafe impl Layout for Activity {
    const DISCRIMINATOR: u8 = 5;
}

impl Directory {
    pub fn count(&self) -> u64 {
        u64::from_le_bytes(self.count)
    }
}
impl Profile {
    pub fn activity_count(&self) -> u64 {
        u64::from_le_bytes(self.activity_count)
    }
    /// Appends `entry` to this account's activity, in `page`, which holds the next index.
    pub fn add_activity(&mut self, page: &mut Activity, entry: &Address) {
        let index = self.activity_count();
        page.entries[(index % ACTIVITY_PAGE) as usize] = *entry;
        self.activity_count = (index + 1).to_le_bytes();
    }
}
impl Members {
    pub fn page(&self) -> u64 {
        u64::from_le_bytes(self.page)
    }
}
impl Entry {
    pub fn amount(&self) -> u64 {
        u64::from_le_bytes(self.amount)
    }
}
impl Activity {
    pub fn page(&self) -> u64 {
        u64::from_le_bytes(self.page)
    }
}

// The `Layout` safety argument needs alignment 1 and no padding. A field with a larger
// alignment, such as a `u64`, fails the build here.
const _: () = {
    use core::mem::{align_of, size_of};
    assert!(align_of::<Directory>() == 1 && size_of::<Directory>() == 9);
    assert!(align_of::<Profile>() == 1 && size_of::<Profile>() == 41);
    assert!(align_of::<Members>() == 1 && size_of::<Members>() == 1_033);
    assert!(align_of::<Entry>() == 1 && size_of::<Entry>() == 107);
    assert!(align_of::<Activity>() == 1 && size_of::<Activity>() == 1_065);
};
