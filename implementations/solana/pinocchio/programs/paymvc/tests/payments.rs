//! Runs the built SBF program in LiteSVM. Build it first with `npm run contracts:build`.

use litesvm::LiteSVM;
use paymvc::{
    error::PayError,
    state::{
        Activity, Directory, Entry, Kind, Layout, Members, Profile, State, ACTIVITY_PAGE,
        DIRECTORY_PAGE,
    },
    AUTHORITY, AUTHORITY_BUMP, DIRECTORY, DIRECTORY_BUMP, ID, MINT, MINT_BUMP,
};
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use solana_transaction_error::TransactionError;
use spl_associated_token_account_interface::{
    address::get_associated_token_address, instruction as ata,
};
use spl_token_interface::{instruction as token, state::Account as TokenAccount, ID as TOKEN_ID};

type Pubkey = pinocchio::Address;
const SYSTEM_ID: Pubkey = Pubkey::new_from_array([0; 32]);

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &ID).0
}
fn profile(owner: Pubkey) -> Pubkey {
    pda(&[b"profile", owner.as_ref()])
}
fn credits(owner: Pubkey) -> Pubkey {
    get_associated_token_address(&owner, &MINT)
}
fn entry(from: Pubkey, op: u8) -> Pubkey {
    pda(&[b"entry", from.as_ref(), &[op; 32]])
}
/// The activity page that holds record `index`.
fn activity(owner: Pubkey, index: u64) -> Pubkey {
    pda(&[
        b"activity",
        owner.as_ref(),
        &(index / ACTIVITY_PAGE).to_le_bytes(),
    ])
}
/// The directory page that holds index `index`.
fn members(index: u64) -> Pubkey {
    pda(&[b"members", &(index / DIRECTORY_PAGE).to_le_bytes()])
}
fn writable(pubkey: Pubkey) -> AccountMeta {
    AccountMeta::new(pubkey, false)
}
fn readonly(pubkey: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(pubkey, false)
}
fn signer(pubkey: Pubkey) -> AccountMeta {
    AccountMeta::new(pubkey, true)
}
/// Instruction data: the 1-byte discriminator, then the fixed arguments.
fn data(discriminator: u8, args: &[&[u8]]) -> Vec<u8> {
    let mut data = vec![discriminator];
    for arg in args {
        data.extend_from_slice(arg);
    }
    data
}
fn ix(data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
    Instruction {
        program_id: ID,
        accounts,
        data,
    }
}
/// The instruction error of a failed transaction.
fn error(result: Result<(), TransactionError>) -> InstructionError {
    match result {
        Err(TransactionError::InstructionError(_, error)) => error,
        other => panic!("expected an instruction error, got {other:?}"),
    }
}
fn pay(error: PayError) -> InstructionError {
    InstructionError::Custom(error as u32)
}
/// SPL Token's InsufficientFunds.
const INSUFFICIENT_FUNDS: InstructionError = InstructionError::Custom(1);

/// Reads account data as a program layout.
fn layout<T: Layout>(data: &[u8]) -> &T {
    assert_eq!(data.len(), T::LEN);
    assert_eq!(data[0], T::DISCRIMINATOR);
    // SAFETY: `Layout` types have alignment 1, and the program wrote the data.
    unsafe { &*(data.as_ptr() as *const T) }
}

struct Demo {
    svm: LiteSVM,
    people: [Keypair; 8],
}
impl Demo {
    /// Six registered users. The keys are fixed, so the compute units that the bump
    /// searches use are the same in every run.
    fn new() -> Self {
        let mut demo = Self::uninitialized();
        demo.run(0, demo.initialize_ix(0)).unwrap();
        for i in 0..6 {
            demo.register(i).unwrap();
        }
        demo
    }
    /// The program and eight funded users, before `initialize`.
    fn uninitialized() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(
            ID,
            &std::fs::read("../../target/deploy/paymvc.so")
                .expect("Run npm run contracts:build first"),
        )
        .unwrap();
        let people = std::array::from_fn(|i| Keypair::new_from_array([i as u8 + 1; 32]));
        for person in &people {
            svm.airdrop(&person.pubkey(), 2_000_000_000).unwrap();
        }
        Self { svm, people }
    }
    fn key(&self, i: usize) -> Pubkey {
        self.people[i].pubkey()
    }
    fn initialize_ix(&self, payer: usize) -> Instruction {
        ix(
            data(0, &[]),
            vec![
                signer(self.key(payer)),
                writable(DIRECTORY),
                writable(MINT),
                readonly(TOKEN_ID),
                readonly(SYSTEM_ID),
            ],
        )
    }
    /// Runs instructions that `actor` pays for, and that also need the signatures in `extra`.
    fn run_signed(
        &mut self,
        actor: usize,
        instructions: &[Instruction],
        extra: &[&Keypair],
    ) -> Result<u64, TransactionError> {
        // Distinct blockhashes let tests reach program checks instead of signature deduplication.
        self.svm.expire_blockhash();
        let msg = Message::new_with_blockhash(
            instructions,
            Some(&self.key(actor)),
            &self.svm.latest_blockhash(),
        );
        let mut signers = vec![&self.people[actor]];
        signers.extend_from_slice(extra);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &signers).unwrap();
        self.svm
            .send_transaction(tx)
            .map(|meta| meta.compute_units_consumed)
            .map_err(|e| e.err)
    }
    fn run(&mut self, actor: usize, instruction: Instruction) -> Result<(), TransactionError> {
        self.measure(actor, instruction).map(|_| ())
    }
    /// Runs one instruction and returns the compute units it used.
    fn measure(&mut self, actor: usize, instruction: Instruction) -> Result<u64, TransactionError> {
        self.run_signed(actor, &[instruction], &[])
    }
    fn data(&self, address: Pubkey) -> Option<Vec<u8>> {
        Some(self.svm.get_account(&address)?.data)
    }
    fn token(&self, address: Pubkey) -> Option<TokenAccount> {
        Some(TokenAccount::unpack(&self.data(address)?).unwrap())
    }
    fn balance(&self, i: usize) -> u64 {
        self.token(credits(self.key(i))).unwrap().amount
    }
    fn count(&self, i: usize) -> u64 {
        self.activity_count(self.key(i))
    }
    fn directory(&self) -> u64 {
        layout::<Directory>(&self.data(DIRECTORY).unwrap()).count()
    }
    fn page(&self, index: u64) -> Vec<Pubkey> {
        layout::<Members>(&self.data(members(index)).unwrap())
            .owners
            .to_vec()
    }
    /// The canonical `entry(from, operation)` read: an account that may not exist.
    fn entry(&self, from: usize, op: u8) -> Option<(Pubkey, Pubkey, [u8; 32], u64, Kind, State)> {
        let data = self.data(entry(self.key(from), op))?;
        let e = layout::<Entry>(&data);
        Some((e.from, e.to, e.operation, e.amount(), e.kind, e.state))
    }
    fn state(&self, from: usize, op: u8) -> State {
        self.entry(from, op).unwrap().5
    }
    /// The canonical `activity(account, before, limit)` read, as the client does it:
    /// entry addresses with history index < `before`, newest first.
    fn activity(&self, owner: usize, before: u64, limit: u64) -> Vec<Pubkey> {
        (before.saturating_sub(limit)..before)
            .rev()
            .map(|index| {
                let data = self.data(activity(self.key(owner), index)).unwrap();
                layout::<Activity>(&data).entries[(index % ACTIVITY_PAGE) as usize]
            })
            .collect()
    }
    /// The activity count of any address. Unregistered addresses have none.
    fn activity_count(&self, owner: Pubkey) -> u64 {
        self.data(profile(owner))
            .map_or(0, |data| layout::<Profile>(&data).activity_count())
    }

    fn register_ix(&self, i: usize) -> Instruction {
        self.register_for(self.key(i))
    }
    fn register_for(&self, owner: Pubkey) -> Instruction {
        ix(
            data(1, &[]),
            vec![
                signer(owner),
                writable(profile(owner)),
                writable(DIRECTORY),
                writable(members(self.directory())),
                writable(MINT),
                readonly(AUTHORITY),
                writable(credits(owner)),
                readonly(TOKEN_ID),
                readonly(SYSTEM_ID),
            ],
        )
    }
    /// The instruction that creates `owner`'s credit account, paid by `payer`, when it is missing.
    fn create_credits(&self, payer: Pubkey, owner: Pubkey) -> Instruction {
        ata::create_associated_token_account_idempotent(&payer, &owner, &MINT, &TOKEN_ID)
    }
    /// Registration, as the client sends it: the credit account first, in the same transaction.
    fn register(&mut self, i: usize) -> Result<(), TransactionError> {
        let key = self.key(i);
        let instructions = [self.create_credits(key, key), self.register_ix(i)];
        self.run_signed(i, &instructions, &[]).map(|_| ())
    }
    fn send_ix(&self, from: usize, to: usize, op: u8, amount: u64) -> Instruction {
        let (from, to) = (self.key(from), self.key(to));
        ix(
            data(2, &[to.as_ref(), &amount.to_le_bytes(), &[op; 32]]),
            vec![
                signer(from),
                writable(profile(from)),
                writable(profile(to)),
                writable(entry(from, op)),
                writable(activity(from, self.activity_count(from))),
                writable(activity(to, self.activity_count(to))),
                writable(credits(from)),
                writable(credits(to)),
                readonly(TOKEN_ID),
                readonly(SYSTEM_ID),
            ],
        )
    }
    fn send(
        &mut self,
        from: usize,
        to: usize,
        op: u8,
        amount: u64,
    ) -> Result<(), TransactionError> {
        self.run(from, self.send_ix(from, to, op, amount))
    }
    fn request_ix(&self, from: usize, payer: usize, op: u8, amount: u64) -> Instruction {
        let (from, payer) = (self.key(from), self.key(payer));
        ix(
            data(3, &[payer.as_ref(), &amount.to_le_bytes(), &[op; 32]]),
            vec![
                signer(from),
                writable(profile(from)),
                writable(profile(payer)),
                writable(entry(from, op)),
                writable(activity(from, self.activity_count(from))),
                writable(activity(payer, self.activity_count(payer))),
                readonly(SYSTEM_ID),
            ],
        )
    }
    fn request(
        &mut self,
        from: usize,
        payer: usize,
        op: u8,
        amount: u64,
    ) -> Result<(), TransactionError> {
        self.run(from, self.request_ix(from, payer, op, amount))
    }
    fn approve_ix(&self, payer: usize, from: usize, op: u8) -> Instruction {
        let (payer, from) = (self.key(payer), self.key(from));
        ix(
            data(4, &[from.as_ref(), &[op; 32]]),
            vec![
                AccountMeta::new_readonly(payer, true),
                writable(entry(from, op)),
                writable(credits(payer)),
                writable(credits(from)),
                readonly(TOKEN_ID),
            ],
        )
    }
    fn approve(&mut self, payer: usize, from: usize, op: u8) -> Result<(), TransactionError> {
        self.run(payer, self.approve_ix(payer, from, op))
    }
    fn decline_ix(&self, payer: usize, from: usize, op: u8) -> Instruction {
        let (payer, from) = (self.key(payer), self.key(from));
        ix(
            data(5, &[from.as_ref(), &[op; 32]]),
            vec![
                AccountMeta::new_readonly(payer, true),
                writable(entry(from, op)),
            ],
        )
    }
    fn decline(&mut self, payer: usize, from: usize, op: u8) -> Result<(), TransactionError> {
        self.run(payer, self.decline_ix(payer, from, op))
    }
    fn transfer(&mut self, from: usize, to: Pubkey, amount: u64) -> Result<(), TransactionError> {
        let external = token::transfer_checked(
            &TOKEN_ID,
            &credits(self.key(from)),
            &MINT,
            &to,
            &self.key(from),
            &[],
            amount,
            0,
        )
        .unwrap();
        self.run(from, external)
    }
    /// Empties and closes `owner`'s credit account.
    fn close_credits(&mut self, owner: usize) {
        let sink = credits(self.key(7));
        let create = self.create_credits(self.key(owner), self.key(7));
        self.run(owner, create).unwrap();
        let balance = self.balance(owner);
        self.transfer(owner, sink, balance).unwrap();
        let close = token::close_account(
            &TOKEN_ID,
            &credits(self.key(owner)),
            &self.key(owner),
            &self.key(owner),
            &[],
        )
        .unwrap();
        self.run(owner, close).unwrap();
        assert!(self.svm.get_account(&credits(self.key(owner))).is_none());
    }
}

#[test]
fn canonical_scenario_preserves_real_balances_and_activity() {
    let mut d = Demo::new();
    d.send(0, 1, 1, 7).unwrap();
    assert_eq!((d.balance(0), d.balance(1)), (93, 107));
    d.request(1, 0, 2, 20).unwrap();
    d.approve(0, 1, 2).unwrap();
    d.request(1, 0, 3, 5).unwrap();
    d.decline(0, 1, 3).unwrap();
    d.request(0, 1, 4, 9).unwrap();
    d.approve(1, 0, 4).unwrap();
    assert_eq!((d.balance(0), d.balance(1)), (82, 118));
    assert_eq!((d.count(0), d.count(1)), (4, 4));
    assert_eq!((0..6).map(|i| d.balance(i)).sum::<u64>(), 600);
    assert_eq!(
        d.activity(0, 4, 50),
        [
            entry(d.key(0), 4),
            entry(d.key(1), 3),
            entry(d.key(1), 2),
            entry(d.key(0), 1)
        ]
    );
}

#[test]
fn entries_have_the_canonical_shape() {
    let mut d = Demo::new();
    assert!(d.entry(0, 1).is_none());
    d.send(0, 1, 1, 7).unwrap();
    d.request(0, 1, 2, 9).unwrap();
    let (from, to, operation, amount, kind, state) = d.entry(0, 1).unwrap();
    assert_eq!((from, to), (d.key(0), d.key(1)));
    assert_eq!((operation, amount), ([1; 32], 7));
    assert_eq!((kind, state), (Kind::Transfer, State::Paid));
    let (from, to, _, amount, kind, state) = d.entry(0, 2).unwrap();
    assert_eq!((from, to, amount), (d.key(0), d.key(1), 9));
    assert_eq!((kind, state), (Kind::Request, State::Pending));
}

#[test]
fn registration_cannot_repeat_allocation() {
    let mut d = Demo::new();
    assert_eq!(error(d.register(0)), pay(PayError::AlreadyRegistered));
    assert_eq!(d.balance(0), 100);
    assert_eq!(d.directory(), 6);
    for (index, owner) in d.page(0).into_iter().take(6).enumerate() {
        assert_eq!(owner, d.key(index));
    }
}

#[test]
fn registration_does_not_move_existing_directory_entries() {
    let mut d = Demo::new();
    let before = d.page(0);
    d.register(6).unwrap();
    let after = d.page(0);
    assert_eq!(after[..6], before[..6]);
    assert_eq!(after[6], d.key(6));
    assert_eq!(d.directory(), 7);
}

#[test]
fn registrations_prepared_from_one_read_land_within_a_directory_page() {
    let mut d = Demo::new();
    // Two owners build registrations from the same directory count.
    let first = [d.create_credits(d.key(6), d.key(6)), d.register_ix(6)];
    let second = [d.create_credits(d.key(7), d.key(7)), d.register_ix(7)];
    d.run_signed(6, &first, &[]).unwrap();
    d.run_signed(7, &second, &[]).unwrap();
    assert_eq!(d.directory(), 8);
    let page = d.page(0);
    assert_eq!((page[6], page[7]), (d.key(6), d.key(7)));
    assert_eq!((d.balance(6), d.balance(7)), (100, 100));
}

#[test]
fn a_stale_directory_page_fails_only_across_a_page_boundary() {
    let mut d = Demo::new();
    let extra: Vec<Keypair> = (0..DIRECTORY_PAGE - 6).map(|_| Keypair::new()).collect();
    // Fill the first page up to its last slot with other owners.
    let fill = |d: &mut Demo, person: &Keypair| {
        let key = person.pubkey();
        d.svm.airdrop(&key, 1_000_000_000).unwrap();
        d.svm.expire_blockhash();
        let instructions = [d.create_credits(key, key), d.register_for(key)];
        let msg = Message::new_with_blockhash(&instructions, Some(&key), &d.svm.latest_blockhash());
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[person]).unwrap();
        d.svm.send_transaction(tx).unwrap();
    };
    for person in &extra[..extra.len() - 1] {
        fill(&mut d, person);
    }
    assert_eq!(d.directory(), DIRECTORY_PAGE - 1);
    let stale = [d.create_credits(d.key(6), d.key(6)), d.register_ix(6)];
    // This registration takes the page's last slot, so the next one goes to the next page.
    fill(&mut d, extra.last().unwrap());
    assert_eq!(
        error(d.run_signed(6, &stale, &[]).map(|_| ())),
        InstructionError::InvalidSeeds
    );
    assert!(d.svm.get_account(&profile(d.key(6))).is_none());
    d.register(6).unwrap();
    assert_eq!(d.page(DIRECTORY_PAGE)[0], d.key(6));
    assert_eq!(d.directory(), DIRECTORY_PAGE + 1);
}

#[test]
fn registration_requires_the_owners_signature() {
    let mut d = Demo::new();
    let create = d.create_credits(d.key(7), d.key(6));
    d.run(7, create).unwrap();
    let mut instruction = d.register_ix(6);
    instruction.accounts[0].is_signer = false;
    assert_eq!(
        error(d.run(7, instruction)),
        InstructionError::MissingRequiredSignature
    );
    assert_eq!(d.directory(), 6);
    assert!(d.svm.get_account(&profile(d.key(6))).is_none());
}

#[test]
fn registration_needs_the_owners_credit_account() {
    let mut d = Demo::new();
    // Without the credit account, registration fails and allocates nothing.
    assert_eq!(
        error(d.run(6, d.register_ix(6))),
        InstructionError::InvalidAccountOwner
    );
    // Another owner's credit account cannot receive the allocation.
    let mut instruction = d.register_ix(6);
    instruction.accounts[6].pubkey = credits(d.key(0));
    assert_eq!(
        error(d.run(6, instruction)),
        InstructionError::InvalidAccountData
    );
    assert!(d.svm.get_account(&profile(d.key(6))).is_none());
    assert_eq!((d.directory(), d.balance(0)), (6, 100));
}

#[test]
fn duplicate_operation_cannot_pay_or_request_twice() {
    let mut d = Demo::new();
    d.send(0, 1, 1, 10).unwrap();
    assert_eq!(error(d.send(0, 1, 1, 10)), pay(PayError::OperationUsed));
    assert_eq!(error(d.request(0, 2, 1, 50)), pay(PayError::OperationUsed));
    assert_eq!(d.balance(0), 90);
    assert_eq!(d.count(0), 1);
    // Operation IDs are scoped to the sender, so another sender can use the same ID.
    d.send(1, 0, 1, 10).unwrap();
}

#[test]
fn zero_operation_is_rejected_without_changing_balances() {
    let mut d = Demo::new();
    assert_eq!(error(d.send(0, 1, 0, 10)), pay(PayError::InvalidOperation));
    assert_eq!(
        error(d.request(0, 1, 0, 10)),
        pay(PayError::InvalidOperation)
    );
    assert_eq!(d.balance(0), 100);
    assert_eq!(d.count(0), 0);
    assert!(d.entry(0, 0).is_none());
}

#[test]
fn operation_of_the_wrong_length_is_rejected() {
    let mut d = Demo::new();
    // Each instruction's data has one fixed length, so a short or long operation is rejected.
    let mut short = d.send_ix(0, 1, 1, 10);
    short.data.pop();
    assert_eq!(
        error(d.run(0, short)),
        InstructionError::InvalidInstructionData
    );
    let mut long = d.request_ix(0, 1, 1, 10);
    long.data.push(1);
    assert_eq!(
        error(d.run(0, long)),
        InstructionError::InvalidInstructionData
    );
    assert_eq!(d.balance(0), 100);
    assert!(d.entry(0, 1).is_none());
}

#[test]
fn invalid_amounts_and_insufficient_funds_roll_back_records() {
    let mut d = Demo::new();
    for amount in [0, 1_000_001, u64::MAX] {
        assert_eq!(error(d.send(0, 1, 1, amount)), pay(PayError::InvalidAmount));
        assert_eq!(
            error(d.request(0, 1, 1, amount)),
            pay(PayError::InvalidAmount)
        );
    }
    assert_eq!(error(d.send(0, 1, 1, 101)), INSUFFICIENT_FUNDS);
    assert!(d.entry(0, 1).is_none());
    assert_eq!((d.balance(0), d.balance(1)), (100, 100));
    assert_eq!((d.count(0), d.count(1)), (0, 0));
}

#[test]
fn amounts_of_one_and_one_million_are_accepted() {
    let mut d = Demo::new();
    d.send(0, 1, 1, 1).unwrap();
    assert_eq!((d.balance(0), d.balance(1)), (99, 101));
    // Nobody holds 1,000,000 credits, so a request checks the upper bound.
    d.request(0, 1, 2, 1_000_000).unwrap();
    assert_eq!(d.entry(0, 2).unwrap().3, 1_000_000);
}

#[test]
fn self_payments_and_substituted_token_accounts_fail() {
    let mut d = Demo::new();
    assert_eq!(
        error(d.send(0, 0, 1, 1)),
        pay(PayError::InvalidParticipants)
    );
    assert_eq!(
        error(d.request(0, 0, 1, 1)),
        pay(PayError::InvalidParticipants)
    );
    // Another user's credit account in place of the recipient's.
    let mut instruction = d.send_ix(0, 1, 1, 5);
    instruction.accounts[7].pubkey = credits(d.key(2));
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    // Another user's credit account in place of the sender's.
    let mut instruction = d.send_ix(0, 1, 1, 5);
    instruction.accounts[6].pubkey = credits(d.key(2));
    assert_eq!(
        error(d.run(0, instruction)),
        InstructionError::InvalidAccountData
    );
    assert_eq!(d.balance(2), 100);
    assert_eq!(d.count(0), 0);
}

#[test]
fn unregistered_participants_are_rejected() {
    let mut d = Demo::new();
    // The other participant's profile account does not exist.
    assert_eq!(error(d.send(0, 7, 1, 10)), pay(PayError::NotRegistered));
    assert_eq!(error(d.request(0, 7, 1, 10)), pay(PayError::NotRegistered));
    assert_eq!(error(d.send(7, 0, 1, 10)), pay(PayError::NotRegistered));
    assert_eq!(error(d.request(7, 0, 1, 10)), pay(PayError::NotRegistered));
    assert_eq!(d.count(0), 0);
    // The token itself still allows transfers to unregistered accounts.
    let create = d.create_credits(d.key(7), d.key(7));
    d.run(7, create).unwrap();
    let outsider = credits(d.key(7));
    d.transfer(0, outsider, 5).unwrap();
    assert_eq!(d.balance(0), 95);
    assert_eq!(d.count(0), 0);
    assert!(d.svm.get_account(&profile(d.key(7))).is_none());
    assert_eq!(d.token(outsider).unwrap().amount, 5);
}

#[test]
fn another_signer_cannot_create_entries_for_the_owner() {
    let mut d = Demo::new();
    for mut instruction in [d.send_ix(0, 1, 1, 10), d.request_ix(0, 1, 1, 10)] {
        // An attacker cannot remove the required owner's signature from the account metas.
        instruction.accounts[0].is_signer = false;
        assert_eq!(
            error(d.run(2, instruction)),
            InstructionError::MissingRequiredSignature
        );
    }
    assert_eq!(d.balance(0), 100);
    assert_eq!(d.count(0), 0);
    assert!(d.entry(0, 1).is_none());
}

#[test]
fn resolving_a_request_requires_the_payers_signature() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 20).unwrap();
    for mut instruction in [d.approve_ix(0, 1, 1), d.decline_ix(0, 1, 1)] {
        // Keep the real payer's address. Only the unrelated fee payer signs.
        assert_eq!(instruction.accounts[0].pubkey, d.key(0));
        instruction.accounts[0].is_signer = false;
        assert_eq!(
            error(d.run(2, instruction)),
            InstructionError::MissingRequiredSignature
        );
        assert!(d.state(1, 1) == State::Pending);
        assert_eq!((d.balance(0), d.balance(1)), (100, 100));
        assert_eq!((d.count(0), d.count(1)), (1, 1));
        for owner in [0, 1] {
            assert_eq!(d.activity(owner, 1, 1), [entry(d.key(1), 1)]);
        }
    }
}

#[test]
fn only_the_intended_payer_can_approve_or_decline() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 20).unwrap();
    assert_eq!(error(d.approve(2, 1, 1)), pay(PayError::Unauthorized));
    assert_eq!(error(d.decline(2, 1, 1)), pay(PayError::Unauthorized));
    // The requester cannot resolve its own request either.
    assert_eq!(error(d.approve(1, 1, 1)), pay(PayError::Unauthorized));
    assert_eq!(error(d.decline(1, 1, 1)), pay(PayError::Unauthorized));
    assert_eq!(d.state(1, 1), State::Pending);
    assert_eq!(d.balance(2), 100);
}

#[test]
fn paid_and_declined_are_final() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 20).unwrap();
    d.approve(0, 1, 1).unwrap();
    assert_eq!(error(d.approve(0, 1, 1)), pay(PayError::NotPending));
    assert_eq!(error(d.decline(0, 1, 1)), pay(PayError::NotPending));
    assert_eq!(d.state(1, 1), State::Paid);
    assert_eq!((d.balance(0), d.balance(1)), (80, 120));
    d.request(1, 0, 2, 30).unwrap();
    d.decline(0, 1, 2).unwrap();
    assert_eq!(error(d.approve(0, 1, 2)), pay(PayError::NotPending));
    assert_eq!(error(d.decline(0, 1, 2)), pay(PayError::NotPending));
    assert_eq!(d.state(1, 2), State::Declined);
    assert_eq!((d.balance(0), d.balance(1)), (80, 120));
    // A transfer is created Paid, so it cannot be approved again.
    d.send(1, 0, 3, 5).unwrap();
    assert_eq!(error(d.approve(0, 1, 3)), pay(PayError::NotPending));
    assert_eq!(error(d.decline(0, 1, 3)), pay(PayError::NotPending));
}

#[test]
fn missing_entries_are_not_found() {
    let mut d = Demo::new();
    assert!(d.entry(1, 9).is_none());
    assert_eq!(error(d.approve(0, 1, 9)), pay(PayError::NotFound));
    assert_eq!(error(d.decline(0, 1, 9)), pay(PayError::NotFound));
}

#[test]
fn insufficient_request_approval_stays_pending() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 101).unwrap();
    assert_eq!(error(d.approve(0, 1, 1)), INSUFFICIENT_FUNDS);
    assert_eq!(d.state(1, 1), State::Pending);
    assert_eq!((d.balance(0), d.balance(1)), (100, 100));
    assert_eq!((d.count(0), d.count(1)), (1, 1));
    for owner in [0, 1] {
        assert_eq!(d.activity(owner, 1, 1), [entry(d.key(1), 1)]);
    }
    d.decline(0, 1, 1).unwrap();
}

#[test]
fn decline_needs_no_token_accounts() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 10).unwrap();
    // The payer empties and closes its token account. Decline still works.
    d.close_credits(0);
    let instruction = d.decline_ix(0, 1, 1);
    // The payer and the entry.
    assert_eq!(instruction.accounts.len(), 2);
    d.run(0, instruction).unwrap();
    assert_eq!(d.state(1, 1), State::Declined);
    assert_eq!(d.balance(1), 100);
}

#[test]
fn distinct_requests_remain_distinct() {
    let mut d = Demo::new();
    d.request(0, 1, 1, 9).unwrap();
    d.request(0, 1, 2, 9).unwrap();
    assert_eq!(d.count(0), 2);
    assert_eq!(d.balance(0), 100);
    d.approve(1, 0, 1).unwrap();
    assert_eq!(d.state(0, 2), State::Pending);
    assert_eq!(d.balance(1), 91);
}

#[test]
fn external_token_transfer_changes_balance_without_app_activity() {
    let mut d = Demo::new();
    let to = credits(d.key(0));
    d.transfer(1, to, 3).unwrap();
    assert_eq!((d.balance(0), d.balance(1)), (103, 97));
    assert_eq!((d.count(0), d.count(1)), (0, 0));
}

#[test]
fn users_cannot_mint_extra_credits() {
    let mut d = Demo::new();
    let unauthorized =
        token::mint_to(&TOKEN_ID, &MINT, &credits(d.key(0)), &d.key(0), &[], 100).unwrap();
    assert!(d.run(0, unauthorized).is_err());
    assert_eq!(d.balance(0), 100);
}

#[test]
fn activity_indexes_remain_ordered_across_the_page_boundary() {
    let mut d = Demo::new();
    for op in 1..=51 {
        d.request(0, 1, op, 1).unwrap();
    }
    d.approve(1, 0, 1).unwrap();
    assert_eq!(d.count(0), 51);
    let first = d.activity(0, 51, 50);
    let second = d.activity(0, 51 - first.len() as u64, 50);
    let all: Vec<_> = first.into_iter().chain(second).collect();
    let expected: Vec<_> = (1..=51).rev().map(|op| entry(d.key(0), op)).collect();
    assert_eq!(all, expected);
}

#[test]
fn absolute_activity_cursor_is_stable_when_a_record_lands_between_pages() {
    let mut d = Demo::new();
    for op in 1..=3 {
        d.send(0, 1, op, 1).unwrap();
    }
    let first = d.activity(0, d.count(0), 2);
    assert_eq!(first, [entry(d.key(0), 3), entry(d.key(0), 2)]);
    // A new record lands between the two reads.
    d.request(1, 0, 4, 1).unwrap();
    let second = d.activity(0, 3 - first.len() as u64, 2);
    assert_eq!(second, [entry(d.key(0), 1)]);
    // The new record is at the head of the next fresh read.
    assert_eq!(d.activity(0, d.count(0), 1), [entry(d.key(1), 4)]);
}

#[test]
fn initialize_creates_a_fixed_supply_mint_once() {
    let mut d = Demo::new();
    let mint = spl_token_interface::state::Mint::unpack(&d.data(MINT).unwrap()).unwrap();
    assert_eq!(mint.decimals, 0);
    assert_eq!(Option::<Pubkey>::from(mint.mint_authority), Some(AUTHORITY));
    assert!(Option::<Pubkey>::from(mint.freeze_authority).is_none());
    assert_eq!(mint.supply, 600);
    assert_eq!(
        error(d.run(1, d.initialize_ix(1))),
        InstructionError::AccountAlreadyInitialized
    );
    assert_eq!(d.directory(), 6);
}

#[test]
fn approval_pays_only_the_requesters_token_account() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 20).unwrap();
    let mut instruction = d.approve_ix(0, 1, 1);
    // `from_credits` must be the requester's associated token account.
    instruction.accounts[3].pubkey = credits(d.key(2));
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    assert_eq!(d.state(1, 1), State::Pending);
    assert_eq!((d.balance(0), d.balance(2)), (100, 100));
}

#[test]
fn profiles_and_mints_cannot_be_substituted() {
    let mut d = Demo::new();
    let mut instruction = d.send_ix(0, 1, 1, 5);
    // Another user's profile in place of the sender's.
    instruction.accounts[1].pubkey = profile(d.key(2));
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    // A mint that the sender controls, with its own token accounts.
    let fake = Keypair::new();
    let rent = d.svm.minimum_balance_for_rent_exemption(82);
    let (owner, payee) = (d.key(0), d.key(1));
    let ata = |wallet: &Pubkey| get_associated_token_address(wallet, &fake.pubkey());
    let create_ata = |wallet: &Pubkey| {
        ata::create_associated_token_account(&owner, wallet, &fake.pubkey(), &TOKEN_ID)
    };
    let setup = [
        solana_system_interface::instruction::create_account(
            &owner,
            &fake.pubkey(),
            rent,
            82,
            &TOKEN_ID,
        ),
        token::initialize_mint2(&TOKEN_ID, &fake.pubkey(), &owner, None, 0).unwrap(),
        create_ata(&owner),
        create_ata(&payee),
        token::mint_to(&TOKEN_ID, &fake.pubkey(), &ata(&owner), &owner, &[], 100).unwrap(),
    ];
    d.run_signed(0, &setup, &[&fake]).unwrap();
    let mut instruction = d.send_ix(0, 1, 1, 5);
    instruction.accounts[6].pubkey = ata(&owner);
    instruction.accounts[7].pubkey = ata(&payee);
    assert_eq!(
        error(d.run(0, instruction)),
        InstructionError::InvalidAccountData
    );
    // The fake mint cannot receive a registration either.
    let mut instruction = d.register_ix(6);
    instruction.accounts[4].pubkey = fake.pubkey();
    assert_eq!(error(d.run(6, instruction)), InstructionError::InvalidSeeds);
    assert!(d.entry(0, 1).is_none());
    assert_eq!((d.balance(0), d.balance(1), d.count(0)), (100, 100, 0));
}

#[test]
fn payments_prepared_from_one_read_land_within_an_activity_page() {
    let mut d = Demo::new();
    // Two senders build payments to the same recipient from the same activity count.
    let first = d.send_ix(0, 2, 1, 5);
    let second = d.send_ix(1, 2, 1, 5);
    d.run(0, first).unwrap();
    d.run(1, second).unwrap();
    assert_eq!(d.count(2), 2);
    assert_eq!(
        d.activity(2, 2, 2),
        [entry(d.key(1), 1), entry(d.key(0), 1)]
    );
}

#[test]
fn a_stale_activity_page_fails_only_across_a_page_boundary() {
    let mut d = Demo::new();
    for op in 1..ACTIVITY_PAGE as u8 {
        d.request(0, 2, op, 1).unwrap();
    }
    let stale = d.send_ix(1, 2, 1, 5);
    // This record fills the recipient's first page, so the next one goes to the second page.
    d.request(3, 2, 1, 1).unwrap();
    assert_eq!(error(d.run(1, stale)), InstructionError::InvalidSeeds);
    assert_eq!(d.balance(1), 100);
    d.send(1, 2, 1, 5).unwrap();
    assert_eq!(d.count(2), ACTIVITY_PAGE + 1);
    assert_eq!(
        d.activity(2, ACTIVITY_PAGE + 1, 2),
        [entry(d.key(1), 1), entry(d.key(3), 1)]
    );
}

#[test]
fn approval_needs_the_requesters_credit_account() {
    let mut d = Demo::new();
    d.request(1, 0, 1, 20).unwrap();
    // The requester empties and closes its credit account before the approval.
    d.close_credits(1);
    assert_eq!(
        error(d.approve(0, 1, 1)),
        InstructionError::InvalidAccountOwner
    );
    // The client adds an idempotent create before the approval, as here.
    let create = d.create_credits(d.key(0), d.key(1));
    d.run_signed(0, &[create, d.approve_ix(0, 1, 1)], &[])
        .unwrap();
    assert_eq!(d.state(1, 1), State::Paid);
    assert_eq!((d.balance(0), d.balance(1)), (80, 20));
}

// The checks that the program writes itself, instead of a framework.

#[test]
fn fixed_addresses_use_their_canonical_bumps() {
    for (seed, address, bump) in [
        (&b"directory"[..], DIRECTORY, DIRECTORY_BUMP),
        (b"mint", MINT, MINT_BUMP),
        (b"authority", AUTHORITY, AUTHORITY_BUMP),
    ] {
        assert_eq!(Pubkey::find_program_address(&[seed], &ID), (address, bump));
    }
}

#[test]
fn new_accounts_must_use_the_canonical_bump() {
    let mut d = Demo::new();
    // A valid PDA of the same seeds with a lower bump. Accepting it would allow a second
    // profile, and a second allocation, for the same owner.
    let owner = d.key(6);
    let (_, canonical) = Pubkey::find_program_address(&[b"profile", owner.as_ref()], &ID);
    let other = (0..canonical)
        .rev()
        .find_map(|bump| {
            Pubkey::create_program_address(&[b"profile", owner.as_ref(), &[bump]], &ID).ok()
        })
        .unwrap();
    let mut instruction = d.register_ix(6);
    instruction.accounts[1].pubkey = other;
    let instructions = [d.create_credits(owner, owner), instruction];
    assert_eq!(
        error(d.run_signed(6, &instructions, &[]).map(|_| ())),
        InstructionError::InvalidSeeds
    );
    assert!(d.svm.get_account(&other).is_none());
    assert_eq!(d.directory(), 6);
}

#[test]
fn pre_funded_addresses_can_still_be_created() {
    // Anyone can send lamports to an address before the program creates its account:
    // less than its rent, or all of it.
    let mut d = Demo::uninitialized();
    let little = d.svm.minimum_balance_for_rent_exemption(0);
    let full = d.svm.minimum_balance_for_rent_exemption(Directory::LEN);
    d.svm.airdrop(&DIRECTORY, full).unwrap();
    d.svm.airdrop(&MINT, little).unwrap();
    d.run(0, d.initialize_ix(0)).unwrap();
    for i in 0..6 {
        d.register(i).unwrap();
    }
    let full = d.svm.minimum_balance_for_rent_exemption(Profile::LEN);
    d.svm.airdrop(&profile(d.key(6)), full).unwrap();
    d.svm.airdrop(&entry(d.key(0), 1), little).unwrap();
    let full = d.svm.minimum_balance_for_rent_exemption(Activity::LEN);
    d.svm.airdrop(&activity(d.key(6), 0), full).unwrap();
    d.register(6).unwrap();
    d.send(0, 6, 1, 5).unwrap();
    assert_eq!((d.balance(6), d.count(6), d.directory()), (105, 1, 7));
}

#[test]
fn a_delegate_cannot_pay_with_the_owners_credits() {
    let mut d = Demo::new();
    // User 2 makes user 0 a delegate of its credit account. SPL Token would let user 0
    // move those credits, so only the program's owner check keeps payments to the
    // payer's own credits.
    let delegate = token::approve(
        &TOKEN_ID,
        &credits(d.key(2)),
        &d.key(0),
        &d.key(2),
        &[],
        100,
    )
    .unwrap();
    d.run(2, delegate).unwrap();
    let mut instruction = d.send_ix(0, 1, 1, 5);
    instruction.accounts[6].pubkey = credits(d.key(2));
    assert_eq!(
        error(d.run(0, instruction)),
        InstructionError::InvalidAccountData
    );
    d.request(1, 0, 2, 5).unwrap();
    let mut instruction = d.approve_ix(0, 1, 2);
    instruction.accounts[2].pubkey = credits(d.key(2));
    assert_eq!(
        error(d.run(0, instruction)),
        InstructionError::InvalidAccountData
    );
    assert_eq!(d.state(1, 2), State::Pending);
    assert_eq!((d.balance(0), d.balance(1), d.balance(2)), (100, 100, 100));
}

#[test]
fn accounts_of_the_wrong_type_or_owner_are_rejected() {
    let mut d = Demo::new();
    d.send(0, 1, 1, 5).unwrap();
    // An entry in place of the recipient's profile: the discriminator differs.
    let mut instruction = d.send_ix(0, 2, 2, 5);
    instruction.accounts[2].pubkey = entry(d.key(0), 1);
    instruction.data[1..33].copy_from_slice(entry(d.key(0), 1).as_ref());
    assert_eq!(error(d.run(0, instruction)), pay(PayError::NotRegistered));
    // A token account in place of the sender's profile: another program owns it.
    let mut instruction = d.send_ix(0, 1, 2, 5);
    instruction.accounts[1].pubkey = credits(d.key(0));
    assert_eq!(error(d.run(0, instruction)), pay(PayError::NotRegistered));
    // Another user's activity page in place of the sender's.
    let mut instruction = d.send_ix(0, 1, 2, 5);
    instruction.accounts[4].pubkey = activity(d.key(1), 0);
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    // Another entry in place of the one that the arguments name.
    d.request(1, 0, 3, 5).unwrap();
    d.request(2, 0, 3, 5).unwrap();
    let mut instruction = d.approve_ix(0, 1, 3);
    instruction.accounts[1].pubkey = entry(d.key(2), 3);
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    assert_eq!(
        (d.state(1, 3), d.state(2, 3)),
        (State::Pending, State::Pending)
    );
    assert_eq!((d.balance(0), d.count(0)), (95, 3));
}

#[test]
fn payments_reach_only_the_recipients_associated_token_account() {
    let mut d = Demo::new();
    // Anyone can create another token account of the demo mint, owned by the recipient.
    // The app shows only the associated token account, so a payment to the other account
    // would show as Paid with no change in balance.
    let side = Keypair::new();
    let rent = d.svm.minimum_balance_for_rent_exemption(TokenAccount::LEN);
    let setup = [
        solana_system_interface::instruction::create_account(
            &d.key(0),
            &side.pubkey(),
            rent,
            TokenAccount::LEN as u64,
            &TOKEN_ID,
        ),
        token::initialize_account3(&TOKEN_ID, &side.pubkey(), &MINT, &d.key(1)).unwrap(),
    ];
    d.run_signed(0, &setup, &[&side]).unwrap();
    assert_eq!(d.token(side.pubkey()).unwrap().owner, d.key(1));
    let mut instruction = d.send_ix(0, 1, 1, 5);
    instruction.accounts[7].pubkey = side.pubkey();
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    d.request(1, 0, 2, 5).unwrap();
    let mut instruction = d.approve_ix(0, 1, 2);
    instruction.accounts[3].pubkey = side.pubkey();
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    assert_eq!(d.state(1, 2), State::Pending);
    assert!(d.entry(0, 1).is_none());
    assert_eq!((d.balance(0), d.balance(1)), (100, 100));
}

#[test]
fn another_users_accounts_are_the_wrong_accounts() {
    let mut d = Demo::new();
    // Another owner's profile is the wrong account, not a second registration.
    let mut instruction = d.register_ix(6);
    instruction.accounts[1].pubkey = profile(d.key(0));
    let instructions = [d.create_credits(d.key(6), d.key(6)), instruction];
    assert_eq!(
        error(d.run_signed(6, &instructions, &[]).map(|_| ())),
        InstructionError::InvalidSeeds
    );
    // Only the program's mint authority can mint.
    let mut instruction = d.register_ix(6);
    instruction.accounts[5].pubkey = d.key(6);
    let instructions = [d.create_credits(d.key(6), d.key(6)), instruction];
    assert_eq!(
        error(d.run_signed(6, &instructions, &[]).map(|_| ())),
        InstructionError::InvalidSeeds
    );
    assert_eq!(d.directory(), 6);
    // Another sender's entry is the wrong account, not a reused operation ID.
    d.send(1, 0, 1, 5).unwrap();
    let mut instruction = d.send_ix(0, 1, 1, 5);
    instruction.accounts[3].pubkey = entry(d.key(1), 1);
    assert_eq!(error(d.run(0, instruction)), InstructionError::InvalidSeeds);
    // One account passed twice cannot be borrowed twice.
    for (twice, first) in [(2, 1), (5, 4)] {
        let mut instruction = d.send_ix(0, 1, 2, 5);
        instruction.accounts[twice].pubkey = instruction.accounts[first].pubkey;
        assert_eq!(
            error(d.run(0, instruction)),
            InstructionError::AccountBorrowFailed
        );
    }
    assert_eq!((d.balance(0), d.count(0)), (105, 1));
}

#[test]
fn instructions_stay_well_below_the_compute_limit() {
    // Regression bounds, about 1.5 times the measured use. Creating an account or checking
    // an associated token address searches for a canonical bump at about 1,500 units per
    // try, so the cost depends on the keys; the demo keys are fixed. `send` here creates
    // the entry and both participants' first activity pages, and checks the recipient's
    // token address.
    let mut d = Demo::new();
    let create = d.create_credits(d.key(6), d.key(6));
    d.run(6, create).unwrap();
    let used = [
        ("register", d.measure(6, d.register_ix(6)), 16_000),
        ("send", d.measure(0, d.send_ix(0, 1, 1, 5)), 32_000),
        ("request", d.measure(1, d.request_ix(1, 0, 2, 5)), 15_000),
        ("approve", d.measure(0, d.approve_ix(0, 1, 2)), 9_000),
        ("request", d.measure(1, d.request_ix(1, 0, 3, 5)), 15_000),
        ("decline", d.measure(0, d.decline_ix(0, 1, 3)), 500),
    ];
    for (name, units, limit) in used {
        let units = units.unwrap_or_else(|e| panic!("{name} failed: {e:?}"));
        println!("{name}: {units} compute units");
        assert!(
            units < limit,
            "{name} used {units} of {limit} compute units"
        );
    }
}
