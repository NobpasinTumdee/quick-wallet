/**
 * Quick Wallet — Google Apps Script REST API
 * ===========================================================================
 * Replaces the local Node/Express backend. The Google Sheet is the database;
 * this script is the only thing that touches it.
 *
 * ---------------------------------------------------------------------------
 * DEPLOYMENT
 * ---------------------------------------------------------------------------
 * 1. Open your spreadsheet → Extensions → Apps Script. Paste this file in.
 * 2. Project Settings → Script Properties, add:
 *      SESSION_SECRET   any long random string (signs session tokens)
 *      ADMIN_SECRET     any long random string (guards auth.resetPassword)
 *    If SPREADSHEET_ID below is left empty the script uses the spreadsheet it
 *    is bound to, which is what you want for a container-bound script.
 * 3. Deploy → New deployment → Web app
 *      Execute as:      Me
 *      Who has access:  Anyone
 *    "Anyone" is required — the frontend calls this without a Google login.
 *    Copy the /exec URL into frontend/.env.local as VITE_GAS_WEB_APP_URL.
 * 4. Run `setup()` once from the editor to accept the permission prompt and
 *    verify every sheet/header is present.
 *
 * ---------------------------------------------------------------------------
 * WHY THE ODD REQUEST SHAPE
 * ---------------------------------------------------------------------------
 * A browser sends a CORS preflight (OPTIONS) for any request that isn't
 * "simple", and Apps Script cannot answer OPTIONS. So:
 *   - POSTs use Content-Type: text/plain;charset=utf-8 with a JSON string body,
 *     which keeps them simple. doPost parses e.postData.contents itself.
 *   - No custom headers, ever. The session token travels in the query string
 *     (GET) or inside the JSON body (POST) instead of an Authorization header.
 *   - Everything non-GET (create/update/delete) is tunnelled through POST with
 *     a `method` field, because PATCH/DELETE would also preflight.
 *
 * ---------------------------------------------------------------------------
 * RESPONSES
 * ---------------------------------------------------------------------------
 * Apps Script always answers HTTP 200, so the real status rides in the body:
 *      success -> { "ok": true,  "data": ... }
 *      failure -> { "ok": false, "status": 404, "code": "NOT_FOUND",
 *                   "error": "human readable" }
 * The React client turns ok:false into a thrown ApiError.
 * ===========================================================================
 */

/** Leave empty for a container-bound script; set an ID to target another file. */
var SPREADSHEET_ID = '';

/** Password hashing cost. Each iteration is one HMAC-SHA256 in Apps Script,
 *  which is far slower than native crypto — 1500 keeps login under ~1s. */
var PBKDF2_ITERATIONS = 1500;

/** Session lifetime. */
var TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/* =========================================================================
 * Schema — must match the headers in your migrated sheets exactly.
 * ========================================================================= */

var SHEETS = {
  Users: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'username', header: 'Username', type: 'string' },
      { key: 'displayName', header: 'Display Name', type: 'string' },
      { key: 'salt', header: 'Salt', type: 'string' },
      { key: 'passwordHash', header: 'Password Hash', type: 'string' },
      { key: 'active', header: 'Active', type: 'boolean' },
      { key: 'createdAt', header: 'Created At', type: 'date' }
    ]
  },
  Wallets: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'name', header: 'Name', type: 'string' },
      { key: 'mode', header: 'Mode', type: 'string' },
      { key: 'kind', header: 'Kind', type: 'string' },
      { key: 'currency', header: 'Currency', type: 'string' },
      { key: 'openingBalance', header: 'Opening Balance', type: 'number' },
      { key: 'color', header: 'Color', type: 'string' },
      { key: 'icon', header: 'Icon', type: 'string' },
      { key: 'archived', header: 'Archived', type: 'boolean' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      /* ---- Credit card fields, appended after createdAt on purpose ----
         insertRow_/updateRow_ write columns positionally in schema order, so a
         new column is only safe at the end, where createMissingSheets() also
         appends its header. Every one of these coerces to 0 or '' for a row
         written before they existed, which is what makes the upgrade seamless:
         walletType_() reads an empty `type` as 'CASH', so every wallet already
         in the sheet keeps behaving exactly as it did.

         `type` is a coarser cut than the existing `kind`: kind is a label the
         user picks for the card ("bank", "ewallet"), type is what the balance
         maths has to know. They are kept in sync on write — kind 'credit'
         implies type 'CREDIT' and vice versa — so neither can drift. */
      { key: 'type', header: 'Type', type: 'string' },
      { key: 'creditLimit', header: 'Credit Limit', type: 'number' },
      /* Day of month the statement closes / falls due, 1-31. 0 means unset,
         which the client reads as "this card has no billing cycle yet". A day
         past the end of a short month is clamped, never overflowed — see
         cycleDayInMonth() in lib/creditMath.ts. */
      { key: 'statementDate', header: 'Statement Day', type: 'number' },
      { key: 'dueDate', header: 'Due Day', type: 'number' },
      /* Percent, so 1.5 means 1.5% back. Purely informational — no cashback
         transaction is ever written automatically, because the issuer decides
         the real figure and a guess in the ledger is worse than no figure. */
      { key: 'cashbackRate', header: 'Cashback Rate %', type: 'number' },
      /* User-defined copyable details (account number, PromptPay, card
         details…) as JSON: {"v":1,"fields":[{id,label,value,kind,masked,show,copy}]}.
         Text, so the JSON is stored exactly as written. Appended last for the
         positional writes, and added to an existing sheet by
         ensureColumns_('Wallets'). Read and written only through
         walletFieldsOut_ / parseWalletFields_; returned only by the wallets.*
         actions, never by the dashboard, widgets or the Data explorer. */
      { key: 'fields', header: 'Fields', type: 'text' }
    ]
  },
  Transactions: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'walletId', header: 'Wallet ID', type: 'string' },
      { key: 'toWalletId', header: 'To Wallet ID', type: 'string' },
      { key: 'type', header: 'Type', type: 'string' },
      { key: 'amount', header: 'Amount', type: 'number' },
      { key: 'category', header: 'Category', type: 'string' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'date', header: 'Date', type: 'datekey' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      /* ---- 0% installment plans ----
         A plan is n ordinary Transaction rows sharing one group id, one per
         monthly chunk, dated a month apart. Nothing about the existing ledger
         changes: each row is a normal expense that lands in its own month, so
         `monthExpense` and budget progress count one chunk per month rather
         than the whole purchase up front, while the card's balance — which
         sums every row regardless of date — correctly shows the full amount
         still owed to the bank.

         Empty on every row that is not part of a plan, which is all of them
         until someone creates one. */
      { key: 'installmentGroupId', header: 'Installment Group ID', type: 'string' },
      /* "3/10" — human-readable on purpose, because this column is read in the
         sheet as often as it is read by code, and a bare index would need the
         group's length fetched to mean anything. */
      { key: 'installmentIndex', header: 'Installment Index', type: 'string' },
      /* Where a row came from when it was not typed into the app:
         "widget:<token name>" for a home-screen widget or shortcut. Empty for
         every row the app writes. Text, so a token name starting with "=" or
         "+" is stored as typed. Appended last for the positional writes. */
      { key: 'source', header: 'Source', type: 'text' }
    ]
  },
  Investments: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'walletId', header: 'Wallet ID', type: 'string' },
      { key: 'symbol', header: 'Symbol', type: 'string' },
      { key: 'quantity', header: 'Quantity', type: 'number' },
      { key: 'buyPrice', header: 'Buy Price', type: 'number' },
      { key: 'fees', header: 'Fees', type: 'number' },
      { key: 'buyDate', header: 'Buy Date', type: 'datekey' },
      { key: 'tags', header: 'Tags', type: 'string' },
      { key: 'status', header: 'Status', type: 'string' },
      { key: 'sellPrice', header: 'Sell Price', type: 'number' },
      { key: 'sellDate', header: 'Sell Date', type: 'datekey' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' }
    ]
  },
  Budgets: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'period', header: 'Period', type: 'period' },
      { key: 'scope', header: 'Scope', type: 'string' },
      { key: 'targetId', header: 'Target ID', type: 'string' },
      { key: 'targetLabel', header: 'Target Label', type: 'string' },
      { key: 'mode', header: 'Mode', type: 'string' },
      { key: 'value', header: 'Value', type: 'number' },
      { key: 'baseIncome', header: 'Base Income', type: 'number' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' }
    ]
  },
  Subscriptions: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'name', header: 'Name', type: 'string' },
      { key: 'amount', header: 'Amount', type: 'number' },
      { key: 'walletId', header: 'Wallet ID', type: 'string' },
      { key: 'category', header: 'Category', type: 'string' },
      { key: 'frequency', header: 'Frequency', type: 'string' },
      /* datekey, not string: Sheets would otherwise parse "2026-09-01" into a
         Date and hand it back as a UTC ISO stamp — the same trap the Budgets
         Period column fell into. */
      { key: 'nextDueDate', header: 'Next Due Date', type: 'datekey' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      /* -------------------------------------------------------------------
         SHARED SUBSCRIPTIONS
         -------------------------------------------------------------------
         A template, not a bill. `isShared` says a payment should also raise a
         BillSplits row; `splitDetails` is who owes what on it, as
         `[{ personName, amount }]`.

         Nobody owes anything until the money has actually left the wallet, so
         nothing reads these two except `subscriptionsPay_`. Stored on the
         subscription rather than as a dormant BillSplits row because a bill
         that exists before its expense would show up in every outstanding
         total the app has. */
      { key: 'isShared', header: 'Is Shared', type: 'boolean' },
      { key: 'splitDetails', header: 'Split Details (JSON)', type: 'jsonlist' },
      /* Where the shares come back to, stamped onto each bill this
         subscription raises. Empty falls back to the paying wallet. */
      { key: 'splitWalletId', header: 'Split Repayment Wallet ID', type: 'string' }
    ]
  },
  Watchlist: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'symbol', header: 'Symbol', type: 'string' },
      { key: 'category', header: 'Category', type: 'string' },
      { key: 'targetPrice', header: 'Target Price', type: 'number' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' }
    ]
  },
  /**
   * A bill one person paid and several people owe a share of.
   *
   * -------------------------------------------------------------------------
   * WHY THE SHARES ARE ONE JSON CELL AND NOT THEIR OWN SHEET
   * -------------------------------------------------------------------------
   * A share has no life of its own: it is never queried across bills, never
   * reported on independently, and never outlives the bill it belongs to. A
   * `BillSplitShares` sheet would therefore cost an extra getDataRange() and a
   * billId filter on every read, to model a strict parent-child relationship
   * the parent already fully contains. Apps Script bills per Sheets call, so
   * that is the expensive shape, not the cheap one.
   *
   * The same reasoning the Settings sheet uses for its theme library.
   */
  BillSplits: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'title', header: 'Title', type: 'string' },
      { key: 'totalAmount', header: 'Total Amount', type: 'number' },
      /* The wallet that actually paid, and that every repayment returns to.
         Held on the bill rather than re-derived from the expense row, because
         the expense can be edited or deleted by the user from the Activity
         screen and the bill still has to know where the money came from. */
      { key: 'walletId', header: 'Wallet ID', type: 'string' },
      { key: 'note', header: 'Note', type: 'string' },
      /* [{ personName, amount, isPaid, repaymentTxId, payments?, writtenOff? }]
         — see parseSplits_ and shareState_. */
      { key: 'splitsJSON', header: 'Splits (JSON)', type: 'jsonlist' },
      /* 'open' | 'settled'. Derived on every write from the shares themselves,
         never set by the client: a status that can disagree with the rows it
         summarises is worse than no status at all. */
      { key: 'status', header: 'Status', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      /* -------------------------------------------------------------------
         NOT IN THE ORIGINAL SPEC, AND LOAD-BEARING
         -------------------------------------------------------------------
         The id of the expense Transaction written when the bill was created.
         Without it the bill is a dead end: nothing can delete the bill and its
         expense as one act, nothing can tell you which row on the Activity
         screen this bill produced, and a repayment has no way to prove it is
         returning money the same wallet actually spent. One string column is a
         cheap price for that. */
      { key: 'expenseTxId', header: 'Expense Tx ID', type: 'string' },
      /* -------------------------------------------------------------------
         WHERE REPAYMENTS LAND
         -------------------------------------------------------------------
         Money going out and money coming back do not have to use the same
         account: a dinner paid on a credit card is usually repaid in cash or
         by transfer, and booking those repayments back onto the card would
         report a card balance nobody has.

         Optional. Empty means "ask, defaulting to the wallet that paid",
         which is what every bill created before this column did anyway. */
      { key: 'defaultRepaymentWalletId', header: 'Repayment Wallet ID', type: 'string' }
    ]
  },
  Goals: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      /* Not in the original spec, and required. Every read in this script goes
         through `userRows_`, which scopes by this column; without it a goal
         would be visible to every profile in the workbook. */
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'title', header: 'Title', type: 'string' },
      { key: 'targetAmount', header: 'Target Amount', type: 'number' },
      /* The envelope's balance. Only ever moved by `goals.fund`, never written
         directly by the client — see the note there. */
      { key: 'savedAmount', header: 'Saved Amount', type: 'number' },
      /* Optional. `datekey`, not `date`: Sheets would parse a bare
         "2027-03-01" into a Date and hand it back as a UTC stamp, which is the
         trap the Subscriptions and Budgets columns already document. */
      { key: 'deadline', header: 'Deadline', type: 'datekey' },
      { key: 'color', header: 'Color', type: 'string' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      /* -------------------------------------------------------------------
         THE END OF A GOAL'S LIFE
         -------------------------------------------------------------------
         'active' | 'purchased'. Only `goals.purchase` ever writes it — never
         `goals.update`, for the same reason `savedAmount` is not patchable: a
         status that can be set without the expense behind it is a goal that
         claims to have been bought with no money having left.

         Blank means 'active'. Rows written before this column existed have no
         value, and `createMissingSheets()` appends the header without filling
         it in, so every read goes through `goalStatus_`. */
      { key: 'status', header: 'Status', type: 'string' },
      /* The id of the expense written when the goal was bought — the same
         reasoning as BillSplits' `expenseTxId` above. Without it the purchase
         is a dead end: nothing can show which row on the Activity screen this
         goal produced, and nothing could ever undo one as a single act. */
      { key: 'purchaseTxId', header: 'Purchase Tx ID', type: 'string' },
      /* `datekey`, not `date`: the same Sheets-parses-it-into-a-Date trap the
         deadline column documents. */
      { key: 'purchasedAt', header: 'Purchased At', type: 'datekey' },
      /* -------------------------------------------------------------------
         THE REVIEW — WAS IT WORTH IT
         -------------------------------------------------------------------
         Appended, like every column added after the first release, because
         `insertRow_` and `updateRow_` write *positionally*: a column inserted
         in the middle would shift every value in every existing row one cell
         to the right. Older rows simply have three blank cells here, which is
         why every read below tolerates an empty string.

         'SSS' | 'S' | 'A' | 'B' | 'C' | 'D', or blank for not yet rated. */
      { key: 'tier', header: 'Tier', type: 'string' },
      /* A JSON blob rather than six numeric columns.

         Six columns would be the usual advice, and it is wrong here: these
         numbers are never queried, summed or sorted by the sheet — they are
         read and written as one object, always together, by one screen. Six
         columns would mean six positional appends to get wrong, six headers
         to keep aligned, and a seventh the day a fourth category is added.
         The shape is `{ pre: {...}, post: {...} }`; `parseGoalRatings_` is the
         only thing that reads it, and it treats anything malformed as zeroes
         rather than throwing — a corrupt opinion must not make a goal
         unreadable. */
      { key: 'ratings', header: 'Ratings', type: 'string' },
      { key: 'reviewNote', header: 'Review Note', type: 'string' }
    ]
  },
  /**
   * Real borrowed money — a mortgage, a car loan, money from a friend.
   *
   * -----------------------------------------------------------------------
   * HOW THIS DIFFERS FROM Goals, WHICH IT OTHERWISE RESEMBLES
   * -----------------------------------------------------------------------
   * A goal is an envelope: `goals.fund` moves a number and no money leaves any
   * wallet, which is why that table owns no Transactions. A debt is the
   * opposite. `debts.pay` writes a real expense against a real wallet and only
   * then reduces the balance, so paying one makes the user genuinely poorer in
   * cash and genuinely less indebted, in one call.
   *
   * -----------------------------------------------------------------------
   * WHY NO INTEREST IS EVER ACCRUED HERE
   * -----------------------------------------------------------------------
   * `interestRateApr` is read, never applied. Nothing in this script runs on a
   * schedule — the same rule the Subscriptions section documents — so there is
   * no safe moment to capitalise a month's interest, and a script that only
   * accrues when someone happens to open the app would produce a balance that
   * depends on browsing habits. The lender's statement is the truth; the APR
   * here drives an *estimate* the user reads, and `debts.update` is how a real
   * statement figure gets in.
   */
  Debts: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      /* Same reason as Goals: every read goes through `userRows_`, which scopes
         on this column. Without it one profile's mortgage is visible to all. */
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'title', header: 'Title', type: 'string' },
      /* What was originally borrowed. Fixed at creation and only editable
         deliberately — it is the denominator of every progress figure. */
      { key: 'principalAmount', header: 'Principal Amount', type: 'number' },
      /* What is still owed. Moved only by `debts.pay`, never by a patch. */
      { key: 'currentBalance', header: 'Current Balance', type: 'number' },
      /* Annual percentage rate, as a percent: 6.5 means 6.5%. Percent rather
         than a 0.065 fraction because that is how every lender quotes it, and
         a field the user types into should not need converting in their head. */
      { key: 'interestRateApr', header: 'Interest Rate APR %', type: 'number' },
      { key: 'minimumPayment', header: 'Minimum Payment', type: 'number' },
      /* Day of month the payment falls due, 1-31. 0 = unset.
         A day-of-month number rather than a `datekey`, matching the credit-card
         `dueDate` on Wallets: a loan repays on the same day every month, and
         storing one calendar date would go stale after the first payment. */
      { key: 'dueDate', header: 'Due Day', type: 'number' },
      { key: 'note', header: 'Note', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' }
    ]
  },
  /**
   * The financial inbox — the things you have not decided about yet.
   *
   * -----------------------------------------------------------------------
   * WHY THIS IS NOT A TRANSACTION, A DEBT OR A SUBSCRIPTION
   * -----------------------------------------------------------------------
   * "Mai owes me 300 for lunch." That is not a Transaction — no money has
   * moved — and making one would corrupt the month's spending. It is not a
   * Debt either: that table is for borrowed money with a balance, an APR and a
   * repayment schedule, and modelling a lunch as one would mean filling in
   * four fields nobody has. It is a *note with a number on it*, and the only
   * thing it eventually turns into is either a real Transaction or nothing.
   *
   * So the table is deliberately thin: a line of text, an optional amount, an
   * optional date, and whether it is still open. Writing it down has to be
   * cheaper than deciding where it belongs, or it will not get written down.
   *
   * -----------------------------------------------------------------------
   * THE ONE RULE
   * -----------------------------------------------------------------------
   * Nothing in this table is money. No balance reads it, no budget counts it,
   * no net-worth figure is affected by it. An item leaves by being resolved,
   * and if resolving it also recorded a payment, `transactionId` says which —
   * the same traceability `purchaseTxId` gives a bought goal. That link is the
   * only connection between this sheet and the ledger, and it points one way.
   */
  Inbox: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      /* Same reason as every other table: `userRows_` scopes on it. */
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'text', header: 'Text', type: 'string' },
      /* Optional. 0 means "no amount" — a reminder with no figure attached is
         the common case, and it is the reason the resolve flow asks about a
         transaction only sometimes. */
      { key: 'amount', header: 'Amount', type: 'number' },
      /* Optional `datekey` — the same Sheets-parses-it-into-a-Date trap the
         deadline and purchasedAt columns document. */
      { key: 'dueDate', header: 'Due Date', type: 'datekey' },
      /* 'to-pay' | 'to-receive' | 'note'. Decides which way a converted
         transaction points, and nothing else. */
      { key: 'type', header: 'Type', type: 'string' },
      /* 'pending' | 'resolved'. Blank reads as pending — see `inboxStatus_`. */
      { key: 'status', header: 'Status', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      { key: 'resolvedAt', header: 'Resolved At', type: 'date' },
      /* The Transaction this item became, when the user chose to record one. */
      { key: 'transactionId', header: 'Transaction ID', type: 'string' }
    ]
  },
  /**
   * Long-form notes — one page of text per topic.
   *
   * -----------------------------------------------------------------------
   * WHY THIS IS NOT THE INBOX
   * -----------------------------------------------------------------------
   * An Inbox item is a line waiting for a decision; it is resolved and gone.
   * A note is something kept and re-read: a title, a body that can run to
   * pages, and optional pointers at the records it is about. Nothing here
   * moves money or is ever "resolved".
   *
   * -----------------------------------------------------------------------
   * WHY EVERY COLUMN IS 'text'
   * -----------------------------------------------------------------------
   * Free text is exactly what Sheets likes to reinterpret: a body starting
   * with "=1+1" becomes a formula, "+66 81…" a number, "2026-08-01" a date.
   * `text` writes with the leading apostrophe that tells Sheets "store this
   * literally", so what the user typed is what comes back — see `serialize_`
   * and `testNotesRoundTrip`. The timestamps are `text` too: `notes.update`
   * compares `updatedAt` for equality to catch stale saves, and a value that
   * Sheets turned into a Date and back would never compare equal again.
   */
  Notes: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      /* Same reason as every other table: `userRows_` scopes on it. */
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'title', header: 'Title', type: 'text' },
      /* Up to NOTE_BODY_MAX characters — under the 50,000 a cell can hold. */
      { key: 'body', header: 'Body', type: 'text' },
      /* JSON array of { type, id }. Read through `parseNoteRefs_`, which drops
         anything malformed rather than failing the whole note. */
      { key: 'refs', header: 'Refs (JSON)', type: 'text' },
      { key: 'pinned', header: 'Pinned', type: 'boolean' },
      { key: 'createdAt', header: 'Created At', type: 'text' },
      { key: 'updatedAt', header: 'Updated At', type: 'text' }
    ]
  },
  Settings: {
    key: 'userId',
    columns: [
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'theme', header: 'Theme', type: 'string' },
      { key: 'accent', header: 'Accent', type: 'string' },
      { key: 'customVars', header: 'Custom Vars (JSON)', type: 'json' },
      { key: 'currency', header: 'Currency', type: 'string' },
      { key: 'displayCurrency', header: 'Display Currency', type: 'string' },
      { key: 'fxRate', header: 'FX Rate (base->display)', type: 'number' },
      { key: 'fxRateUpdatedAt', header: 'FX Rate Updated At', type: 'date' },
      { key: 'locale', header: 'Locale', type: 'string' },
      { key: 'monthlyIncome', header: 'Monthly Income', type: 'number' },
      { key: 'categories', header: 'Categories', type: 'list' },
      { key: 'updatedAt', header: 'Updated At', type: 'date' },
      /* The theme library. A JSON array of
           { id, name, colors: { '--bg': '#…', … }, createdAt, updatedAt }
         held in one cell rather than in a CustomThemes sheet of its own.

         Apps Script bills per Sheets call, not per byte: a separate sheet would
         cost an extra getDataRange() on every settings read plus a userId filter,
         to store a handful of ~400-byte rows. This column rides along with the
         Settings row the client already fetches on boot, so the whole library
         arrives in the request that was happening anyway and a library write is
         one setValues() on a row we had already located. A cell holds 50,000
         characters — roughly 100 themes — which is far past what anyone will make,
         and MAX_CUSTOM_THEMES below keeps it well under that.

         Appended after updatedAt on purpose: insertRow_/updateRow_ write columns
         positionally in schema order, so new columns are only safe at the end,
         where createMissingSheets() also appends their headers. */
      { key: 'customThemes', header: 'Custom Themes (JSON)', type: 'jsonlist' },
      /* Which library entry `theme: 'custom'` is currently showing. Empty when a
         built-in preset is active or the custom slot is being edited ad hoc. */
      { key: 'activeCustomThemeId', header: 'Active Custom Theme ID', type: 'string' },
      /* The typeface, as a FONTS id ('sarabun') rather than a CSS font stack.
         Storing a name from a closed list keeps arbitrary CSS out of the sheet
         and out of the custom property it ends up in; the client resolves the
         id to a stack. Empty = the system face. */
      { key: 'fontFamily', header: 'Font Family', type: 'string' },

      /* ---- Personalisation appended after fontFamily ----
         Positional writes again: new columns only at the end, where
         createMissingSheets() appends their headers too. Both coerce to a safe
         empty value for a row written before they existed, so the upgrade is
         seamless — the client falls back to its defaults for an empty cell. */

      /* { tabs: [route,...], arc: [route,...] } — which screens the phone's
         bottom bar and gesture arc carry.

         Stored as opaque JSON and validated client-side rather than here. The
         server has no idea what a route is: the list lives in
         `frontend/src/lib/router.ts`, it changes when the UI changes, and a
         copy of it in this file would be a second source of truth that goes
         stale silently the first time somebody renames a page. What the server
         guarantees is that the cell holds an object with two arrays of short
         strings; `resolveMobileNav` in the client decides what they mean and
         repairs anything it does not recognise. */
      { key: 'mobileNavConfig', header: 'Mobile Nav Config (JSON)', type: 'json' },

      /* Days of the month a salary lands, e.g. [1, 16] or [7, 14, 21, 28].
         An array rather than one number because being paid twice a month is
         ordinary, and the heatmap's whole job is showing which bills fall
         before the next pay cheque — with one anchor, half of those readings
         were wrong for anyone paid fortnightly. */
      { key: 'paydays', header: 'Paydays', type: 'jsonlist' }
    ]
  },
  /* Home-screen widget tokens — see "Home-screen widgets" below. Holds a
     SHA-256 of each token, never the token. Created on the first token
     (ensureSheet_) or by createMissingSheets(). */
  ApiTokens: {
    key: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'string' },
      { key: 'userId', header: 'User ID', type: 'string' },
      { key: 'name', header: 'Name', type: 'text' },
      /* 'read' or 'readwrite'. Fixed at creation. */
      { key: 'scope', header: 'Scope', type: 'string' },
      { key: 'tokenHash', header: 'Token Hash (SHA-256)', type: 'string' },
      { key: 'prefix', header: 'Prefix', type: 'text' },
      /* Wallets the widget shows, in display order. */
      { key: 'walletIds', header: 'Wallet IDs', type: 'jsonlist' },
      { key: 'writeWalletIds', header: 'Write Wallet IDs', type: 'jsonlist' },
      { key: 'allowedActions', header: 'Allowed Actions', type: 'jsonlist' },
      { key: 'hideAmounts', header: 'Hide Amounts', type: 'boolean' },
      /* 'all' = Home's total, 'selected' = only the shown wallets. */
      { key: 'totalMode', header: 'Total Mode', type: 'string' },
      { key: 'createdAt', header: 'Created At', type: 'date' },
      { key: 'lastUsedAt', header: 'Last Used At', type: 'date' },
      { key: 'lastUsedAction', header: 'Last Used Action', type: 'string' },
      { key: 'expiresAt', header: 'Expires At', type: 'date' },
      { key: 'revokedAt', header: 'Revoked At', type: 'date' }
    ]
  }
};

var DEFAULT_CATEGORIES = [
  'Salary', 'Bonus', 'Needs', 'Groceries', 'Rent', 'Utilities', 'Transport',
  'Health', 'Wants', 'Dining', 'Entertainment', 'Shopping', 'Save', 'Invest',
  'Education', 'Other'
];

/* =========================================================================
 * Entry points
 * ========================================================================= */

function doGet(e) {
  var params = (e && e.parameter) || {};
  var action = params.action || 'health';
  /* Home-screen widgets: flat replies — see "Home-screen widgets" below. */
  if (isWidgetAction_(action)) {
    return handleWidget_(function () {
      return dispatch_(action, 'GET', params, {}, params.token || '');
    });
  }
  return handle_(function () {
    return dispatch_(action, 'GET', params, {}, params.token || '');
  });
}

function doPost(e) {
  var widget = false;
  try {
    widget = isWidgetAction_(JSON.parse(e.postData.contents).action);
  } catch (err) {
    /* Not JSON: the normal path below reports it. */
  }
  return (widget ? handleWidget_ : handle_)(function () {
    if (!e || !e.postData || !e.postData.contents) {
      throw apiError_('Request body is missing', 400, 'BAD_REQUEST');
    }

    // Sent as text/plain to dodge the CORS preflight, so parse it ourselves.
    var envelope;
    try {
      envelope = JSON.parse(e.postData.contents);
    } catch (err) {
      throw apiError_('Request body is not valid JSON', 400, 'BAD_JSON');
    }

    var action = envelope.action || '';
    var method = (envelope.method || 'POST').toUpperCase();
    var query = envelope.query || {};
    /* A widget shortcut may send its fields flat, beside "action" and
       "token", which keeps the Shortcuts and HTTP Shortcuts guides short. */
    var body = envelope.body || (isWidgetAction_(action) ? envelope : {});
    var token = envelope.token || '';

    if (!action) throw apiError_('Missing "action"', 400, 'BAD_REQUEST');
    return dispatch_(action, method, query, body, token);
  });
}

/** Wraps a handler so every outcome becomes the JSON envelope. */
function handle_(fn) {
  var payload;
  try {
    payload = { ok: true, data: fn() };
  } catch (err) {
    payload = {
      ok: false,
      status: err && err.__status ? err.__status : 500,
      code: err && err.__code ? err.__code : 'INTERNAL_ERROR',
      error: (err && err.message) || 'Unexpected server error'
    };
    /* Only set by Planning's 409 CONFLICT: the row as stored now, so the app
       can offer "keep mine" (resend with force: true) or "use latest". Every
       other error answers exactly as before. */
    if (err && err.__current !== undefined) payload.current = err.__current;
    console.error(err && err.stack ? err.stack : err);
  }
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON
  );
}

/* =========================================================================
 * Router
 * ========================================================================= */

function dispatch_(action, method, query, body, token) {
  var handlers = {
    'health': function () { return health_(); },

    'auth.status': function () { return authStatus_(); },
    'auth.register': function () { return authRegister_(body); },
    'auth.login': function () { return authLogin_(body); },
    'auth.me': function () { return { user: publicUser_(requireAuth_(token)) }; },
    'auth.changePassword': function () { return authChangePassword_(requireAuth_(token), body); },
    'auth.resetPassword': function () { return authResetPassword_(body); },

    'wallets.list': function () { return walletsList_(requireAuth_(token), query); },
    'wallets.get': function () { return walletsGet_(requireAuth_(token), query); },
    'wallets.create': function () { return walletsCreate_(requireAuth_(token), body); },
    'wallets.update': function () { return walletsUpdate_(requireAuth_(token), query, body); },
    /* Takes the body as well as the query: deleting a wallet re-checks the
       user's password, and that only ever travels in a POST body. */
    'wallets.delete': function () { return walletsDelete_(requireAuth_(token), query, body); },

    'transactions.list': function () { return transactionsList_(requireAuth_(token), query); },
    'transactions.get': function () { return ownedRow_(requireAuth_(token), 'Transactions', query); },
    'transactions.create': function () { return transactionsCreate_(requireAuth_(token), body); },
    'transactions.update': function () { return transactionsUpdate_(requireAuth_(token), query, body); },
    'transactions.delete': function () { return transactionsDelete_(requireAuth_(token), query); },

    /* A 0% installment plan: n dated expense rows written as one row-block.
       Separate from transactions.create because it answers with the whole plan
       and the client patches every chunk into its cache at once. */
    'transactions.installment': function () {
      return transactionsCreateInstallment_(requireAuth_(token), body);
    },
    'transactions.cancelInstallment': function () {
      return transactionsDeleteInstallment_(requireAuth_(token), query);
    },

    'investments.list': function () { return investmentsList_(requireAuth_(token), query); },
    'investments.symbols': function () { return investmentsSymbols_(requireAuth_(token)); },
    'investments.get': function () {
      return decorateInvestment_(ownedRow_(requireAuth_(token), 'Investments', query));
    },
    'investments.create': function () { return investmentsCreate_(requireAuth_(token), body); },
    'investments.update': function () { return investmentsUpdate_(requireAuth_(token), query, body); },
    'investments.sell': function () { return investmentsSell_(requireAuth_(token), query, body); },
    'investments.delete': function () { return investmentsDelete_(requireAuth_(token), query); },

    'budgets.list': function () { return budgetsList_(requireAuth_(token), query); },
    'budgets.get': function () { return ownedRow_(requireAuth_(token), 'Budgets', query); },
    'budgets.create': function () { return budgetsCreate_(requireAuth_(token), body); },
    'budgets.update': function () { return budgetsUpdate_(requireAuth_(token), query, body); },
    'budgets.delete': function () { return budgetsDelete_(requireAuth_(token), query); },
    'budgets.copy': function () { return budgetsCopy_(requireAuth_(token), body); },

    'subscriptions.list': function () { return subscriptionsList_(requireAuth_(token)); },
    'subscriptions.get': function () { return ownedRow_(requireAuth_(token), 'Subscriptions', query); },
    'subscriptions.create': function () { return subscriptionsCreate_(requireAuth_(token), body); },
    'subscriptions.update': function () { return subscriptionsUpdate_(requireAuth_(token), query, body); },
    'subscriptions.delete': function () { return subscriptionsDelete_(requireAuth_(token), query); },
    'subscriptions.pay': function () { return subscriptionsPay_(requireAuth_(token), query, body); },

    /* Bill splits. Create and markPaid each write a Transaction *and* a
       BillSplits row in one locked call — see the note above the handlers. */
    'billSplits.list': function () { return billSplitsList_(requireAuth_(token), query); },
    'billSplits.get': function () { return billSplitsGet_(requireAuth_(token), query); },
    'billSplits.create': function () { return billSplitsCreate_(requireAuth_(token), body); },
    'billSplits.update': function () { return billSplitsUpdate_(requireAuth_(token), query, body); },
    'billSplits.delete': function () { return billSplitsDelete_(requireAuth_(token), query); },
    'billSplits.markPaid': function () { return billSplitsMarkPaid_(requireAuth_(token), query, body); },
    'billSplits.markUnpaid': function () { return billSplitsMarkUnpaid_(requireAuth_(token), query, body); },
    'billSplits.recordPayment': function () { return billSplitsRecordPayment_(requireAuth_(token), query, body); },
    'billSplits.undoPayment': function () { return billSplitsUndoPayment_(requireAuth_(token), query, body); },
    'billSplits.writeOff': function () { return billSplitsWriteOff_(requireAuth_(token), query, body); },
    'billSplits.undoWriteOff': function () { return billSplitsUndoWriteOff_(requireAuth_(token), query, body); },

    'goals.list': function () { return goalsList_(requireAuth_(token)); },
    'goals.create': function () { return goalsCreate_(requireAuth_(token), body); },
    'goals.update': function () { return goalsUpdate_(requireAuth_(token), query, body); },
    'goals.fund': function () { return goalsFund_(requireAuth_(token), query, body); },
    /* The one goals route that moves real money: it writes an expense against a
       wallet and marks the goal bought, in this one locked call. */
    'goals.purchase': function () { return goalsPurchase_(requireAuth_(token), query, body); },
    'goals.delete': function () { return goalsDelete_(requireAuth_(token), query); },

    /* Real money, unlike goals.* above: `debts.pay` writes an expense against a
       wallet and lowers the balance in the same locked call. */
    'debts.list': function () { return debtsList_(requireAuth_(token)); },
    'debts.create': function () { return debtsCreate_(requireAuth_(token), body); },
    'debts.update': function () { return debtsUpdate_(requireAuth_(token), query, body); },
    'debts.pay': function () { return debtsPay_(requireAuth_(token), query, body); },
    'debts.delete': function () { return debtsDelete_(requireAuth_(token), query); },

    'watchlist.list': function () { return watchlistList_(requireAuth_(token), query); },
    'watchlist.create': function () { return watchlistCreate_(requireAuth_(token), body); },
    'watchlist.update': function () { return watchlistUpdate_(requireAuth_(token), query, body); },
    'watchlist.delete': function () { return watchlistDelete_(requireAuth_(token), query); },

    /* The financial inbox. Nothing here moves money — resolving an item only
       closes it and records which Transaction (if any) the client wrote
       through the ordinary endpoint. `inbox.add` is an alias for `create`, so
       the name in the feature spec works from a script or curl while the REST
       client keeps resolving `POST /api/inbox` the way it does every other
       collection. */
    'inbox.list': function () { return inboxList_(requireAuth_(token), query); },
    'inbox.create': function () { return inboxCreate_(requireAuth_(token), body); },
    'inbox.add': function () { return inboxCreate_(requireAuth_(token), body); },
    'inbox.update': function () { return inboxUpdate_(requireAuth_(token), query, body); },
    'inbox.resolve': function () { return inboxResolve_(requireAuth_(token), query, body); },
    'inbox.reopen': function () { return inboxReopen_(requireAuth_(token), query); },
    'inbox.delete': function () { return inboxDelete_(requireAuth_(token), query); },

    /* Long-form notes. Text only; nothing here moves money. `notes.update`
       refuses a save based on an older version — see the note there. */
    'notes.list': function () { return notesList_(requireAuth_(token)); },
    'notes.get': function () { return notesGet_(requireAuth_(token), query); },
    'notes.create': function () { return notesCreate_(requireAuth_(token), body); },
    'notes.update': function () { return notesUpdate_(requireAuth_(token), query, body); },
    'notes.delete': function () { return notesDelete_(requireAuth_(token), query); },

    /* Display preferences that follow the user between devices: the desktop
       Home layout. See "UI preferences" below. */
    'uiPrefs.list': function () { return uiPrefsList_(requireAuth_(token), query); },
    'uiPrefs.save': function () { return uiPrefsSave_(requireAuth_(token), body); },

    /* Planning boards. One GET loads everything; every write refuses GET so it
       always runs under the script lock below. See "Planning" further down
       and docs/planning-api.md. */
    'planProjects.list': function () { return planProjectsList_(requireAuth_(token), query); },
    'planProjects.save': function () { planWriteOnly_(method); return planProjectsSave_(requireAuth_(token), query, body); },
    'planProjects.delete': function () { planWriteOnly_(method); return planProjectsDelete_(requireAuth_(token), query, body); },
    'planStatuses.save': function () { planWriteOnly_(method); return planStatusesSave_(requireAuth_(token), query, body); },
    'planStatuses.reorder': function () { planWriteOnly_(method); return planStatusesReorder_(requireAuth_(token), query, body); },
    'planStatuses.delete': function () { planWriteOnly_(method); return planStatusesDelete_(requireAuth_(token), query, body); },
    'planItems.save': function () { planWriteOnly_(method); return planItemsSave_(requireAuth_(token), query, body); },
    'planItems.move': function () { planWriteOnly_(method); return planItemsMove_(requireAuth_(token), query, body); },
    'planItems.archive': function () { planWriteOnly_(method); return planItemsArchive_(requireAuth_(token), query, body); },
    'planItems.delete': function () { planWriteOnly_(method); return planItemsDelete_(requireAuth_(token), query, body); },
    'planMilestones.save': function () { planWriteOnly_(method); return planMilestonesSave_(requireAuth_(token), query, body); },
    'planMilestones.delete': function () { planWriteOnly_(method); return planMilestonesDelete_(requireAuth_(token), query, body); },

    'settings.get': function () { return settingsGet_(requireAuth_(token)); },
    'settings.save': function () { return settingsSave_(requireAuth_(token), body); },

    /* Saved palettes. Every write answers with the whole Settings row so the
       client can swap its settings in one round trip. */
    'themes.list': function () { return themesList_(requireAuth_(token)); },
    'themes.create': function () { return themesCreate_(requireAuth_(token), body); },
    'themes.update': function () { return themesUpdate_(requireAuth_(token), query, body); },
    'themes.delete': function () { return themesDelete_(requireAuth_(token), query); },
    'themes.activate': function () { return themesActivate_(requireAuth_(token), query); },

    'dashboard.get': function () { return dashboardGet_(requireAuth_(token), query); },
    /* The Deep Analytics explorer. Read-only and GET, so it never takes the
       script lock — a slow sheet read here cannot block a write elsewhere. */
    'analytics.getRawData': function () { return analyticsRawData_(requireAuth_(token), query); },
    'dashboard.periods': function () { return dashboardPeriods_(requireAuth_(token)); },

    /* Home-screen widgets and shortcuts. Authenticated by a widget token, not
       a session; answered flat by handleWidget_. widget.add runs under the
       script lock below like every other write, and refuses GET. */
    'widget': function () { return widgetRead_(widgetAuth_(token), query); },
    'widget.options': function () { return widgetOptions_(widgetAuth_(token), query); },
    'widget.add': function () {
      if (method === 'GET') throw apiError_('Send widget.add as a POST', 405, 'METHOD_NOT_ALLOWED');
      return widgetAdd_(widgetAuth_(token), body);
    },
    /* Managing those tokens: the signed-in app only. */
    'widgetTokens.list': function () { return widgetTokensList_(requireAuth_(token)); },
    'widgetTokens.create': function () { return widgetTokensCreate_(requireAuth_(token), body); },
    'widgetTokens.update': function () { return widgetTokensUpdate_(requireAuth_(token), query, body); },
    'widgetTokens.regenerate': function () { return widgetTokensRegenerate_(requireAuth_(token), query); },
    'widgetTokens.revoke': function () { return widgetTokensRevoke_(requireAuth_(token), query); },

    /* The old backend buffered writes in memory; Sheets writes land immediately,
       so this stays only so the Settings screen's button keeps working. */
    'flush': function () { return health_(); }
  };

  var handler = handlers[action];
  if (!handler) throw apiError_('Unknown action "' + action + '"', 404, 'UNKNOWN_ACTION');

  // Reads never take the lock; writes serialise so two tabs can't interleave.
  if (method === 'GET') return handler();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    throw apiError_('The sheet is busy, try again in a moment', 503, 'BUSY');
  }
  try {
    return handler();
  } finally {
    lock.releaseLock();
  }
}

/* =========================================================================
 * Sheet access
 * ========================================================================= */

/** Per-execution memo. A single request often reads the same sheet 3-4 times. */
var CACHE_ = {};

function spreadsheet_() {
  return SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name) {
  var sheet = spreadsheet_().getSheetByName(name);
  if (!sheet) {
    throw apiError_(
      'Sheet "' + name + '" is missing from the spreadsheet',
      500,
      'SHEET_MISSING'
    );
  }
  return sheet;
}

function schema_(name) {
  var def = SHEETS[name];
  if (!def) throw apiError_('Unknown sheet "' + name + '"', 500, 'UNKNOWN_SHEET');
  return def;
}

/**
 * Reads a whole sheet into typed objects.
 * Each row carries a non-enumerable-ish `_row` (1-based sheet row) so updates
 * and deletes don't need a second lookup.
 */
function readTable_(name) {
  if (CACHE_[name]) return CACHE_[name];

  var def = schema_(name);
  var values = sheet_(name).getDataRange().getValues();
  if (values.length < 1) {
    CACHE_[name] = [];
    return CACHE_[name];
  }

  var headers = values[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  var indexByKey = {};
  def.columns.forEach(function (col) {
    indexByKey[col.key] = headers.indexOf(col.header.toLowerCase());
  });

  var rows = [];
  var seen = {};

  for (var r = 1; r < values.length; r += 1) {
    var raw = values[r];
    var row = {};
    var hasContent = false;

    def.columns.forEach(function (col) {
      var idx = indexByKey[col.key];
      var cell = idx >= 0 ? raw[idx] : '';
      if (cell !== '' && cell !== null && cell !== undefined) hasContent = true;
      row[col.key] = coerce_(cell, col.type);
    });

    if (!hasContent) continue;

    var id = String(row[def.key] || '').trim();
    if (!id || seen[id]) continue; // unusable or duplicate row
    seen[id] = true;

    row._row = r + 1;
    rows.push(row);
  }

  CACHE_[name] = rows;
  return rows;
}

function invalidate_(name) {
  delete CACHE_[name];
}

function findById_(name, id) {
  var def = schema_(name);
  var rows = readTable_(name);
  for (var i = 0; i < rows.length; i += 1) {
    if (String(rows[i][def.key]) === String(id)) return rows[i];
  }
  return null;
}

function insertRow_(name, obj) {
  var def = schema_(name);
  var normalized = {};
  def.columns.forEach(function (col) {
    normalized[col.key] = coerce_(obj[col.key], col.type);
  });

  var values = def.columns.map(function (col) {
    return serialize_(normalized[col.key], col.type);
  });

  sheet_(name).appendRow(values);
  invalidate_(name);
  return normalized;
}

/**
 * Appends many rows in a single setValues() call.
 *
 * appendRow() is one Sheets round trip each, and Apps Script bills per call
 * with a six-minute execution ceiling. A ten-month installment plan written a
 * row at a time is ten of those inside a lock every other tab is waiting on;
 * as one write it is indistinguishable from creating a single transaction.
 *
 * Returns the normalised rows in the order given.
 */
function insertRows_(name, objects) {
  if (!objects || !objects.length) return [];

  var def = schema_(name);
  var normalized = objects.map(function (obj) {
    var row = {};
    def.columns.forEach(function (col) {
      row[col.key] = coerce_(obj[col.key], col.type);
    });
    return row;
  });

  var values = normalized.map(function (row) {
    return def.columns.map(function (col) { return serialize_(row[col.key], col.type); });
  });

  var sheet = sheet_(name);
  sheet
    .getRange(sheet.getLastRow() + 1, 1, values.length, def.columns.length)
    .setValues(values);

  invalidate_(name);
  return normalized;
}

function updateRow_(name, id, patch) {
  var def = schema_(name);
  var existing = findById_(name, id);
  if (!existing) throw apiError_(name + ' row "' + id + '" not found', 404, 'NOT_FOUND');

  var merged = {};
  def.columns.forEach(function (col) {
    var value = Object.prototype.hasOwnProperty.call(patch, col.key)
      ? patch[col.key]
      : existing[col.key];
    merged[col.key] = coerce_(value, col.type);
  });
  merged[def.key] = existing[def.key];

  var values = def.columns.map(function (col) {
    return serialize_(merged[col.key], col.type);
  });

  sheet_(name).getRange(existing._row, 1, 1, def.columns.length).setValues([values]);
  invalidate_(name);

  merged._row = existing._row;
  return merged;
}

function deleteRow_(name, id) {
  var existing = findById_(name, id);
  if (!existing) return false;
  sheet_(name).deleteRow(existing._row);
  invalidate_(name);
  return true;
}

/** Bulk delete. Rows are removed bottom-up so earlier indexes stay valid. */
function deleteWhere_(name, predicate) {
  var rows = readTable_(name).filter(predicate);
  if (!rows.length) return 0;

  var sheet = sheet_(name);
  rows
    .map(function (r) { return r._row; })
    .sort(function (a, b) { return b - a; })
    .forEach(function (rowNumber) { sheet.deleteRow(rowNumber); });

  invalidate_(name);
  return rows.length;
}

/* =========================================================================
 * Value coercion
 * ========================================================================= */

function coerce_(value, type) {
  switch (type) {
    case 'number': {
      if (value === '' || value === null || value === undefined) return 0;
      var n = typeof value === 'number' ? value : Number(String(value).replace(/[, ]/g, ''));
      return isFinite(n) ? n : 0;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      if (value === '' || value === null || value === undefined) return false;
      var s = String(value).trim().toLowerCase();
      return s === 'true' || s === '1' || s === 'yes' || s === 'y';
    }
    case 'date': {
      if (value instanceof Date) return value.toISOString();
      if (!value) return '';
      return String(value);
    }
    /* Sheets loves turning "2026-08-16" into a Date object. Force it back to a
       plain YYYY-MM-DD key so string comparisons and .slice(0,7) keep working. */
    case 'datekey': {
      if (value instanceof Date) return toDateKey_(value);
      if (!value) return '';
      var raw = String(value).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
      var parsed = new Date(raw);
      return isNaN(parsed.getTime()) ? raw : toDateKey_(parsed);
    }
    /* Same trap one level up: Sheets reads "2026-08" as a date too, and a
       Date coerced as a plain string comes back as a UTC ISO stamp whose month
       can differ from the one that was stored. Always rebuild the YYYY-MM key. */
    case 'period':
      return periodOf_(value);
    case 'json': {
      if (value && typeof value === 'object' && !(value instanceof Date)) return value;
      if (!value) return {};
      try {
        var parsed = JSON.parse(String(value));
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (err) {
        return {};
      }
    }
    /* Like 'json', but the empty cell coerces to [] rather than {}.
       That difference is not cosmetic: the client calls .map() on this value,
       and an object arriving where an array was declared is an unhandled
       TypeError that unmounts the whole React tree. 'json' answers {} for an
       empty cell, which is right for a map like customVars and wrong for a
       list, so a list gets its own type rather than a normaliser bolted onto
       every handler that returns one. */
    case 'jsonlist': {
      if (Object.prototype.toString.call(value) === '[object Array]') return value;
      if (!value) return [];
      try {
        var list = JSON.parse(String(value));
        return Object.prototype.toString.call(list) === '[object Array]' ? list : [];
      } catch (err) {
        return [];
      }
    }
    case 'list': {
      if (Object.prototype.toString.call(value) === '[object Array]') {
        return value.map(function (v) { return String(v).trim(); }).filter(String);
      }
      if (!value) return [];
      return String(value)
        .split(/[|,]/)
        .map(function (s) { return s.trim(); })
        .filter(String);
    }
    default: {
      if (value === null || value === undefined) return '';
      if (value instanceof Date) return value.toISOString();
      return String(value);
    }
  }
}

function serialize_(value, type) {
  if (value === null || value === undefined) {
    return type === 'number' ? 0 : type === 'boolean' ? false : '';
  }
  switch (type) {
    case 'number': {
      var n = Number(value);
      return isFinite(n) ? n : 0;
    }
    case 'boolean':
      return Boolean(value);
    case 'json':
      return JSON.stringify(value || {});
    case 'jsonlist':
      return JSON.stringify(
        Object.prototype.toString.call(value) === '[object Array]' ? value : []
      );
    case 'list':
      return Object.prototype.toString.call(value) === '[object Array]'
        ? value.join(', ')
        : String(value);
    /* Leading apostrophe stops Sheets re-parsing the date into a serial number. */
    case 'datekey':
    case 'period':
      return value ? "'" + String(value) : '';
    /* Free text stored exactly as typed. Sheets strips exactly one leading
       apostrophe on write and keeps the rest as a literal string, so "=1+1",
       "+66", "007", "2026-08-01" — and text that itself starts with an
       apostrophe — all read back unchanged. Always prefixed, never "only when
       it looks risky", so there is one rule and no guessing about what Sheets
       will parse. Only the Notes table uses this type. */
    case 'text':
      return value === '' ? '' : "'" + String(value);
    default:
      return String(value);
  }
}

/* =========================================================================
 * Errors & validation
 * ========================================================================= */

function apiError_(message, status, code) {
  var err = new Error(message);
  err.__status = status || 400;
  err.__code = code || 'ERROR';
  return err;
}

function bad_(message, code) {
  return apiError_(message, 400, code || 'VALIDATION_ERROR');
}

function str_(value, field, opts) {
  opts = opts || {};
  var required = opts.required !== false;
  var max = opts.max || 500;
  var s = value === null || value === undefined ? '' : String(value).trim();
  if (required && !s) throw bad_('"' + field + '" is required');
  if (s.length > max) throw bad_('"' + field + '" must be ' + max + ' characters or fewer');
  return s;
}

function num_(value, field, opts) {
  opts = opts || {};
  if (value === '' || value === null || value === undefined) {
    if (opts.required) throw bad_('"' + field + '" is required');
    return opts.fallback || 0;
  }
  var n = typeof value === 'number' ? value : Number(String(value).replace(/[, ]/g, ''));
  if (!isFinite(n)) throw bad_('"' + field + '" must be a number');
  if (opts.min !== undefined && n < opts.min) {
    throw bad_('"' + field + '" must be at least ' + opts.min);
  }
  if (opts.max !== undefined && n > opts.max) {
    throw bad_('"' + field + '" must be at most ' + opts.max);
  }
  return n;
}

function bool_(value, fallback) {
  if (value === undefined || value === null || value === '') return Boolean(fallback);
  if (typeof value === 'boolean') return value;
  var s = String(value).toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function oneOf_(value, field, allowed, fallback) {
  var s = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (allowed.indexOf(s) !== -1) return s;
  if (fallback !== undefined && !s) return fallback;
  throw bad_('"' + field + '" must be one of: ' + allowed.join(', '));
}

function isoDate_(value, field, opts) {
  opts = opts || {};
  if (!value) {
    if (opts.required === false) return '';
    throw bad_('"' + field + '" is required');
  }
  if (value instanceof Date) return toDateKey_(value);
  var raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  var parsed = new Date(raw);
  if (isNaN(parsed.getTime())) throw bad_('"' + field + '" must be a valid date (YYYY-MM-DD)');
  return toDateKey_(parsed);
}

function periodKey_(value, field, fallback) {
  var raw = String(value === undefined || value === null ? '' : value).trim();
  if (!raw) {
    if (fallback) return fallback;
    throw bad_('"' + (field || 'period') + '" is required (YYYY-MM)');
  }
  if (!/^\d{4}-\d{2}$/.test(raw)) throw bad_('"' + (field || 'period') + '" must look like YYYY-MM');
  return raw;
}

function toDateKey_(date) {
  var y = date.getFullYear();
  var m = String(date.getMonth() + 1);
  var d = String(date.getDate());
  return y + '-' + (m.length < 2 ? '0' + m : m) + '-' + (d.length < 2 ? '0' + d : d);
}

function currentPeriod_() {
  return toDateKey_(new Date()).slice(0, 7);
}

/**
 * `dateKey` plus n calendar months, clamped to the target month's length.
 *
 * Naive arithmetic overflows: 31 Jan + 1 month lands on 3 Mar, because
 * `new Date(2026, 1, 31)` is February the 31st, which is March. An installment
 * plan started on the 31st would then skip a month entirely and pay twice in
 * another. Day 0 of the following month is the last day of the target month,
 * which gives the clamp. Same rule advanceDueDate_() uses for subscriptions.
 */
function addMonths_(dateKey, months) {
  var parts = String(dateKey || '').split('-');
  var year = Number(parts[0]);
  var monthIndex = Number(parts[1]) - 1;
  var day = Number(parts[2]);
  if (!isFinite(year) || !isFinite(monthIndex) || !isFinite(day)) {
    throw bad_('Cannot shift an invalid date: "' + dateKey + '"');
  }

  var target = monthIndex + Math.round(Number(months) || 0);
  var targetYear = year + Math.floor(target / 12);
  var targetMonth = ((target % 12) + 12) % 12;
  var lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();

  return toDateKey_(new Date(targetYear, targetMonth, Math.min(day, lastDay)));
}

/**
 * Normalises anything that has ever represented a month into a YYYY-MM key.
 *
 * Handles the three shapes a Period cell can arrive in:
 *   "2026-08"                  already correct
 *   Date(2026-08-01)           Sheets parsed the text as a date on write
 *   "2026-07-31T17:00:00.000Z" that Date read back through String coercion,
 *                              where UTC has already shifted it a month back
 *
 * Local getters are used throughout, so GMT+7 stays in August.
 */
function periodOf_(value) {
  if (value instanceof Date) return toDateKey_(value).slice(0, 7);
  if (value === null || value === undefined) return '';
  var raw = String(value).trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.slice(0, 7);
  var parsed = new Date(raw);
  return isNaN(parsed.getTime()) ? raw : toDateKey_(parsed).slice(0, 7);
}

function shiftPeriod_(period, delta) {
  var parts = period.split('-');
  var date = new Date(Number(parts[0]), Number(parts[1]) - 1 + delta, 1);
  var m = String(date.getMonth() + 1);
  return date.getFullYear() + '-' + (m.length < 2 ? '0' + m : m);
}

function money_(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function uuid_() {
  return Utilities.getUuid();
}

/* =========================================================================
 * Auth
 * ========================================================================= */

function scriptProperty_(name, required) {
  var value = PropertiesService.getScriptProperties().getProperty(name);
  if (!value && required) {
    throw apiError_(
      'Script Property "' + name + '" is not set — see the deployment notes at the top of Code.gs',
      500,
      'CONFIG_MISSING'
    );
  }
  return value || '';
}

function bytesToHex_(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 1) {
    var b = (bytes[i] + 256) % 256;
    out += (b < 16 ? '0' : '') + b.toString(16);
  }
  return out;
}

function hexToBytes_(hex) {
  var bytes = [];
  for (var i = 0; i < hex.length; i += 2) {
    var b = parseInt(hex.substr(i, 2), 16);
    bytes.push(b > 127 ? b - 256 : b);
  }
  return bytes;
}

/**
 * PBKDF2-ish key derivation: iterated HMAC-SHA256.
 *
 * Apps Script has no scrypt/bcrypt, so this is the strongest primitive
 * available. It is materially weaker than the Node backend's scrypt — see the
 * migration note in the README.
 */
function derive_(password, saltHex, iterations) {
  var saltBytes = hexToBytes_(saltHex);
  var bytes = Utilities.computeHmacSha256Signature(
    Utilities.newBlob(String(password)).getBytes(),
    saltBytes
  );
  for (var i = 1; i < iterations; i += 1) {
    bytes = Utilities.computeHmacSha256Signature(bytes, saltBytes);
  }
  return bytesToHex_(bytes);
}

function makeSalt_() {
  var bytes = [];
  for (var i = 0; i < 16; i += 1) bytes.push(Math.floor(Math.random() * 256) - 128);
  return bytesToHex_(bytes);
}

/** Stored as: pbkdf2-sha256$<iterations>$<saltHex>$<hashHex> */
function hashPassword_(password) {
  var salt = makeSalt_();
  var hash = derive_(password, salt, PBKDF2_ITERATIONS);
  return { salt: salt, stored: 'pbkdf2-sha256$' + PBKDF2_ITERATIONS + '$' + salt + '$' + hash };
}

function verifyPassword_(password, stored) {
  var parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') {
    // A hash from the old Node backend (raw scrypt hex) — unverifiable here.
    throw apiError_(
      'This account still uses the old backend\'s password format. Reset it once with the auth.resetPassword action (see README), then sign in again.',
      409,
      'PASSWORD_MIGRATION_REQUIRED'
    );
  }
  var iterations = Number(parts[1]) || PBKDF2_ITERATIONS;
  var actual = derive_(password, parts[2], iterations);
  return timingSafeEqual_(actual, parts[3]);
}

function timingSafeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sign_(payload) {
  var secret = scriptProperty_('SESSION_SECRET', true);
  return Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(payload, secret)
  ).replace(/=+$/, '');
}

function issueToken_(userId) {
  var payload = userId + '.' + (Date.now() + TOKEN_TTL_MS);
  return Utilities.base64EncodeWebSafe(payload).replace(/=+$/, '') + '.' + sign_(payload);
}

function requireAuth_(token) {
  if (!token) throw apiError_('Missing session token', 401, 'UNAUTHORIZED');

  var parts = String(token).split('.');
  if (parts.length !== 2) throw apiError_('Malformed session token', 401, 'UNAUTHORIZED');

  var payload;
  try {
    payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
  } catch (err) {
    throw apiError_('Malformed session token', 401, 'UNAUTHORIZED');
  }

  if (!timingSafeEqual_(sign_(payload), parts[1])) {
    throw apiError_('Session expired or invalid — please sign in again', 401, 'UNAUTHORIZED');
  }

  var split = payload.split('.');
  var userId = split[0];
  var expiry = Number(split[1]);
  if (!userId || !expiry || expiry < Date.now()) {
    throw apiError_('Session expired — please sign in again', 401, 'UNAUTHORIZED');
  }

  var user = findById_('Users', userId);
  if (!user || user.active === false) {
    throw apiError_('User no longer exists', 401, 'UNAUTHORIZED');
  }
  return user;
}

function publicUser_(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    createdAt: user.createdAt
  };
}

function defaultSettings_(userId) {
  return {
    userId: userId,
    theme: 'dark',
    accent: '#4f8cff',
    customVars: {},
    currency: 'USD',
    displayCurrency: '',
    fxRate: 1,
    fxRateUpdatedAt: '',
    locale: 'en-US',
    monthlyIncome: 0,
    categories: DEFAULT_CATEGORIES.slice(),
    updatedAt: new Date().toISOString(),
    customThemes: [],
    activeCustomThemeId: '',
    fontFamily: '',
    /* Empty means "the client's defaults". Deliberately not a copy of them:
       the server does not know the route list, and baking one in here would
       freeze a stale layout onto every new profile the day a page is renamed. */
    mobileNavConfig: {},
    paydays: []
  };
}

/* ---- auth actions ---- */

/**
 * Whether this workbook has any profile yet — and nothing else.
 *
 * This replaces an `auth.users` action that returned every active user's id,
 * username and display name. It runs before authentication, by necessity: the
 * sign-in screen has to know whether to show "create the first profile" or
 * "sign in". But that single bit is the entire legitimate need, and the old
 * shape handed anyone holding the /exec URL a complete list of who banks here,
 * plus half of every credential pair.
 *
 * So the answer is one boolean. Enumerating accounts is not something a finance
 * app should let an unauthenticated caller do, and the fix has to be here
 * rather than in the client — hiding the list in the UI would have left the
 * endpoint answering the same question to anyone who asked it directly.
 */
function authStatus_() {
  var count = readTable_('Users').filter(function (u) { return u.active !== false; }).length;
  return { needsSetup: count === 0 };
}

function authRegister_(body) {
  var username = str_(body.username, 'username', { max: 40 }).toLowerCase();
  var password = str_(body.password, 'password', { max: 200 });
  var displayName = str_(body.displayName, 'displayName', { required: false, max: 60 }) || username;

  if (!/^[a-z0-9._-]{2,40}$/.test(username)) {
    throw bad_('Username may only contain letters, numbers, dot, dash and underscore (2-40 chars)');
  }
  if (password.length < 4) throw bad_('Password must be at least 4 characters');

  var clash = readTable_('Users').filter(function (u) { return u.username === username; })[0];
  if (clash) throw apiError_('That username is already taken', 409, 'USERNAME_TAKEN');

  var hashed = hashPassword_(password);
  var user = {
    id: uuid_(),
    username: username,
    displayName: displayName,
    salt: hashed.salt,
    passwordHash: hashed.stored,
    active: true,
    createdAt: new Date().toISOString()
  };

  insertRow_('Users', user);
  insertRow_('Settings', defaultSettings_(user.id));
  insertRow_('Wallets', {
    id: uuid_(),
    userId: user.id,
    name: 'Cash',
    mode: 'expense',
    kind: 'cash',
    currency: 'USD',
    openingBalance: 0,
    color: '#4f8cff',
    icon: '💵',
    archived: false,
    note: 'Created automatically — rename or delete it any time.',
    createdAt: new Date().toISOString()
  });

  return { token: issueToken_(user.id), user: publicUser_(user) };
}

function authLogin_(body) {
  var username = str_(body.username, 'username', { max: 40 }).toLowerCase();
  var password = str_(body.password, 'password', { max: 200 });

  var user = readTable_('Users').filter(function (u) { return u.username === username; })[0];
  // Same message either way — no username enumeration on a public endpoint.
  if (!user || user.active === false) {
    throw apiError_('Incorrect username or password', 401, 'INVALID_CREDENTIALS');
  }
  if (!verifyPassword_(password, user.passwordHash)) {
    throw apiError_('Incorrect username or password', 401, 'INVALID_CREDENTIALS');
  }

  if (!findById_('Settings', user.id)) insertRow_('Settings', defaultSettings_(user.id));

  return { token: issueToken_(user.id), user: publicUser_(user) };
}

function authChangePassword_(user, body) {
  var current = str_(body.currentPassword, 'currentPassword', { max: 200 });
  var next = str_(body.newPassword, 'newPassword', { max: 200 });
  if (next.length < 4) throw bad_('New password must be at least 4 characters');

  if (!verifyPassword_(current, user.passwordHash)) {
    throw apiError_('Current password is incorrect', 401, 'INVALID_CREDENTIALS');
  }

  var hashed = hashPassword_(next);
  updateRow_('Users', user.id, { salt: hashed.salt, passwordHash: hashed.stored });
  return { ok: true };
}

/**
 * One-time migration escape hatch for accounts whose hashes came from the Node
 * backend. Guarded by ADMIN_SECRET because this endpoint is public.
 */
function authResetPassword_(body) {
  var secret = str_(body.adminSecret, 'adminSecret', { max: 200 });
  var expected = scriptProperty_('ADMIN_SECRET', true);
  if (!timingSafeEqual_(secret, expected)) {
    throw apiError_('Invalid admin secret', 403, 'FORBIDDEN');
  }

  var username = str_(body.username, 'username', { max: 40 }).toLowerCase();
  var newPassword = str_(body.newPassword, 'newPassword', { max: 200 });
  if (newPassword.length < 4) throw bad_('New password must be at least 4 characters');

  var user = readTable_('Users').filter(function (u) { return u.username === username; })[0];
  if (!user) throw apiError_('No such user', 404, 'NOT_FOUND');

  var hashed = hashPassword_(newPassword);
  updateRow_('Users', user.id, { salt: hashed.salt, passwordHash: hashed.stored });
  return { ok: true, username: username };
}

/* =========================================================================
 * Domain helpers (ported from the Node backend so results match exactly)
 * ========================================================================= */

function userRows_(sheetName, userId) {
  return readTable_(sheetName).filter(function (row) { return row.userId === userId; });
}

function inPeriod_(dateKey, period) {
  if (!dateKey || !period) return false;
  if (dateKey instanceof Date) return toDateKey_(dateKey).slice(0, 7) === period;
  return String(dateKey).slice(0, 7) === period;
}

/** Fetches one row by id and refuses it if it belongs to someone else. */
function ownedRow_(user, sheetName, query) {
  var id = str_(query.id, 'id');
  var row = findById_(sheetName, id);
  if (!row || row.userId !== user.id) {
    throw apiError_(sheetName + ' record not found', 404, 'NOT_FOUND');
  }
  var copy = {};
  for (var k in row) if (k !== '_row') copy[k] = row[k];
  return copy;
}

function ownedWallet_(userId, walletId, label) {
  var wallet = findById_('Wallets', walletId);
  if (!wallet || wallet.userId !== userId) {
    throw apiError_((label || 'Wallet') + ' not found', 404, 'WALLET_NOT_FOUND');
  }
  return wallet;
}

/**
 * 'CASH' or 'CREDIT' for any wallet row, including ones written before the
 * column existed.
 *
 * The fallback is what makes the upgrade seamless. An empty cell means the row
 * predates this feature, so it falls back to `kind`: a wallet the user had
 * already labelled "Credit card" becomes CREDIT without them touching it, and
 * everything else — every cash, bank, e-wallet, brokerage and other wallet in
 * every existing sheet — becomes CASH. No migration script, no dirty state.
 *
 * Investment wallets are always CASH here: they hold positions, and a
 * brokerage margin account is not something this app models.
 */
function walletType_(wallet) {
  if (!wallet) return 'CASH';
  var raw = String(wallet.type || '').trim().toUpperCase();
  if (raw === 'CREDIT' || raw === 'CASH') return raw;
  if (wallet.mode === 'investment') return 'CASH';
  return String(wallet.kind || '').toLowerCase() === 'credit' ? 'CREDIT' : 'CASH';
}

/**
 * Wallet balance = opening + income - expense + transfers in - transfers out,
 * then investment wallets additionally convert cash into holdings on buy and
 * back into cash on sell.
 *
 * Credit cards need no special case here, which is the point. A charge is an
 * expense, so it drives the balance negative; a bill payment is an ordinary
 * transfer from a cash wallet, so it drives it back toward zero. A credit
 * wallet's balance is therefore already "debt, expressed as a negative number"
 * with no new arithmetic — and because a transfer is neither income nor
 * expense, paying a card off never double-counts as spending.
 */
function computeWalletBalances_(userId, period) {
  var wallets = userRows_('Wallets', userId).slice().sort(function (a, b) {
    return String(a.name).localeCompare(String(b.name));
  });
  var transactions = userRows_('Transactions', userId);
  var investments = userRows_('Investments', userId);

  var byId = {};
  var ordered = [];
  wallets.forEach(function (wallet) {
    var entry = {
      id: wallet.id, userId: wallet.userId, name: wallet.name, mode: wallet.mode,
      kind: wallet.kind, currency: wallet.currency, openingBalance: wallet.openingBalance,
      color: wallet.color, icon: wallet.icon, archived: wallet.archived, note: wallet.note,
      createdAt: wallet.createdAt,
      type: walletType_(wallet),
      creditLimit: Number(wallet.creditLimit) || 0,
      statementDate: Number(wallet.statementDate) || 0,
      dueDate: Number(wallet.dueDate) || 0,
      cashbackRate: Number(wallet.cashbackRate) || 0,
      balance: wallet.openingBalance || 0,
      investedCost: 0, income: 0, expense: 0, transactionCount: 0
    };
    byId[wallet.id] = entry;
    ordered.push(entry);
  });

  transactions.forEach(function (tx) {
    var source = byId[tx.walletId];
    var target = byId[tx.toWalletId];
    var amount = Number(tx.amount) || 0;
    var counted = !period || inPeriod_(tx.date, period);

    if (tx.type === 'income') {
      if (!source) return;
      source.balance += amount;
      source.transactionCount += 1;
      if (counted) source.income += amount;
    } else if (tx.type === 'expense') {
      if (!source) return;
      source.balance -= amount;
      source.transactionCount += 1;
      if (counted) source.expense += amount;
    } else if (tx.type === 'transfer') {
      if (source) { source.balance -= amount; source.transactionCount += 1; }
      if (target) { target.balance += amount; target.transactionCount += 1; }
    }
  });

  investments.forEach(function (inv) {
    var wallet = byId[inv.walletId];
    if (!wallet) return;
    var quantity = Number(inv.quantity) || 0;
    var cost = quantity * (Number(inv.buyPrice) || 0) + (Number(inv.fees) || 0);
    if (inv.status === 'hold') {
      wallet.investedCost += cost;
      wallet.balance -= cost;
    } else {
      wallet.balance += quantity * (Number(inv.sellPrice) || 0) - cost;
    }
  });

  return ordered.map(function (w) {
    w.balance = money_(w.balance);
    w.investedCost = money_(w.investedCost);
    w.income = money_(w.income);
    w.expense = money_(w.expense);
    return w;
  });
}

/**
 * Wallet balances as they stood on a given date.
 *
 * -------------------------------------------------------------------------
 * WHY THIS IS SERVER-SIDE AND NOT DERIVED IN THE CLIENT
 * -------------------------------------------------------------------------
 * The obvious implementation is to sum the ledger in the browser. It would be
 * wrong, and silently: every client-side fetch of Transactions carries a
 * `limit` — 500 by default, 2000 for the screens that need history — and the
 * rows come back newest first. On a workbook with more rows than the cap, the
 * *oldest* transactions are the ones missing, which are exactly the ones a
 * historical balance is built from. The figure would drift further from the
 * truth the further back you looked, with nothing on screen to say so.
 *
 * Here, `userRows_` is the whole table. There is no cap to be wrong about.
 *
 * -------------------------------------------------------------------------
 * WHAT "AS OF" MEANS FOR EACH ROW TYPE
 * -------------------------------------------------------------------------
 *   - transactions: counted when `date <= asOf`. Future-dated rows — the later
 *     chunks of an installment plan — are excluded, which is the whole point.
 *   - holdings: counted when the lot was bought on or before `asOf` and had not
 *     been sold by then. A lot sold later is still a holding at `asOf`, and a
 *     lot bought later did not exist yet.
 *
 * `asOf` empty means "all time", which is the original behaviour to the
 * decimal — `balanceAsOf_` with no cutoff returns what `computeWalletBalances_`
 * always returned.
 */
function balancesAsOf_(userId, asOf) {
  var wallets = userRows_('Wallets', userId);
  var transactions = userRows_('Transactions', userId);
  var investments = userRows_('Investments', userId);
  var cutoff = String(asOf || '');

  var byId = {};
  wallets.forEach(function (wallet) {
    byId[wallet.id] = {
      mode: wallet.mode,
      type: walletType_(wallet),
      archived: wallet.archived,
      balance: Number(wallet.openingBalance) || 0,
      investedCost: 0
    };
  });

  transactions.forEach(function (tx) {
    if (cutoff && String(tx.date || '') > cutoff) return;

    var source = byId[tx.walletId];
    var target = byId[tx.toWalletId];
    var amount = Number(tx.amount) || 0;

    if (tx.type === 'income') {
      if (source) source.balance += amount;
    } else if (tx.type === 'expense') {
      if (source) source.balance -= amount;
    } else if (tx.type === 'transfer') {
      if (source) source.balance -= amount;
      if (target) target.balance += amount;
    }
  });

  investments.forEach(function (inv) {
    var wallet = byId[inv.walletId];
    if (!wallet) return;

    var buyDate = String(inv.buyDate || '');
    // Not bought yet at the cutoff, so it is not part of that day's picture.
    if (cutoff && buyDate && buyDate > cutoff) return;

    var quantity = Number(inv.quantity) || 0;
    var cost = quantity * (Number(inv.buyPrice) || 0) + (Number(inv.fees) || 0);

    /* Sold *after* the cutoff still counts as held on the cutoff date. This is
       the case a naive `status === 'hold'` check gets wrong: a lot sold last
       week was an asset all through last year, and treating it as cash back
       then would move money into the past. */
    var sellDate = String(inv.sellDate || '');
    var soldByCutoff = inv.status !== 'hold' && (!cutoff || (sellDate && sellDate <= cutoff));

    if (soldByCutoff) {
      wallet.balance += quantity * (Number(inv.sellPrice) || 0) - cost;
    } else {
      wallet.investedCost += cost;
      wallet.balance -= cost;
    }
  });

  var cashBalance = 0;
  var creditDebt = 0;
  var liquidBalance = 0;
  var investmentCash = 0;
  var investedCost = 0;

  Object.keys(byId).forEach(function (id) {
    var w = byId[id];
    if (w.archived) return;
    if (w.mode === 'expense') {
      liquidBalance += w.balance;
      if (w.type === 'CREDIT') creditDebt += Math.max(0, -w.balance);
      else cashBalance += w.balance;
    } else {
      investmentCash += w.balance;
    }
    investedCost += w.investedCost;
  });

  return {
    asOf: cutoff,
    netWorth: money_(liquidBalance + investmentCash + investedCost),
    liquidBalance: money_(liquidBalance),
    cashBalance: money_(cashBalance),
    creditDebt: money_(creditDebt),
    investedCost: money_(investedCost),
    investmentCash: money_(investmentCash)
  };
}

/** Last day of a `YYYY-MM`, as `YYYY-MM-DD`. */
function endOfPeriod_(period) {
  var parts = String(period || '').split('-');
  var year = Number(parts[0]);
  var month = Number(parts[1]);
  if (!isFinite(year) || !isFinite(month) || month < 1 || month > 12) return '';
  var lastDay = new Date(year, month, 0).getDate();
  return year + '-' + String(month < 10 ? '0' + month : month) + '-' +
    String(lastDay < 10 ? '0' + lastDay : lastDay);
}

function getSettingsRow_(userId) {
  var row = findById_('Settings', userId);
  if (!row) return null;
  if (!row.categories || !row.categories.length) row.categories = DEFAULT_CATEGORIES.slice();
  if (!(row.fxRate > 0)) row.fxRate = 1;
  return row;
}

function computeBudgetProgress_(userId, period) {
  var budgets = userRows_('Budgets', userId).filter(function (b) { return periodOf_(b.period) === period; });
  var transactions = userRows_('Transactions', userId).filter(function (t) {
    return inPeriod_(t.date, period);
  });
  var settings = getSettingsRow_(userId);

  var actualIncome = 0;
  var totalExpense = 0;
  transactions.forEach(function (t) {
    if (t.type === 'income') actualIncome += Number(t.amount) || 0;
    if (t.type === 'expense') totalExpense += Number(t.amount) || 0;
  });

  return budgets
    .map(function (budget) {
      // Preference order: explicit override -> Settings -> income recorded.
      var base = budget.baseIncome > 0
        ? budget.baseIncome
        : (settings && settings.monthlyIncome > 0 ? settings.monthlyIncome : actualIncome);

      var limit = budget.mode === 'percent'
        ? money_((base * budget.value) / 100)
        : money_(budget.value);

      var spent = 0;
      if (budget.scope === 'category') {
        transactions.forEach(function (t) {
          if (t.type === 'expense' &&
              String(t.category).trim().toLowerCase() === String(budget.targetId).trim().toLowerCase()) {
            spent += Number(t.amount) || 0;
          }
        });
      } else if (budget.scope === 'wallet') {
        transactions.forEach(function (t) {
          if (t.type === 'expense' &&
              String(t.walletId).trim() === String(budget.targetId).trim()) {
            spent += Number(t.amount) || 0;
          }
        });
      } else {
        spent = totalExpense;
      }

      spent = money_(spent);
      var percentUsed = limit > 0 ? money_((spent / limit) * 100) : (spent > 0 ? 100 : 0);

      return {
        id: budget.id, userId: budget.userId, period: periodOf_(budget.period), scope: budget.scope,
        targetId: budget.targetId, targetLabel: budget.targetLabel, mode: budget.mode,
        value: budget.value, baseIncome: budget.baseIncome, note: budget.note,
        createdAt: budget.createdAt,
        base: money_(base),
        limit: limit,
        spent: spent,
        remaining: money_(limit - spent),
        percentUsed: percentUsed,
        status: percentUsed >= 100 ? 'over' : (percentUsed >= 80 ? 'warning' : 'ok')
      };
    })
    .sort(function (a, b) { return b.percentUsed - a.percentUsed; });
}

/**
 * The identity of a *holding* — the thing a user thinks of as "my Apple
 * position" — as opposed to a lot, which is one purchase of it.
 *
 * Dollar-cost averaging means one holding is many rows: buy AAPL in January,
 * again in March, again in June. Those are three Investments rows and must
 * stay three rows (each has its own price, date and fees, and each is sold
 * independently), but every screen wants them presented as one line with a
 * blended average cost.
 *
 * The grouping key is computed here rather than on the client so that the
 * definition of "same position" lives in exactly one place. It is scoped to the
 * wallet as well as the symbol: the same ticker held in two brokerages is two
 * holdings, because selling one does not touch the other.
 */
function positionKey_(inv) {
  return String(inv.walletId || '') + '::' + String(inv.symbol || '').toUpperCase();
}

/** Adds the figures the client shouldn't recompute. Unrealised P&L needs a
 *  live price and stays on the client. */
function decorateInvestment_(inv) {
  var costBasis = money_(inv.quantity * inv.buyPrice + (inv.fees || 0));
  var realizedPnl = inv.status === 'sold'
    ? money_(inv.quantity * inv.sellPrice - costBasis)
    : 0;

  return {
    id: inv.id, userId: inv.userId, walletId: inv.walletId, symbol: inv.symbol,
    quantity: inv.quantity, buyPrice: inv.buyPrice, fees: inv.fees, buyDate: inv.buyDate,
    tags: inv.tags, status: inv.status, sellPrice: inv.sellPrice, sellDate: inv.sellDate,
    note: inv.note, createdAt: inv.createdAt,
    positionKey: positionKey_(inv),
    costBasis: costBasis,
    avgCost: inv.quantity > 0 ? money_(costBasis / inv.quantity) : 0,
    realizedPnl: realizedPnl,
    realizedPnlPercent:
      inv.status === 'sold' && costBasis > 0 ? money_((realizedPnl / costBasis) * 100) : 0,
    tagList: inv.tags
      ? String(inv.tags).split(',').map(function (t) { return t.trim(); }).filter(String)
      : []
  };
}

/* =========================================================================
 * Wallets
 * ========================================================================= */

var WALLET_MODES = ['expense', 'investment'];
var WALLET_KINDS = ['cash', 'bank', 'ewallet', 'credit', 'brokerage', 'other'];
/* Lowercase because oneOf_() lowercases what it is given before matching — an
   uppercase list here would reject the very values the client sends. The stored
   and returned form is uppercase, which walletTypeIn_() below restores. */
var WALLET_TYPES = ['cash', 'credit'];

/** Validates a `type` from a request body and returns it in its stored form. */
function walletTypeIn_(value) {
  return oneOf_(value, 'type', WALLET_TYPES, 'cash').toUpperCase();
}

/**
 * Validates the credit-card half of a wallet payload and returns the fields to
 * write, with `type` and `kind` reconciled.
 *
 * `resolvedType` is the type the wallet will have once this write lands, which
 * is not always what the body says: an update that only sets `creditLimit` has
 * to be judged against the type already on the row.
 *
 * Billing days are stored as given, including 29-31. Clamping them here would
 * lose the user's intent — a card that closes on the 31st should close on the
 * 28th in February and back on the 31st in March — so the clamp happens where
 * a concrete month is known, in cycleDayInMonth() on the client.
 */
function creditFieldsPatch_(body, resolvedType) {
  var patch = {};

  if (resolvedType === 'CASH') {
    // Switching a card back to cash: clear the billing profile rather than
    // leaving a limit and a due date on a wallet that has neither.
    patch.creditLimit = 0;
    patch.statementDate = 0;
    patch.dueDate = 0;
    patch.cashbackRate = 0;
    return patch;
  }

  if (body.creditLimit !== undefined) {
    patch.creditLimit = num_(body.creditLimit, 'creditLimit', { min: 0 });
  }
  if (body.statementDate !== undefined) {
    patch.statementDate = Math.round(num_(body.statementDate, 'statementDate', { min: 0, max: 31 }));
  }
  if (body.dueDate !== undefined) {
    patch.dueDate = Math.round(num_(body.dueDate, 'dueDate', { min: 0, max: 31 }));
  }
  if (body.cashbackRate !== undefined) {
    patch.cashbackRate = num_(body.cashbackRate, 'cashbackRate', { min: 0, max: 100 });
  }

  return patch;
}

/* -------------------------------------------------------------------------
 * Wallet fields
 * -------------------------------------------------------------------------
 * Copyable details the user defines per wallet. Stored as JSON text in the
 * Fields column. Plain text in the sheet, so they leave the server only in the
 * wallets.* replies (to the signed-in owner) and are never logged.
 * ------------------------------------------------------------------------- */

var WALLET_FIELD_KINDS = ['text', 'account', 'name', 'phone', 'cardNumber', 'expiry', 'cvv', 'network'];
var WALLET_FIELDS_MAX = 20;
var WALLET_FIELD_LABEL_MAX = 40;
var WALLET_FIELD_VALUE_MAX = 200;
var WALLET_FIELDS_JSON_MAX = 8000;

function walletFieldId_() {
  return 'f_' + uuid_().replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8);
}

/** Validates a request's `fields` (an array, or {v, fields}) into the stored JSON text. */
function parseWalletFields_(value) {
  if (value === null || value === '') return '';
  var list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (err) { throw bad_('"fields" must be a list', 'BAD_FIELDS'); }
  }
  if (list && Object.prototype.toString.call(list) !== '[object Array]' && list.fields !== undefined) list = list.fields;
  if (Object.prototype.toString.call(list) !== '[object Array]') throw bad_('"fields" must be a list', 'BAD_FIELDS');
  if (list.length > WALLET_FIELDS_MAX) {
    throw bad_('A wallet can have at most ' + WALLET_FIELDS_MAX + ' fields', 'TOO_MANY_FIELDS');
  }
  var seen = {};
  var out = list.map(function (raw, i) {
    raw = raw || {};
    var label = str_(raw.label, 'fields[' + i + '].label', { max: WALLET_FIELD_LABEL_MAX });
    var val = raw.value === null || raw.value === undefined ? '' : String(raw.value);
    if (val.length > WALLET_FIELD_VALUE_MAX) {
      throw bad_('"' + label + '" must be ' + WALLET_FIELD_VALUE_MAX + ' characters or fewer', 'FIELD_TOO_LONG');
    }
    var id = String(raw.id || '');
    if (!/^f_[a-z0-9]{4,16}$/.test(id) || seen[id]) id = walletFieldId_();
    seen[id] = true;
    var kind = WALLET_FIELD_KINDS.indexOf(String(raw.kind)) !== -1 ? String(raw.kind) : 'text';
    return {
      id: id,
      label: label,
      value: val,
      kind: kind,
      masked: bool_(raw.masked, kind === 'cardNumber' || kind === 'cvv'),
      show: bool_(raw.show, true),
      copy: bool_(raw.copy, true)
    };
  });
  if (!out.length) return '';
  var json = JSON.stringify({ v: 1, fields: out });
  if (json.length > WALLET_FIELDS_JSON_MAX) throw bad_('Wallet details are too long', 'FIELDS_TOO_LONG');
  return json;
}

/** The stored cell as a list. Missing column, empty or broken JSON → []. Never throws. */
function walletFieldsOut_(cell) {
  if (!cell) return [];
  try {
    var parsed = JSON.parse(String(cell));
    var list = Object.prototype.toString.call(parsed) === '[object Array]' ? parsed : parsed && parsed.fields;
    if (Object.prototype.toString.call(list) !== '[object Array]') return [];
    return list.filter(function (f) { return f && typeof f === 'object'; }).slice(0, WALLET_FIELDS_MAX).map(function (f) {
      var kind = WALLET_FIELD_KINDS.indexOf(String(f.kind)) !== -1 ? String(f.kind) : 'text';
      return {
        id: String(f.id || ''),
        label: String(f.label || ''),
        value: f.value === null || f.value === undefined ? '' : String(f.value),
        kind: kind,
        masked: f.masked === undefined ? (kind === 'cardNumber' || kind === 'cvv') : f.masked === true,
        show: f.show !== false,
        copy: f.copy !== false
      };
    });
  } catch (err) {
    return [];
  }
}

/** Adds `fields` to wallet entries from the stored rows (wallets.* replies only). */
function withWalletFields_(userId, entries) {
  var byId = {};
  userRows_('Wallets', userId).forEach(function (w) { byId[w.id] = w.fields; });
  return entries.map(function (w) {
    w.fields = walletFieldsOut_(byId[w.id]);
    return w;
  });
}

/** ensureColumns_('Wallets'), checked at most once per 6 hours. */
function ensureWalletColumns_() {
  var cache = CacheService.getScriptCache();
  if (cache.get('qw:cols:Wallets')) return;
  ensureColumns_('Wallets');
  cache.put('qw:cols:Wallets', '1', 6 * 60 * 60);
}

function walletsList_(user, query) {
  var includeArchived = bool_(query.includeArchived, false);
  return withWalletFields_(user.id, computeWalletBalances_(user.id).filter(function (w) {
    return includeArchived || !w.archived;
  }));
}

function walletsGet_(user, query) {
  var id = str_(query.id, 'id');
  ownedWallet_(user.id, id);
  return withWalletFields_(user.id, computeWalletBalances_(user.id).filter(function (w) { return w.id === id; }))[0];
}

/**
 * How long a wallet's `icon` may be.
 *
 * Wide enough for `bank:` plus the longest symbol in the logo set
 * ("bank:PromptPay"), and narrow enough that the cell stays what it has always
 * been: a short identifier the client resolves to a picture.
 */
var WALLET_ICON_MAX = 24;

function walletsCreate_(user, body) {
  var name = str_(body.name, 'name', { max: 60 });

  var duplicate = userRows_('Wallets', user.id).filter(function (w) {
    return !w.archived && String(w.name).toLowerCase() === name.toLowerCase();
  })[0];
  if (duplicate) throw bad_('You already have a wallet called "' + name + '"', 'DUPLICATE_WALLET');

  var mode = oneOf_(body.mode, 'mode', WALLET_MODES, 'expense');
  var kind = oneOf_(body.kind, 'kind', WALLET_KINDS, mode === 'investment' ? 'brokerage' : 'cash');

  /* Either field can declare the card, so both are consulted and then made to
     agree. Picking a "Credit card" kind in the existing form is enough to get
     a CREDIT wallet, which is what a user who has never seen the new field
     will do. An investment wallet is never CREDIT. */
  var type = mode === 'investment'
    ? 'CASH'
    : (kind === 'credit' || walletTypeIn_(body.type) === 'CREDIT') ? 'CREDIT' : 'CASH';
  if (type === 'CREDIT') kind = 'credit';

  var wallet = {
    id: uuid_(),
    userId: user.id,
    name: name,
    mode: mode,
    kind: kind,
    currency: (str_(body.currency, 'currency', { required: false, max: 8 }) || 'USD').toUpperCase(),
    openingBalance: num_(body.openingBalance, 'openingBalance', {}),
    color: str_(body.color, 'color', { required: false, max: 20 }) || '#4f8cff',
    /* WALLET_ICON_MAX, not 8. No new column, and the cell still holds one
       short string — but an icon is now either an emoji or a `bank:SYMBOL`
       reference, and "bank:PromptPay" is fourteen characters. The old bound
       rejected every bank logo with a 400. It remains a bounded identifier
       the client resolves to a picture, never markup or a URL. */
    icon: str_(body.icon, 'icon', { required: false, max: WALLET_ICON_MAX }) ||
      (mode === 'investment' ? '📈' : '💳'),
    archived: false,
    note: str_(body.note, 'note', { required: false, max: 300 }),
    createdAt: new Date().toISOString(),
    type: type,
    creditLimit: 0,
    statementDate: 0,
    dueDate: 0,
    cashbackRate: 0,
    fields: body.fields !== undefined ? parseWalletFields_(body.fields) : ''
  };

  var credit = creditFieldsPatch_(body, type);
  for (var field in credit) wallet[field] = credit[field];

  ensureWalletColumns_();
  insertRow_('Wallets', wallet);
  wallet.fields = walletFieldsOut_(wallet.fields);
  return wallet;
}

function walletsUpdate_(user, query, body) {
  var existing = ownedWallet_(user.id, str_(query.id, 'id'));
  var patch = {};

  if (body.name !== undefined) patch.name = str_(body.name, 'name', { max: 60 });
  if (body.kind !== undefined) patch.kind = oneOf_(body.kind, 'kind', WALLET_KINDS);
  if (body.currency !== undefined) {
    patch.currency = str_(body.currency, 'currency', { max: 8 }).toUpperCase();
  }
  if (body.openingBalance !== undefined) {
    patch.openingBalance = num_(body.openingBalance, 'openingBalance', {});
  }
  if (body.color !== undefined) patch.color = str_(body.color, 'color', { max: 20 });
  if (body.icon !== undefined) {
    patch.icon = str_(body.icon, 'icon', { required: false, max: WALLET_ICON_MAX });
  }
  if (body.note !== undefined) patch.note = str_(body.note, 'note', { required: false, max: 300 });
  if (body.archived !== undefined) patch.archived = bool_(body.archived);
  /* Only when sent: a client that predates fields leaves them as they are. */
  if (body.fields !== undefined) patch.fields = parseWalletFields_(body.fields);

  /* ---- Cash <-> credit ----
     Unlike `mode` below this is not locked once the wallet has records, and
     deliberately so: someone who recorded a card as a plain bank wallet for six
     months needs to be able to say what it really is without deleting the
     history. The switch is safe because it changes no arithmetic — a credit
     balance is the same "opening + income - expense +/- transfers" figure a
     cash wallet has, only usually negative. All that changes is how the UI
     reads and labels it.

     Setting kind:'credit' through the existing wallet form implies the type,
     and vice versa, so the two can never disagree on the row. */
  /* Read from `body`, not `patch`: the mode block below runs after this one
     (it has to, because it can throw) so `patch.mode` is not set yet. */
  var resolvedMode = body.mode !== undefined
    ? oneOf_(body.mode, 'mode', WALLET_MODES)
    : existing.mode;
  var resolvedType = walletType_(existing);

  if (body.type !== undefined) {
    resolvedType = walletTypeIn_(body.type);
  } else if (patch.kind !== undefined) {
    resolvedType = patch.kind === 'credit' ? 'CREDIT' : 'CASH';
  }
  if (resolvedMode === 'investment') resolvedType = 'CASH';

  if (resolvedType !== walletType_(existing) || body.type !== undefined) {
    patch.type = resolvedType;
    if (resolvedType === 'CREDIT') patch.kind = 'credit';
    else if (patch.kind === undefined && existing.kind === 'credit') patch.kind = 'bank';
  }

  var credit = creditFieldsPatch_(body, resolvedType);
  for (var field in credit) patch[field] = credit[field];

  // Switching modes would strand existing rows, so only allow it while empty.
  if (body.mode !== undefined) {
    var mode = oneOf_(body.mode, 'mode', WALLET_MODES);
    if (mode !== existing.mode) {
      var hasTx = readTable_('Transactions').filter(function (t) {
        return t.walletId === existing.id || t.toWalletId === existing.id;
      }).length;
      var hasInv = readTable_('Investments').filter(function (i) {
        return i.walletId === existing.id;
      }).length;
      if (hasTx || hasInv) {
        throw bad_('Cannot change the mode of a wallet that already has records', 'MODE_LOCKED');
      }
      patch.mode = mode;
    }
  }

  ensureWalletColumns_();
  var updated = updateRow_('Wallets', existing.id, patch);
  delete updated._row;
  updated.fields = walletFieldsOut_(updated.fields);
  // Never hand back an empty `type` — a legacy row that this edit did not touch
  // still has one, and the client should not have to re-derive it.
  updated.type = walletType_(updated);
  return updated;
}

/**
 * Delete a wallet, after the user proves who they are.
 *
 * -------------------------------------------------------------------------
 * WHY THE PASSWORD IS READ FROM THE BODY AND NEVER THE QUERY
 * -------------------------------------------------------------------------
 * This is the load-bearing line of the whole feature, so it is worth being
 * explicit. `doGet` dispatches any action it is handed, which means
 * `wallets.delete` could — until now — be triggered by a bare URL. Accepting
 * the password from `query` would therefore have made
 * `…/exec?action=wallets.delete&id=…&password=hunter2` a working request: a
 * plaintext password in a URL, which lands in browser history, in referrers,
 * and in Google's own request logs.
 *
 * `body` is empty on every GET, so reading the password from there and nowhere
 * else has a second effect worth having: a destructive action can no longer be
 * performed over GET at all. A link cannot delete your wallet.
 *
 * -------------------------------------------------------------------------
 * WHY 403 AND NOT 401
 * -------------------------------------------------------------------------
 * The session is valid — `requireAuth_` has already proved that. What failed
 * is a second, local check. Answering 401 would be wrong on its own terms, and
 * it would also sign the user out: the API client treats every 401 as an
 * expired session, drops the token and bounces to the login screen. Getting a
 * password wrong once must not do that.
 *
 * There is no counter here and deliberately so: `verifyPassword_` runs PBKDF2
 * over the stored iterations, which is slow by construction, and a lockout
 * counter in a spreadsheet would be a write on every failed attempt — a much
 * better denial-of-service target than the thing it protects.
 */
function walletsDelete_(user, query, body) {
  var password = str_((body || {}).password, 'password', { required: false });
  if (!password) {
    throw apiError_('Confirm your password to delete a wallet', 403, 'PASSWORD_REQUIRED');
  }
  /* `requireAuth_` already read the row, hash and all — no second lookup, and
     no window where the account could change between the two. */
  if (!verifyPassword_(password, user.passwordHash)) {
    throw apiError_('That password is not right', 403, 'WRONG_PASSWORD');
  }

  var wallet = ownedWallet_(user.id, str_(query.id, 'id'));
  var cascade = bool_(query.cascade, false);

  var linkedTx = userRows_('Transactions', user.id).filter(function (t) {
    return t.walletId === wallet.id || t.toWalletId === wallet.id;
  });
  var linkedInv = userRows_('Investments', user.id).filter(function (i) {
    return i.walletId === wallet.id;
  });

  if ((linkedTx.length || linkedInv.length) && !cascade) {
    throw apiError_(
      '"' + wallet.name + '" still has ' + linkedTx.length + ' transaction(s) and ' +
        linkedInv.length + ' investment(s). Archive it instead, or delete with cascade=true.',
      409,
      'WALLET_NOT_EMPTY'
    );
  }

  if (cascade) {
    deleteWhere_('Transactions', function (t) {
      return t.userId === user.id && (t.walletId === wallet.id || t.toWalletId === wallet.id);
    });
    deleteWhere_('Investments', function (i) {
      return i.userId === user.id && i.walletId === wallet.id;
    });
    deleteWhere_('Budgets', function (b) {
      return b.userId === user.id && b.scope === 'wallet' && b.targetId === wallet.id;
    });
  }

  deleteRow_('Wallets', wallet.id);
  return {
    ok: true,
    removedTransactions: cascade ? linkedTx.length : 0,
    removedInvestments: cascade ? linkedInv.length : 0
  };
}

/* =========================================================================
 * Transactions
 * ========================================================================= */

var TX_TYPES = ['income', 'expense', 'transfer'];

function parseTransaction_(userId, body) {
  var type = oneOf_(body.type, 'type', TX_TYPES);
  var amount = num_(body.amount, 'amount', { min: 0 });
  if (amount <= 0) throw bad_('"amount" must be greater than zero');

  var walletId = str_(body.walletId, 'walletId');
  var source = ownedWallet_(userId, walletId, 'Source wallet');

  if (source.mode === 'investment' && type !== 'transfer') {
    throw bad_(
      'Investment wallets hold positions, not income/expense rows. Use a transfer to move cash in or out.',
      'WRONG_WALLET_MODE'
    );
  }

  var toWalletId = '';
  if (type === 'transfer') {
    toWalletId = str_(body.toWalletId, 'toWalletId');
    if (toWalletId === walletId) throw bad_('A transfer needs two different wallets', 'SAME_WALLET');
    ownedWallet_(userId, toWalletId, 'Destination wallet');
  }

  return {
    walletId: walletId,
    toWalletId: toWalletId,
    type: type,
    amount: amount,
    category: type === 'transfer' ? 'Transfer' : str_(body.category, 'category', { max: 60 }),
    note: str_(body.note, 'note', { required: false, max: 300 }),
    date: isoDate_(body.date || toDateKey_(new Date()), 'date'),
    /* Carried through rather than validated into existence. transactionsUpdate_
       re-parses the merged row, so dropping these here would silently strip a
       chunk out of its plan the first time someone corrected its note. */
    installmentGroupId: str_(body.installmentGroupId, 'installmentGroupId', {
      required: false, max: 60
    }),
    installmentIndex: str_(body.installmentIndex, 'installmentIndex', { required: false, max: 12 })
  };
}

function transactionsList_(user, query) {
  var rows = userRows_('Transactions', user.id);
  var limit = Math.min(Number(query.limit) || 500, 5000);

  if (query.walletId) {
    rows = rows.filter(function (t) {
      return t.walletId === query.walletId || t.toWalletId === query.walletId;
    });
  }
  if (query.type) rows = rows.filter(function (t) { return t.type === query.type; });
  if (query.category) {
    rows = rows.filter(function (t) {
      return String(t.category).toLowerCase() === String(query.category).toLowerCase();
    });
  }
  if (query.period) rows = rows.filter(function (t) { return t.date.slice(0, 7) === query.period; });
  if (query.from) rows = rows.filter(function (t) { return t.date >= query.from; });
  if (query.to) rows = rows.filter(function (t) { return t.date <= query.to; });
  if (query.search) {
    var needle = String(query.search).toLowerCase();
    rows = rows.filter(function (t) {
      return String(t.note).toLowerCase().indexOf(needle) !== -1 ||
        String(t.category).toLowerCase().indexOf(needle) !== -1;
    });
  }

  rows.sort(function (a, b) {
    return String(b.date + b.createdAt).localeCompare(String(a.date + a.createdAt));
  });

  return rows.slice(0, limit).map(function (r) {
    var copy = {};
    for (var k in r) if (k !== '_row') copy[k] = r[k];
    return copy;
  });
}

/** `source` is set by the server only (a widget write); never read from the body. */
function transactionsCreate_(user, body, source) {
  var parsed = parseTransaction_(user.id, body);
  var tx = {
    id: uuid_(), userId: user.id,
    walletId: parsed.walletId, toWalletId: parsed.toWalletId, type: parsed.type,
    amount: parsed.amount, category: parsed.category, note: parsed.note, date: parsed.date,
    createdAt: new Date().toISOString(),
    installmentGroupId: parsed.installmentGroupId,
    installmentIndex: parsed.installmentIndex,
    source: source || ''
  };
  insertRow_('Transactions', tx);
  return tx;
}

/* -------------------------------------------------------------------------
 * 0% installment plans
 * -------------------------------------------------------------------------
 * WHY REAL ROWS AND NOT A PROJECTION
 * -------------------------------------------------------------------------
 * The alternative was to store one row for the purchase and expand the monthly
 * chunks in the UI. That loses in three places at once:
 *
 *   - the current month's expense total would carry the whole ฿30,000 iPhone,
 *     which is exactly what the feature exists to avoid, and every consumer of
 *     `monthExpense` — budgets, the trend chart, the savings estimate, the
 *     Sankey — would each need to learn about installments to undo it
 *   - a projection is invisible in the sheet, and the sheet is the database
 *     the user actually opens
 *   - editing or deleting one chunk (banks do move them) has nowhere to write
 *
 * As n real rows, none of that is special-cased. Each chunk is an ordinary
 * expense in its own month, so every existing aggregate is right for free. The
 * card's balance sums rows without a date filter, so it shows the full amount
 * still owed the day the plan starts — which is what you owe the bank.
 *
 * Rounding lands on the FIRST chunk, not the last: ฿10,000 over 3 months is
 * 3,333.34 + 3,333.33 + 3,333.33. Banks front-load the odd satang, and a user
 * reconciling against a real statement compares the first line, not the last.
 */
var MAX_INSTALLMENT_MONTHS = 60;

function transactionsCreateInstallment_(user, body) {
  var months = Math.round(num_(body.months, 'months', { min: 1, max: MAX_INSTALLMENT_MONTHS }));
  var total = num_(body.amount, 'amount', { min: 0 });
  if (total <= 0) throw bad_('"amount" must be greater than zero');

  // Validated as one ordinary transaction first, so a plan can never create
  // rows a single create would have rejected.
  var parsed = parseTransaction_(user.id, {
    type: 'expense',
    amount: total,
    walletId: body.walletId,
    category: body.category,
    note: body.note,
    date: body.date
  });

  if (months === 1) {
    /* Not a plan. Writing a one-row group would leave "1/1" rows in the sheet
       that mean nothing and that the UI would have to filter back out.

       Built from `parsed` rather than forwarded as `body`, which carries a
       `months` field and no `type` — transactionsCreate_ would re-parse it and
       reject it for the missing type. */
    var single = transactionsCreate_(user, {
      type: 'expense',
      walletId: parsed.walletId,
      amount: parsed.amount,
      category: parsed.category,
      note: parsed.note,
      date: parsed.date
    });
    return { groupId: '', months: 1, monthly: money_(total), total: money_(total), transactions: [single] };
  }

  var groupId = uuid_();
  var createdAt = new Date().toISOString();

  // Split so the chunks sum to the total exactly, whatever the division does.
  var base = money_(Math.floor((total * 100) / months) / 100);
  var remainder = money_(total - base * months);

  var rows = [];
  for (var i = 0; i < months; i += 1) {
    rows.push({
      id: uuid_(),
      userId: user.id,
      walletId: parsed.walletId,
      toWalletId: '',
      type: 'expense',
      amount: i === 0 ? money_(base + remainder) : base,
      category: parsed.category,
      note: parsed.note,
      date: addMonths_(parsed.date, i),
      createdAt: createdAt,
      installmentGroupId: groupId,
      installmentIndex: (i + 1) + '/' + months
    });
  }

  insertRows_('Transactions', rows);

  return {
    groupId: groupId,
    months: months,
    monthly: base,
    total: money_(total),
    transactions: rows
  };
}

/**
 * Deletes every chunk of a plan in one call.
 *
 * Without this, cancelling a ten-month plan is ten round trips through the
 * generic delete, each taking the script lock, and a failure halfway leaves a
 * half-cancelled plan.
 */
function transactionsDeleteInstallment_(user, query) {
  var groupId = str_(query.groupId || query.id, 'groupId');
  var removed = deleteWhere_('Transactions', function (t) {
    return t.userId === user.id && t.installmentGroupId === groupId;
  });
  if (!removed) throw apiError_('Installment plan not found', 404, 'NOT_FOUND');
  return { ok: true, removed: removed, groupId: groupId };
}

function transactionsUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Transactions', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Transaction not found', 404, 'NOT_FOUND');
  }

  // Re-validate the merged row so a partial edit can't produce an invalid combo.
  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var parsed = parseTransaction_(user.id, merged);
  var updated = updateRow_('Transactions', id, parsed);
  delete updated._row;
  return updated;
}

function transactionsDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Transactions', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Transaction not found', 404, 'NOT_FOUND');
  }
  deleteRow_('Transactions', id);
  return { ok: true };
}

/* =========================================================================
 * Investments
 * ========================================================================= */

var INVESTMENT_STATUSES = ['hold', 'sold'];

function normalizeTags_(value) {
  var raw = Object.prototype.toString.call(value) === '[object Array]'
    ? value.join(',')
    : String(value === undefined || value === null ? '' : value);

  var seen = {};
  var tags = [];
  raw.split(',').forEach(function (t) {
    var tag = t.trim();
    if (!tag || seen[tag.toLowerCase()]) return;
    seen[tag.toLowerCase()] = true;
    tags.push(tag);
  });
  return tags.slice(0, 12).join(', ');
}

function parseInvestment_(userId, body) {
  var walletId = str_(body.walletId, 'walletId');
  var wallet = ownedWallet_(userId, walletId);
  if (wallet.mode !== 'investment') {
    throw bad_('Positions can only be added to an investment-mode wallet', 'WRONG_WALLET_MODE');
  }

  var status = oneOf_(body.status, 'status', INVESTMENT_STATUSES, 'hold');
  var sellPrice = num_(body.sellPrice, 'sellPrice', { min: 0 });
  if (status === 'sold' && sellPrice <= 0) {
    throw bad_('A sold position needs a sell price', 'MISSING_SELL_PRICE');
  }

  // No artificial precision floor — fractional shares and 8-decimal crypto both
  // matter. Any positive quantity is accepted.
  var quantity = num_(body.quantity, 'quantity', { min: 0 });
  if (quantity <= 0) throw bad_('"quantity" must be greater than zero');

  return {
    walletId: walletId,
    symbol: str_(body.symbol, 'symbol', { max: 20 }).toUpperCase(),
    quantity: quantity,
    buyPrice: num_(body.buyPrice, 'buyPrice', { min: 0 }),
    fees: num_(body.fees, 'fees', { min: 0 }),
    buyDate: isoDate_(body.buyDate || toDateKey_(new Date()), 'buyDate'),
    tags: normalizeTags_(body.tags),
    status: status,
    sellPrice: sellPrice,
    sellDate: status === 'sold'
      ? isoDate_(body.sellDate || toDateKey_(new Date()), 'sellDate')
      : '',
    note: str_(body.note, 'note', { required: false, max: 300 })
  };
}

/**
 * Every lot, never aggregated.
 *
 * Grouping into holdings deliberately stays on the client: a holding's headline
 * figures (market value, unrealised P&L) need a live quote, and this script has
 * no price feed. Aggregating cost basis here and P&L there would put the two
 * halves of the same number in two places — the mistake `computeWalletBalances_`
 * exists to avoid. The server owns the grouping *key* (`positionKey`) and the
 * per-lot maths; the client owns the roll-up. See `lib/positions.ts`.
 */
function investmentsList_(user, query) {
  var rows = userRows_('Investments', user.id);

  // `?positionKey=<walletId>::<SYMBOL>` fetches one holding's lots — the
  // purchase-history view, without pulling the whole portfolio.
  if (query.positionKey) {
    rows = rows.filter(function (i) { return positionKey_(i) === String(query.positionKey); });
  }

  if (query.walletId) rows = rows.filter(function (i) { return i.walletId === query.walletId; });
  if (query.status) rows = rows.filter(function (i) { return i.status === query.status; });
  if (query.symbol) {
    rows = rows.filter(function (i) {
      return String(i.symbol).toUpperCase() === String(query.symbol).toUpperCase();
    });
  }
  if (query.tag) {
    var needle = String(query.tag).toLowerCase();
    rows = rows.filter(function (i) {
      return String(i.tags).split(',').map(function (t) {
        return t.trim().toLowerCase();
      }).indexOf(needle) !== -1;
    });
  }

  rows.sort(function (a, b) {
    return String(b.buyDate + b.createdAt).localeCompare(String(a.buyDate + a.createdAt));
  });

  return rows.map(decorateInvestment_);
}

function investmentsSymbols_(user) {
  var seen = {};
  var symbols = [];
  userRows_('Investments', user.id).forEach(function (i) {
    if (i.status !== 'hold') return;
    var symbol = String(i.symbol).toUpperCase();
    if (!symbol || seen[symbol]) return;
    seen[symbol] = true;
    symbols.push(symbol);
  });
  return symbols.sort();
}

function investmentsCreate_(user, body) {
  var parsed = parseInvestment_(user.id, body);
  var investment = {
    id: uuid_(), userId: user.id,
    walletId: parsed.walletId, symbol: parsed.symbol, quantity: parsed.quantity,
    buyPrice: parsed.buyPrice, fees: parsed.fees, buyDate: parsed.buyDate, tags: parsed.tags,
    status: parsed.status, sellPrice: parsed.sellPrice, sellDate: parsed.sellDate,
    note: parsed.note, createdAt: new Date().toISOString()
  };
  insertRow_('Investments', investment);
  return decorateInvestment_(investment);
}

function investmentsUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Investments', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Investment not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var parsed = parseInvestment_(user.id, merged);
  var updated = updateRow_('Investments', id, parsed);
  delete updated._row;
  return decorateInvestment_(updated);
}

function investmentsSell_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Investments', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Investment not found', 404, 'NOT_FOUND');
  }
  if (existing.status === 'sold') throw bad_('This position is already marked as sold', 'ALREADY_SOLD');

  var updated = updateRow_('Investments', id, {
    status: 'sold',
    sellPrice: num_(body.sellPrice, 'sellPrice', { min: 0, required: true }),
    sellDate: isoDate_(body.sellDate || toDateKey_(new Date()), 'sellDate')
  });
  delete updated._row;
  return decorateInvestment_(updated);
}

function investmentsDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Investments', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Investment not found', 404, 'NOT_FOUND');
  }
  deleteRow_('Investments', id);
  return { ok: true };
}

/* =========================================================================
 * Budgets
 * ========================================================================= */

var BUDGET_SCOPES = ['category', 'wallet', 'global'];
var BUDGET_MODES = ['amount', 'percent'];

function parseBudget_(userId, body) {
  var scope = oneOf_(body.scope, 'scope', BUDGET_SCOPES, 'category');
  var mode = oneOf_(body.mode, 'mode', BUDGET_MODES, 'amount');
  var value = num_(body.value, 'value', { min: 0, max: mode === 'percent' ? 100 : undefined });

  var targetId = '';
  var targetLabel = '';

  if (scope === 'category') {
    targetId = str_(body.targetId, 'targetId', { max: 60 });
    targetLabel = targetId;
  } else if (scope === 'wallet') {
    targetId = str_(body.targetId, 'targetId');
    targetLabel = ownedWallet_(userId, targetId).name;
  } else {
    targetLabel = 'All spending';
  }

  return {
    period: periodKey_(body.period, 'period', currentPeriod_()),
    scope: scope,
    targetId: targetId,
    targetLabel: targetLabel,
    mode: mode,
    value: value,
    baseIncome: num_(body.baseIncome, 'baseIncome', { min: 0 }),
    note: str_(body.note, 'note', { required: false, max: 300 })
  };
}

function budgetsList_(user, query) {
  var period = periodKey_(query.period, 'period', currentPeriod_());
  var progress = computeBudgetProgress_(user.id, period);

  var percentAllocated = 0;
  var limit = 0;
  var spent = 0;
  progress.forEach(function (b) {
    if (b.mode === 'percent') percentAllocated += b.value;
    limit += b.limit;
    spent += b.spent;
  });

  return {
    period: period,
    budgets: progress,
    totals: {
      limit: limit,
      spent: spent,
      percentAllocated: percentAllocated,
      percentUnallocated: Math.max(0, 100 - percentAllocated)
    }
  };
}

function budgetsCreate_(user, body) {
  var parsed = parseBudget_(user.id, body);

  var clash = userRows_('Budgets', user.id).filter(function (b) {
    return periodOf_(b.period) === parsed.period && b.scope === parsed.scope &&
      String(b.targetId).toLowerCase() === String(parsed.targetId).toLowerCase();
  })[0];
  if (clash) {
    throw bad_(
      'A ' + parsed.scope + ' budget for "' + (parsed.targetLabel || parsed.period) +
        '" already exists this period — edit it instead.',
      'DUPLICATE_BUDGET'
    );
  }

  var budget = {
    id: uuid_(), userId: user.id,
    period: parsed.period, scope: parsed.scope, targetId: parsed.targetId,
    targetLabel: parsed.targetLabel, mode: parsed.mode, value: parsed.value,
    baseIncome: parsed.baseIncome, note: parsed.note,
    createdAt: new Date().toISOString()
  };
  insertRow_('Budgets', budget);
  return budget;
}

function budgetsUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Budgets', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Budget not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var updated = updateRow_('Budgets', id, parseBudget_(user.id, merged));
  delete updated._row;
  return updated;
}

function budgetsDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Budgets', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Budget not found', 404, 'NOT_FOUND');
  }
  deleteRow_('Budgets', id);
  return { ok: true };
}

function budgetsCopy_(user, body) {
  var from = periodKey_(body.from, 'from', shiftPeriod_(currentPeriod_(), -1));
  var to = periodKey_(body.to, 'to', currentPeriod_());
  if (from === to) throw bad_('Source and target periods must differ', 'SAME_PERIOD');

  var source = userRows_('Budgets', user.id).filter(function (b) { return periodOf_(b.period) === from; });
  if (!source.length) throw bad_('No budgets found for ' + from, 'NOTHING_TO_COPY');

  var taken = {};
  userRows_('Budgets', user.id).forEach(function (b) {
    if (periodOf_(b.period) === to) taken[b.scope + ':' + String(b.targetId).toLowerCase()] = true;
  });

  var copied = 0;
  source.forEach(function (budget) {
    if (taken[budget.scope + ':' + String(budget.targetId).toLowerCase()]) return;
    insertRow_('Budgets', {
      id: uuid_(), userId: user.id, period: to, scope: budget.scope,
      targetId: budget.targetId, targetLabel: budget.targetLabel, mode: budget.mode,
      value: budget.value, baseIncome: budget.baseIncome, note: budget.note,
      createdAt: new Date().toISOString()
    });
    copied += 1;
  });

  return { ok: true, copied: copied, skipped: source.length - copied };
}

/* =========================================================================
 * Goals — sinking funds
 * -------------------------------------------------------------------------
 * Virtual envelopes. A goal earmarks money that is still sitting in a real
 * wallet: funding "Japan Trip" moves nothing, writes no Transaction, and leaves
 * every balance in the app exactly as it was.
 *
 * That is the whole point, and it is also the thing most likely to be
 * "corrected" later, so: a sinking fund is a *label on money you already have*.
 * If funding a goal wrote an expense, the money would leave your net worth for
 * a purchase you have not made, your savings rate would collapse the month you
 * started saving, and every budget would count the transfer as spending. The
 * only figure a goal changes is how much of your cash is already spoken for,
 * which the client derives as `liquid - Σ savedAmount`.
 *
 * -------------------------------------------------------------------------
 * THE ONE EXCEPTION: BUYING THE THING
 * -------------------------------------------------------------------------
 * `goals.purchase` is the moment the envelope stops being virtual. The saved-up
 * money finally leaves a real wallet, so that call — and only that call —
 * behaves like `debts.pay`: it writes an expense against a chosen wallet and
 * then marks the goal purchased, in one locked request.
 *
 * Note what it does *not* do: it does not zero `savedAmount`. What was set
 * aside is a fact about the past and stays readable on the card. The client
 * stops counting a purchased goal as locked money instead — see
 * `allocationSummary` — which is what keeps "available to spend" from
 * subtracting the same purchase twice, once as the expense and once as an
 * envelope that is still reserving cash for a thing already bought.
 * ========================================================================= */

/** A goal with nothing typed into it still needs a swatch. */
var GOAL_DEFAULT_COLOR = '#3b6fff';

/** Where a goal purchase lands when the user does not name a category. */
var GOAL_PURCHASE_CATEGORY = 'Goal';

/**
 * The stored status, defaulted.
 *
 * Every read goes through here because a row written before the column existed
 * has nothing in it, and so does one added by hand in the Sheet. Anything that
 * is not exactly 'purchased' is an active goal: an unknown value must fail
 * towards the state that still lets the user act, never towards "already
 * bought, buttons hidden".
 */
function goalStatus_(goal) {
  return String((goal && goal.status) || '').trim().toLowerCase() === 'purchased'
    ? 'purchased'
    : 'active';
}

/**
 * The tier ladder, best first.
 *
 * An allowlist rather than free text: this string drives a visual treatment —
 * 'SSS' gets the legendary card — and an unrecognised value would render as an
 * unstyled badge with no indication anything went wrong.
 */
var GOAL_TIERS = ['SSS', 'S', 'A', 'B', 'C', 'D'];

/** The three things a purchase is judged on. */
var GOAL_RATING_KEYS = ['value', 'convenience', 'qol'];

/**
 * Reads the stored ratings blob into a known shape.
 *
 * Never throws. The stored cell can be empty (every row written before this
 * column existed), half-written, or edited by hand in the spreadsheet — and
 * none of those is a reason for the Goals screen to fail to load. Anything it
 * cannot make sense of becomes zeroes, which the UI renders as "not rated".
 */
function parseGoalRatings_(raw) {
  var empty = { pre: { value: 0, convenience: 0, qol: 0 }, post: { value: 0, convenience: 0, qol: 0 } };
  if (!raw) return empty;

  var parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (err) {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object') return empty;

  var out = { pre: {}, post: {} };
  ['pre', 'post'].forEach(function (phase) {
    var source = parsed[phase] && typeof parsed[phase] === 'object' ? parsed[phase] : {};
    GOAL_RATING_KEYS.forEach(function (key) {
      var n = Math.round(Number(source[key]));
      /* Clamped, not rejected: a 7 stored by a future version of the client
         should read as the top of this scale, not blow up the whole row. */
      out[phase][key] = !isFinite(n) || n < 0 ? 0 : Math.min(5, n);
    });
  });
  return out;
}

/**
 * Validates an incoming review and returns it as the three stored cells.
 *
 * Unlike `parseGoalRatings_` above this one *does* throw, and the asymmetry is
 * deliberate: reading tolerates damage so a bad cell cannot take a screen
 * down, while writing refuses it so the damage does not get in.
 */
function parseGoalReview_(body) {
  var tier = str_(body.tier, 'tier', { required: false, max: 3 }).toUpperCase();
  if (tier && GOAL_TIERS.indexOf(tier) === -1) {
    throw bad_('"tier" must be one of ' + GOAL_TIERS.join(', '));
  }

  var ratings = { pre: {}, post: {} };
  var source = body.ratings && typeof body.ratings === 'object' ? body.ratings : {};
  ['pre', 'post'].forEach(function (phase) {
    var given = source[phase] && typeof source[phase] === 'object' ? source[phase] : {};
    GOAL_RATING_KEYS.forEach(function (key) {
      var n = given[key] === '' || given[key] === null || given[key] === undefined
        ? 0
        : num_(given[key], 'ratings.' + phase + '.' + key, { min: 0, max: 5 });
      ratings[phase][key] = Math.round(n);
    });
  });

  return {
    tier: tier,
    /* Stringified here rather than at the call site so the only place that
       knows this column is JSON is the pair of functions above. */
    ratings: JSON.stringify(ratings),
    reviewNote: str_(body.reviewNote, 'reviewNote', { required: false, max: 1000 })
  };
}

/** True once the goal carries any opinion at all. */
function goalReviewed_(goal) {
  if (goal.tier) return true;
  var r = parseGoalRatings_(goal.ratings);
  return GOAL_RATING_KEYS.some(function (key) {
    return r.pre[key] > 0 || r.post[key] > 0;
  }) || !!goal.reviewNote;
}

function parseGoal_(body) {
  var target = num_(body.targetAmount, 'targetAmount', { min: 0 });
  if (target <= 0) throw bad_('"targetAmount" must be greater than zero');

  return {
    title: str_(body.title, 'title', { max: 80 }),
    targetAmount: target,
    deadline: body.deadline ? isoDate_(body.deadline, 'deadline') : '',
    color: str_(body.color, 'color', { required: false, max: 20 }) || GOAL_DEFAULT_COLOR,
    note: str_(body.note, 'note', { required: false, max: 300 })
  };
}

/** Adds the figures the client would otherwise have to recompute per row. */
function decorateGoal_(goal) {
  var target = Number(goal.targetAmount) || 0;
  var saved = Number(goal.savedAmount) || 0;
  var remaining = Math.max(0, target - saved);
  var status = goalStatus_(goal);

  return {
    id: goal.id, userId: goal.userId, title: goal.title,
    targetAmount: target, savedAmount: saved,
    deadline: goal.deadline, color: goal.color, note: goal.note,
    createdAt: goal.createdAt,
    status: status,
    purchaseTxId: goal.purchaseTxId || '',
    purchasedAt: goal.purchasedAt || '',
    /* computed server-side */
    remaining: money_(remaining),
    /* Uncapped on purpose. Over-funding a goal is a real thing people do, and
       clamping the percentage at 100 would hide it. The UI caps the *bar*. */
    percentComplete: target > 0 ? money_((saved / target) * 100) : 0,
    complete: saved >= target,
    /* Sent as its own boolean rather than left as a string comparison for
       every caller to repeat — and so a future third status does not silently
       start reading as "not purchased" in half the places. */
    purchased: status === 'purchased',
    /* ---- The review ----
       `ratings` leaves here as an object, not the JSON string it is stored as.
       The client should never have to know which columns happen to be encoded
       — that is this function's job, and it is the only place that decodes. */
    tier: goal.tier || '',
    ratings: parseGoalRatings_(goal.ratings),
    reviewNote: goal.reviewNote || '',
    reviewed: goalReviewed_(goal)
  };
}

function goalsList_(user) {
  return userRows_('Goals', user.id)
    .map(function (row) {
      var copy = {};
      for (var k in row) if (k !== '_row') copy[k] = row[k];
      return decorateGoal_(copy);
    })
    .sort(function (a, b) {
      /* Bought goals sink to the bottom: they need nothing from the user, and
         this screen is a to-do list for the ones that still do. */
      if (a.purchased !== b.purchased) return a.purchased ? 1 : -1;
      /* Unfinished first, then by deadline — a goal with a date is more urgent
         than one without, so a missing deadline sorts last rather than first
         (an empty string would otherwise win every comparison). */
      if (a.complete !== b.complete) return a.complete ? 1 : -1;
      var da = a.deadline || '9999-12-31';
      var db = b.deadline || '9999-12-31';
      return da.localeCompare(db) || String(a.title).localeCompare(String(b.title));
    });
}

function goalsCreate_(user, body) {
  var parsed = parseGoal_(body);

  var goal = {
    id: uuid_(), userId: user.id,
    title: parsed.title, targetAmount: parsed.targetAmount,
    /* Always starts empty. An opening balance would have to come from
       somewhere, and `goals.fund` is the only thing allowed to say where. */
    savedAmount: 0,
    deadline: parsed.deadline, color: parsed.color, note: parsed.note,
    createdAt: new Date().toISOString(),
    /* A goal is born unbought. The three purchase columns are written together
       or not at all — see `goalsPurchase_`. */
    status: 'active',
    purchaseTxId: '',
    purchasedAt: ''
  };

  insertRow_('Goals', goal);
  return decorateGoal_(goal);
}

function goalsUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Goals', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Goal not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var parsed = parseGoal_(merged);

  /* ---- The review ----
     Patchable, unlike `savedAmount` and `status`, because an opinion is not a
     ledger entry: changing your mind about a purchase moves no money and so
     needs no transaction behind it.

     What it does need is the purchase. A tier list of things never bought is
     not a tier list, and allowing one would let the Goals screen show a
     reviewed card with no payment under it — the same class of lie the
     `status` rule above exists to prevent. Checked against the *stored* row,
     never the patch, since `status` cannot arrive in one. */
  var reviewKeys = ['tier', 'ratings', 'reviewNote'];
  var touchesReview = reviewKeys.some(function (key) {
    return Object.prototype.hasOwnProperty.call(body, key);
  });
  if (touchesReview) {
    if (goalStatus_(existing) !== 'purchased') {
      throw apiError_('Only a purchased goal can be reviewed', 409, 'GOAL_NOT_PURCHASED');
    }
    var review = parseGoalReview_(merged);
    parsed.tier = review.tier;
    parsed.ratings = review.ratings;
    parsed.reviewNote = review.reviewNote;
  }
  /* `savedAmount` is deliberately absent from the patch. Editing a goal must
     not be a back door into its balance — that belongs to `goals.fund`, which
     is the only path that reads the stored figure before changing it. The same
     goes for `status`, `purchaseTxId` and `purchasedAt`: `parseGoal_` does not
     return them, so a PATCH cannot mark a goal bought without the expense that
     makes it true. Renaming a purchased goal is still fine — the wording of a
     card is not the record of the payment. */
  var updated = updateRow_('Goals', id, parsed);
  delete updated._row;
  return decorateGoal_(updated);
}

/**
 * Move money into or out of the envelope.
 *
 * -------------------------------------------------------------------------
 * WHY THIS IS AN ACTION AND NOT A PATCH
 * -------------------------------------------------------------------------
 * The obvious implementation is for the client to send
 * `{ savedAmount: current + 500 }`. That is a lost update waiting to happen:
 * two tabs, or a phone and a laptop, each read 1,000, each write 1,500, and one
 * of the two deposits vanishes with no error anywhere.
 *
 * Sending the *delta* and resolving it against the stored row means the
 * arithmetic happens once, on the row as it actually is. Writes are already
 * serialised by the script lock, so the read and the write cannot interleave.
 *
 * A negative `amount` withdraws. The result is floored at zero rather than
 * rejected: taking out more than is in the envelope means "empty it", which is
 * what the user meant, and an error there would just make them do arithmetic.
 */
function goalsFund_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Goals', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Goal not found', 404, 'NOT_FOUND');
  }

  var amount = num_(body.amount, 'amount', { required: true });
  if (!amount) throw bad_('"amount" must not be zero', 'ZERO_AMOUNT');

  var current = Number(existing.savedAmount) || 0;
  var next = money_(Math.max(0, current + amount));

  var updated = updateRow_('Goals', id, { savedAmount: next });
  delete updated._row;
  return decorateGoal_(updated);
}

/**
 * Buy the thing the goal was for.
 *
 * -------------------------------------------------------------------------
 * WHY THE EXPENSE IS WRITTEN FIRST
 * -------------------------------------------------------------------------
 * Word for word the argument in `debtsPay_`, and it is worth restating because
 * this is the second place in the script where two writes have to look like
 * one. Apps Script has no rollback. Every request already runs under the script
 * lock, so nothing interleaves with these two writes, but if the Transactions
 * insert succeeds and the Goals update then throws, the expense exists and the
 * goal still says active.
 *
 * That failure is recoverable and *visible*: the user sees the money gone and a
 * goal still offering a Buy button, and pressing it again would be a second
 * expense they can see and delete. The other order is not visible: a goal
 * marked purchased with no expense behind it is a wallet balance that is wrong
 * by the price of the thing, and nothing on any screen would ever say so. So
 * the ledger is written first, on purpose.
 *
 * -------------------------------------------------------------------------
 * WHY AN UNDER-FUNDED GOAL IS STILL ALLOWED TO BE BOUGHT
 * -------------------------------------------------------------------------
 * The UI only offers the button at 100%, but the server does not enforce it.
 * The money comes out of a real wallet either way, and refusing at 99.4% would
 * push the user to fake a deposit into the envelope first — which would make
 * `savedAmount` a lie in order to satisfy a rule that protects nothing. The
 * shortfall is returned instead, so the client can say what happened.
 *
 * The price is the goal's own `targetAmount`, read from the stored row rather
 * than accepted from the client: the whole point of the flow is that the thing
 * costs what the goal said it costs.
 */
function goalsPurchase_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Goals', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Goal not found', 404, 'NOT_FOUND');
  }

  /* Not an error the client can talk its way past: a second purchase would be
     a second expense for a thing already owned. Re-checked here rather than
     trusted from the card, which may have been loaded before another device
     bought it. */
  if (goalStatus_(existing) === 'purchased') {
    throw apiError_('This goal has already been purchased', 409, 'ALREADY_PURCHASED');
  }

  var price = money_(Number(existing.targetAmount) || 0);
  if (!(price > 0)) throw bad_('"targetAmount" must be greater than zero', 'ZERO_AMOUNT');

  /* Re-checked rather than trusted: the wallet is chosen at purchase time and
     may have been deleted between the modal opening and this call. */
  var wallet = ownedWallet_(user.id, str_(body.walletId, 'walletId', { required: true }));

  /* The same refusal `debts.pay` makes. Buying a sofa out of a brokerage
     account is not a transfer this app can model — it would need a sale — so
     it is refused rather than silently booked against holdings. */
  if (wallet.mode === 'investment') {
    throw bad_('Pay from a spending wallet, not an investment wallet', 'WRONG_WALLET_MODE');
  }

  var boughtOn = isoDate_((body && body.date) || toDateKey_(new Date()), 'date');

  var tx = {
    id: uuid_(), userId: user.id,
    walletId: wallet.id, toWalletId: '', type: 'expense',
    amount: price,
    /* Overridable, because someone whose categories include "Furniture"
       should be able to have this land in the right budget. */
    category: body.category ? str_(body.category, 'category', { max: 60 }) : GOAL_PURCHASE_CATEGORY,
    note: body.note ? str_(body.note, 'note', { required: false, max: 300 }) : 'Goal: ' + existing.title,
    date: boughtOn,
    createdAt: new Date().toISOString()
  };
  insertRow_('Transactions', tx);

  /* All three together. A status with no transaction id behind it would be a
     purchase nobody can trace back to the money. */
  var updated = updateRow_('Goals', id, {
    status: 'purchased',
    purchaseTxId: tx.id,
    purchasedAt: boughtOn
  });
  delete updated._row;

  /* Both halves, so the client reconciles its optimistic patch against what the
     server actually decided rather than guessing — the same contract
     `debts.pay` and `subscriptions.pay` return. */
  return {
    ok: true,
    goal: decorateGoal_(updated),
    transaction: tx,
    /* What the envelope could not cover, paid out of the wallet regardless. */
    shortfall: money_(Math.max(0, price - (Number(existing.savedAmount) || 0)))
  };
}

function goalsDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Goals', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Goal not found', 404, 'NOT_FOUND');
  }
  /* A purchase leaves an ordinary expense behind, and it stays — deleting it
     to tidy up a removed goal would rewrite history and move every balance and
     monthly total it appears in. The same rule debts and bill splits follow.
     Funding, meanwhile, never wrote anything to orphan. */
  deleteRow_('Goals', id);
  return { ok: true, id: id };
}

/* =========================================================================
 * Debts
 * -------------------------------------------------------------------------
 * Borrowed money that has to be paid back with real cash — a mortgage, a car
 * loan, a balance owed to a person.
 *
 * The distinction from Goals is the whole point of the table. Funding a goal
 * moves a number inside an envelope and touches no wallet. Paying a debt writes
 * an expense against a chosen wallet *and* reduces the balance, in one call, so
 * the two can never disagree: there is no path that lowers a debt without the
 * money leaving, and none that spends the money without the debt moving.
 *
 * Interest is never accrued here. See the note on the schema.
 * ========================================================================= */

/** Ceiling on a single stored figure — the same sanity bound money_ implies. */
var DEBT_MAX_AMOUNT = 1e12;

function parseDebt_(body) {
  var apr = num_(body.interestRateApr, 'interestRateApr', { min: 0, max: 200, fallback: 0 });
  var dueDay = num_(body.dueDate, 'dueDate', { min: 0, max: 31, fallback: 0 });

  return {
    title: str_(body.title, 'title', { required: true, max: 120 }),
    principalAmount: num_(body.principalAmount, 'principalAmount', {
      required: true,
      min: 0,
      max: DEBT_MAX_AMOUNT
    }),
    interestRateApr: money_(apr),
    minimumPayment: num_(body.minimumPayment, 'minimumPayment', {
      min: 0,
      max: DEBT_MAX_AMOUNT,
      fallback: 0
    }),
    dueDate: Math.round(dueDay),
    note: str_(body.note, 'note', { required: false, max: 300 })
  };
}

/**
 * The figures every screen reads, computed in one place.
 *
 * `paidAmount` is *principal reduction*, not cash handed over. In this model
 * they are the same number — no interest is ever capitalised into the balance,
 * so every payment reduces it by its full value — but the two part company the
 * moment someone edits `currentBalance` to match a real statement, and the
 * label has to mean the thing it is computed from.
 */
function decorateDebt_(debt) {
  var principal = Number(debt.principalAmount) || 0;
  var balance = Math.max(0, Number(debt.currentBalance) || 0);
  var apr = Number(debt.interestRateApr) || 0;

  var paid = Math.max(0, principal - balance);

  return {
    id: debt.id, userId: debt.userId, title: debt.title,
    principalAmount: money_(principal),
    currentBalance: money_(balance),
    interestRateApr: money_(apr),
    minimumPayment: money_(Number(debt.minimumPayment) || 0),
    dueDate: Math.round(Number(debt.dueDate) || 0),
    note: debt.note,
    createdAt: debt.createdAt,

    /* computed server-side, so every client reads the same arithmetic */
    paidAmount: money_(paid),
    /* Capped at 100 here, unlike a goal's percentComplete. Over-funding a goal
       is a real thing people do and worth showing; owing less than nothing is
       not a state, so a balance edited below zero is a data correction, not an
       achievement to display as 140%. */
    percentPaid: principal > 0 ? money_(Math.min(100, (paid / principal) * 100)) : 0,
    /* One month of simple interest on today's balance. An estimate the user
       reads — never added to the balance. See the schema note. */
    projectedMonthlyInterest: money_((balance * (apr / 100)) / 12),
    settled: balance <= 0
  };
}

function debtsList_(user) {
  return userRows_('Debts', user.id)
    .map(function (row) {
      var copy = {};
      for (var k in row) if (k !== '_row') copy[k] = row[k];
      return decorateDebt_(copy);
    })
    .sort(function (a, b) {
      /* Settled debts sink. Above them, the expensive money first: the highest
         APR is the one costing most per day, which is the order anyone paying
         debt down deliberately wants to see. Balance breaks an APR tie. */
      if (a.settled !== b.settled) return a.settled ? 1 : -1;
      if (a.interestRateApr !== b.interestRateApr) return b.interestRateApr - a.interestRateApr;
      if (a.currentBalance !== b.currentBalance) return b.currentBalance - a.currentBalance;
      return String(a.title).localeCompare(String(b.title));
    });
}

function debtsCreate_(user, body) {
  var parsed = parseDebt_(body);

  /* An opening balance is allowed and defaults to the full principal, which is
     the common case: you record the loan when you take it out. Recording one
     part-way through is the other common case, so an explicit
     `currentBalance` is accepted — but never above the principal, which would
     make `paidAmount` negative and the progress bar meaningless. */
  var opening = body.currentBalance === undefined || body.currentBalance === null
    || body.currentBalance === ''
    ? parsed.principalAmount
    : num_(body.currentBalance, 'currentBalance', { min: 0, max: DEBT_MAX_AMOUNT });

  var debt = {
    id: uuid_(), userId: user.id,
    title: parsed.title,
    principalAmount: parsed.principalAmount,
    currentBalance: money_(Math.min(opening, parsed.principalAmount)),
    interestRateApr: parsed.interestRateApr,
    minimumPayment: parsed.minimumPayment,
    dueDate: parsed.dueDate,
    note: parsed.note,
    createdAt: new Date().toISOString()
  };

  insertRow_('Debts', debt);
  return decorateDebt_(debt);
}

/**
 * Edit the terms.
 *
 * `currentBalance` is accepted here, unlike a goal's `savedAmount`, and the
 * difference is deliberate. A goal's balance has exactly one legitimate source
 * — money the user put in — so a patch could only ever be a lost update. A
 * debt's balance has two: payments made through this app, and the lender's own
 * statement, which includes interest this script does not model. Refusing the
 * correction would leave the user with a figure they can see is wrong and no
 * way to fix it.
 *
 * It is still not how you pay: `debts.pay` is, and it is the only path that
 * moves money. A patch here is bookkeeping, and writes no Transaction.
 */
function debtsUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Debts', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Debt not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var parsed = parseDebt_(merged);
  var patch = {
    title: parsed.title,
    principalAmount: parsed.principalAmount,
    interestRateApr: parsed.interestRateApr,
    minimumPayment: parsed.minimumPayment,
    dueDate: parsed.dueDate,
    note: parsed.note
  };

  if (body.currentBalance !== undefined && body.currentBalance !== null && body.currentBalance !== '') {
    var balance = num_(body.currentBalance, 'currentBalance', { min: 0, max: DEBT_MAX_AMOUNT });
    patch.currentBalance = money_(Math.min(balance, parsed.principalAmount));
  }

  var updated = updateRow_('Debts', id, patch);
  delete updated._row;
  return decorateDebt_(updated);
}

/**
 * Pay real money against a debt.
 *
 * -------------------------------------------------------------------------
 * WHY THE TWO WRITES CANNOT DRIFT APART
 * -------------------------------------------------------------------------
 * Every non-GET request already runs inside the script lock — see the tail of
 * `dispatch_` — so this handler holds it for its whole body and no second
 * caller can interleave a read between the balance this reads and the balance
 * it writes. That is what makes "insert the expense, then lower the debt" a
 * single transaction in practice.
 *
 * It is not atomic in the database sense: Apps Script has no rollback, so if
 * the Transactions insert succeeds and the Debts update then throws, the
 * expense exists and the debt has not moved. That failure is *recoverable and
 * visible* — the user sees money gone and the debt unchanged, and can correct
 * the balance with an edit. The reverse order is not: a debt quietly reduced
 * with no expense behind it is a wrong balance nobody can see. So the ledger
 * is written first, on purpose.
 *
 * -------------------------------------------------------------------------
 * WHY THE AMOUNT IS SENT, NOT THE NEW BALANCE
 * -------------------------------------------------------------------------
 * The same lost-update argument `goals.fund` documents. The client sends what
 * it wants to pay; the server resolves it against the row as it actually is.
 * Overpaying floors the balance at zero rather than erroring — paying off the
 * last 900 of a 900.14 debt is what the user meant — but the *expense* is still
 * written for the amount they actually handed over, because that money really
 * did leave the wallet.
 */
function debtsPay_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Debts', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Debt not found', 404, 'NOT_FOUND');
  }

  var amount = num_(body.amount, 'amount', { required: true, min: 0, max: DEBT_MAX_AMOUNT });
  if (!(amount > 0)) throw bad_('"amount" must be greater than zero', 'ZERO_AMOUNT');

  /* Re-checked rather than trusted: the wallet is chosen at pay time and may
     have been deleted between the modal opening and this call. */
  var wallet = ownedWallet_(user.id, str_(body.walletId, 'walletId', { required: true }));

  /* An investment wallet is not a current account. Paying a mortgage out of a
     brokerage is not a transfer this app can model — it would need a sale — so
     it is refused rather than silently booked as an expense against holdings. */
  if (wallet.mode === 'investment') {
    throw bad_('Pay from a spending wallet, not an investment wallet', 'WRONG_WALLET_MODE');
  }

  var paidOn = isoDate_((body && body.date) || toDateKey_(new Date()), 'date');

  var tx = {
    id: uuid_(), userId: user.id,
    walletId: wallet.id, toWalletId: '', type: 'expense',
    amount: money_(amount),
    /* Overridable, because a user whose categories include "Mortgage" should be
       able to use it and have the figure land in the right budget. */
    category: body.category ? str_(body.category, 'category', { max: 60 }) : 'Debt',
    note: body.note ? str_(body.note, 'note', { required: false, max: 300 }) : existing.title,
    date: paidOn,
    createdAt: new Date().toISOString()
  };
  insertRow_('Transactions', tx);

  var current = Number(existing.currentBalance) || 0;
  var next = money_(Math.max(0, current - amount));

  var updated = updateRow_('Debts', id, { currentBalance: next });
  delete updated._row;

  /* Both halves, so the client reconciles its optimistic patch against what the
     server actually decided rather than guessing — the same contract
     `subscriptions.pay` returns. `overpaid` is the difference the balance could
     not absorb, which the UI needs to explain a payment larger than the debt. */
  return {
    ok: true,
    debt: decorateDebt_(updated),
    transaction: tx,
    overpaid: money_(Math.max(0, amount - current))
  };
}

function debtsDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Debts', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Debt not found', 404, 'NOT_FOUND');
  }

  /* The payments stay. They are ordinary expenses that really happened, and
     deleting them to tidy up a removed debt would rewrite history and move
     every balance and monthly total they appear in. Same reasoning as the
     `keepTransactions` path on bill splits. */
  deleteRow_('Debts', id);
  return { ok: true, id: id };
}

/* =========================================================================
 * Watchlist
 * -------------------------------------------------------------------------
 * Symbols the user is tracking but does not own. Deliberately a separate table
 * from Investments rather than a status on it: a watchlist row has no quantity,
 * no cost basis and no wallet, so folding it into Investments would mean every
 * P&L calculation, every DCA roll-up and every wallet balance would first have
 * to filter it back out. The two tables answer different questions.
 * ========================================================================= */

/** Free text, but never empty — an unlabelled row still needs a bucket to sit in. */
var WATCHLIST_DEFAULT_CATEGORY = 'Watching';

function parseWatchlist_(body) {
  var symbol = str_(body.symbol, 'symbol', { max: 20 }).toUpperCase();

  var category = str_(body.category, 'category', { required: false, max: 40 }).trim();

  return {
    symbol: symbol,
    category: category || WATCHLIST_DEFAULT_CATEGORY,
    // 0 means "no target", which is why this is not required. The client shows
    // the proximity indicator only when it is above zero.
    targetPrice: num_(body.targetPrice, 'targetPrice', { min: 0 }),
    note: str_(body.note, 'note', { required: false, max: 300 })
  };
}

/**
 * Guards against the same ticker being watched twice.
 *
 * Two rows for AAPL would show up as two rows in two different categories with
 * the same live price, and deleting one would look like it did nothing. Scoped
 * per user, and `exceptId` lets an update re-save its own row.
 */
function assertWatchlistUnique_(userId, symbol, exceptId) {
  var clash = userRows_('Watchlist', userId).filter(function (row) {
    return String(row.symbol).toUpperCase() === symbol && row.id !== exceptId;
  })[0];

  if (clash) {
    throw apiError_(
      symbol + ' is already on your watchlist under "' + clash.category + '"',
      409,
      'DUPLICATE_SYMBOL'
    );
  }
}

/** Grouped the way the UI reads it: category, then symbol. */
function watchlistList_(user, query) {
  var rows = userRows_('Watchlist', user.id);

  if (query && query.category) {
    rows = rows.filter(function (row) {
      return String(row.category).toLowerCase() === String(query.category).toLowerCase();
    });
  }

  return rows
    .map(function (row) {
      var copy = {};
      for (var k in row) if (k !== '_row') copy[k] = row[k];
      return copy;
    })
    .sort(function (a, b) {
      return String(a.category).localeCompare(String(b.category)) ||
        String(a.symbol).localeCompare(String(b.symbol));
    });
}

function watchlistCreate_(user, body) {
  var parsed = parseWatchlist_(body);
  assertWatchlistUnique_(user.id, parsed.symbol, null);

  var entry = {
    id: uuid_(), userId: user.id,
    symbol: parsed.symbol, category: parsed.category,
    targetPrice: parsed.targetPrice, note: parsed.note,
    createdAt: new Date().toISOString()
  };

  insertRow_('Watchlist', entry);
  return entry;
}

function watchlistUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Watchlist', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Watchlist entry not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var parsed = parseWatchlist_(merged);
  assertWatchlistUnique_(user.id, parsed.symbol, id);

  var updated = updateRow_('Watchlist', id, parsed);
  delete updated._row;
  return updated;
}

function watchlistDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Watchlist', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Watchlist entry not found', 404, 'NOT_FOUND');
  }
  deleteRow_('Watchlist', id);
  return { ok: true, id: id };
}

/* =========================================================================
 * Financial inbox
 * -------------------------------------------------------------------------
 * Micro-IOUs, informal debts and short reminders — the things people
 * currently keep in a chat message to themselves.
 *
 * Every handler here is deliberately dull. The feature's value is entirely in
 * how cheap capture is, so the write path is one required field and the read
 * path is a filter and a sort. Nothing here computes money; see the schema
 * note above the table.
 * ========================================================================= */

/** The three things an item can be. Anything else is refused at the door. */
var INBOX_TYPES = ['to-pay', 'to-receive', 'note'];

/** A one-line note. Long enough for a sentence, short enough to stay a note. */
var INBOX_MAX_TEXT = 200;

/**
 * The stored status, defaulted.
 *
 * Blank means pending, the same convention `goalStatus_` uses and for the same
 * reason: a row added by hand in the Sheet, or written before a column
 * existed, must fail towards the state that still lets the user act on it.
 */
function inboxStatus_(item) {
  return String((item && item.status) || '').trim().toLowerCase() === 'resolved'
    ? 'resolved'
    : 'pending';
}

function inboxType_(value) {
  var type = String(value || '').trim().toLowerCase();
  return INBOX_TYPES.indexOf(type) === -1 ? 'note' : type;
}

/**
 * What the client is allowed to set.
 *
 * `status`, `resolvedAt` and `transactionId` are absent on purpose: they are
 * written by `inbox.resolve` and by nothing else, so a patch cannot close an
 * item and invent a transaction id that points nowhere.
 */
function parseInbox_(body) {
  var text = str_(body.text, 'text', { max: INBOX_MAX_TEXT });
  if (!text) throw bad_('"text" is required', 'EMPTY_TEXT');

  return {
    text: text,
    /* Optional, and floored at zero rather than refused: an item with no
       figure is the common case, and a negative one would only ever be a typo
       for the direction that `type` already carries. */
    amount: money_(Math.max(0, num_(body.amount, 'amount', { min: 0, fallback: 0 }))),
    dueDate: body.dueDate ? isoDate_(body.dueDate, 'dueDate') : '',
    type: inboxType_(body.type)
  };
}

function decorateInbox_(item) {
  var amount = Number(item.amount) || 0;
  var type = inboxType_(item.type);

  return {
    id: item.id, userId: item.userId,
    text: item.text,
    amount: amount,
    dueDate: item.dueDate || '',
    type: type,
    status: inboxStatus_(item),
    createdAt: item.createdAt,
    resolvedAt: item.resolvedAt || '',
    transactionId: item.transactionId || '',
    /* Computed here so the client never has to decide what "can be recorded"
       means: an amount, and a direction to record it in. */
    convertible: amount > 0 && type !== 'note'
  };
}

function inboxList_(user, query) {
  var rows = userRows_('Inbox', user.id).map(function (row) {
    var copy = {};
    for (var k in row) if (k !== '_row') copy[k] = row[k];
    return decorateInbox_(copy);
  });

  /* `?status=pending` for the dashboard widget, which never shows the rest.
     Filtered here rather than client-side so a long history of resolved items
     does not travel down the wire to be thrown away. */
  if (query && query.status) {
    var wanted = String(query.status).toLowerCase();
    rows = rows.filter(function (row) { return row.status === wanted; });
  }

  return rows.sort(function (a, b) {
    /* Open items first; within them, the ones with a date, soonest first. An
       item with no date is not urgent, it is just unfinished, so it sorts
       after every dated one rather than winning on an empty string. */
    if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
    var da = a.dueDate || '9999-12-31';
    var db = b.dueDate || '9999-12-31';
    return da.localeCompare(db) || String(b.createdAt).localeCompare(String(a.createdAt));
  });
}

function inboxCreate_(user, body) {
  var parsed = parseInbox_(body);

  var item = {
    id: uuid_(), userId: user.id,
    text: parsed.text, amount: parsed.amount, dueDate: parsed.dueDate, type: parsed.type,
    status: 'pending',
    createdAt: new Date().toISOString(),
    resolvedAt: '',
    transactionId: ''
  };

  insertRow_('Inbox', item);
  return decorateInbox_(item);
}

function inboxUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Inbox', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Inbox item not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var updated = updateRow_('Inbox', id, parseInbox_(merged));
  delete updated._row;
  return decorateInbox_(updated);
}

/**
 * Close an item.
 *
 * -------------------------------------------------------------------------
 * WHY THIS DOES NOT WRITE THE TRANSACTION ITSELF
 * -------------------------------------------------------------------------
 * The obvious design has this handler take a walletId and post the expense,
 * the way `goals.purchase` and `debts.pay` do. It would be wrong here.
 *
 * Those two know exactly what they are writing: an amount already on the row,
 * against a goal or debt that defines the category. An inbox item knows a
 * number and a sentence. Which wallet, which category, which date, whether it
 * was even the full amount — all of that is still a decision, and it is the
 * decision the transaction form already exists to take. So the client creates
 * the Transaction through the normal endpoint, with the normal validation, and
 * then tells this handler which row it produced.
 *
 * `transactionId` is therefore accepted rather than generated. It is a
 * reference for the user's own benefit, not an integrity constraint: the
 * Transaction is real whether or not this second write lands, and an item
 * resolved without a link is simply one somebody ticked off.
 *
 * Resolving twice is not an error. The second call is the same request
 * arriving again after a flaky connection, and failing it would show the user
 * an error about an item that is already closed.
 */
function inboxResolve_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Inbox', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Inbox item not found', 404, 'NOT_FOUND');
  }

  if (inboxStatus_(existing) === 'resolved') {
    var already = {};
    for (var k in existing) if (k !== '_row') already[k] = existing[k];
    return decorateInbox_(already);
  }

  var updated = updateRow_('Inbox', id, {
    status: 'resolved',
    resolvedAt: new Date().toISOString(),
    transactionId: body && body.transactionId
      ? str_(body.transactionId, 'transactionId', { max: 80 })
      : ''
  });
  delete updated._row;
  return decorateInbox_(updated);
}

/** Back to pending — an undo for a mis-tapped checkbox. */
function inboxReopen_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Inbox', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Inbox item not found', 404, 'NOT_FOUND');
  }

  /* The transaction link is cleared along with the status. Reopening says
     "this is not done after all", and a pending item pointing at an expense
     that was already written would be a claim nobody can act on. The
     Transaction itself stays: it happened, and removing it is its own
     decision, taken on the Activity screen. */
  var updated = updateRow_('Inbox', id, { status: 'pending', resolvedAt: '', transactionId: '' });
  delete updated._row;
  return decorateInbox_(updated);
}

function inboxDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Inbox', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Inbox item not found', 404, 'NOT_FOUND');
  }
  /* Nothing to cascade: an inbox item owns no money. A Transaction it points
     at is an ordinary row and stays exactly where it is. */
  deleteRow_('Inbox', id);
  return { ok: true, id: id };
}

/* =========================================================================
 * Notes
 * -------------------------------------------------------------------------
 * Long text, one page per topic, optionally pointing at records elsewhere in
 * the app. Text only — nothing here moves money, so nothing cascades.
 *
 * ---------------------------------------------------------------------------
 * STALE SAVES
 * ---------------------------------------------------------------------------
 * The editor autosaves, so a note open on a phone and a laptop would quietly
 * overwrite one with the other. Every update therefore carries the
 * `updatedAt` it was based on (`baseUpdatedAt`); if the row has moved on since,
 * the save is refused with 409 CONFLICT and the client asks the user to reload
 * or overwrite. Overwrite resends with `force: true`.
 *
 * ---------------------------------------------------------------------------
 * A WORKBOOK WITHOUT THE SHEET
 * ---------------------------------------------------------------------------
 * Reads answer an empty list rather than SHEET_MISSING, so an app deployed
 * before anyone ran `createMissingSheets()` still loads. The first write
 * creates the sheet with exactly the headers `createMissingSheets()` would.
 * ========================================================================= */

var NOTE_TITLE_MAX = 200;
/* A Sheets cell holds 50,000 characters. The margin covers the apostrophe
   `serialize_` adds and leaves room should the column ever carry more. */
var NOTE_BODY_MAX = 40000;
var NOTE_REFS_MAX = 20;
var NOTE_REF_TYPES = ['transaction', 'wallet', 'goal', 'subscription', 'split'];

function notesSheetExists_() {
  return Boolean(spreadsheet_().getSheetByName('Notes'));
}

/**
 * Accepts the array the client sends or the JSON string the sheet holds, and
 * answers a clean, de-duplicated list. Anything malformed is dropped rather
 * than thrown: a broken pointer must not make the note itself unreadable.
 */
function parseNoteRefs_(value) {
  var list = value;
  if (typeof list === 'string') {
    try {
      list = list ? JSON.parse(list) : [];
    } catch (err) {
      list = [];
    }
  }
  if (Object.prototype.toString.call(list) !== '[object Array]') return [];

  var seen = {};
  var out = [];
  list.forEach(function (ref) {
    if (!ref || typeof ref !== 'object') return;
    var type = String(ref.type || '').trim();
    var id = String(ref.id || '').trim();
    if (NOTE_REF_TYPES.indexOf(type) === -1 || !id || id.length > 80) return;
    if (seen[type + ':' + id]) return;
    seen[type + ':' + id] = true;
    out.push({ type: type, id: id });
  });
  return out;
}

/**
 * Validates what the client may set. Title and body are deliberately *not*
 * trimmed: the editor shows exactly what was typed, and a save that answered
 * with a different string would fight the cursor.
 */
function parseNote_(body) {
  var title = body.title === undefined || body.title === null ? '' : String(body.title);
  /* One line: a pasted newline in the title is a space, not a second line. */
  title = title.replace(/[\r\n]+/g, ' ');
  if (title.length > NOTE_TITLE_MAX) {
    throw bad_('"title" must be ' + NOTE_TITLE_MAX + ' characters or fewer');
  }

  var text = body.body === undefined || body.body === null ? '' : String(body.body);
  if (text.length > NOTE_BODY_MAX) {
    throw bad_('"body" must be ' + NOTE_BODY_MAX + ' characters or fewer');
  }

  var refs = parseNoteRefs_(body.refs);
  if (refs.length > NOTE_REFS_MAX) {
    throw bad_('A note can reference at most ' + NOTE_REFS_MAX + ' records');
  }

  return { title: title, body: text, refs: refs, pinned: bool_(body.pinned, false) };
}

/** The row as the client sees it: refs as an array, no sheet bookkeeping. */
function decorateNote_(row) {
  return {
    id: row.id,
    userId: row.userId,
    title: row.title || '',
    body: row.body || '',
    refs: parseNoteRefs_(row.refs),
    pinned: Boolean(row.pinned),
    createdAt: row.createdAt || '',
    updatedAt: row.updatedAt || row.createdAt || ''
  };
}

/**
 * Strictly later than `previous`, so two saves inside one millisecond still
 * produce two different versions and the stale check can tell them apart.
 */
function noteStamp_(previous) {
  var now = new Date();
  var prev = previous ? new Date(previous) : null;
  if (prev && !isNaN(prev.getTime()) && now.getTime() <= prev.getTime()) {
    now = new Date(prev.getTime() + 1);
  }
  return now.toISOString();
}

function ownedNote_(user, query) {
  var id = str_(query.id, 'id');
  if (!notesSheetExists_()) throw apiError_('Note not found', 404, 'NOT_FOUND');
  var existing = findById_('Notes', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Note not found', 404, 'NOT_FOUND');
  }
  return existing;
}

function notesList_(user) {
  if (!notesSheetExists_()) return [];
  return userRows_('Notes', user.id)
    .map(decorateNote_)
    .sort(function (a, b) {
      /* Pinned first, then most recently edited — the order the list shows. */
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });
}

function notesGet_(user, query) {
  return decorateNote_(ownedNote_(user, query));
}

function notesCreate_(user, body) {
  var parsed = parseNote_(body || {});
  /* An empty page is not a note. The client only creates once something has
     been typed; this stops a script or a double tap filling the sheet with
     blank rows. */
  if (!parsed.title.trim() && !parsed.body.trim()) {
    throw bad_('A note needs a title or some text');
  }

  ensureSheet_('Notes');
  var stamp = new Date().toISOString();
  var note = {
    id: uuid_(), userId: user.id,
    title: parsed.title, body: parsed.body,
    refs: JSON.stringify(parsed.refs),
    pinned: parsed.pinned,
    createdAt: stamp,
    updatedAt: stamp
  };

  insertRow_('Notes', note);
  return decorateNote_(note);
}

function notesUpdate_(user, query, body) {
  body = body || {};
  var existing = ownedNote_(user, query);
  var current = decorateNote_(existing);

  /* The stale check. Skipped only when the client explicitly chose to
     overwrite, or sent no base at all (a script, or a pin toggle from the
     list, which does not touch the text). */
  var base = body.baseUpdatedAt === undefined || body.baseUpdatedAt === null
    ? ''
    : String(body.baseUpdatedAt);
  if (base && !bool_(body.force, false) && base !== current.updatedAt) {
    throw apiError_(
      'This note was changed somewhere else since you opened it',
      409,
      'CONFLICT'
    );
  }

  var merged = {
    title: Object.prototype.hasOwnProperty.call(body, 'title') ? body.title : current.title,
    body: Object.prototype.hasOwnProperty.call(body, 'body') ? body.body : current.body,
    refs: Object.prototype.hasOwnProperty.call(body, 'refs') ? body.refs : current.refs,
    pinned: Object.prototype.hasOwnProperty.call(body, 'pinned') ? body.pinned : current.pinned
  };
  var parsed = parseNote_(merged);

  /* Pinning is not editing: it keeps the note's place in "last edited" and,
     more importantly, its version, so pinning from the list never makes an
     editor open elsewhere hit a conflict on its next autosave. */
  var edited = ['title', 'body', 'refs'].some(function (key) {
    return Object.prototype.hasOwnProperty.call(body, key);
  });

  var updated = updateRow_('Notes', existing.id, {
    title: parsed.title,
    body: parsed.body,
    refs: JSON.stringify(parsed.refs),
    pinned: parsed.pinned,
    updatedAt: edited ? noteStamp_(current.updatedAt) : current.updatedAt
  });
  delete updated._row;
  return decorateNote_(updated);
}

function notesDelete_(user, query) {
  var existing = ownedNote_(user, query);
  /* Nothing to cascade: a note only points at records, it owns none. */
  deleteRow_('Notes', existing.id);
  return { ok: true, id: existing.id };
}

/* =========================================================================
 * Subscriptions & recurring bills
 *
 * Just-in-time rather than scheduled: nothing runs on a timer. A subscription
 * carries a `nextDueDate`, the UI shows it as due once that date arrives, and
 * confirming payment does two things atomically enough for a spreadsheet —
 * writes a real expense Transaction, then rolls the date to the next cycle.
 *
 * Rolling forward from the OLD due date rather than from today is deliberate:
 * a bill missed for two months then paid twice lands on the two months it was
 * actually for, instead of silently swallowing a cycle.
 * ========================================================================= */

var SUBSCRIPTION_FREQUENCIES = ['weekly', 'monthly', 'yearly'];

/**
 * The next due date after `dateKey`, clamped to real calendar days.
 *
 * Naive month arithmetic overflows: 31 Jan + 1 month lands on 3 Mar because
 * February has no 31st. Anchoring to the last day of the target month keeps a
 * month-end bill on the month end, which is how billing actually behaves.
 */
function advanceDueDate_(dateKey, frequency) {
  var parts = String(dateKey || '').split('-');
  var year = Number(parts[0]);
  var monthIndex = Number(parts[1]) - 1;
  var day = Number(parts[2]);

  if (!isFinite(year) || !isFinite(monthIndex) || !isFinite(day)) {
    throw bad_('Cannot advance an invalid due date: "' + dateKey + '"');
  }

  if (frequency === 'weekly') {
    return toDateKey_(new Date(year, monthIndex, day + 7));
  }

  var step = frequency === 'yearly' ? 12 : 1;
  var target = monthIndex + step;
  var targetYear = year + Math.floor(target / 12);
  var targetMonth = ((target % 12) + 12) % 12;

  // Day 0 of the following month is the last day of the target month.
  var lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
  return toDateKey_(new Date(targetYear, targetMonth, Math.min(day, lastDay)));
}

function parseSubscription_(userId, body) {
  var walletId = str_(body.walletId, 'walletId');
  ownedWallet_(userId, walletId);

  return {
    name: str_(body.name, 'name', { max: 80 }),
    amount: num_(body.amount, 'amount', { min: 0 }),
    walletId: walletId,
    category: str_(body.category, 'category', { max: 60 }),
    frequency: oneOf_(body.frequency, 'frequency', SUBSCRIPTION_FREQUENCIES, 'monthly'),
    nextDueDate: isoDate_(body.nextDueDate || toDateKey_(new Date()), 'nextDueDate'),
    note: str_(body.note, 'note', { required: false, max: 300 }),
    /* The split template travels with the ordinary fields, so editing a
       subscription can turn sharing on, off, or rewrite who owes what. The
       shares are only checked for shape here — see `parseSplitTemplate_`. */
    isShared: bool_(body.isShared, false),
    splitDetails: parseSplitTemplate_(body.splitDetails),
    /* Validated on save, not at payment time: a wallet that cannot receive
       should be refused while the user is still in the form. */
    splitWalletId: body.splitWalletId
      ? ownedWallet_(userId, str_(body.splitWalletId, 'splitWalletId'), 'Wallet').id
      : ''
  };
}

/** Soonest due first — the order the timeline renders in. */
function subscriptionsList_(user) {
  return userRows_('Subscriptions', user.id)
    .map(function (row) {
      var copy = {};
      for (var k in row) if (k !== '_row') copy[k] = row[k];
      return copy;
    })
    .sort(function (a, b) {
      return String(a.nextDueDate).localeCompare(String(b.nextDueDate)) ||
        String(a.name).localeCompare(String(b.name));
    });
}

function subscriptionsCreate_(user, body) {
  var parsed = parseSubscription_(user.id, body);

  var subscription = {
    id: uuid_(), userId: user.id,
    name: parsed.name, amount: parsed.amount, walletId: parsed.walletId,
    category: parsed.category, frequency: parsed.frequency,
    nextDueDate: parsed.nextDueDate, note: parsed.note,
    createdAt: new Date().toISOString(),
    isShared: parsed.isShared, splitDetails: parsed.splitDetails,
    splitWalletId: parsed.splitWalletId
  };

  insertRow_('Subscriptions', subscription);
  return subscription;
}

function subscriptionsUpdate_(user, query, body) {
  var id = str_(query.id, 'id');
  var existing = findById_('Subscriptions', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Subscription not found', 404, 'NOT_FOUND');
  }

  var merged = {};
  for (var k in existing) if (k !== '_row') merged[k] = existing[k];
  for (var j in body) merged[j] = body[j];

  var parsed = parseSubscription_(user.id, merged);
  var updated = updateRow_('Subscriptions', id, parsed);
  delete updated._row;
  return updated;
}

function subscriptionsDelete_(user, query) {
  var id = str_(query.id, 'id');
  var existing = findById_('Subscriptions', id);
  if (!existing || existing.userId !== user.id) {
    throw apiError_('Subscription not found', 404, 'NOT_FOUND');
  }
  deleteRow_('Subscriptions', id);
  return { ok: true, id: id };
}

/**
 * Confirm a payment: write the expense, then roll the cycle.
 *
 * The transaction is dated today rather than on the due date — the money left
 * the wallet when the user confirmed, so that is the month it belongs to under
 * cash accounting. Pass `date` to override for a payment being recorded late.
 */
function subscriptionsPay_(user, query, body) {
  var id = str_(query.id, 'id');
  var subscription = findById_('Subscriptions', id);
  if (!subscription || subscription.userId !== user.id) {
    throw apiError_('Subscription not found', 404, 'NOT_FOUND');
  }

  // Re-check now rather than trusting the row: the wallet may have been
  // deleted since the subscription was set up.
  ownedWallet_(user.id, subscription.walletId);

  var amount = num_(subscription.amount, 'amount', { min: 0 });
  if (!(amount > 0)) throw bad_('This subscription has no amount to pay', 'ZERO_AMOUNT');

  var paidOn = isoDate_((body && body.date) || toDateKey_(new Date()), 'date');

  var tx = {
    id: uuid_(), userId: user.id,
    walletId: subscription.walletId, toWalletId: '', type: 'expense',
    amount: amount,
    category: subscription.category,
    note: (body && body.note) ? str_(body.note, 'note', { required: false, max: 300 })
                              : subscription.name,
    date: paidOn,
    createdAt: new Date().toISOString()
  };
  insertRow_('Transactions', tx);

  var nextDue = advanceDueDate_(subscription.nextDueDate, subscription.frequency);
  var updated = updateRow_('Subscriptions', id, { nextDueDate: nextDue });
  delete updated._row;

  /* The shared bill, if this subscription carries a template. Built from `tx`
     rather than through `billSplits.create`, which would write a second
     expense for the same payment — see the note above
     `billSplitFromSubscription_`.

     Wrapped, because the payment has already happened. A template that cannot
     produce a valid bill — someone edited the sheet by hand, a name went
     blank — must not turn a successful payment into a 400 that tells the user
     nothing was recorded when the money has in fact gone. The failure is
     reported alongside the payment instead, and the template can be fixed on
     the subscription. */
  var billSplit = null;
  var billSplitError = '';
  try {
    billSplit = billSplitFromSubscription_(user, subscription, tx);
  } catch (err) {
    billSplitError = (err && err.message) ? String(err.message) : 'The shared bill could not be created';
  }

  // Every half, so the client can reconcile its optimistic patch exactly
  // rather than guessing what the server decided.
  return {
    ok: true,
    subscription: updated,
    transaction: tx,
    billSplit: billSplit,
    billSplitError: billSplitError
  };
}

/* Must stay in step with ThemeName in the frontend types: settingsSave_ runs
   every incoming theme through oneOf_(), so a name missing here is rejected
   with a 400 and the picker silently rolls back. */
var THEMES = [
  'light', 'dark', 'custom',
  'ocean', 'forest', 'sunset', 'cyberpunk', 'rosegold',
  'midnight', 'dracula', 'nord', 'solarized', 'amethyst',
  /* Minimal & cute. */
  'matcha', 'oatmilk', 'sakura', 'lavender', 'daylight',
  'cocoa', 'moonlight', 'pine', 'slate', 'twilight',
  /* Brand palettes. An id missing here is rejected with a 400 and the
     client silently rolls the selection back — which is exactly what
     happened the last time themes were added without touching this. */
  'bangkok-bank', 'kasikornbank', 'krungthai', 'scb', 'krungsri', 'ttb', 'uob', 'cimb-thai', 'gsb', 'baac', 'kkp', 'tisco', 'ghb', 'lh-bank', 'standard-chartered', 'icbc', 'thai-credit',
  'spotify', 'youtube', 'facebook', 'microsoft-teams'
];

/* Must stay in step with FONTS in frontend/src/lib/fonts.ts. An id not listed
   here is rejected with a 400 rather than written through to a stylesheet. */
var FONTS = ['outfit', 'system', 'inter', 'prompt', 'sarabun', 'noto-sans-thai', 'sans-serif'];

/** '' (the system face) or a known id. Anything else is a 400. */
function fontId_(value) {
  return oneOf_(value, 'fontFamily', FONTS, '');
}

/** CSS custom properties the client may override in the `custom` theme. */
var ALLOWED_CUSTOM_VARS = [
  '--bg', '--surface', '--surface-2', '--border', '--text', '--text-muted',
  '--accent', '--accent-contrast', '--positive', '--negative', '--warning', '--radius'
];

function sanitizeCustomVars_(input) {
  if (!input || typeof input !== 'object') return {};
  var out = {};
  Object.keys(input).forEach(function (key) {
    if (ALLOWED_CUSTOM_VARS.indexOf(key) === -1) return;
    var raw = String(input[key] === undefined ? '' : input[key]).trim();
    // Anything that could break out of a CSS declaration is dropped.
    if (!raw || raw.length > 40 || /[;{}<>()]/.test(raw)) return;
    out[key] = raw;
  });
  return out;
}

function normalizeCategories_(input) {
  var list = Object.prototype.toString.call(input) === '[object Array]'
    ? input
    : String(input === undefined || input === null ? '' : input).split(',');

  var seen = {};
  var out = [];
  list.forEach(function (c) {
    var name = String(c).trim();
    if (!name || seen[name.toLowerCase()]) return;
    seen[name.toLowerCase()] = true;
    out.push(name);
  });
  return out.length ? out.slice(0, 100) : DEFAULT_CATEGORIES.slice();
}

function settingsGet_(user) {
  var existing = getSettingsRow_(user.id);
  if (existing) {
    delete existing._row;
    /* The library goes out through the same validator the write path uses.
       The column type already guarantees an array, but the *entries* are
       whatever was in the cell — including whatever a hand-edit left there —
       and the client renders them directly. Validating on the way out means
       one malformed row cannot take the screen down. */
    existing.customThemes = themeLibrary_(existing);
    return existing;
  }
  return insertRow_('Settings', defaultSettings_(user.id));
}

/** The one place a Settings row is written. Stamps updatedAt and upserts. */
function persistSettings_(userId, next) {
  next.userId = userId;
  next.updatedAt = new Date().toISOString();

  var saved = findById_('Settings', userId)
    ? updateRow_('Settings', userId, next)
    : insertRow_('Settings', next);

  delete saved._row;
  return saved;
}

function settingsSave_(user, body) {
  var current = getSettingsRow_(user.id) || defaultSettings_(user.id);

  var theme = body.theme !== undefined ? oneOf_(body.theme, 'theme', THEMES) : current.theme;

  var next = {
    userId: user.id,
    theme: theme,
    accent: body.accent !== undefined ? str_(body.accent, 'accent', { max: 20 }) : current.accent,
    customVars: body.customVars !== undefined
      ? sanitizeCustomVars_(body.customVars)
      : current.customVars,
    currency: body.currency !== undefined
      ? str_(body.currency, 'currency', { max: 8 }).toUpperCase()
      : current.currency,
    displayCurrency: body.displayCurrency !== undefined
      ? str_(body.displayCurrency, 'displayCurrency', { required: false, max: 8 }).toUpperCase()
      : current.displayCurrency,
    fxRate: body.fxRate !== undefined ? num_(body.fxRate, 'fxRate', { min: 0 }) : current.fxRate,
    fxRateUpdatedAt: body.fxRate !== undefined
      ? new Date().toISOString()
      : current.fxRateUpdatedAt,
    locale: body.locale !== undefined ? str_(body.locale, 'locale', { max: 12 }) : current.locale,
    monthlyIncome: body.monthlyIncome !== undefined
      ? num_(body.monthlyIncome, 'monthlyIncome', { min: 0 })
      : current.monthlyIncome,
    categories: body.categories !== undefined
      ? normalizeCategories_(body.categories)
      : current.categories,
    /* The library itself is only ever written through the themes.* handlers — a
       settings.save that happened to carry a stale copy must not roll it back. */
    customThemes: themeLibrary_(current),
    /* Selecting a built-in preset unlinks whatever library entry was worn, so
       the picker cannot show two things active at once. */
    activeCustomThemeId: theme === 'custom'
      ? (body.activeCustomThemeId !== undefined
          ? str_(body.activeCustomThemeId, 'activeCustomThemeId', { required: false, max: 40 })
          : current.activeCustomThemeId || '')
      : '',
    /* Not forced to '' outside the custom theme the way activeCustomThemeId is.
       That field is a reference into the library and would dangle; a typeface is
       a standalone scalar, so whether a preset keeps or clears it is the
       client's call, not a correctness constraint. */
    fontFamily: body.fontFamily !== undefined ? fontId_(body.fontFamily) : (current.fontFamily || ''),
    mobileNavConfig: body.mobileNavConfig !== undefined
      ? sanitizeNavConfig_(body.mobileNavConfig)
      : (current.mobileNavConfig || {}),
    paydays: body.paydays !== undefined
      ? sanitizePaydays_(body.paydays)
      : (current.paydays || [])
  };

  return persistSettings_(user.id, next);
}

/**
 * Shape-check the mobile nav layout without pretending to understand it.
 *
 * The server has no route list — see the note on the column — so this enforces
 * the *shape* and nothing else: two arrays of short, plausible identifiers,
 * bounded in length. Anything unrecognised is the client's problem to repair,
 * which it does on every read.
 *
 * The bounds are the point. Without them a malformed or hostile write could put
 * a megabyte of strings in a cell that the app then parses on every boot.
 */
var NAV_SLOT_MAX = 12;

function sanitizeNavConfig_(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  var clean = function (list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length && out.length < NAV_SLOT_MAX; i += 1) {
      var id = String(list[i] === null || list[i] === undefined ? '' : list[i]).trim();
      // Route ids are lowercase words. Anything else is not one, whatever the
      // client thinks it is sending.
      if (/^[a-z][a-z0-9-]{0,39}$/.test(id) && out.indexOf(id) === -1) out.push(id);
    }
    return out;
  };

  return { tabs: clean(value.tabs), arc: clean(value.arc) };
}

/** Days of the month, 1-31, deduped and sorted. Anything else is dropped. */
var MAX_PAYDAYS = 8;

function sanitizePaydays_(value) {
  if (!Array.isArray(value)) return [];
  var seen = {};
  var out = [];
  for (var i = 0; i < value.length; i += 1) {
    var day = Math.round(Number(value[i]));
    if (!isFinite(day) || day < 1 || day > 31 || seen[day]) continue;
    seen[day] = true;
    out.push(day);
  }
  out.sort(function (a, b) { return a - b; });
  return out.slice(0, MAX_PAYDAYS);
}

/* =========================================================================
 * Theme library
 * -------------------------------------------------------------------------
 * Saved palettes live as a JSON array in Settings.customThemes — see the note
 * on that column for why there is no CustomThemes sheet.
 *
 * Activating an entry *materialises* it into the plain `theme: 'custom'` +
 * `customVars` fields the app has always used. That redundancy is the point:
 * the client's anti-FOUC boot script reads only those two, so a saved theme
 * paints before first paint on the next load without the boot script having to
 * learn what a library is.
 *
 * Every write here answers with the whole Settings row, so the client replaces
 * its settings in one round trip instead of writing and then re-reading.
 * ========================================================================= */

/** Plenty for a person, and keeps the cell far under the 50k character limit. */
var MAX_CUSTOM_THEMES = 24;

/**
 * The library as an array, whatever the cell actually held.
 *
 * coerce_('json') answers `{}` for an empty cell and for anything unparseable,
 * so an array is never guaranteed — every read goes through here.
 */
function themeLibrary_(settings) {
  var raw = settings && settings.customThemes;
  if (Object.prototype.toString.call(raw) !== '[object Array]') return [];

  var out = [];
  raw.forEach(function (entry) {
    if (!entry || typeof entry !== 'object') return;
    var id = String(entry.id || '').trim();
    if (!id) return;
    out.push({
      id: id,
      name: String(entry.name || 'Untitled').trim().slice(0, 40) || 'Untitled',
      colors: sanitizeCustomVars_(entry.colors),
      /* Tolerant, unlike the create/update path: a theme saved before fonts
         existed, or one naming a face since retired, must still open rather
         than 400 the whole library read. */
      fontFamily: FONTS.indexOf(String(entry.fontFamily || '')) === -1
        ? ''
        : String(entry.fontFamily),
      createdAt: String(entry.createdAt || ''),
      updatedAt: String(entry.updatedAt || '')
    });
  });
  return out;
}

function findTheme_(library, id) {
  for (var i = 0; i < library.length; i += 1) {
    if (library[i].id === id) return { theme: library[i], index: i };
  }
  return null;
}

/**
 * Copies a library entry into the fields that actually paint the app.
 *
 * `accent` is lifted out of the palette so the accent picker and the theme
 * agree; without it SettingsContext's inline --accent would override the
 * palette's own accent and every saved theme would wear the same blue.
 */
function wearTheme_(next, theme) {
  next.theme = 'custom';
  next.customVars = theme.colors;
  next.activeCustomThemeId = theme.id;
  next.fontFamily = theme.fontFamily || '';
  if (theme.colors['--accent']) next.accent = theme.colors['--accent'];
  return next;
}

/** The mutable half of a Settings row, ready to be patched and persisted. */
function settingsDraft_(user) {
  var current = getSettingsRow_(user.id) || defaultSettings_(user.id);
  return {
    userId: user.id,
    theme: current.theme,
    accent: current.accent,
    customVars: current.customVars,
    currency: current.currency,
    displayCurrency: current.displayCurrency,
    fxRate: current.fxRate,
    fxRateUpdatedAt: current.fxRateUpdatedAt,
    locale: current.locale,
    monthlyIncome: current.monthlyIncome,
    categories: current.categories,
    customThemes: themeLibrary_(current),
    activeCustomThemeId: current.activeCustomThemeId || '',
    fontFamily: current.fontFamily || ''
  };
}

function themesList_(user) {
  var current = getSettingsRow_(user.id) || defaultSettings_(user.id);
  return {
    themes: themeLibrary_(current),
    activeCustomThemeId: current.activeCustomThemeId || ''
  };
}

function themesCreate_(user, body) {
  var next = settingsDraft_(user);

  if (next.customThemes.length >= MAX_CUSTOM_THEMES) {
    throw bad_('You can keep up to ' + MAX_CUSTOM_THEMES + ' saved themes. Delete one first.');
  }

  var name = str_(body.name, 'name', { max: 40 });
  var colors = sanitizeCustomVars_(body.colors);
  if (!Object.keys(colors).length) throw bad_('A theme needs at least one colour');

  var now = new Date().toISOString();
  var theme = {
    id: uuid_(),
    name: name,
    colors: colors,
    fontFamily: fontId_(body.fontFamily),
    createdAt: now,
    updatedAt: now
  };
  next.customThemes.push(theme);

  // Saving a palette you have been previewing and *not* wearing it would be a
  // surprise, so activation is the default and is only opted out of explicitly.
  if (body.activate !== false) wearTheme_(next, theme);

  return persistSettings_(user.id, next);
}

function themesUpdate_(user, query, body) {
  var next = settingsDraft_(user);
  var found = findTheme_(next.customThemes, str_(query.id, 'id', { max: 40 }));
  if (!found) throw apiError_('Theme not found', 404, 'NOT_FOUND');

  var theme = found.theme;
  if (body.name !== undefined) theme.name = str_(body.name, 'name', { max: 40 });
  if (body.colors !== undefined) {
    var colors = sanitizeCustomVars_(body.colors);
    if (!Object.keys(colors).length) throw bad_('A theme needs at least one colour');
    theme.colors = colors;
  }
  if (body.fontFamily !== undefined) theme.fontFamily = fontId_(body.fontFamily);
  theme.updatedAt = new Date().toISOString();

  // Editing the theme you are wearing has to repaint it, or the screen would
  // keep the old colours until the next activate.
  if (body.activate === true || next.activeCustomThemeId === theme.id) wearTheme_(next, theme);

  return persistSettings_(user.id, next);
}

function themesDelete_(user, query) {
  var next = settingsDraft_(user);
  var found = findTheme_(next.customThemes, str_(query.id, 'id', { max: 40 }));
  if (!found) throw apiError_('Theme not found', 404, 'NOT_FOUND');

  next.customThemes.splice(found.index, 1);

  /* Deleting the theme you are wearing unlinks it but leaves the colours on
     screen. Snapping back to the stock palette mid-click would read as the app
     losing your work rather than as the list losing a row. */
  if (next.activeCustomThemeId === found.theme.id) next.activeCustomThemeId = '';

  return persistSettings_(user.id, next);
}

function themesActivate_(user, query) {
  var next = settingsDraft_(user);
  var found = findTheme_(next.customThemes, str_(query.id, 'id', { max: 40 }));
  if (!found) throw apiError_('Theme not found', 404, 'NOT_FOUND');

  wearTheme_(next, found.theme);
  return persistSettings_(user.id, next);
}

/* =========================================================================
 * Bill splits
 * -------------------------------------------------------------------------
 * WHY BOTH HALVES ARE WRITTEN SERVER-SIDE
 * -------------------------------------------------------------------------
 * Creating a split bill is two writes that must not come apart: an expense
 * Transaction for what was actually paid, and the BillSplits row that says who
 * owes what back. Done as two calls from the client, a failure between them
 * leaves either an expense nobody is tracking or a bill for money that never
 * left the wallet — and the user has no way to tell which.
 *
 * So both land in one handler, inside the script lock the router already
 * takes for every write. The same is true of a repayment: the income row and
 * the isPaid flag are one fact, not two.
 *
 * Each handler answers with every row it touched, so the client can reconcile
 * its optimistic patch against what the server actually decided rather than
 * guessing. That is the shape subscriptionsPay_ established.
 *
 * -------------------------------------------------------------------------
 * WHAT THE ARITHMETIC MEANS
 * -------------------------------------------------------------------------
 *   totalAmount          what left the wallet
 *   sum(splits)          what other people owe back
 *   totalAmount - sum    the payer's own share — never stored, always implied
 *
 * So the shares are allowed to sum to *less* than the total and usually do:
 * you were at the dinner too. They may never sum to more, which would mean
 * collecting more than was spent.
 * ========================================================================= */

var BILL_SPLIT_STATUSES = ['open', 'settled'];

/** Money comparisons need a tolerance; two decimal places is as fine as it gets. */
var SPLIT_EPSILON = 0.005;

/* ---------------------------------------------------------------------------
 * PARTIAL PAYMENTS AND WRITE-OFFS — inside Splits (JSON), no new column
 * ---------------------------------------------------------------------------
 * A share may carry two optional keys:
 *   payments    [{ txId, amount, date, clientId?, extraTxId? }], one income
 *               row each, oldest first
 *   writtenOff  the remainder the user stopped expecting. No transaction:
 *               the whole bill already left the wallet as an expense, so the
 *               payer's spending is already right.
 *
 * A share written before these keys existed reads as: isPaid → one payment of
 * the full amount (its repaymentTxId), otherwise none. `isPaid` (fully paid
 * with money) and `repaymentTxId` (the latest payment's row) are still kept
 * up to date, so an older client reads every share correctly.
 *
 * Every write copies the share and changes only what it means to change, so
 * a key this version does not know about survives.
 * ------------------------------------------------------------------------- */

var SHARE_PAYMENTS_MAX = 50;

function isArrayValue_(value) {
  return Object.prototype.toString.call(value) === '[object Array]';
}

/** A shallow copy that keeps every key, known or not. */
function copyShare_(share) {
  var out = {};
  if (share && typeof share === 'object') {
    Object.keys(share).forEach(function (key) { out[key] = share[key]; });
  }
  return out;
}

/** The share's payments, reading an old-format paid share as one full payment. */
function sharePayments_(share) {
  if (share && isArrayValue_(share.payments)) {
    return share.payments
      .filter(function (p) { return p && Number(p.amount) > 0; })
      .map(copyShare_);
  }
  if (share && share.isPaid) {
    return [{
      txId: String(share.repaymentTxId || ''),
      amount: money_(Number(share.amount) || 0),
      date: ''
    }];
  }
  return [];
}

/** What a share comes to: paid, written off, still owed. */
function shareState_(share) {
  var amount = money_(Number(share && share.amount) || 0);
  var payments = sharePayments_(share);
  var paid = money_(payments.reduce(function (sum, p) { return sum + (Number(p.amount) || 0); }, 0));
  var writtenOff = money_(Math.max(0, Number(share && share.writtenOff) || 0));
  var remaining = money_(Math.max(0, amount - paid - writtenOff));
  return {
    amount: amount,
    payments: payments,
    paid: paid,
    writtenOff: writtenOff,
    remaining: remaining,
    settled: remaining <= SPLIT_EPSILON,
    fullyPaid: paid >= amount - SPLIT_EPSILON
  };
}

/** The share with new payments / write-off, every other key kept. */
function shareWith_(share, payments, writtenOff) {
  var next = copyShare_(share);
  delete next.index;
  next.amount = money_(Number(share && share.amount) || 0);
  next.payments = payments;
  next.writtenOff = money_(Math.max(0, Number(writtenOff) || 0));
  next.isPaid = shareState_(next).fullyPaid;
  var last = payments.length ? payments[payments.length - 1] : null;
  next.repaymentTxId = last ? String(last.txId || '') : '';
  return next;
}

/** Shared lookup for the share-level handlers. */
function billShareFor_(user, query, body) {
  var bill = findById_('BillSplits', str_(query.id, 'id'));
  if (!bill || bill.userId !== user.id) {
    throw apiError_('Bill split not found', 404, 'NOT_FOUND');
  }
  var splits = isArrayValue_(bill.splitsJSON) ? bill.splitsJSON.slice() : [];
  var index = Math.round(num_((body && body.index) !== undefined ? body.index : query.index,
                              'index', { min: 0, required: true }));
  var share = splits[index];
  if (!share) throw apiError_('That person is not on this bill', 404, 'SPLIT_NOT_FOUND');
  return { bill: bill, splits: splits, index: index, share: share };
}

function saveShares_(bill, splits) {
  /* A Sheets cell holds 50,000 characters; refuse well before that rather
     than have the write fail half-way. */
  if (JSON.stringify(splits).length > 45000) {
    throw bad_('This bill has too many payments to record more. Settle or delete it instead.', 'BILL_TOO_LARGE');
  }
  var updated = updateRow_('BillSplits', bill.id, {
    splitsJSON: splits,
    status: splitsStatus_(splits)
  });
  delete updated._row;
  return updated;
}

/** "ref 1a2b3c4d": the first 8 letters/digits of an id, as the client writes it. */
function shortRef_(id) {
  var compact = String(id || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
  return compact ? 'ref ' + compact : '';
}

/**
 * Validates the shares array and returns it normalised.
 *
 * `repaymentTxId` is preserved rather than recomputed: an edit that rewrites
 * the shares must not silently orphan the income rows already written for the
 * people who have paid.
 */
function parseSplits_(value, totalAmount) {
  var raw = Object.prototype.toString.call(value) === '[object Array]' ? value : [];
  if (!raw.length) throw bad_('Add at least one person to split with', 'NO_SPLITS');
  if (raw.length > 50) throw bad_('A bill can be split between at most 50 people', 'TOO_MANY_SPLITS');

  var seen = {};
  var sum = 0;

  var splits = raw.map(function (entry, index) {
    var personName = str_(entry && entry.personName, 'personName', { max: 60 });

    // Two "Nick"s on one bill is almost certainly a mistake, and it makes the
    // row impossible to address by name in the UI.
    var key = personName.toLowerCase();
    if (seen[key]) throw bad_('"' + personName + '" is on this bill twice', 'DUPLICATE_PERSON');
    seen[key] = true;

    var amount = num_(entry && entry.amount, 'amount', { min: 0 });
    if (!(amount > 0)) {
      throw bad_('Every share must be greater than zero — check ' + personName, 'ZERO_SHARE');
    }
    sum += amount;

    /* Unknown keys are kept; the payment state is not taken from a request
       (only the share-level handlers write it). */
    var out = copyShare_(entry);
    delete out.payments;
    delete out.writtenOff;
    out.personName = personName;
    out.amount = money_(amount);
    out.isPaid = bool_(entry && entry.isPaid, false);
    out.repaymentTxId = str_(entry && entry.repaymentTxId, 'repaymentTxId', {
      required: false, max: 60
    });
    out.index = index;
    return out;
  });

  if (money_(sum) > money_(totalAmount) + SPLIT_EPSILON) {
    throw bad_(
      'The shares add up to ' + money_(sum) + ', which is more than the ' +
        money_(totalAmount) + ' bill',
      'SPLITS_EXCEED_TOTAL'
    );
  }

  return splits;
}

/** 'settled' once nobody owes anything. Derived, never taken from the client. */
function splitsStatus_(splits) {
  /* Settled once every share is paid or written off (fully or its remainder).
     For old-format shares this is exactly "every share isPaid". */
  var outstanding = splits.filter(function (s) { return !shareState_(s).settled; }).length;
  return outstanding === 0 ? 'settled' : 'open';
}

/** Adds the figures every screen would otherwise recompute identically. */
function decorateBillSplit_(row) {
  var splits = Object.prototype.toString.call(row.splitsJSON) === '[object Array]'
    ? row.splitsJSON
    : [];

  var owedTotal = 0;
  var recovered = 0;
  var writtenOff = 0;
  splits.forEach(function (s) {
    var state = shareState_(s);
    var collected = Math.min(state.paid, state.amount);
    owedTotal += state.amount;
    recovered += collected;
    writtenOff += Math.min(state.writtenOff, Math.max(0, state.amount - collected));
  });

  var total = Number(row.totalAmount) || 0;

  return {
    id: row.id,
    userId: row.userId,
    title: row.title,
    totalAmount: money_(total),
    walletId: row.walletId,
    note: row.note,
    splits: splits,
    /* Always derived, so a bill closed by a write-off reads as settled. */
    status: splitsStatus_(splits),
    createdAt: row.createdAt,
    expenseTxId: row.expenseTxId,
    defaultRepaymentWalletId: row.defaultRepaymentWalletId || '',

    /* Everyone else's shares added up. */
    owedTotal: money_(owedTotal),
    recovered: money_(recovered),
    /* No longer expected back; not part of `outstanding`. */
    writtenOff: money_(writtenOff),
    outstanding: money_(Math.max(0, owedTotal - recovered - writtenOff)),
    /* What the payer is genuinely out of pocket for — their own share of the
       bill. Implied by the arithmetic rather than stored, so it cannot drift. */
    ownShare: money_(total - owedTotal),
    /* Percent of what is owed that has come back. 100 when nobody owes
       anything, which reads better than 0 for a bill with no shares. */
    recoveredPercent: owedTotal > 0 ? money_((recovered / owedTotal) * 100) : 100
  };
}

function billSplitsList_(user, query) {
  var rows = userRows_('BillSplits', user.id);

  if (query && query.status) {
    var wanted = oneOf_(query.status, 'status', BILL_SPLIT_STATUSES);
    rows = rows.filter(function (r) { return (r.status || 'open') === wanted; });
  }

  // Newest first: an open bill is a thing you are chasing, and the one you
  // just created is the one you are most likely to act on.
  return rows
    .slice()
    .sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); })
    .map(decorateBillSplit_);
}

function billSplitsGet_(user, query) {
  var row = findById_('BillSplits', str_(query.id, 'id'));
  if (!row || row.userId !== user.id) {
    throw apiError_('Bill split not found', 404, 'NOT_FOUND');
  }
  return decorateBillSplit_(row);
}

/**
 * Creates the bill AND the expense it represents.
 *
 * Order matters: the Transaction is written first so that if the sheet refuses
 * the BillSplits row, what survives is an ordinary expense the user can see and
 * delete on the Activity screen. The other order would leave a bill claiming
 * money that never moved, which is invisible and actively misleading.
 */
/* =========================================================================
 * Subscriptions that are shared
 * -------------------------------------------------------------------------
 * "Netflix Family, and the other three pay me back every month."
 *
 * The template lives on the subscription (`isShared` + `splitDetails`) and is
 * stamped into a real BillSplits row each time the subscription is paid. It is
 * a template, not a bill: nobody owes anything until the money has actually
 * left the wallet.
 *
 * -------------------------------------------------------------------------
 * WHY THE BILL REUSES THE PAYMENT'S TRANSACTION
 * -------------------------------------------------------------------------
 * This is the whole integrity question, and getting it wrong doubles people's
 * spending.
 *
 * `billSplits.create` writes its own expense, because a bill created by hand
 * is money leaving a wallet that nothing else has recorded. A shared
 * subscription payment has *already* written that expense — `subscriptionsPay_`
 * does it a few lines above. Calling the create endpoint as well would book
 * ฿419 of Netflix twice: the wallet would drop by ฿838, and every budget and
 * monthly total would follow it.
 *
 * So the bill is built here instead, from the transaction that already exists,
 * and `expenseTxId` points at it. One payment, one expense, one bill. The
 * BillSplits row is otherwise identical to a hand-made one — the same shape,
 * the same status rules, the same repayment flow.
 * ========================================================================= */

/** A template can hold as many people as a bill can. */
var MAX_SPLIT_TEMPLATE = 50;

/**
 * The stored template, cleaned.
 *
 * Deliberately *not* `parseSplits_`: that one validates a real bill against a
 * real total and throws when the shares do not fit. A template has no total to
 * fit yet — the subscription's price can change after it is written — so this
 * only checks the shape, and the fitting happens at payment time in
 * `splitTemplateFor_`.
 */
function parseSplitTemplate_(value) {
  var raw = Object.prototype.toString.call(value) === '[object Array]' ? value : [];
  if (raw.length > MAX_SPLIT_TEMPLATE) {
    throw bad_('A split can name at most ' + MAX_SPLIT_TEMPLATE + ' people', 'TOO_MANY_SPLITS');
  }

  var seen = {};
  var out = [];

  raw.forEach(function (entry) {
    var personName = str_(entry && entry.personName, 'personName', { required: false, max: 60 });
    if (!personName) return;

    var key = personName.toLowerCase();
    if (seen[key]) throw bad_('"' + personName + '" is in this split twice', 'DUPLICATE_PERSON');
    seen[key] = true;

    var amount = money_(num_(entry && entry.amount, 'amount', { min: 0, fallback: 0 }));
    if (!(amount > 0)) {
      throw bad_('Every share must be greater than zero — check ' + personName, 'ZERO_SHARE');
    }

    out.push({ personName: personName, amount: amount });
  });

  return out;
}

/**
 * The template, fitted to what was actually paid.
 *
 * A subscription's price changes — Netflix puts it up, a plan is downgraded —
 * and the template does not follow it. Two cases, and the asymmetry is
 * deliberate:
 *
 *   price rose    shares stay as written, and the extra falls to the payer.
 *                 That is what "you three pay ฿100 each" means: your share is
 *                 the remainder, and it is the remainder that grew.
 *   price fell     below the sum of the shares, the shares are scaled down
 *                 proportionally to fit. The alternative is refusing the
 *                 payment over a stale template, which would block the one
 *                 write the user actually asked for.
 *
 * Returns [] when there is nothing to bill, which is the signal not to make a
 * bill at all.
 */
function splitTemplateFor_(template, total) {
  var shares = Object.prototype.toString.call(template) === '[object Array]' ? template : [];
  if (!shares.length || !(total > 0)) return [];

  var sum = 0;
  shares.forEach(function (s) { sum += Number(s.amount) || 0; });
  if (!(sum > 0)) return [];

  /* Everyone's shares already fit inside the bill: leave them exactly as the
     user wrote them. No arithmetic, no drift. */
  if (money_(sum) <= money_(total) + SPLIT_EPSILON) {
    return shares.map(function (s) {
      return { personName: s.personName, amount: money_(s.amount), isPaid: false, repaymentTxId: '' };
    });
  }

  /* Scaled to fit, with the rounding error pushed onto the last share so the
     shares still add up to exactly the bill rather than to a cent under it. */
  var factor = total / sum;
  var running = 0;
  return shares.map(function (s, index) {
    var last = index === shares.length - 1;
    var amount = last ? money_(total - running) : money_((Number(s.amount) || 0) * factor);
    running = money_(running + amount);
    return { personName: s.personName, amount: amount, isPaid: false, repaymentTxId: '' };
  });
}

/**
 * "Subscription: Netflix (09/2026)".
 *
 * The period is in the title because these bills repeat: three months of
 * Netflix produce three rows, and a list of identical titles is a list nobody
 * can read. Built from the date the payment was booked on, not today — a
 * back-dated payment belongs to the month it was for.
 */
function subscriptionBillTitle_(name, paidOn) {
  var parts = String(paidOn || '').split('-');
  var period = parts.length >= 2 ? parts[1] + '/' + parts[0] : '';
  return 'Subscription: ' + name + (period ? ' (' + period + ')' : '');
}

/**
 * Writes the shared bill for a subscription payment that has already happened.
 *
 * `tx` is the expense `subscriptionsPay_` just inserted; this row points at it
 * rather than writing another. Returns the decorated bill, or null when the
 * subscription is not shared or its template is empty.
 */
function billSplitFromSubscription_(user, subscription, tx) {
  if (!bool_(subscription.isShared, false)) return null;

  var template = Object.prototype.toString.call(subscription.splitDetails) === '[object Array]'
    ? subscription.splitDetails
    : [];

  /* Sharing on with nobody named is a real state, not a mistake: the toggle is
     set up before the flatmates are, and the form says as much. No bill, and
     nothing to report. */
  if (!template.length) return null;

  var splits = splitTemplateFor_(template, Number(tx.amount) || 0);

  /* Named people whose shares all came to nothing is a different matter. The
     user configured a split and is expecting a bill, so silence would be the
     wrong answer — this throws, and `subscriptionsPay_` reports it alongside
     the payment that did succeed. */
  if (!splits.length) {
    throw bad_(
      'The split on "' + subscription.name + '" has no usable shares. Check the amounts on it.',
      'EMPTY_TEMPLATE'
    );
  }

  var bill = {
    id: uuid_(),
    userId: user.id,
    title: subscriptionBillTitle_(subscription.name, tx.date),
    totalAmount: money_(tx.amount),
    walletId: tx.walletId,
    note: subscription.note || '',
    splitsJSON: splits,
    status: splitsStatus_(splits),
    createdAt: new Date().toISOString(),
    /* The payment's own expense. Not a second one — see the note at the top. */
    expenseTxId: tx.id,
    /* Stamped from the subscription, so every month's bill already knows where
       the flatmates' money goes. */
    defaultRepaymentWalletId: subscription.splitWalletId || ''
  };

  insertRow_('BillSplits', bill);
  return decorateBillSplit_(bill);
}

/**
 * Which wallet a repayment lands in.
 *
 * Resolved in one place because three paths need the same answer and must not
 * drift: marking a share paid, creating a bill with a default, and stamping
 * one onto a bill raised by a subscription.
 *
 *   the wallet named on this request   the user just chose it
 *   the bill's default                 chosen when the bill was set up
 *   the wallet that paid               what this app did before the column
 *                                      existed, and a sane last resort
 *
 * An investment wallet is refused the same way it is for paying: a
 * reimbursement is cash arriving, not a position being opened.
 */
function repaymentWallet_(user, bill, requested) {
  var walletId = str_(requested, 'receivingWalletId', { required: false, max: 60 })
    || str_(bill.defaultRepaymentWalletId, 'defaultRepaymentWalletId', { required: false, max: 60 })
    || bill.walletId;

  var wallet = ownedWallet_(user.id, walletId, 'Wallet');
  if (wallet.mode === 'investment') {
    throw bad_(
      'Repayments go into a spending wallet, not an investment one.',
      'WRONG_WALLET_MODE'
    );
  }
  return wallet;
}

function billSplitsCreate_(user, body) {
  var title = str_(body.title, 'title', { max: 120 });
  var totalAmount = num_(body.totalAmount, 'totalAmount', { min: 0 });
  if (!(totalAmount > 0)) throw bad_('"totalAmount" must be greater than zero');

  var walletId = str_(body.walletId, 'walletId');
  var wallet = ownedWallet_(user.id, walletId, 'Wallet');
  if (wallet.mode === 'investment') {
    throw bad_(
      'A bill has to be paid from a spending wallet, not an investment one.',
      'WRONG_WALLET_MODE'
    );
  }

  var splits = parseSplits_(body.splits, totalAmount);
  var note = str_(body.note, 'note', { required: false, max: 300 });
  var date = isoDate_(body.date || toDateKey_(new Date()), 'date');
  var category = str_(body.category, 'category', { required: false, max: 60 }) || 'Shared';

  var now = new Date().toISOString();

  /* The whole bill is the expense, not just the payer's share: the money left
     the wallet in full, and each repayment brings part of it back as income.
     Recording only the payer's share here would make the wallet balance wrong
     for as long as anyone still owed. */
  var tx = {
    id: uuid_(),
    userId: user.id,
    walletId: walletId,
    toWalletId: '',
    type: 'expense',
    amount: money_(totalAmount),
    category: category,
    note: note || title,
    date: date,
    createdAt: now,
    installmentGroupId: '',
    installmentIndex: ''
  };
  insertRow_('Transactions', tx);

  /* Validated now rather than at repayment time, so a wallet that cannot
     receive is rejected while the user is still looking at the form. */
  var repaymentWalletId = '';
  if (body.defaultRepaymentWalletId) {
    var target = ownedWallet_(user.id, str_(body.defaultRepaymentWalletId, 'defaultRepaymentWalletId'), 'Wallet');
    if (target.mode === 'investment') {
      throw bad_('Repayments go into a spending wallet, not an investment one.', 'WRONG_WALLET_MODE');
    }
    repaymentWalletId = target.id;
  }

  var bill = {
    id: uuid_(),
    userId: user.id,
    title: title,
    totalAmount: money_(totalAmount),
    walletId: walletId,
    note: note,
    splitsJSON: splits.map(function (s) {
      var share = copyShare_(s);
      delete share.index;
      return share;
    }),
    status: splitsStatus_(splits),
    createdAt: now,
    expenseTxId: tx.id,
    defaultRepaymentWalletId: repaymentWalletId
  };
  insertRow_('BillSplits', bill);

  return { ok: true, billSplit: decorateBillSplit_(bill), transaction: tx };
}

/**
 * Marks one person paid and books the money back into the wallet.
 *
 * Addressed by array index rather than by name: names are user-typed, and an
 * edit that renames "Nick" to "Nicky" between the page painting and the button
 * being pressed would otherwise settle nobody, or — worse, with two similar
 * names — the wrong person.
 */
function billSplitsMarkPaid_(user, query, body) {
  var bill = findById_('BillSplits', str_(query.id, 'id'));
  if (!bill || bill.userId !== user.id) {
    throw apiError_('Bill split not found', 404, 'NOT_FOUND');
  }

  var splits = Object.prototype.toString.call(bill.splitsJSON) === '[object Array]'
    ? bill.splitsJSON.slice()
    : [];

  var index = Math.round(num_((body && body.index) !== undefined ? body.index : query.index,
                              'index', { min: 0, required: true }));
  var share = splits[index];
  if (!share) throw apiError_('That person is not on this bill', 404, 'SPLIT_NOT_FOUND');

  // Idempotent rather than an error: a double-tap on a slow connection should
  // not book the money back twice. A share closed by payments or a write-off
  // has nothing left to collect either.
  var state = shareState_(share);
  if (state.settled) {
    return { ok: true, billSplit: decorateBillSplit_(bill), transaction: null, alreadyPaid: true };
  }

  /* What is still owed: the whole share for one with no payments (exactly as
     before), only the rest for one an earlier payment covered part of. */
  var amount = state.remaining;
  if (!(amount > 0)) throw bad_('That share has no amount to collect', 'ZERO_SHARE');

  /* Where the money actually arrives. Re-checked now rather than trusted from
     the row: the wallet may have been archived or deleted since the bill was
     created, and the one named on this request has never been checked at all. */
  var receiving = repaymentWallet_(user, bill, body && body.receivingWalletId);

  var tx = {
    id: uuid_(),
    userId: user.id,
    walletId: receiving.id,
    toWalletId: '',
    /* Income, because the money genuinely arrives in the wallet. The pair nets
       out correctly over the bill's life: the full amount went out as expense,
       each share comes back as income, and what is left is the payer's own
       share — which is exactly what they spent. */
    type: 'income',
    amount: money_(amount),
    category: 'Reimbursement',
    note: share.personName + ' · ' + bill.title,
    date: isoDate_((body && body.date) || toDateKey_(new Date()), 'date'),
    createdAt: new Date().toISOString(),
    installmentGroupId: '',
    installmentIndex: ''
  };
  insertRow_('Transactions', tx);

  splits[index] = shareWith_(
    share,
    state.payments.concat([{ txId: tx.id, amount: money_(amount), date: tx.date }]),
    state.writtenOff
  );

  var updated = saveShares_(bill, splits);

  return { ok: true, billSplit: decorateBillSplit_(updated), transaction: tx };
}

/**
 * Undoes a repayment.
 *
 * Exists because "Mark as paid" is one tap on the wrong row away from being
 * wrong, and the alternative correction — hunting the income row down on the
 * Activity screen and deleting it by hand — leaves the bill still showing
 * paid. The income row is removed here so the two cannot disagree.
 */
function billSplitsMarkUnpaid_(user, query, body) {
  var bill = findById_('BillSplits', str_(query.id, 'id'));
  if (!bill || bill.userId !== user.id) {
    throw apiError_('Bill split not found', 404, 'NOT_FOUND');
  }

  var splits = Object.prototype.toString.call(bill.splitsJSON) === '[object Array]'
    ? bill.splitsJSON.slice()
    : [];

  var index = Math.round(num_((body && body.index) !== undefined ? body.index : query.index,
                              'index', { min: 0, required: true }));
  var share = splits[index];
  if (!share) throw apiError_('That person is not on this bill', 404, 'SPLIT_NOT_FOUND');

  /* Every payment's row: for an old-format share that is exactly the one
     repaymentTxId, as before. Extra-income rows are left alone (the client
     offers to remove them), and the write-off is cleared: the share is back
     to plainly unpaid. */
  var payments = sharePayments_(share);
  var removedTxId = str_(share.repaymentTxId, 'repaymentTxId', { required: false, max: 60 });
  /* Reported back so the client credits the right balance. A repayment can
     land in a different wallet from the one that paid the bill, so undoing it
     has to put the money back where it actually went — which only this row
     knows. */
  var removedWalletId = '';
  var removedAmount = 0;
  var removedIds = [];
  var extraTxIds = [];
  payments.forEach(function (p) {
    if (p.extraTxId) extraTxIds.push(String(p.extraTxId));
    var id = String(p.txId || '');
    if (!id) return;
    var tx = findById_('Transactions', id);
    // Only ever deletes a row this user owns, and only one the share itself
    // points at — never a transaction found by matching amounts.
    if (tx && tx.userId === user.id) {
      removedWalletId = tx.walletId;
      removedAmount += Number(tx.amount) || 0;
      removedIds.push(id);
      deleteRow_('Transactions', id);
    }
  });
  if (!removedTxId && removedIds.length) removedTxId = removedIds[removedIds.length - 1];

  splits[index] = shareWith_(share, [], 0);

  var updated = saveShares_(bill, splits);

  return {
    ok: true,
    billSplit: decorateBillSplit_(updated),
    removedTransactionId: removedTxId,
    removedTransactionIds: removedIds,
    removedWalletId: removedWalletId,
    removedAmount: money_(removedAmount),
    extraTxIds: extraTxIds
  };
}

/**
 * Records one payment against a share: all of it, part of it, or more.
 *
 * `amount` is what arrived. Up to what is still owed becomes a repayment
 * (income, "Reimbursement", note "<person> · <bill> · ref <bill>"); anything
 * above it becomes one extra income row in the same wallet on the same date
 * (category and sentence from the client, " · ref <repayment>" appended) —
 * the same split the overpayment flow made, now done here so both rows land
 * in one locked call.
 *
 * Safe to retry: a request carrying a `clientId` this share has already seen
 * returns that payment instead of writing a second row.
 */
function billSplitsRecordPayment_(user, query, body) {
  body = body || {};
  var found = billShareFor_(user, query, body);
  var bill = found.bill;
  var share = found.share;
  var state = shareState_(share);

  var clientId = str_(body.clientId, 'clientId', { required: false, max: 64 });
  if (clientId) {
    var seen = state.payments.filter(function (p) { return p.clientId === clientId; })[0];
    if (seen) {
      return {
        ok: true, billSplit: decorateBillSplit_(bill), transaction: null, extraTransaction: null,
        payment: seen, alreadyRecorded: true
      };
    }
  }

  if (state.settled) {
    return { ok: true, billSplit: decorateBillSplit_(bill), transaction: null, extraTransaction: null, alreadyPaid: true };
  }
  if (state.payments.length >= SHARE_PAYMENTS_MAX) {
    throw bad_('This share already has ' + SHARE_PAYMENTS_MAX + ' payments', 'TOO_MANY_PAYMENTS');
  }

  var received = money_(num_(body.amount, 'amount', { min: 0, required: true }));
  if (!(received > 0)) throw bad_('Enter the amount received', 'ZERO_PAYMENT');

  var applied = money_(Math.min(received, state.remaining));
  var extra = money_(received - applied);

  var receiving = repaymentWallet_(user, bill, body.receivingWalletId);
  var date = isoDate_(body.date || toDateKey_(new Date()), 'date');
  var now = new Date().toISOString();

  var tx = {
    id: uuid_(),
    userId: user.id,
    walletId: receiving.id,
    toWalletId: '',
    type: 'income',
    amount: applied,
    category: 'Reimbursement',
    note: share.personName + ' · ' + bill.title + ' · ' + shortRef_(bill.id),
    date: date,
    createdAt: now,
    installmentGroupId: '',
    installmentIndex: ''
  };
  insertRow_('Transactions', tx);

  var extraTx = null;
  if (extra > SPLIT_EPSILON) {
    var sentence = str_(body.extraNote, 'extraNote', { required: false, max: 250 }) ||
      ('Extra from ' + share.personName + ' – ' + bill.title);
    extraTx = {
      id: uuid_(),
      userId: user.id,
      walletId: receiving.id,
      toWalletId: '',
      type: 'income',
      amount: extra,
      category: str_(body.extraCategory, 'extraCategory', { required: false, max: 60 }) || 'Reimbursement',
      note: sentence + ' · ' + shortRef_(tx.id),
      date: date,
      createdAt: now,
      installmentGroupId: '',
      installmentIndex: ''
    };
    insertRow_('Transactions', extraTx);
  }

  var payment = { txId: tx.id, amount: applied, date: date };
  if (clientId) payment.clientId = clientId;
  if (extraTx) payment.extraTxId = extraTx.id;

  found.splits[found.index] = shareWith_(share, state.payments.concat([payment]), state.writtenOff);
  var updated = saveShares_(bill, found.splits);

  return {
    ok: true,
    billSplit: decorateBillSplit_(updated),
    transaction: tx,
    extraTransaction: extraTx,
    payment: payment
  };
}

/**
 * Undoes a share's latest payment: deletes its income row, leaves the rest.
 * The extra-income row (if any) is reported, not deleted: the client asks.
 * `txId`, when sent, must be the latest payment's, so a stale screen cannot
 * undo a different payment from the one it shows.
 */
function billSplitsUndoPayment_(user, query, body) {
  body = body || {};
  var found = billShareFor_(user, query, body);
  var share = found.share;
  var state = shareState_(share);
  var last = state.payments[state.payments.length - 1];
  if (!last) {
    return { ok: true, billSplit: decorateBillSplit_(found.bill), removedTransactionId: '', removedWalletId: '', removedAmount: 0, extraTxId: '' };
  }
  var expected = str_(body.txId, 'txId', { required: false, max: 60 });
  if (expected && expected !== String(last.txId || '')) {
    throw apiError_('That payment is no longer the latest one. Refresh and try again.', 409, 'PAYMENT_CHANGED');
  }

  var removedWalletId = '';
  var removedAmount = 0;
  var removedTxId = String(last.txId || '');
  if (removedTxId) {
    var tx = findById_('Transactions', removedTxId);
    if (tx && tx.userId === user.id) {
      removedWalletId = tx.walletId;
      removedAmount = Number(tx.amount) || 0;
      deleteRow_('Transactions', removedTxId);
    }
  }

  found.splits[found.index] = shareWith_(share, state.payments.slice(0, -1), state.writtenOff);
  var updated = saveShares_(found.bill, found.splits);

  return {
    ok: true,
    billSplit: decorateBillSplit_(updated),
    removedTransactionId: removedTxId,
    removedWalletId: removedWalletId,
    removedAmount: money_(removedAmount),
    extraTxId: String(last.extraTxId || '')
  };
}

/** Stops expecting what is left of a share. No transaction is written. */
function billSplitsWriteOff_(user, query, body) {
  var found = billShareFor_(user, query, body);
  var state = shareState_(found.share);
  if (state.settled) {
    return { ok: true, billSplit: decorateBillSplit_(found.bill), writtenOff: 0, alreadySettled: true };
  }
  var amount = state.remaining;
  found.splits[found.index] = shareWith_(found.share, state.payments, money_(state.writtenOff + amount));
  var updated = saveShares_(found.bill, found.splits);
  return { ok: true, billSplit: decorateBillSplit_(updated), writtenOff: amount };
}

/** Expects the written-off part again. */
function billSplitsUndoWriteOff_(user, query, body) {
  var found = billShareFor_(user, query, body);
  var state = shareState_(found.share);
  if (!(state.writtenOff > 0)) {
    return { ok: true, billSplit: decorateBillSplit_(found.bill), restored: 0 };
  }
  found.splits[found.index] = shareWith_(found.share, state.payments, 0);
  var updated = saveShares_(found.bill, found.splits);
  return { ok: true, billSplit: decorateBillSplit_(updated), restored: state.writtenOff };
}

/** Edits the parts of a bill that are safe to change after the fact. */
/**
 * Correct a bill that has not started settling yet.
 *
 * -------------------------------------------------------------------------
 * WHAT MAY BE EDITED, AND WHEN
 * -------------------------------------------------------------------------
 * A bill is two rows: the BillSplits record and the expense Transaction it
 * wrote when it was created. Editing one without the other is how a wallet
 * balance and a bill stop agreeing forever, so this updates both in the one
 * locked request — which is also why the total and the wallet, refused by the
 * previous version of this handler, can now be changed at all.
 *
 * It is allowed only while *nothing has been repaid*. Two separate checks,
 * because they fail for different reasons:
 *
 *   settled        every share is paid; the bill is history, and history is
 *                  not edited.
 *   any share paid the bill is still open, but somebody has already handed
 *                  money back and an income Transaction exists recording it.
 *                  Rewriting that share — or the total it is a fraction of —
 *                  would leave a repayment of 250 against a share that now
 *                  claims to be 300, with nothing anywhere saying which is
 *                  right.
 *
 * The second is the one a status check alone would miss: a bill with one of
 * three shares paid is still 'open'.
 *
 * -------------------------------------------------------------------------
 * WHY `isPaid` IS NEVER TAKEN FROM THE REQUEST
 * -------------------------------------------------------------------------
 * `parseSplits_` reads `isPaid` and `repaymentTxId` off each entry, because
 * `billSplits.create` legitimately carries them. Accepting them here would let
 * a client mark a share settled without going through `markPaid` — which is
 * the only thing that writes the income row the money actually arrives in. The
 * bill would report money recovered that never came back. Every share written
 * by this handler is therefore forced to unpaid, which is also the only state
 * an editable bill can be in.
 */
function billSplitsUpdate_(user, query, body) {
  var bill = findById_('BillSplits', str_(query.id, 'id'));
  if (!bill || bill.userId !== user.id) {
    throw apiError_('Bill split not found', 404, 'NOT_FOUND');
  }

  var existing = Object.prototype.toString.call(bill.splitsJSON) === '[object Array]'
    ? bill.splitsJSON
    : [];

  if (String(bill.status || '').toLowerCase() === 'settled') {
    throw apiError_('Cannot edit a resolved bill', 409, 'BILL_RESOLVED');
  }

  var paid = existing.filter(function (share) {
    if (!share) return false;
    var state = shareState_(share);
    return share.isPaid || state.paid > 0 || state.writtenOff > 0;
  });
  if (paid.length) {
    throw apiError_(
      'Someone has already paid you back on this bill, so it can no longer be edited. ' +
        'Undo their repayment first, or delete the bill and record it again.',
      409,
      'BILL_HAS_REPAYMENTS'
    );
  }

  /* ---- what the bill becomes ---- */
  var title = body.title !== undefined ? str_(body.title, 'title', { max: 120 }) : bill.title;
  var note = body.note !== undefined
    ? str_(body.note, 'note', { required: false, max: 300 })
    : bill.note;

  var totalAmount = body.totalAmount !== undefined
    ? num_(body.totalAmount, 'totalAmount', { min: 0 })
    : Number(bill.totalAmount) || 0;
  if (!(totalAmount > 0)) throw bad_('"totalAmount" must be greater than zero');

  var walletId = body.walletId !== undefined ? str_(body.walletId, 'walletId') : bill.walletId;
  var wallet = ownedWallet_(user.id, walletId, 'Wallet');
  if (wallet.mode === 'investment') {
    throw bad_(
      'A bill has to be paid from a spending wallet, not an investment one.',
      'WRONG_WALLET_MODE'
    );
  }

  /* Validated against the *new* total, so lowering a bill below the shares it
     already carries is refused rather than quietly producing a bill whose
     parts exceed the whole. */
  var splits = body.splits !== undefined
    ? parseSplits_(body.splits, totalAmount)
    : parseSplits_(existing, totalAmount);

  var category = body.category !== undefined
    ? (str_(body.category, 'category', { required: false, max: 60 }) || 'Shared')
    : '';
  var date = body.date !== undefined ? isoDate_(body.date, 'date') : '';

  var patch = {
    title: title,
    note: note,
    totalAmount: money_(totalAmount),
    walletId: walletId,
    splitsJSON: splits.map(function (s) {
      /* Forced unpaid — see the note above. An editable bill has no
         repayments by definition, so this is also simply the truth. Other
         keys on the share are kept. */
      var share = copyShare_(s);
      delete share.index;
      share.isPaid = false;
      share.repaymentTxId = '';
      return share;
    }),
    status: 'open'
  };

  /* ---- the expense that went with it ----
     Updated in the same call so the ledger never disagrees with the bill. A
     transaction the user has since deleted from the Activity screen leaves
     nothing to update, which is not an error: the bill is still theirs to
     correct. */
  var transaction = null;
  if (bill.expenseTxId) {
    var tx = findById_('Transactions', bill.expenseTxId);
    if (tx && tx.userId === user.id) {
      var txPatch = { amount: money_(totalAmount), walletId: walletId };
      if (category) txPatch.category = category;
      if (date) txPatch.date = date;
      /* The note follows the title only while it was still the title — a note
         the user wrote by hand on the transaction is theirs to keep. */
      if (!tx.note || tx.note === bill.title) txPatch.note = note || title;

      transaction = updateRow_('Transactions', bill.expenseTxId, txPatch);
      delete transaction._row;
    }
  }

  var updated = updateRow_('BillSplits', bill.id, patch);
  delete updated._row;

  return { ok: true, billSplit: decorateBillSplit_(updated), transaction: transaction };
}

/**
 * Deletes the bill, and by default everything it wrote.
 *
 * `keepTransactions=true` leaves the ledger alone — for someone who wants the
 * spending history but is done tracking who owed what.
 */
function billSplitsDelete_(user, query) {
  var bill = findById_('BillSplits', str_(query.id, 'id'));
  if (!bill || bill.userId !== user.id) {
    throw apiError_('Bill split not found', 404, 'NOT_FOUND');
  }

  var keep = bool_(query.keepTransactions, false);
  var removed = 0;

  if (!keep) {
    var ids = {};
    if (bill.expenseTxId) ids[bill.expenseTxId] = true;
    (Object.prototype.toString.call(bill.splitsJSON) === '[object Array]' ? bill.splitsJSON : [])
      .forEach(function (s) {
        if (s && s.repaymentTxId) ids[s.repaymentTxId] = true;
        sharePayments_(s).forEach(function (p) {
          if (p.txId) ids[p.txId] = true;
          if (p.extraTxId) ids[p.extraTxId] = true;
        });
      });

    removed = deleteWhere_('Transactions', function (t) {
      return t.userId === user.id && ids[t.id] === true;
    });
  }

  deleteRow_('BillSplits', bill.id);
  return { ok: true, removedTransactions: removed };
}

/* =========================================================================
 * Dashboard
 * ========================================================================= */

var TREND_MONTHS = 6;

function dashboardGet_(user, query) {
  var period = periodKey_(query.period, 'period', currentPeriod_());
  var settings = getSettingsRow_(user.id);

  var wallets = computeWalletBalances_(user.id, period).filter(function (w) {
    return !w.archived;
  });
  var transactions = userRows_('Transactions', user.id);
  var investments = userRows_('Investments', user.id);
  var monthTx = transactions.filter(function (t) { return inPeriod_(t.date, period); });

  var monthIncome = 0;
  var monthExpense = 0;
  monthTx.forEach(function (t) {
    if (t.type === 'income') monthIncome += t.amount;
    if (t.type === 'expense') monthExpense += t.amount;
  });
  monthIncome = money_(monthIncome);
  monthExpense = money_(monthExpense);

  /* ---- Cash, debt and the difference between them ----
     `liquidBalance` keeps its existing meaning to the decimal — every spending
     wallet, credit cards included — because the projection, the hero figure and
     the Sankey all read it and none of them should change. What is new is that
     the two halves are now reported separately as well.

     Net worth is unchanged and was already correct: a credit wallet's balance
     is negative, and summing it in subtracts the debt. `creditDebt` below just
     names the amount that was already being subtracted, so the dashboard can
     show it instead of leaving the user to infer it from a smaller total. */
  var cashBalance = 0;
  var creditDebt = 0;
  var creditLimit = 0;
  var liquidBalance = 0;
  var investmentCash = 0;
  var investedCost = 0;
  wallets.forEach(function (w) {
    if (w.mode === 'expense') {
      liquidBalance += w.balance;
      if (w.type === 'CREDIT') {
        // Positive = owed. A card in credit (overpaid) contributes nothing to
        // debt rather than a negative one, which would overstate headroom.
        creditDebt += Math.max(0, -w.balance);
        creditLimit += w.creditLimit;
      } else {
        cashBalance += w.balance;
      }
    } else {
      investmentCash += w.balance;
    }
    investedCost += w.investedCost;
  });
  cashBalance = money_(cashBalance);
  creditDebt = money_(creditDebt);
  creditLimit = money_(creditLimit);
  liquidBalance = money_(liquidBalance);
  investmentCash = money_(investmentCash);
  investedCost = money_(investedCost);

  var byCategory = {};
  monthTx.forEach(function (tx) {
    if (tx.type !== 'expense') return;
    var key = tx.category || 'Uncategorised';
    byCategory[key] = (byCategory[key] || 0) + tx.amount;
  });
  var categoryBreakdown = Object.keys(byCategory)
    .map(function (category) {
      return {
        category: category,
        amount: money_(byCategory[category]),
        share: monthExpense > 0 ? money_((byCategory[category] / monthExpense) * 100) : 0
      };
    })
    .sort(function (a, b) { return b.amount - a.amount; });

  var trend = [];
  for (var i = TREND_MONTHS - 1; i >= 0; i -= 1) {
    var key = shiftPeriod_(period, -i);
    var income = 0;
    var expense = 0;
    transactions.forEach(function (t) {
      if (!inPeriod_(t.date, key)) return;
      if (t.type === 'income') income += t.amount;
      if (t.type === 'expense') expense += t.amount;
    });
    trend.push({
      period: key,
      income: money_(income),
      expense: money_(expense),
      net: money_(income - expense)
    });
  }

  var asOfDate = endOfPeriod_(period);
  var historical = balancesAsOf_(user.id, asOfDate);

  var recentTransactions = transactions
    .slice()
    .sort(function (a, b) {
      return String(b.date + b.createdAt).localeCompare(String(a.date + a.createdAt));
    })
    .slice(0, 8)
    .map(function (r) {
      var copy = {};
      for (var k in r) if (k !== '_row') copy[k] = r[k];
      return copy;
    });

  var openPositions = investments
    .filter(function (i) { return i.status === 'hold'; })
    .sort(function (a, b) {
      return b.quantity * b.buyPrice - a.quantity * a.buyPrice;
    })
    .map(decorateInvestment_);

  return {
    period: period,
    currency: (settings && settings.currency) || 'USD',
    netWorth: money_(liquidBalance + investmentCash + investedCost),
    liquidBalance: liquidBalance,
    /* Cash wallets only. */
    cashBalance: cashBalance,
    /* Positive = owed across every credit wallet. */
    creditDebt: creditDebt,
    creditLimit: creditLimit,
    /* What you could spend today and still clear every card: cash minus debt.
       Identical to `liquidBalance` by construction — named separately because
       "safe to spend" is the question the number answers, and because the two
       will stop being identical the day a credit wallet is not mode 'expense'. */
    safeToSpend: money_(cashBalance - creditDebt),
    creditUtilization: creditLimit > 0 ? money_((creditDebt / creditLimit) * 100) : 0,
    investedCost: investedCost,
    investmentCash: investmentCash,
    monthIncome: monthIncome,
    monthExpense: monthExpense,
    monthNet: money_(monthIncome - monthExpense),
    savingsRate: monthIncome > 0 ? money_(((monthIncome - monthExpense) / monthIncome) * 100) : 0,
    wallets: wallets,
    budgets: computeBudgetProgress_(user.id, period),
    recentTransactions: recentTransactions,
    openPositions: openPositions,
    categoryBreakdown: categoryBreakdown,
    trend: trend,
    positionCount: openPositions.length,
    walletCount: wallets.length,

    /* ---- The end-of-period snapshot ----
       Every figure above is all-time: `computeWalletBalances_` applies every
       transaction whatever month is being browsed, so the hero card showed
       today's money even when the user had stepped back to March. These are the
       same quantities as they stood on the last day of `period`, so the screen
       can answer "what did I have then" as well as "what do I have now".

       `asOfDate` is the end of the period rather than min(end, today) on
       purpose: the label the client renders says "end of March", and the
       arithmetic has to match the label. For the current month that means it
       includes anything already dated later this month — which is exactly what
       "end of this month" means. */
    asOfDate: asOfDate,
    historical: historical,
    /* Whether that snapshot is genuinely in the past. The client defaults the
       card to the historical reading only when this is true. */
    isHistorical: asOfDate !== '' && asOfDate < toDateKey_(new Date())
  };
}

/* =========================================================================
 * Deep Analytics — raw data for the explorer
 * -------------------------------------------------------------------------
 * One source at a time, scoped to the caller, flattened to scalars.
 *
 * -------------------------------------------------------------------------
 * WHY AN ALLOWLIST AND NOT "EVERYTHING EXCEPT Users AND Settings"
 * -------------------------------------------------------------------------
 * The two are equivalent today and diverge the first time someone adds a
 * sheet. A blocklist fails open: a future `ApiKeys` or `Sessions` table would
 * be served to the explorer the moment it existed, with nobody having decided
 * it should be. An allowlist fails closed — a new sheet is invisible here
 * until it is added below on purpose, which is the decision that ought to be
 * made deliberately.
 *
 * Every entry must also carry a `userId` column. `userRows_` scopes on it, so a
 * sheet without one returns nothing rather than everybody's rows — the scope
 * check fails closed too.
 *
 * -------------------------------------------------------------------------
 * WHY ONE SOURCE PER REQUEST
 * -------------------------------------------------------------------------
 * The explorer shows one table at a time. Returning all nine in one payload
 * would make the first open wait on every sheet, most of which the user never
 * selects. Per-source requests are cached client-side by URL, so switching
 * back to a table already opened costs nothing.
 *
 * -------------------------------------------------------------------------
 * WHY THE ROWS ARE FLATTENED
 * -------------------------------------------------------------------------
 * A chart axis needs a scalar. `json` and `jsonlist` columns (a bill's shares,
 * a theme's colours) cannot be mapped to X or Y, so they are dropped from both
 * the column list and the rows rather than shipped as bytes the client must
 * then learn to ignore. `list` columns become a comma-joined string — a tag
 * list is a perfectly good category. `userId` and the internal `_row` are
 * removed: one is the caller, the other is spreadsheet plumbing.
 * ========================================================================= */

/** Explorer source id → sheet name. The only sheets this action will read. */
var RAW_DATA_SOURCES = {
  transactions: 'Transactions',
  investments: 'Investments',
  debts: 'Debts',
  goals: 'Goals',
  subscriptions: 'Subscriptions',
  budgets: 'Budgets',
  billSplits: 'BillSplits',
  wallets: 'Wallets',
  watchlist: 'Watchlist'
};

/**
 * The explorer's vocabulary for a column, from the schema's storage type.
 * Four kinds are all a chart needs to know: can it be measured, placed in
 * time, used to group, or is it a yes/no.
 */
function rawColumnKind_(type) {
  switch (type) {
    case 'number': return 'number';
    case 'date':
    case 'datekey':
    case 'period': return 'date';
    case 'boolean': return 'boolean';
    case 'json':
    case 'jsonlist': return null; // not plottable — dropped
    default: return 'category'; // string, list
  }
}

function analyticsRawData_(user, query) {
  var source = String((query && query.source) || '').trim();
  if (!Object.prototype.hasOwnProperty.call(RAW_DATA_SOURCES, source)) {
    throw bad_('"source" must be one of: ' + Object.keys(RAW_DATA_SOURCES).join(', '), 'BAD_SOURCE');
  }

  var sheetName = RAW_DATA_SOURCES[source];
  var def = schema_(sheetName);

  /* Belt and braces over the allowlist: a sheet with no owner column cannot be
     scoped, so it is refused outright rather than trusted to filter to nothing. */
  var hasOwner = def.columns.some(function (col) { return col.key === 'userId'; });
  if (!hasOwner) throw apiError_('That source is not scoped to a user', 500, 'UNSCOPED_SOURCE');

  var columns = [];
  def.columns.forEach(function (col) {
    if (col.key === 'userId') return;
    /* Wallet details (account and card numbers) are never explorer data. */
    if (sheetName === 'Wallets' && col.key === 'fields') return;
    var kind = rawColumnKind_(col.type);
    if (!kind) return;
    columns.push({ key: col.key, kind: kind, header: col.header });
  });

  var rows = userRows_(sheetName, user.id).map(function (row) {
    var flat = {};
    columns.forEach(function (col) {
      var value = row[col.key];
      if (Object.prototype.toString.call(value) === '[object Array]') value = value.join(', ');
      flat[col.key] = value;
    });
    return flat;
  });

  return {
    source: source,
    columns: columns,
    rows: rows,
    rowCount: rows.length,
    generatedAt: new Date().toISOString()
  };
}

function dashboardPeriods_(user) {
  var seen = {};
  seen[currentPeriod_()] = true;

  userRows_('Transactions', user.id).forEach(function (t) {
    if (t.date) seen[t.date.slice(0, 7)] = true;
  });
  userRows_('Budgets', user.id).forEach(function (b) {
    if (b.period) seen[periodOf_(b.period)] = true;
  });

  return Object.keys(seen).sort().reverse();
}

/* =========================================================================
 * Health
 * ========================================================================= */

function health_() {
  var rowCounts = {};
  Object.keys(SHEETS).forEach(function (name) {
    try {
      rowCounts[name] = readTable_(name).length;
    } catch (err) {
      rowCounts[name] = -1;
    }
  });

  return {
    ok: true,
    ready: true,
    dbPath: spreadsheet_().getUrl(),
    // Sheets writes are immediate, so these exist only to satisfy the client's
    // shape — there is no write buffer to be dirty and no file to be locked.
    dirty: false,
    lastFlushAt: new Date().toISOString(),
    lastError: null,
    fileLocked: false,
    rowCounts: rowCounts
  };
}

/* =========================================================================
 * Home-screen widgets: access tokens and the widget endpoints
 * =========================================================================
 * A phone widget or shortcut cannot sign in, so it carries a long random
 * token the user creates in the app (Settings → Widgets & shortcuts).
 *
 *   read        `widget` and `widget.options`: the chosen wallets' balances
 *               and the total. Never transactions, notes or anything else.
 *   readwrite   also `widget.add`: one income, expense or transfer, only for
 *               the wallets and actions picked for that token.
 *
 * WHAT IS STORED
 * Only a SHA-256 of the token plus a 7-character prefix for display. The
 * plain token is returned once, by create or regenerate, and never again.
 * Tokens are `qw_` + 32 bytes from two getUuid() calls, base64url: a v4 uuid
 * carries 122 random bits, so a token has about 244 bits of randomness.
 *
 * WHO CAN MANAGE THEM
 * Only a signed-in app session: `widgetTokens.*` goes through requireAuth_,
 * which a widget token can never pass (it has no signed "payload.sig" shape).
 *
 * WHAT A WIDGET CALL GETS BACK
 * The widget actions answer with a flat body, `{ ok: true, v: 1, … }`, not
 * the `{ ok, data }` envelope the app uses, so KWGT formulas and Shortcuts
 * read `.total` instead of `.data.total`. Errors keep the usual shape. An
 * unknown, revoked or expired token gets one identical answer, so the reply
 * never tells anyone which tokens exist.
 *
 * READS NEVER WRITE OFTEN
 * Reads take no lock. `lastUsedAt` is written at most once per
 * WIDGET_LAST_USED_EVERY_S per token, gated by CacheService, so a widget that
 * refreshes every few minutes cannot keep the sheet busy.
 */

var WIDGET_TOKEN_MAX_ACTIVE = 10;
var WIDGET_MAX_WALLETS = 12;
/** Wallet slots the flat KWGT keys always carry, filled or empty. */
var WIDGET_FLAT_SLOTS = 8;
var WIDGET_ACTIONS = ['expense', 'income', 'transfer'];
var WIDGET_SCOPES = ['read', 'readwrite'];
var WIDGET_TOTAL_MODES = ['all', 'selected'];
var WIDGET_EXPIRY_DAYS = [0, 30, 90, 365];
var WIDGET_AMOUNT_MAX = 10000000;
var WIDGET_RATE_WINDOW_S = 600;
var WIDGET_READ_LIMIT = 120;
var WIDGET_WRITE_LIMIT = 20;
var WIDGET_LAST_USED_EVERY_S = 45 * 60;
var WIDGET_IDEMPOTENCY_S = 6 * 60 * 60;
var WIDGET_MASK = '•••';

/** True for the actions answered in the flat widget shape. */
function isWidgetAction_(action) {
  return action === 'widget' || action === 'widget.options' || action === 'widget.add';
}

/**
 * The widget twin of handle_(): same try/catch, flat body. A 5xx never
 * carries its message, which could name a sheet or a line of this file.
 */
function handleWidget_(fn) {
  var payload;
  try {
    payload = fn();
    payload.ok = true;
    payload.v = 1;
  } catch (err) {
    var status = err && err.__status ? err.__status : 500;
    var code = err && err.__code ? err.__code : 'INTERNAL_ERROR';
    var internal = status >= 500 && code !== 'BUSY';
    payload = {
      ok: false,
      v: 1,
      status: status,
      code: internal ? 'SERVER_ERROR' : code,
      error: internal ? 'Server error, try again later' : (err && err.message) || 'Request failed'
    };
    console.error(err && err.stack ? err.stack : err);
  }
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON
  );
}

/* ---- Token secrets ---- */

function newWidgetSecret_() {
  var hex = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  var bytes = [];
  for (var i = 0; i < hex.length; i += 2) {
    var b = parseInt(hex.substr(i, 2), 16);
    bytes.push(b > 127 ? b - 256 : b);
  }
  return 'qw_' + Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function widgetTokenHash_(secret) {
  return bytesToHex_(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, secret, Utilities.Charset.UTF_8)
  );
}

/** The one answer for every token that does not work, whatever the reason. */
function widgetDenied_() {
  return apiError_('Token is not valid', 401, 'TOKEN_INVALID');
}

function widgetTokenStatus_(row) {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) return 'expired';
  return 'active';
}

/** Resolves a widget token to its row and user, or throws widgetDenied_. */
function widgetAuth_(secret) {
  var raw = String(secret || '').trim();
  if (!/^qw_[A-Za-z0-9_-]{40,64}$/.test(raw)) throw widgetDenied_();
  if (!spreadsheet_().getSheetByName('ApiTokens')) throw widgetDenied_();

  var hash = widgetTokenHash_(raw);
  var found = null;
  // Every row is compared, so the time taken does not depend on where it is.
  readTable_('ApiTokens').forEach(function (row) {
    if (timingSafeEqual_(String(row.tokenHash || ''), hash)) found = row;
  });
  if (!found || widgetTokenStatus_(found) !== 'active') throw widgetDenied_();

  var user = findById_('Users', found.userId);
  if (!user || user.active === false) throw widgetDenied_();
  return { row: found, user: user };
}

/** Fixed-window counter per token, in CacheService. */
function widgetRateLimit_(tokenId, kind, limit) {
  var cache = CacheService.getScriptCache();
  var bucket = Math.floor(Date.now() / (WIDGET_RATE_WINDOW_S * 1000));
  var key = 'wrl:' + kind + ':' + tokenId + ':' + bucket;
  var count = Number(cache.get(key)) || 0;
  if (count >= limit) {
    throw apiError_('Too many requests, try again in a few minutes', 429, 'RATE_LIMIT');
  }
  cache.put(key, String(count + 1), WIDGET_RATE_WINDOW_S + 60);
}

/**
 * Records when a token was last used. A read writes at most once per window
 * and only if the lock is free at once; a write already holds the lock.
 */
function widgetTouch_(row, action, holdsLock) {
  var cache = CacheService.getScriptCache();
  var key = 'wlu:' + row.id;
  if (!holdsLock && cache.get(key)) return;
  cache.put(key, '1', WIDGET_LAST_USED_EVERY_S);

  var lock = null;
  if (!holdsLock) {
    lock = LockService.getScriptLock();
    if (!lock.tryLock(1500)) return;
  }
  try {
    updateRow_('ApiTokens', row.id, {
      lastUsedAt: new Date().toISOString(),
      lastUsedAction: action
    });
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
  } finally {
    if (lock) lock.releaseLock();
  }
}

/* ---- Formatting ----
   widgetFormatMoney_ and widgetCompactAmount_ copy formatMoney and
   formatCompactAmount in frontend/src/lib/format.ts line for line. The test
   frontend/tests/widgetFormat.test.mjs runs both on the same table of
   numbers and fails on any difference — change them together. */

function widgetFormatMoney_(value, currency, locale, options) {
  currency = currency || 'USD';
  locale = locale || 'en-US';
  options = options || {};
  var amount = isFinite(value) ? Number(value) : 0;
  try {
    var formatted = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currency,
      notation: options.compact && Math.abs(amount) >= 10000 ? 'compact' : 'standard',
      maximumFractionDigits: options.compact && Math.abs(amount) >= 10000 ? 1 : 2
    }).format(Math.abs(amount));
    var sign = amount < 0 ? '-' : options.signed && amount > 0 ? '+' : '';
    return sign + formatted;
  } catch (err) {
    return (amount < 0 ? '-' : '') + Math.abs(amount).toFixed(2) + ' ' + currency;
  }
}

var WIDGET_COMPACT_UNITS = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']];

function widgetCompactAmount_(value, locale) {
  locale = locale || 'en-US';
  if (typeof value !== 'number' || !isFinite(value)) return '0';
  var sign = value < 0 ? '-' : '';
  var abs = Math.abs(value);
  var digits = function (n, max) {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: max, useGrouping: false }).format(n);
  };

  if (Math.round(abs) < 1000) {
    var whole = Math.round(abs);
    return whole === 0 ? '0' : sign + digits(whole, 0);
  }
  for (var i = WIDGET_COMPACT_UNITS.length - 1; i >= 0; i -= 1) {
    var size = WIDGET_COMPACT_UNITS[i][0];
    var suffix = WIDGET_COMPACT_UNITS[i][1];
    var next = WIDGET_COMPACT_UNITS[i - 1];
    var scaled = abs / size;
    var places = scaled < 9.95 ? 1 : 0;
    var rounded = Number(scaled.toFixed(places));
    if (rounded >= 1000 && next) continue;
    return sign + digits(rounded, places) + suffix;
  }
  abs = Math.round(abs / 1e9);
  return sign + digits(abs, 0) + 'B';
}

/** Currency, rate and locale exactly as the app's useMoneyFormatter has them. */
function widgetMoneyContext_(userId, langParam) {
  var settings = getSettingsRow_(userId) || defaultSettings_(userId);
  var base = settings.currency || 'USD';
  var display = settings.displayCurrency || base;
  var rate = display !== base && settings.fxRate > 0 ? settings.fxRate : 1;
  var locale = settings.locale || 'en-US';
  var lang = String(langParam || '').toLowerCase();
  if (lang !== 'th' && lang !== 'en') lang = /^th/i.test(locale) ? 'th' : 'en';
  return {
    currency: display,
    rate: rate,
    locale: locale,
    lang: lang,
    categories: settings.categories && settings.categories.length
      ? settings.categories
      : DEFAULT_CATEGORIES.slice()
  };
}

function widgetTotalNote_(lang) {
  return lang === 'th' ? 'รวม (ต้นทุนหุ้น)' : 'Total (stocks at cost)';
}

/** Today as YYYY-MM-DD in the script's time zone, `offsetDays` away. */
function widgetDateKey_(offsetDays) {
  var when = new Date(Date.now() + (offsetDays || 0) * 86400000);
  return Utilities.formatDate(when, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/* ---- Read: `widget` ---- */

function widgetRead_(auth, query) {
  var row = auth.row;
  widgetRateLimit_(row.id, 'r', WIDGET_READ_LIMIT);

  var ctx = widgetMoneyContext_(auth.user.id, query && query.lang);
  var hide = row.hideAmounts === true;
  var all = computeWalletBalances_(auth.user.id).filter(function (w) { return !w.archived; });
  var byId = {};
  all.forEach(function (w) { byId[w.id] = w; });

  var shown = [];
  (row.walletIds || []).forEach(function (id) {
    if (byId[id] && shown.indexOf(byId[id]) === -1) shown.push(byId[id]);
  });

  /* `all` is Home's net worth before live quotes: every live wallet's
     balance plus what its holdings cost. */
  var scope = row.totalMode === 'selected' ? shown : all;
  var totalBase = 0;
  var holdsStocks = false;
  scope.forEach(function (w) {
    totalBase += w.balance + w.investedCost;
    if (w.investedCost > 0) holdsStocks = true;
  });
  var total = money_(totalBase * ctx.rate);

  var money = function (n) { return hide ? WIDGET_MASK : widgetFormatMoney_(n, ctx.currency, ctx.locale); };
  var short = function (n) { return hide ? WIDGET_MASK : widgetCompactAmount_(n, ctx.locale); };

  var wallets = shown.map(function (w) {
    var balance = money_(w.balance * ctx.rate);
    return {
      id: w.id,
      name: w.name,
      type: w.kind,
      credit: w.type === 'CREDIT',
      investment: w.mode === 'investment',
      balance: hide ? null : balance,
      text: money(balance),
      short: short(balance),
      negative: hide ? false : balance < 0
    };
  });

  var now = new Date();
  var payload = {
    updatedAt: now.toISOString(),
    updatedTime: Utilities.formatDate(now, Session.getScriptTimeZone(), 'HH:mm'),
    currency: ctx.currency,
    lang: ctx.lang,
    totalMode: row.totalMode === 'selected' ? 'selected' : 'all',
    hideAmounts: hide,
    total: hide ? null : total,
    totalText: money(total),
    totalShort: short(total),
    totalNote: holdsStocks ? widgetTotalNote_(ctx.lang) : '',
    wallets: wallets
  };

  /* KWGT reads flat paths more easily than arrays: `$wg(gv(url), json, .flat.w1name)$`.
     Every slot is always present, so an unused one is empty, not an error. */
  var flat = {
    count: String(wallets.length),
    total: payload.totalText,
    totalShort: payload.totalShort,
    totalNote: payload.totalNote,
    updated: payload.updatedTime
  };
  for (var i = 0; i < WIDGET_FLAT_SLOTS; i += 1) {
    var w = wallets[i];
    var n = i + 1;
    flat['w' + n + 'name'] = w ? w.name : '';
    flat['w' + n + 'text'] = w ? w.text : '';
    flat['w' + n + 'short'] = w ? w.short : '';
    flat['w' + n + 'neg'] = w && w.negative ? '1' : '0';
  }
  payload.flat = flat;

  widgetTouch_(row, 'read', false);
  return payload;
}

/* ---- Read: `widget.options` (for the shortcut pickers) ----
   Only the wallets this token may show or write to. Never the full list. */

function widgetOptions_(auth, query) {
  var row = auth.row;
  widgetRateLimit_(row.id, 'r', WIDGET_READ_LIMIT);

  var ctx = widgetMoneyContext_(auth.user.id, query && query.lang);
  var writable = row.scope === 'readwrite' ? (row.writeWalletIds || []) : [];
  var ids = [];
  (row.walletIds || []).concat(writable).forEach(function (id) {
    if (ids.indexOf(id) === -1) ids.push(id);
  });

  var byId = {};
  computeWalletBalances_(auth.user.id).forEach(function (w) {
    if (!w.archived) byId[w.id] = w;
  });

  var wallets = [];
  ids.forEach(function (id) {
    var w = byId[id];
    if (!w) return;
    wallets.push({
      id: w.id,
      name: w.name,
      type: w.kind,
      credit: w.type === 'CREDIT',
      investment: w.mode === 'investment',
      show: (row.walletIds || []).indexOf(id) !== -1,
      write: writable.indexOf(id) !== -1
    });
  });

  widgetTouch_(row, 'options', false);
  return {
    scope: row.scope,
    actions: row.scope === 'readwrite' ? (row.allowedActions || []).slice() : [],
    wallets: wallets,
    writeWallets: wallets.filter(function (w) { return w.write; }).map(function (w) { return w.name; }),
    categories: row.scope === 'readwrite' ? ctx.categories.slice() : [],
    today: widgetDateKey_(0)
  };
}

/* ---- Write: `widget.add` ---- */

function widgetAmount_(value) {
  var n = typeof value === 'number' ? value : Number(String(value === undefined || value === null ? '' : value).replace(/[, ]/g, ''));
  if (!isFinite(n) || n <= 0) throw bad_('"amount" must be a number greater than zero', 'BAD_AMOUNT');
  if (n > WIDGET_AMOUNT_MAX) throw bad_('"amount" must be at most ' + WIDGET_AMOUNT_MAX, 'BAD_AMOUNT');
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw bad_('"amount" can have at most 2 decimals', 'BAD_AMOUNT');
  }
  return money_(n);
}

function widgetDate_(value) {
  var today = widgetDateKey_(0);
  if (value === undefined || value === null || String(value).trim() === '') return today;
  var raw = String(value).trim();
  var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  var probe = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!probe || probe.getUTCDate() !== Number(match[3]) || probe.getUTCMonth() !== Number(match[2]) - 1) {
    throw bad_('"date" must be YYYY-MM-DD', 'BAD_DATE');
  }
  if (raw > widgetDateKey_(1)) throw bad_('"date" can be at most one day ahead', 'BAD_DATE');
  if (raw < widgetDateKey_(-366)) throw bad_('"date" can be at most a year back', 'BAD_DATE');
  return raw;
}

function widgetCategory_(value, categories) {
  var wanted = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (!wanted) {
    for (var i = 0; i < categories.length; i += 1) {
      if (String(categories[i]).toLowerCase() === 'other') return categories[i];
    }
    return categories[0] || 'Other';
  }
  for (var j = 0; j < categories.length; j += 1) {
    if (String(categories[j]).toLowerCase() === wanted) return categories[j];
  }
  throw bad_('Unknown category', 'BAD_CATEGORY');
}

function widgetBalancesReply_(userId, walletIds, ctx, hide) {
  var reply = {};
  var overdraft = false;
  computeWalletBalances_(userId).forEach(function (w) {
    if (walletIds.indexOf(w.id) === -1) return;
    var balance = money_(w.balance * ctx.rate);
    if (w.type !== 'CREDIT' && w.balance < 0) overdraft = true;
    reply[w.id] = {
      name: w.name,
      balance: hide ? null : balance,
      text: hide ? WIDGET_MASK : widgetFormatMoney_(balance, ctx.currency, ctx.locale)
    };
  });
  return { balances: reply, overdraft: overdraft };
}

/** Runs inside dispatch_'s script lock, so the idempotency check cannot race. */
function widgetAdd_(auth, body) {
  var row = auth.row;
  if (row.scope !== 'readwrite') throw apiError_('This token is read only', 403, 'READ_ONLY_TOKEN');
  widgetRateLimit_(row.id, 'w', WIDGET_WRITE_LIMIT);

  var clientId = String(body.clientId === undefined || body.clientId === null ? '' : body.clientId).trim();
  if (!/^[A-Za-z0-9._:-]{8,64}$/.test(clientId)) {
    throw bad_('"clientId" is required: 8-64 letters, digits, "-" or "_"', 'BAD_CLIENT_ID');
  }

  var ctx = widgetMoneyContext_(auth.user.id, body.lang);
  var hide = row.hideAmounts === true;
  var cache = CacheService.getScriptCache();
  var idemKey = 'wid:' + row.id + ':' + clientId;
  var prior = cache.get(idemKey);
  if (prior) {
    var seen = JSON.parse(prior);
    var again = widgetBalancesReply_(auth.user.id, seen.walletIds, ctx, hide);
    var dup = { id: seen.id, duplicate: true, newBalances: again.balances };
    if (again.overdraft) dup.warning = 'overdraft';
    return dup;
  }

  var type = String(body.type === undefined || body.type === null ? '' : body.type).trim().toLowerCase();
  if (WIDGET_ACTIONS.indexOf(type) === -1) throw bad_('"type" must be expense, income or transfer', 'BAD_TYPE');
  if ((row.allowedActions || []).indexOf(type) === -1) {
    throw apiError_('This token cannot add a ' + type, 403, 'ACTION_NOT_ALLOWED');
  }

  var amount = widgetAmount_(body.amount);
  var allowed = row.writeWalletIds || [];
  var walletId = String(body.walletId || '').trim();
  if (!walletId || allowed.indexOf(walletId) === -1) {
    throw apiError_('This token cannot write to that wallet', 403, 'WALLET_NOT_ALLOWED');
  }
  var toWalletId = '';
  if (type === 'transfer') {
    toWalletId = String(body.toWalletId || '').trim();
    if (!toWalletId || allowed.indexOf(toWalletId) === -1) {
      throw apiError_('This token cannot write to that wallet', 403, 'WALLET_NOT_ALLOWED');
    }
    if (toWalletId === walletId) throw bad_('A transfer needs two different wallets', 'SAME_WALLET');
  }

  var note = String(body.note === undefined || body.note === null ? '' : body.note).trim();
  if (note.length > 300) throw bad_('"note" must be 300 characters or fewer', 'BAD_NOTE');

  widgetEnsureSourceColumn_();

  /* The same create the app uses: parseTransaction_ re-checks ownership,
     wallet modes and the transfer rules, and nothing is duplicated here. */
  var tx = transactionsCreate_(auth.user, {
    type: type,
    amount: amount,
    walletId: walletId,
    toWalletId: toWalletId,
    category: type === 'transfer' ? '' : widgetCategory_(body.category, ctx.categories),
    note: note,
    date: widgetDate_(body.date)
  }, 'widget:' + row.name);

  var touched = toWalletId ? [walletId, toWalletId] : [walletId];
  cache.put(idemKey, JSON.stringify({ id: tx.id, walletIds: touched }), WIDGET_IDEMPOTENCY_S);
  widgetTouch_(row, 'add:' + type, true);

  var after = widgetBalancesReply_(auth.user.id, touched, ctx, hide);
  var reply = { id: tx.id, duplicate: false, type: type, amount: amount, date: tx.date, newBalances: after.balances };
  if (after.overdraft) reply.warning = 'overdraft';
  return reply;
}

/* ---- Managing tokens (signed-in app only) ---- */

function publicWidgetToken_(row) {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    prefix: row.prefix,
    walletIds: (row.walletIds || []).slice(),
    writeWalletIds: (row.writeWalletIds || []).slice(),
    allowedActions: (row.allowedActions || []).slice(),
    hideAmounts: row.hideAmounts === true,
    totalMode: row.totalMode === 'selected' ? 'selected' : 'all',
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    lastUsedAction: row.lastUsedAction,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    status: widgetTokenStatus_(row)
  };
}

function widgetTokenRows_(userId) {
  if (!spreadsheet_().getSheetByName('ApiTokens')) return [];
  return userRows_('ApiTokens', userId);
}

function ownedWidgetToken_(user, query) {
  var id = str_(query.id, 'id');
  var row = findById_('ApiTokens', id);
  if (!row || row.userId !== user.id) throw apiError_('Token not found', 404, 'NOT_FOUND');
  return row;
}

function widgetWalletList_(user, value, field, max) {
  if (value === undefined || value === null) return [];
  if (Object.prototype.toString.call(value) !== '[object Array]') {
    throw bad_('"' + field + '" must be a list of wallet ids');
  }
  var owned = {};
  userRows_('Wallets', user.id).forEach(function (w) { if (!w.archived) owned[w.id] = true; });
  var out = [];
  value.forEach(function (id) {
    var s = String(id || '').trim();
    if (!owned[s]) throw bad_('"' + field + '" has a wallet that is not yours or is archived', 'BAD_WALLET');
    if (out.indexOf(s) === -1) out.push(s);
  });
  if (out.length > max) throw bad_('"' + field + '" can hold at most ' + max + ' wallets');
  return out;
}

/** The editable part of a token. Scope is fixed at creation. */
function parseWidgetConfig_(user, body, scope, existing) {
  var has = function (k) { return body[k] !== undefined; };
  var patch = {};

  if (!existing || has('name')) patch.name = str_(body.name, 'name', { max: 40 });
  if (!existing || has('walletIds')) {
    patch.walletIds = widgetWalletList_(user, body.walletIds || [], 'walletIds', WIDGET_MAX_WALLETS);
  }
  if (scope === 'readwrite') {
    if (!existing || has('writeWalletIds')) {
      patch.writeWalletIds = widgetWalletList_(user, body.writeWalletIds || [], 'writeWalletIds', WIDGET_MAX_WALLETS);
      if (!patch.writeWalletIds.length) throw bad_('Pick at least one wallet this token can write to');
    }
    if (!existing || has('allowedActions')) {
      var actions = [];
      (body.allowedActions || []).forEach(function (a) {
        var s = oneOf_(a, 'allowedActions', WIDGET_ACTIONS);
        if (actions.indexOf(s) === -1) actions.push(s);
      });
      if (!actions.length) throw bad_('Pick at least one action this token can add');
      patch.allowedActions = actions;
    }
  } else if (!existing) {
    patch.writeWalletIds = [];
    patch.allowedActions = [];
  }
  if (!existing || has('hideAmounts')) patch.hideAmounts = bool_(body.hideAmounts, false);
  if (!existing || has('totalMode')) patch.totalMode = oneOf_(body.totalMode, 'totalMode', WIDGET_TOTAL_MODES, 'all');
  if (!existing || has('expiresInDays')) {
    var days = Math.round(Number(body.expiresInDays) || 0);
    if (WIDGET_EXPIRY_DAYS.indexOf(days) === -1) throw bad_('"expiresInDays" must be 0, 30, 90 or 365');
    patch.expiresAt = days ? new Date(Date.now() + days * 86400000).toISOString() : '';
  }
  return patch;
}

function widgetTokensList_(user) {
  return widgetTokenRows_(user.id)
    .map(publicWidgetToken_)
    .sort(function (a, b) {
      var rank = { active: 0, expired: 1, revoked: 2 };
      return rank[a.status] - rank[b.status] || String(b.createdAt).localeCompare(String(a.createdAt));
    });
}

/**
 * Adds any schema column missing from an existing sheet's header row, placed
 * directly after the last non-empty header. Rows are written by position, so
 * the header must sit exactly where the writes land: a widget row written
 * before the Source header exists puts its value in the next column, after
 * which getLastColumn()+1 (what createMissingSheets uses) would put the header
 * one column too far right. Called before any widget write, so that order can
 * never happen. Returns the headers it added.
 */
function ensureColumns_(name) {
  var sheet = spreadsheet_().getSheetByName(name);
  if (!sheet) return [];
  var width = Math.max(1, sheet.getLastColumn());
  var row = sheet.getRange(1, 1, 1, width).getValues()[0];
  var existing = row.map(function (h) { return String(h || '').trim().toLowerCase(); });
  var last = 0;
  existing.forEach(function (h, i) { if (h) last = i + 1; });
  var missing = schema_(name).columns
    .map(function (col) { return col.header; })
    .filter(function (header) { return existing.indexOf(header.toLowerCase()) === -1; });
  if (missing.length) {
    sheet.getRange(1, last + 1, 1, missing.length).setValues([missing]);
    invalidate_(name);
    Logger.log('Added columns to ' + name + ': ' + missing.join(', '));
  }
  return missing;
}

/** ensureColumns_('Transactions'), checked at most once per 6 hours. */
function widgetEnsureSourceColumn_() {
  var cache = CacheService.getScriptCache();
  if (cache.get('qw:cols:Transactions')) return;
  ensureColumns_('Transactions');
  cache.put('qw:cols:Transactions', '1', WIDGET_IDEMPOTENCY_S);
}

function widgetTokensCreate_(user, body) {
  var scope = oneOf_(body.scope, 'scope', WIDGET_SCOPES);
  var active = widgetTokenRows_(user.id).filter(function (r) { return widgetTokenStatus_(r) === 'active'; });
  if (active.length >= WIDGET_TOKEN_MAX_ACTIVE) {
    throw bad_('You can have at most ' + WIDGET_TOKEN_MAX_ACTIVE + ' active tokens. Revoke one first.', 'TOO_MANY_TOKENS');
  }
  var config = parseWidgetConfig_(user, body, scope, null);
  var secret = newWidgetSecret_();
  ensureSheet_('ApiTokens');
  ensureColumns_('Transactions');

  var row = {
    id: uuid_(),
    userId: user.id,
    name: config.name,
    scope: scope,
    tokenHash: widgetTokenHash_(secret),
    prefix: secret.slice(0, 7),
    walletIds: config.walletIds,
    writeWalletIds: config.writeWalletIds,
    allowedActions: config.allowedActions,
    hideAmounts: config.hideAmounts,
    totalMode: config.totalMode,
    createdAt: new Date().toISOString(),
    lastUsedAt: '',
    lastUsedAction: '',
    expiresAt: config.expiresAt,
    revokedAt: ''
  };
  insertRow_('ApiTokens', row);
  return { token: publicWidgetToken_(row), secret: secret };
}

function widgetTokensUpdate_(user, query, body) {
  var row = ownedWidgetToken_(user, query);
  if (row.revokedAt) throw bad_('A revoked token cannot be edited', 'TOKEN_REVOKED');
  var patch = parseWidgetConfig_(user, body, row.scope, row);
  return publicWidgetToken_(updateRow_('ApiTokens', row.id, patch));
}

/** A new secret for the same token; the old one stops working at once. */
function widgetTokensRegenerate_(user, query) {
  var row = ownedWidgetToken_(user, query);
  if (row.revokedAt) throw bad_('A revoked token cannot be regenerated', 'TOKEN_REVOKED');
  if (widgetTokenStatus_(row) === 'expired') {
    throw bad_('This token has expired. Edit its expiry first, then regenerate.', 'TOKEN_EXPIRED');
  }
  var secret = newWidgetSecret_();
  var updated = updateRow_('ApiTokens', row.id, {
    tokenHash: widgetTokenHash_(secret),
    prefix: secret.slice(0, 7),
    lastUsedAt: '',
    lastUsedAction: ''
  });
  return { token: publicWidgetToken_(updated), secret: secret };
}

function widgetTokensRevoke_(user, query) {
  var row = ownedWidgetToken_(user, query);
  if (row.revokedAt) return publicWidgetToken_(row);
  return publicWidgetToken_(updateRow_('ApiTokens', row.id, { revokedAt: new Date().toISOString() }));
}

/**
 * End-to-end check of the widget tokens on the real sheet. Run from the
 * editor after redeploying, then View → Logs. Uses the first active user and
 * their first spending wallet, goes through the same entry path a phone does
 * (dispatch_ inside handleWidget_), and removes every row it wrote.
 */
function testWidgetTokens() {
  var user = readTable_('Users').filter(function (u) { return u.active !== false; })[0];
  if (!user) { Logger.log('testWidgetTokens: no active user'); return; }
  var wallets = userRows_('Wallets', user.id).filter(function (w) {
    return !w.archived && w.mode !== 'investment';
  });
  if (!wallets.length) { Logger.log('testWidgetTokens: the user has no spending wallet'); return; }
  var wallet = wallets[0];
  var other = userRows_('Wallets', user.id).filter(function (w) { return !w.archived && w.id !== wallet.id; })[0];

  var call = function (action, method, query, body, token) {
    var out = handleWidget_(function () { return dispatch_(action, method, query || {}, body || {}, token); });
    return JSON.parse(out.getContent());
  };
  var failures = [];
  var check = function (label, ok, detail) {
    Logger.log((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' -> ' + JSON.stringify(detail)));
    if (!ok) failures.push(label);
  };

  var tokenIds = [];
  var txIds = [];
  try {
    var rw = widgetTokensCreate_(user, {
      name: 'testWidgetTokens rw', scope: 'readwrite', walletIds: [wallet.id],
      writeWalletIds: [wallet.id], allowedActions: ['expense'], expiresInDays: 0
    });
    var ro = widgetTokensCreate_(user, { name: 'testWidgetTokens ro', scope: 'read', walletIds: [wallet.id] });
    tokenIds.push(rw.token.id, ro.token.id);
    check('create returns qw_ secrets', /^qw_/.test(rw.secret) && /^qw_/.test(ro.secret), rw.token);
    check('only the hash is stored', findById_('ApiTokens', rw.token.id).tokenHash !== rw.secret, '');

    var read = call('widget', 'GET', {}, {}, ro.secret);
    check('read works', read.ok && read.wallets.length === 1 && read.wallets[0].id === wallet.id, read);
    check('read has flat keys', read.ok && read.flat.w1name === wallet.name && read.flat.w8name === '', read.flat);

    var options = call('widget.options', 'GET', {}, {}, rw.secret);
    check('options lists only this token\'s wallets', options.ok && options.wallets.length === 1, options);

    var clientId = 'test-' + uuid_();
    var add = call('widget.add', 'POST', {}, {
      type: 'expense', amount: 1.23, walletId: wallet.id, note: 'testWidgetTokens', clientId: clientId
    }, rw.secret);
    if (add.ok) txIds.push(add.id);
    check('write works', add.ok && add.duplicate === false, add);
    var stored = add.ok ? findById_('Transactions', add.id) : null;
    check('write is tagged with its source', stored && stored.source === 'widget:testWidgetTokens rw', stored);

    var again = call('widget.add', 'POST', {}, {
      type: 'expense', amount: 1.23, walletId: wallet.id, note: 'testWidgetTokens', clientId: clientId
    }, rw.secret);
    check('a retried write is not added twice', again.ok && again.duplicate === true && again.id === add.id, again);

    var viaGet = call('widget.add', 'GET', {}, {
      type: 'expense', amount: 1, walletId: wallet.id, clientId: 'test-' + uuid_()
    }, rw.secret);
    check('write over GET is refused', !viaGet.ok, viaGet);

    var badAmount = call('widget.add', 'POST', {}, {
      type: 'expense', amount: 1.234, walletId: wallet.id, clientId: 'test-' + uuid_()
    }, rw.secret);
    check('3 decimals are refused', !badAmount.ok && badAmount.code === 'BAD_AMOUNT', badAmount);

    var badAction = call('widget.add', 'POST', {}, {
      type: 'income', amount: 1, walletId: wallet.id, clientId: 'test-' + uuid_()
    }, rw.secret);
    check('an action outside the token is refused', !badAction.ok && badAction.code === 'ACTION_NOT_ALLOWED', badAction);

    if (other) {
      var badWallet = call('widget.add', 'POST', {}, {
        type: 'expense', amount: 1, walletId: other.id, clientId: 'test-' + uuid_()
      }, rw.secret);
      check('a wallet outside the token is refused', !badWallet.ok && badWallet.code === 'WALLET_NOT_ALLOWED', badWallet);
    }

    var roWrite = call('widget.add', 'POST', {}, {
      type: 'expense', amount: 1, walletId: wallet.id, clientId: 'test-' + uuid_()
    }, ro.secret);
    check('a read-only token cannot write', !roWrite.ok && roWrite.code === 'READ_ONLY_TOKEN', roWrite);

    var unknown = call('widget', 'GET', {}, {}, newWidgetSecret_());
    widgetTokensRevoke_(user, { id: rw.token.id });
    var revokedRead = call('widget', 'GET', {}, {}, rw.secret);
    var revokedWrite = call('widget.add', 'POST', {}, {
      type: 'expense', amount: 1, walletId: wallet.id, clientId: 'test-' + uuid_()
    }, rw.secret);
    check('a revoked token cannot read', !revokedRead.ok && revokedRead.code === 'TOKEN_INVALID', revokedRead);
    check('a revoked token cannot write', !revokedWrite.ok && revokedWrite.code === 'TOKEN_INVALID', revokedWrite);
    check('revoked and unknown tokens look the same',
      JSON.stringify(unknown) === JSON.stringify(revokedRead), [unknown, revokedRead]);

    var managed = call('widgetTokens.list', 'GET', {}, {}, ro.secret);
    check('a widget token cannot manage tokens', !managed.ok, managed);
  } catch (err) {
    failures.push('threw: ' + (err && err.message));
    Logger.log('FAIL threw: ' + (err && err.stack ? err.stack : err));
  } finally {
    if (txIds.length) {
      deleteWhere_('Transactions', function (t) { return txIds.indexOf(t.id) !== -1; });
    }
    if (tokenIds.length) {
      deleteWhere_('ApiTokens', function (t) { return tokenIds.indexOf(t.id) !== -1; });
    }
  }
  Logger.log(failures.length ? 'testWidgetTokens FAILED: ' + failures.join('; ') : 'testWidgetTokens: all checks passed, test rows removed.');
  return failures;
}

/* =========================================================================
 * UI preferences — display settings that follow a user between devices
 * =========================================================================
 * Today one kind: the desktop Home card layout, key `layout.home`. The value
 * is the layout as JSON — `{ v: 1, updatedAt, cards: [...] }`, or a reset
 * marker `{ v: 1, updatedAt, reset: true, cards: [] }` — which the client
 * sanitises on every read, so a value here can never break a page.
 *
 * One row per user and key, ID `<userId>:<key>`. Last write wins on
 * `updatedAt` (milliseconds, from the device that made the change): a save
 * older than the stored one is refused and answered with the stored row, so
 * the device that sent it can catch up instead.
 *
 * Deliberately NOT in SHEETS. `health_()` (Settings → Database), `setup()` and
 * `createMissingSheets()` all walk SHEETS, and adding this must not change
 * what any of them report. So the sheet has its own small reader and writer
 * below, and is created by the first save — nothing to run by hand.
 *
 * Nothing here touches money or any other table.
 */

var UI_PREFS_SHEET_ = 'UiPrefs';
var UI_PREFS_HEADERS_ = ['ID', 'User ID', 'Key', 'Value (JSON)', 'Updated At'];
/** Only layouts for now: `layout.` plus a short page name. */
var UI_PREFS_KEY_PATTERN_ = /^layout\.[a-z0-9-]{1,32}$/;
var UI_PREFS_VALUE_MAX_ = 20000;
var UI_PREFS_CARDS_MAX_ = 64;
/** How far ahead of this server's clock a device's stamp may be. */
var UI_PREFS_FUTURE_SLACK_MS_ = 24 * 60 * 60 * 1000;

function uiPrefsSheet_(create) {
  var ss = spreadsheet_();
  var sheet = ss.getSheetByName(UI_PREFS_SHEET_);
  if (!sheet && create) {
    sheet = ss.insertSheet(UI_PREFS_SHEET_);
    sheet.getRange(1, 1, 1, UI_PREFS_HEADERS_.length).setValues([UI_PREFS_HEADERS_]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, UI_PREFS_HEADERS_.length).setFontWeight('bold');
  }
  return sheet;
}

/** Every row, read by header name so a moved column still reads right. */
function uiPrefsRows_(sheet) {
  if (!sheet) return [];
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var headers = values[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  var at = UI_PREFS_HEADERS_.map(function (h) { return headers.indexOf(h.toLowerCase()); });
  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    var line = values[r];
    var cell = function (i) { return at[i] >= 0 ? line[at[i]] : ''; };
    var id = String(cell(0) || '').trim();
    if (!id) continue;
    rows.push({
      _row: r + 1,
      id: id,
      userId: String(cell(1) || ''),
      key: String(cell(2) || ''),
      value: coerce_(cell(3), 'text'),
      updatedAt: Number(coerce_(cell(4), 'text')) || 0
    });
  }
  return rows;
}

function uiPrefPublic_(row) {
  return { key: row.key, value: row.value, updatedAt: row.updatedAt };
}

/** GET uiPrefs.list[?key=] → { prefs: [{ key, value, updatedAt }] } for the signed-in user. */
function uiPrefsList_(user, query) {
  var key = query && query.key ? String(query.key) : '';
  var prefs = uiPrefsRows_(uiPrefsSheet_(false))
    .filter(function (row) { return row.userId === user.id && (!key || row.key === key); })
    .map(uiPrefPublic_);
  return { prefs: prefs };
}

/**
 * PUT uiPrefs.save { key, value, updatedAt } →
 *   { accepted: true,  pref }   stored;
 *   { accepted: false, pref }   refused as older — `pref` is what is stored.
 */
function uiPrefsSave_(user, body) {
  body = body || {};
  var key = String(body.key || '');
  if (!UI_PREFS_KEY_PATTERN_.test(key)) throw bad_('Unknown preference "' + key + '"');

  var value = typeof body.value === 'string' ? body.value : '';
  if (!value || value.length > UI_PREFS_VALUE_MAX_) {
    throw bad_('A layout must be between 1 and ' + UI_PREFS_VALUE_MAX_ + ' characters');
  }
  var parsed;
  try {
    parsed = JSON.parse(value);
  } catch (err) {
    throw bad_('A layout must be JSON');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 ||
      !Array.isArray(parsed.cards) || parsed.cards.length > UI_PREFS_CARDS_MAX_) {
    throw bad_('Not a layout this version understands');
  }

  var updatedAt = Math.floor(Number(body.updatedAt));
  if (!isFinite(updatedAt) || updatedAt <= 0 || updatedAt > Date.now() + UI_PREFS_FUTURE_SLACK_MS_) {
    throw bad_('A layout needs a valid updatedAt');
  }

  var sheet = uiPrefsSheet_(true);
  var id = user.id + ':' + key;
  var existing = uiPrefsRows_(sheet).filter(function (row) { return row.id === id; })[0];

  if (existing && existing.updatedAt >= updatedAt) {
    return { accepted: false, pref: uiPrefPublic_(existing) };
  }

  /* Text with a leading apostrophe (serialize_ 'text'), so Sheets never turns
     the JSON or the timestamp into a formula, number or date. */
  var row = [id, user.id, key, serialize_(value, 'text'), serialize_(String(updatedAt), 'text')];
  if (existing) {
    sheet.getRange(existing._row, 1, 1, row.length).setValues([row]);
  } else {
    sheet.appendRow(row);
  }
  return { accepted: true, pref: { key: key, value: value, updatedAt: updatedAt } };
}

/**
 * Proves the UiPrefs round trip against the real sheet. Run from the Apps
 * Script editor, then View → Logs. Uses a made-up user id that cannot belong
 * to anyone, deletes its own rows at the end (and any left by an earlier,
 * interrupted run), and never reads or writes any other table. If it created
 * the UiPrefs sheet itself and nothing else is in it, the sheet goes too.
 */
function testUiLayoutRoundTrip() {
  var TEST_PREFIX = 'zz-test-ui-layout-';
  var fakeUser = { id: TEST_PREFIX + Utilities.getUuid() };
  var failures = [];
  var check = function (ok, what) { if (!ok) failures.push(what); };
  var hadSheet = Boolean(uiPrefsSheet_(false));

  var layout = function (stamp, note) {
    return JSON.stringify({
      v: 1,
      updatedAt: stamp,
      cards: [
        { id: 'wallets', w: 3 },
        { id: 'budgets', w: 8, h: 'tall', collapsed: true },
        { id: 'recent', w: 6, hidden: true }
      ],
      note: note || ''
    });
  };

  try {
    var t1 = Date.now() - 5000;
    var awkward = "=1+1 '@x +66 2026-08-01 ภาษาไทย";
    var first = uiPrefsSave_(fakeUser, { key: 'layout.home', value: layout(t1, awkward), updatedAt: t1 });
    check(first.accepted === true, 'first save accepted');

    var listed = uiPrefsList_(fakeUser, { key: 'layout.home' }).prefs;
    check(listed.length === 1, 'one row listed (got ' + listed.length + ')');
    check(listed[0] && listed[0].value === layout(t1, awkward), 'value round-trips exactly');
    check(listed[0] && listed[0].updatedAt === t1, 'updatedAt round-trips exactly');

    var older = uiPrefsSave_(fakeUser, { key: 'layout.home', value: layout(t1 - 1000), updatedAt: t1 - 1000 });
    check(older.accepted === false && older.pref.updatedAt === t1, 'older save refused, stored row returned');

    var t2 = t1 + 1000;
    var reset = JSON.stringify({ v: 1, updatedAt: t2, reset: true, cards: [] });
    check(uiPrefsSave_(fakeUser, { key: 'layout.home', value: reset, updatedAt: t2 }).accepted === true,
      'newer reset accepted');
    var after = uiPrefsList_(fakeUser, {}).prefs;
    check(after.length === 1 && after[0].value === reset, 'updated in place, not appended');

    var refused = 0;
    [
      { key: 'theme', value: reset, updatedAt: t2 + 1 },
      { key: 'layout.home', value: 'not json', updatedAt: t2 + 1 },
      { key: 'layout.home', value: JSON.stringify({ v: 2, cards: [] }), updatedAt: t2 + 1 },
      { key: 'layout.home', value: reset, updatedAt: 0 }
    ].forEach(function (bad) {
      try { uiPrefsSave_(fakeUser, bad); } catch (err) { refused += 1; }
    });
    check(refused === 4, 'invalid saves refused (' + refused + ' of 4)');
    check(uiPrefsList_({ id: fakeUser.id + '-other' }, {}).prefs.length === 0, 'another user sees nothing');
  } finally {
    var sheet = uiPrefsSheet_(false);
    if (sheet) {
      uiPrefsRows_(sheet)
        .filter(function (row) { return row.userId.indexOf(TEST_PREFIX) === 0; })
        .map(function (row) { return row._row; })
        .sort(function (a, b) { return b - a; })
        .forEach(function (n) { sheet.deleteRow(n); });
      if (!hadSheet && sheet.getLastRow() <= 1) spreadsheet_().deleteSheet(sheet);
    }
  }

  Logger.log(failures.length
    ? 'UI LAYOUT ROUND TRIP FAILURES:\n - ' + failures.join('\n - ')
    : 'UiPrefs round trip OK: save, list, stale refusal, reset, validation, per-user scoping. Test rows removed.');
  return failures;
}

/* =========================================================================
 * Planning: project boards (projects, statuses, cards, milestones)
 * =========================================================================
 * A board per project, like GitHub Projects: the user's own statuses are the
 * columns, cards are dragged between them, and milestones group cards. Text
 * only — nothing here moves money. A card can point at transactions, a note
 * and (through its project) a goal, but it only stores their IDs.
 *
 * ---------------------------------------------------------------------------
 * FOUR SHEETS OF THEIR OWN, NOT IN `SHEETS`
 * ---------------------------------------------------------------------------
 * Like UiPrefs, these tables are not in SHEETS, so health_(), setup(), the
 * Settings row counts and every older app version see exactly what they saw
 * before. They have their own reader and writer, which place every value by
 * HEADER NAME on both read and write: a column moved by hand still reads and
 * writes right, and a column added by hand is never written, so it keeps its
 * value. The first write creates a missing sheet and appends any missing
 * header; `createPlanningSheets()` (also run by `createMissingSheets()`) does
 * the same from the editor.
 *
 * Every text column is `text` (serialize_: leading apostrophe), so "=1+1",
 * "+66…", "007" or "2026-01-01" are stored literally, as in Notes. Dates are
 * plain YYYY-MM-DD text; timestamps are ISO text, compared for equality by
 * the stale check.
 *
 * ---------------------------------------------------------------------------
 * STALE SAVES
 * ---------------------------------------------------------------------------
 * Every update, move, archive and delete carries `baseUpdatedAt`, the
 * updatedAt the client last saw. If the row has moved on, it is refused with
 * 409 CONFLICT and the response carries `current` (the row as stored now), so
 * the app can offer "keep mine" (resend with `force: true`) or "use latest".
 *
 * ---------------------------------------------------------------------------
 * CARD ORDER
 * ---------------------------------------------------------------------------
 * `rank` orders cards in a column. A move takes the neighbours' IDs and lands
 * the card on their midpoint, so it writes one row. When that gap falls under
 * PLAN_RANK_MIN_GAP_ the one column is renumbered (1024, 2048, …) and the
 * new ranks are returned. Renumbering is bookkeeping, not an edit: it does not
 * change the other cards' updatedAt, so a drag never makes another device's
 * open card conflict. Everything else that changes a card (its status after a
 * status delete, its completedAt after a Kind change, its milestone after a
 * milestone delete) does bump updatedAt and returns the card.
 * ========================================================================= */

var PLAN_SHEETS_ = {
  PlanProjects: [
    ['id', 'ID', 'text'],
    ['userId', 'User ID', 'text'],
    ['name', 'Name', 'text'],
    ['description', 'Description', 'text'],
    ['color', 'Color', 'text'],
    ['icon', 'Icon', 'text'],
    ['state', 'State', 'text'],
    ['startDate', 'Start Date', 'text'],
    ['dueDate', 'Due Date', 'text'],
    ['linkedGoalId', 'Linked Goal ID', 'text'],
    ['sortOrder', 'Sort Order', 'number'],
    ['createdAt', 'Created At', 'text'],
    ['updatedAt', 'Updated At', 'text']
  ],
  PlanStatuses: [
    ['id', 'ID', 'text'],
    ['userId', 'User ID', 'text'],
    ['projectId', 'Project ID', 'text'],
    ['name', 'Name', 'text'],
    ['color', 'Color', 'text'],
    ['order', 'Order', 'number'],
    ['kind', 'Kind', 'text'],
    ['createdAt', 'Created At', 'text'],
    ['updatedAt', 'Updated At', 'text']
  ],
  PlanItems: [
    ['id', 'ID', 'text'],
    ['userId', 'User ID', 'text'],
    ['projectId', 'Project ID', 'text'],
    ['statusId', 'Status ID', 'text'],
    ['milestoneId', 'Milestone ID', 'text'],
    ['title', 'Title', 'text'],
    ['description', 'Description', 'text'],
    ['priority', 'Priority', 'text'],
    ['labels', 'Labels', 'text'],
    ['startDate', 'Start Date', 'text'],
    ['dueDate', 'Due Date', 'text'],
    ['completedAt', 'Completed At', 'text'],
    ['rank', 'Rank', 'number'],
    ['checklist', 'Checklist (JSON)', 'text'],
    /* Empty means "no budget", which is not the same as a budget of 0. */
    ['budget', 'Budget', 'optnumber'],
    ['linkedTxIds', 'Linked Tx IDs', 'text'],
    ['linkedNoteId', 'Linked Note ID', 'text'],
    ['archivedAt', 'Archived At', 'text'],
    ['createdAt', 'Created At', 'text'],
    ['updatedAt', 'Updated At', 'text']
  ],
  PlanMilestones: [
    ['id', 'ID', 'text'],
    ['userId', 'User ID', 'text'],
    ['projectId', 'Project ID', 'text'],
    ['title', 'Title', 'text'],
    ['description', 'Description', 'text'],
    ['dueDate', 'Due Date', 'text'],
    ['state', 'State', 'text'],
    ['order', 'Order', 'number'],
    ['createdAt', 'Created At', 'text'],
    ['updatedAt', 'Updated At', 'text']
  ]
};

var PLAN_NAME_MAX_ = 200;
var PLAN_STATUS_NAME_MAX_ = 60;
/* Same as NOTE_BODY_MAX: under a cell's 50,000 with room for the apostrophe. */
var PLAN_TEXT_MAX_ = 40000;
var PLAN_ICON_MAX_ = 24;
var PLAN_REF_MAX_ = 80;
var PLAN_LABELS_MAX_ = 20;
var PLAN_LABEL_MAX_ = 30;
var PLAN_CHECKLIST_MAX_ = 100;
var PLAN_CHECK_TEXT_MAX_ = 300;
var PLAN_CHECKLIST_JSON_MAX_ = 20000;
var PLAN_TX_LINKS_MAX_ = 50;
var PLAN_BUDGET_MAX_ = 1e12;
var PLAN_PROJECTS_MAX_ = 200;
var PLAN_STATUSES_MAX_ = 30;
var PLAN_MILESTONES_MAX_ = 100;
/* Per project, archived cards included. */
var PLAN_ITEMS_MAX_ = 2000;
var PLAN_RANK_STEP_ = 1024;
var PLAN_RANK_MIN_GAP_ = 1e-6;

var PLAN_PROJECT_STATES_ = ['active', 'archived'];
var PLAN_STATUS_KINDS_ = ['todo', 'doing', 'done'];
var PLAN_PRIORITIES_ = ['none', 'low', 'medium', 'high', 'urgent'];
var PLAN_MILESTONE_STATES_ = ['open', 'closed'];
var PLAN_DEFAULT_STATUSES_ = [
  { name: 'Planning', kind: 'todo' },
  { name: 'Ready', kind: 'todo' },
  { name: 'In progress', kind: 'doing' },
  { name: 'Done', kind: 'done' }
];

/* ---- Sheet access (by header name) ---- */

/** Test hook only: testPlanningRoundTrip points the tables at scratch sheets. */
var PLAN_NAME_OVERRIDE_ = {};
/** Per-execution memo, keyed by the real sheet name. */
var PLAN_CACHE_ = {};

function planSheetName_(name) {
  return PLAN_NAME_OVERRIDE_[name] || name;
}

function planColumns_(name) {
  var def = PLAN_SHEETS_[name];
  if (!def) throw apiError_('Unknown planning sheet "' + name + '"', 500, 'UNKNOWN_SHEET');
  return def.map(function (c) { return { key: c[0], header: c[1], type: c[2] }; });
}

function planCoerce_(cell, type) {
  if (type === 'number') return coerce_(cell, 'number');
  if (type === 'optnumber') {
    if (cell === '' || cell === null || cell === undefined) return null;
    var n = Number(cell);
    return isFinite(n) ? n : null;
  }
  return coerce_(cell, 'text');
}

function planSerialize_(value, type) {
  if (type === 'number') {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  }
  if (type === 'optnumber') {
    if (value === null || value === undefined || value === '') return '';
    var m = Number(value);
    return isFinite(m) ? m : '';
  }
  return serialize_(value === null || value === undefined ? '' : String(value), 'text');
}

/**
 * The whole table as { sheet, at: { key: 0-based column or -1 }, complete,
 * rows }. Each row carries `_row` (1-based sheet row). A missing sheet reads
 * as empty, so the app loads before anyone has created it.
 */
function planTable_(name) {
  var actual = planSheetName_(name);
  if (PLAN_CACHE_[actual]) return PLAN_CACHE_[actual];

  var cols = planColumns_(name);
  var sheet = spreadsheet_().getSheetByName(actual);
  var table = { name: name, sheet: sheet, at: {}, complete: false, rows: [] };
  if (sheet) {
    var values = sheet.getDataRange().getValues();
    var headers = (values[0] || []).map(function (h) { return String(h || '').trim().toLowerCase(); });
    table.complete = true;
    cols.forEach(function (c) {
      table.at[c.key] = headers.indexOf(c.header.toLowerCase());
      if (table.at[c.key] < 0) table.complete = false;
    });
    var seen = {};
    for (var r = 1; r < values.length; r += 1) {
      var line = values[r];
      var row = { _row: r + 1 };
      cols.forEach(function (c) {
        var i = table.at[c.key];
        row[c.key] = planCoerce_(i >= 0 ? line[i] : '', c.type);
      });
      if (!row.id || seen[row.id]) continue;
      seen[row.id] = true;
      table.rows.push(row);
    }
  }
  PLAN_CACHE_[actual] = table;
  return table;
}

function planForget_(name) {
  delete PLAN_CACHE_[planSheetName_(name)];
}

/**
 * Creates the sheet with its headers if it is missing, or appends any
 * missing header after the last one. Never moves, renames or clears a column.
 * Answers { created, added: [headers] }.
 */
function planEnsure_(name) {
  var ss = spreadsheet_();
  var actual = planSheetName_(name);
  var headers = planColumns_(name).map(function (c) { return c.header; });
  var sheet = ss.getSheetByName(actual);
  var result = { name: actual, created: false, added: [] };
  if (!sheet) {
    sheet = ss.insertSheet(actual);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    result.created = true;
  } else {
    var width = Math.max(1, sheet.getLastColumn());
    var existing = sheet.getRange(1, 1, 1, width).getValues()[0]
      .map(function (h) { return String(h || '').trim().toLowerCase(); });
    var last = 0;
    existing.forEach(function (h, i) { if (h) last = i + 1; });
    var missing = headers.filter(function (h) { return existing.indexOf(h.toLowerCase()) === -1; });
    if (missing.length) {
      sheet.getRange(1, last + 1, 1, missing.length).setValues([missing]);
      result.added = missing;
    }
  }
  planForget_(name);
  return result;
}

/** The table, with the sheet and every header guaranteed. Writes only. */
function planWritable_(name) {
  var table = planTable_(name);
  if (!table.sheet || !table.complete) {
    planEnsure_(name);
    table = planTable_(name);
  }
  return table;
}

/** Our columns grouped into runs of adjacent sheet columns: one range each. */
function planRuns_(table) {
  var cols = planColumns_(table.name)
    .map(function (c) { return { col: c, at: table.at[c.key] }; })
    .sort(function (a, b) { return a.at - b.at; });
  var runs = [];
  cols.forEach(function (entry) {
    var run = runs[runs.length - 1];
    if (run && run.start + run.cols.length === entry.at + 1) {
      run.cols.push(entry.col);
    } else {
      runs.push({ start: entry.at + 1, cols: [entry.col] });
    }
  });
  return runs;
}

function planValues_(run, objects) {
  return objects.map(function (obj) {
    return run.cols.map(function (c) { return planSerialize_(obj[c.key], c.type); });
  });
}

/** Appends rows, writing only our columns. */
function planInsert_(name, objects) {
  if (!objects.length) return;
  var table = planWritable_(name);
  var start = table.sheet.getLastRow() + 1;
  planRuns_(table).forEach(function (run) {
    table.sheet.getRange(start, run.start, objects.length, run.cols.length)
      .setValues(planValues_(run, objects));
  });
  planForget_(name);
}

/** Rewrites rows (by `_row`), only our columns; adjacent rows share a range. */
function planUpdate_(name, rows) {
  if (!rows.length) return;
  var table = planWritable_(name);
  var runs = planRuns_(table);
  var sorted = rows.slice().sort(function (a, b) { return a._row - b._row; });
  var groups = [];
  sorted.forEach(function (row) {
    var group = groups[groups.length - 1];
    if (group && group[group.length - 1]._row === row._row - 1) group.push(row);
    else groups.push([row]);
  });
  groups.forEach(function (group) {
    runs.forEach(function (run) {
      table.sheet.getRange(group[0]._row, run.start, group.length, run.cols.length)
        .setValues(planValues_(run, group));
    });
  });
  planForget_(name);
}

/** Deletes rows bottom-up, one deleteRows() per run of adjacent rows. */
function planDelete_(name, rows) {
  if (!rows.length) return 0;
  var sheet = planTable_(name).sheet;
  var numbers = rows.map(function (r) { return r._row; }).sort(function (a, b) { return b - a; });
  var i = 0;
  while (i < numbers.length) {
    var bottom = numbers[i];
    var count = 1;
    while (i + count < numbers.length && numbers[i + count] === bottom - count) count += 1;
    sheet.deleteRows(bottom - count + 1, count);
    i += count;
  }
  planForget_(name);
  return numbers.length;
}

function planCopy_(row) {
  var copy = {};
  for (var k in row) copy[k] = row[k];
  return copy;
}

/** Creates any missing Planning sheet / header. Safe to run any time. */
function createPlanningSheets_() {
  var created = [];
  var patched = [];
  Object.keys(PLAN_SHEETS_).forEach(function (name) {
    var result = planEnsure_(name);
    if (result.created) created.push(result.name);
    else if (result.added.length) patched.push(result.name + ' (+' + result.added.join(', ') + ')');
  });
  return { created: created, patched: patched };
}

/** Editor entry point: creates the four Planning sheets / missing headers. */
function createPlanningSheets() {
  var result = createPlanningSheets_();
  Logger.log(result.created.length ? 'Created: ' + result.created.join(', ') : 'No Planning sheets needed creating.');
  if (result.patched.length) Logger.log('Added columns to: ' + result.patched.join('; '));
  return result;
}

/* ---- Validation ---- */

function planPick_(query, body, key) {
  if (body && body[key] !== undefined && body[key] !== null) return body[key];
  return query ? query[key] : undefined;
}

function planHas_(body, key) {
  return Object.prototype.hasOwnProperty.call(body, key);
}

/** One line, trimmed. */
function planLine_(value, field, max, required) {
  var s = value === null || value === undefined ? '' : String(value);
  s = s.replace(/[\r\n]+/g, ' ').trim();
  if (required && !s) throw bad_('"' + field + '" is required');
  if (s.length > max) throw bad_('"' + field + '" must be ' + max + ' characters or fewer');
  return s;
}

/** Long Markdown text, kept exactly as typed. */
function planLong_(value, field) {
  var s = value === null || value === undefined ? '' : String(value);
  if (s.length > PLAN_TEXT_MAX_) {
    throw bad_('"' + field + '" must be ' + PLAN_TEXT_MAX_ + ' characters or fewer');
  }
  return s;
}

function planEnum_(value, field, allowed, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  var s = String(value).trim().toLowerCase();
  if (allowed.indexOf(s) === -1) throw bad_('"' + field + '" must be one of: ' + allowed.join(', '));
  return s;
}

/** '' or a real calendar date as YYYY-MM-DD. No timezone, no Buddhist years. */
function planDate_(value, field) {
  var s = value === null || value === undefined ? '' : String(value).trim();
  if (!s) return '';
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  var ok = false;
  if (m) {
    var y = Number(m[1]);
    var mo = Number(m[2]);
    var d = Number(m[3]);
    var date = new Date(Date.UTC(y, mo - 1, d));
    ok = date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
  }
  if (!ok) throw bad_('"' + field + '" must be a date like 2026-01-31');
  return s;
}

function planDateOrder_(start, due) {
  if (start && due && due < start) throw bad_('"dueDate" must not be before "startDate"');
}

function planColor_(value) {
  var s = value === null || value === undefined ? '' : String(value).trim();
  if (!s) return '';
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) throw bad_('"color" must look like #3b6fff');
  return s.toLowerCase();
}

function planRef_(value, field) {
  var s = value === null || value === undefined ? '' : String(value).trim();
  if (!s) return '';
  if (s.length > PLAN_REF_MAX_ || !/^[A-Za-z0-9_.:-]+$/.test(s)) {
    throw bad_('"' + field + '" is not a valid ID');
  }
  return s;
}

function planNumber_(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return num_(value, field, { min: -1e15, max: 1e15 });
}

/** An array, or a comma-separated string, as a clean list. */
function planList_(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Object.prototype.toString.call(value) === '[object Array]') return value;
  return String(value).split(',');
}

function planLabels_(value) {
  var seen = {};
  var out = [];
  planList_(value).forEach(function (raw) {
    var label = String(raw === null || raw === undefined ? '' : raw).replace(/[\r\n]+/g, ' ').trim();
    if (!label) return;
    if (label.indexOf(',') !== -1) throw bad_('A label cannot contain a comma');
    if (label.length > PLAN_LABEL_MAX_) {
      throw bad_('Each label must be ' + PLAN_LABEL_MAX_ + ' characters or fewer');
    }
    var key = label.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    out.push(label);
  });
  if (out.length > PLAN_LABELS_MAX_) throw bad_('A card can have at most ' + PLAN_LABELS_MAX_ + ' labels');
  return out;
}

function planChecklist_(value) {
  var list = value;
  if (list === undefined || list === null || list === '') return [];
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch (err) {
      throw bad_('"checklist" must be a JSON array');
    }
  }
  if (Object.prototype.toString.call(list) !== '[object Array]') throw bad_('"checklist" must be an array');
  if (list.length > PLAN_CHECKLIST_MAX_) {
    throw bad_('A checklist can have at most ' + PLAN_CHECKLIST_MAX_ + ' entries');
  }
  var seen = {};
  var out = list.map(function (entry) {
    if (!entry || typeof entry !== 'object') throw bad_('Each checklist entry must be { id, text, done }');
    var text = String(entry.text === undefined || entry.text === null ? '' : entry.text)
      .replace(/[\r\n]+/g, ' ');
    if (text.length > PLAN_CHECK_TEXT_MAX_) {
      throw bad_('Each checklist entry must be ' + PLAN_CHECK_TEXT_MAX_ + ' characters or fewer');
    }
    var id = String(entry.id === undefined || entry.id === null ? '' : entry.id).trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || seen[id]) id = uuid_().replace(/-/g, '').slice(0, 12);
    seen[id] = true;
    return { id: id, text: text, done: entry.done === true || entry.done === 'true' };
  });
  if (JSON.stringify(out).length > PLAN_CHECKLIST_JSON_MAX_) {
    throw bad_('The checklist must be ' + PLAN_CHECKLIST_JSON_MAX_ + ' characters or fewer as JSON');
  }
  return out;
}

function planBudget_(value) {
  if (value === undefined || value === null || value === '') return null;
  return num_(value, 'budget', { min: 0, max: PLAN_BUDGET_MAX_ });
}

function planTxIds_(value) {
  var seen = {};
  var out = [];
  planList_(value).forEach(function (raw) {
    var id = planRef_(raw, 'linkedTxIds');
    if (!id || seen[id]) return;
    seen[id] = true;
    out.push(id);
  });
  if (out.length > PLAN_TX_LINKS_MAX_) {
    throw bad_('A card can link at most ' + PLAN_TX_LINKS_MAX_ + ' transactions');
  }
  return out;
}

function planSplit_(stored) {
  return String(stored || '').split(',').map(function (s) { return s.trim(); }).filter(String);
}

function planStoredChecklist_(stored) {
  if (!stored) return [];
  try {
    var list = JSON.parse(stored);
    return Object.prototype.toString.call(list) === '[object Array]' ? list : [];
  } catch (err) {
    return [];
  }
}

/* ---- Rows as the client sees them ---- */

function planProjectPublic_(r) {
  return {
    id: r.id, name: r.name, description: r.description, color: r.color, icon: r.icon,
    state: r.state || 'active', startDate: r.startDate, dueDate: r.dueDate,
    linkedGoalId: r.linkedGoalId, sortOrder: r.sortOrder,
    createdAt: r.createdAt, updatedAt: r.updatedAt || r.createdAt
  };
}

function planStatusPublic_(r) {
  return {
    id: r.id, projectId: r.projectId, name: r.name, color: r.color, order: r.order,
    kind: r.kind || 'todo', createdAt: r.createdAt, updatedAt: r.updatedAt || r.createdAt
  };
}

function planItemPublic_(r) {
  return {
    id: r.id, projectId: r.projectId, statusId: r.statusId, milestoneId: r.milestoneId,
    title: r.title, description: r.description, priority: r.priority || 'none',
    labels: planSplit_(r.labels), startDate: r.startDate, dueDate: r.dueDate,
    completedAt: r.completedAt, rank: r.rank, checklist: planStoredChecklist_(r.checklist),
    budget: r.budget, linkedTxIds: planSplit_(r.linkedTxIds), linkedNoteId: r.linkedNoteId,
    archivedAt: r.archivedAt, createdAt: r.createdAt, updatedAt: r.updatedAt || r.createdAt
  };
}

function planMilestonePublic_(r) {
  return {
    id: r.id, projectId: r.projectId, title: r.title, description: r.description,
    dueDate: r.dueDate, state: r.state || 'open', order: r.order,
    createdAt: r.createdAt, updatedAt: r.updatedAt || r.createdAt
  };
}

/** IDs of one of the user's tables, or null if that sheet is missing. */
function planForeignRows_(sheetName, userId) {
  try {
    return readTable_(sheetName).filter(function (row) { return row.userId === userId; });
  } catch (err) {
    if (err && err.__code === 'SHEET_MISSING') return [];
    throw err;
  }
}

function planDecorateProjects_(user, projects) {
  var goals = null;
  return projects.map(function (p) {
    if (p.linkedGoalId && !goals) {
      goals = {};
      planForeignRows_('Goals', user.id).forEach(function (g) { goals[g.id] = true; });
    }
    p.linkedGoalMissing = Boolean(p.linkedGoalId) && !goals[p.linkedGoalId];
    return p;
  });
}

/**
 * Adds `spent`, `missingTxIds` and `linkedNoteMissing`. The Transactions and
 * Notes sheets are each read at most once per call, and only if some card
 * links to them. Only the user's own expense rows count toward `spent`
 * (amounts are positive and in the base currency, as everywhere else); a
 * linked income or transfer is not missing but adds nothing.
 */
function planDecorateItems_(user, items) {
  var txById = null;
  var noteIds = null;
  return items.map(function (item) {
    var spent = 0;
    var missing = [];
    if (item.linkedTxIds.length) {
      if (!txById) {
        txById = {};
        planForeignRows_('Transactions', user.id).forEach(function (tx) { txById[tx.id] = tx; });
      }
      item.linkedTxIds.forEach(function (id) {
        var tx = txById[id];
        if (!tx) missing.push(id);
        else if (tx.type === 'expense') spent += Number(tx.amount) || 0;
      });
    }
    if (item.linkedNoteId && !noteIds) {
      noteIds = {};
      if (notesSheetExists_()) {
        planForeignRows_('Notes', user.id).forEach(function (n) { noteIds[n.id] = true; });
      }
    }
    item.spent = money_(spent);
    item.missingTxIds = missing;
    item.linkedNoteMissing = Boolean(item.linkedNoteId) && !noteIds[item.linkedNoteId];
    return item;
  });
}

function planItemOut_(user, row) {
  return planDecorateItems_(user, [planItemPublic_(row)])[0];
}

function planItemsOut_(user, rows) {
  return planDecorateItems_(user, rows.map(planItemPublic_));
}

/* ---- Ownership, stale check ---- */

function planOwned_(name, user, id, label) {
  var key = String(id === undefined || id === null ? '' : id).trim();
  if (!key) throw bad_('"' + (label === 'Project' ? 'projectId' : 'id') + '" is required');
  var rows = planTable_(name).rows;
  for (var i = 0; i < rows.length; i += 1) {
    if (rows[i].id === key) {
      if (rows[i].userId !== user.id) break;
      return rows[i];
    }
  }
  throw apiError_(label + ' not found', 404, 'NOT_FOUND');
}

/** A status or milestone the card points at must be in the card's project. */
function planSameProject_(row, projectId, label) {
  if (row.projectId !== projectId) {
    throw apiError_(label + ' belongs to a different project', 400, 'WRONG_PROJECT');
  }
  return row;
}

function planConflict_(label, current) {
  var err = apiError_(label + ' was changed somewhere else since you loaded it', 409, 'CONFLICT');
  err.__current = current;
  return err;
}

function planCheckBase_(row, query, body, label, current) {
  if (bool_(planPick_(query, body, 'force'), false)) return;
  var base = planPick_(query, body, 'baseUpdatedAt');
  base = base === undefined || base === null ? '' : String(base);
  if (!base) throw bad_('"baseUpdatedAt" is required (the updatedAt you last saw), or send force: true');
  if (base !== (row.updatedAt || row.createdAt)) throw planConflict_(label, current);
}

function planMine_(name, user, projectId) {
  return planTable_(name).rows.filter(function (r) {
    return r.userId === user.id && (!projectId || r.projectId === projectId);
  });
}

function planByRank_(a, b) {
  return a.rank - b.rank || String(a.createdAt).localeCompare(String(b.createdAt));
}

function planColumnEnd_(user, statusId) {
  var max = 0;
  planMine_('PlanItems', user).forEach(function (r) {
    if (r.statusId === statusId && r.rank > max) max = r.rank;
  });
  return max;
}

function planCompletedAt_(row, kind, stamp) {
  return kind === 'done' ? (row.completedAt || stamp) : '';
}

function planWriteOnly_(method) {
  if (method === 'GET') throw apiError_('Send this action as a POST', 405, 'METHOD_NOT_ALLOWED');
}

/* ---- planProjects.list ---- */

/**
 * GET planProjects.list[?projectId=&includeArchived=true] →
 *   { projects, statuses, milestones, items }
 */
function planProjectsList_(user, query) {
  query = query || {};
  var projectId = query.projectId ? String(query.projectId).trim() : '';
  var includeArchived = bool_(query.includeArchived, false);

  var projects = planMine_('PlanProjects', user).filter(function (p) {
    return !projectId || p.id === projectId;
  });
  if (projectId && !projects.length) throw apiError_('Project not found', 404, 'NOT_FOUND');

  var statuses = planMine_('PlanStatuses', user, projectId).map(planStatusPublic_)
    .sort(function (a, b) { return a.projectId.localeCompare(b.projectId) || a.order - b.order; });
  var milestones = planMine_('PlanMilestones', user, projectId).map(planMilestonePublic_)
    .sort(function (a, b) {
      return a.projectId.localeCompare(b.projectId) || a.order - b.order ||
        String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'));
    });
  var items = planMine_('PlanItems', user, projectId)
    .filter(function (r) { return includeArchived || !r.archivedAt; })
    .sort(function (a, b) {
      return a.projectId.localeCompare(b.projectId) || a.statusId.localeCompare(b.statusId) || planByRank_(a, b);
    });

  return {
    projects: planDecorateProjects_(user, projects.map(planProjectPublic_)).sort(function (a, b) {
      return a.sortOrder - b.sortOrder || String(a.createdAt).localeCompare(String(b.createdAt));
    }),
    statuses: statuses,
    milestones: milestones,
    items: planItemsOut_(user, items)
  };
}

/* ---- planProjects.save / delete ---- */

function planProjectFields_(body, current) {
  var pick = function (key, parse) { return planHas_(body, key) ? parse(body[key]) : current[key]; };
  var fields = {
    name: pick('name', function (v) { return planLine_(v, 'name', PLAN_NAME_MAX_, true); }),
    description: pick('description', function (v) { return planLong_(v, 'description'); }),
    color: pick('color', planColor_),
    icon: pick('icon', function (v) { return planLine_(v, 'icon', PLAN_ICON_MAX_, false); }),
    state: pick('state', function (v) { return planEnum_(v, 'state', PLAN_PROJECT_STATES_, 'active'); }),
    startDate: pick('startDate', function (v) { return planDate_(v, 'startDate'); }),
    dueDate: pick('dueDate', function (v) { return planDate_(v, 'dueDate'); }),
    linkedGoalId: pick('linkedGoalId', function (v) { return planRef_(v, 'linkedGoalId'); }),
    sortOrder: pick('sortOrder', function (v) { return planNumber_(v, 'sortOrder', current.sortOrder); })
  };
  if (!fields.name) throw bad_('"name" is required');
  planDateOrder_(fields.startDate, fields.dueDate);
  return fields;
}

function planProjectsSave_(user, query, body) {
  body = body || {};
  query = query || {};
  var id = String(planPick_(query, body, 'id') || '').trim();
  var stamp = new Date().toISOString();

  if (id) {
    var existing = planOwned_('PlanProjects', user, id, 'Project');
    planCheckBase_(existing, query, body, 'This project',
      planDecorateProjects_(user, [planProjectPublic_(existing)])[0]);
    var fields = planProjectFields_(body, planProjectPublic_(existing));
    var row = planCopy_(existing);
    for (var k in fields) row[k] = fields[k];
    row.updatedAt = noteStamp_(existing.updatedAt);
    planUpdate_('PlanProjects', [row]);
    return { project: planDecorateProjects_(user, [planProjectPublic_(row)])[0] };
  }

  var mine = planMine_('PlanProjects', user);
  if (mine.length >= PLAN_PROJECTS_MAX_) {
    throw apiError_('You can have at most ' + PLAN_PROJECTS_MAX_ + ' projects', 400, 'LIMIT_REACHED');
  }
  var nextOrder = mine.reduce(function (max, p) { return Math.max(max, p.sortOrder + 1); }, 0);
  var created = planProjectFields_(body, {
    name: '', description: '', color: '', icon: '', state: 'active', startDate: '', dueDate: '',
    linkedGoalId: '', sortOrder: nextOrder
  });

  var names = body.statusNames;
  if (names !== undefined && names !== null && Object.prototype.toString.call(names) !== '[object Array]') {
    throw bad_('"statusNames" must be an array of 4 names');
  }
  names = names || [];
  if (names.length > PLAN_DEFAULT_STATUSES_.length) throw bad_('"statusNames" must have at most 4 names');
  var statusNames = PLAN_DEFAULT_STATUSES_.map(function (s, i) {
    return planLine_(names[i], 'statusNames', PLAN_STATUS_NAME_MAX_, false) || s.name;
  });

  var project = { id: uuid_(), userId: user.id, createdAt: stamp, updatedAt: stamp };
  for (var f in created) project[f] = created[f];
  var statuses = PLAN_DEFAULT_STATUSES_.map(function (s, i) {
    return {
      id: uuid_(), userId: user.id, projectId: project.id, name: statusNames[i], color: '',
      order: i, kind: s.kind, createdAt: stamp, updatedAt: stamp
    };
  });

  planInsert_('PlanProjects', [project]);
  planInsert_('PlanStatuses', statuses);
  return {
    project: planDecorateProjects_(user, [planProjectPublic_(project)])[0],
    statuses: statuses.map(planStatusPublic_)
  };
}

function planProjectsDelete_(user, query, body) {
  body = body || {};
  query = query || {};
  var existing = planOwned_('PlanProjects', user, planPick_(query, body, 'id'), 'Project');
  planCheckBase_(existing, query, body, 'This project',
    planDecorateProjects_(user, [planProjectPublic_(existing)])[0]);

  var deleted = {
    items: planDelete_('PlanItems', planMine_('PlanItems', user, existing.id)),
    milestones: planDelete_('PlanMilestones', planMine_('PlanMilestones', user, existing.id)),
    statuses: planDelete_('PlanStatuses', planMine_('PlanStatuses', user, existing.id))
  };
  planDelete_('PlanProjects', [planOwned_('PlanProjects', user, existing.id, 'Project')]);
  return { id: existing.id, deleted: deleted };
}

/* ---- planStatuses.save / reorder / delete ---- */

function planStatusesSave_(user, query, body) {
  body = body || {};
  query = query || {};
  var id = String(planPick_(query, body, 'id') || '').trim();
  var stamp = new Date().toISOString();
  var pick = function (current, key, parse) { return planHas_(body, key) ? parse(body[key]) : current[key]; };
  var parseName = function (v) { return planLine_(v, 'name', PLAN_STATUS_NAME_MAX_, true); };
  var parseKind = function (v) { return planEnum_(v, 'kind', PLAN_STATUS_KINDS_, 'todo'); };

  if (!id) {
    var project = planOwned_('PlanProjects', user, body.projectId, 'Project');
    var siblings = planMine_('PlanStatuses', user, project.id);
    if (siblings.length >= PLAN_STATUSES_MAX_) {
      throw apiError_('A project can have at most ' + PLAN_STATUSES_MAX_ + ' statuses', 400, 'LIMIT_REACHED');
    }
    var nextOrder = siblings.reduce(function (max, s) { return Math.max(max, s.order + 1); }, 0);
    var status = {
      id: uuid_(), userId: user.id, projectId: project.id,
      name: parseName(body.name),
      color: planColor_(body.color),
      order: planNumber_(body.order, 'order', nextOrder),
      kind: parseKind(body.kind),
      createdAt: stamp, updatedAt: stamp
    };
    planInsert_('PlanStatuses', [status]);
    return { status: planStatusPublic_(status), items: [] };
  }

  var existing = planOwned_('PlanStatuses', user, id, 'Status');
  planCheckBase_(existing, query, body, 'This status', planStatusPublic_(existing));
  if (planHas_(body, 'projectId') && body.projectId && String(body.projectId) !== existing.projectId) {
    throw bad_('A status cannot move to another project');
  }
  var row = planCopy_(existing);
  row.name = pick(existing, 'name', parseName);
  row.color = pick(existing, 'color', planColor_);
  row.order = pick(existing, 'order', function (v) { return planNumber_(v, 'order', existing.order); });
  row.kind = pick(existing, 'kind', parseKind);
  row.updatedAt = noteStamp_(existing.updatedAt);

  /* A Kind change re-decides "done" for every card in the column. */
  var changed = [];
  if (row.kind !== (existing.kind || 'todo')) {
    planMine_('PlanItems', user, existing.projectId).forEach(function (item) {
      if (item.statusId !== existing.id) return;
      var completedAt = planCompletedAt_(item, row.kind, stamp);
      if (completedAt === item.completedAt) return;
      var next = planCopy_(item);
      next.completedAt = completedAt;
      next.updatedAt = noteStamp_(item.updatedAt);
      changed.push(next);
    });
  }

  planUpdate_('PlanStatuses', [row]);
  planUpdate_('PlanItems', changed);
  return { status: planStatusPublic_(row), items: planItemsOut_(user, changed) };
}

/**
 * statusIds must be exactly the project's statuses. A list that differs (a
 * status was added or deleted elsewhere) is refused with CONFLICT and
 * `current` = { statuses } as stored now.
 */
function planStatusesReorder_(user, query, body) {
  body = body || {};
  query = query || {};
  var project = planOwned_('PlanProjects', user, planPick_(query, body, 'projectId'), 'Project');
  var ids = body.statusIds;
  if (Object.prototype.toString.call(ids) !== '[object Array]' || !ids.length) {
    throw bad_('"statusIds" must be the list of the project\'s status IDs, in order');
  }
  var current = planMine_('PlanStatuses', user, project.id)
    .sort(function (a, b) { return a.order - b.order; });
  var byId = {};
  current.forEach(function (s) { byId[s.id] = s; });
  var seen = {};
  var matches = ids.length === current.length && ids.every(function (id) {
    var key = String(id);
    if (!byId[key] || seen[key]) return false;
    seen[key] = true;
    return true;
  });
  if (!matches) {
    var err = apiError_('The statuses changed somewhere else; reload and try again', 409, 'CONFLICT');
    err.__current = { statuses: current.map(planStatusPublic_) };
    throw err;
  }

  var changed = [];
  var result = ids.map(function (id, i) {
    var s = byId[String(id)];
    if (s.order === i) return s;
    var next = planCopy_(s);
    next.order = i;
    next.updatedAt = noteStamp_(s.updatedAt);
    changed.push(next);
    return next;
  });
  planUpdate_('PlanStatuses', changed);
  return { statuses: result.map(planStatusPublic_) };
}

function planStatusesDelete_(user, query, body) {
  body = body || {};
  query = query || {};
  var status = planOwned_('PlanStatuses', user, planPick_(query, body, 'id'), 'Status');
  planCheckBase_(status, query, body, 'This status', planStatusPublic_(status));

  if (planMine_('PlanStatuses', user, status.projectId).length <= 1) {
    throw apiError_('A project must keep at least one status', 400, 'LAST_STATUS');
  }
  var cards = planMine_('PlanItems', user, status.projectId)
    .filter(function (item) { return item.statusId === status.id; })
    .sort(planByRank_);
  var moveTo = planPick_(query, body, 'moveToStatusId');
  var target = null;
  if (moveTo) {
    target = planSameProject_(planOwned_('PlanStatuses', user, moveTo, 'Status'), status.projectId, 'That status');
    if (target.id === status.id) throw bad_('"moveToStatusId" must be a different status');
  }
  if (cards.length && !target) {
    throw apiError_('This status still has cards; send moveToStatusId', 400, 'MOVE_TO_REQUIRED');
  }

  var stamp = new Date().toISOString();
  var end = target ? planColumnEnd_(user, target.id) : 0;
  var moved = cards.map(function (item, i) {
    var next = planCopy_(item);
    next.statusId = target.id;
    next.rank = end + PLAN_RANK_STEP_ * (i + 1);
    next.completedAt = planCompletedAt_(item, target.kind, stamp);
    next.updatedAt = noteStamp_(item.updatedAt);
    return next;
  });
  planUpdate_('PlanItems', moved);
  planDelete_('PlanStatuses', [status]);
  return { id: status.id, items: planItemsOut_(user, moved) };
}

/* ---- planItems.save / move / archive / delete ---- */

function planItemFields_(body, current) {
  var pick = function (key, parse) { return planHas_(body, key) ? parse(body[key]) : current[key]; };
  var fields = {
    title: pick('title', function (v) { return planLine_(v, 'title', PLAN_NAME_MAX_, true); }),
    description: pick('description', function (v) { return planLong_(v, 'description'); }),
    priority: pick('priority', function (v) { return planEnum_(v, 'priority', PLAN_PRIORITIES_, 'none'); }),
    labels: pick('labels', planLabels_),
    startDate: pick('startDate', function (v) { return planDate_(v, 'startDate'); }),
    dueDate: pick('dueDate', function (v) { return planDate_(v, 'dueDate'); }),
    checklist: pick('checklist', planChecklist_),
    budget: pick('budget', planBudget_),
    linkedTxIds: pick('linkedTxIds', planTxIds_),
    linkedNoteId: pick('linkedNoteId', function (v) { return planRef_(v, 'linkedNoteId'); }),
    milestoneId: pick('milestoneId', function (v) { return planRef_(v, 'milestoneId'); }),
    statusId: pick('statusId', function (v) { return planRef_(v, 'statusId'); })
  };
  if (!fields.title) throw bad_('"title" is required');
  planDateOrder_(fields.startDate, fields.dueDate);
  return fields;
}

/** The stored form of the list fields. */
function planItemStore_(row, fields) {
  row.title = fields.title;
  row.description = fields.description;
  row.priority = fields.priority;
  row.labels = fields.labels.join(', ');
  row.startDate = fields.startDate;
  row.dueDate = fields.dueDate;
  row.checklist = fields.checklist.length ? JSON.stringify(fields.checklist) : '';
  row.budget = fields.budget;
  row.linkedTxIds = fields.linkedTxIds.join(',');
  row.linkedNoteId = fields.linkedNoteId;
  row.milestoneId = fields.milestoneId;
  return row;
}

function planItemsSave_(user, query, body) {
  body = body || {};
  query = query || {};
  var id = String(planPick_(query, body, 'id') || '').trim();
  var stamp = new Date().toISOString();

  if (!id) {
    var project = planOwned_('PlanProjects', user, body.projectId, 'Project');
    if (planMine_('PlanItems', user, project.id).length >= PLAN_ITEMS_MAX_) {
      throw apiError_('A project can have at most ' + PLAN_ITEMS_MAX_ + ' cards', 400, 'LIMIT_REACHED');
    }
    var fields = planItemFields_(body, {
      title: '', description: '', priority: 'none', labels: [], startDate: '', dueDate: '',
      checklist: [], budget: null, linkedTxIds: [], linkedNoteId: '', milestoneId: '', statusId: ''
    });
    var status = fields.statusId
      ? planSameProject_(planOwned_('PlanStatuses', user, fields.statusId, 'Status'), project.id, 'That status')
      : planMine_('PlanStatuses', user, project.id).sort(function (a, b) { return a.order - b.order; })[0];
    if (!status) throw bad_('This project has no status to put the card in');
    if (fields.milestoneId) {
      planSameProject_(planOwned_('PlanMilestones', user, fields.milestoneId, 'Milestone'), project.id, 'That milestone');
    }
    var item = planItemStore_({
      id: uuid_(), userId: user.id, projectId: project.id, statusId: status.id,
      rank: planColumnEnd_(user, status.id) + PLAN_RANK_STEP_,
      completedAt: status.kind === 'done' ? stamp : '',
      archivedAt: '', createdAt: stamp, updatedAt: stamp
    }, fields);
    planInsert_('PlanItems', [item]);
    return { item: planItemOut_(user, item) };
  }

  var existing = planOwned_('PlanItems', user, id, 'Card');
  planCheckBase_(existing, query, body, 'This card', planItemOut_(user, existing));
  if (planHas_(body, 'projectId') && body.projectId && String(body.projectId) !== existing.projectId) {
    throw bad_('A card cannot move to another project');
  }
  var current = planItemPublic_(existing);
  var next = planItemFields_(body, current);
  if (!next.statusId) next.statusId = existing.statusId;
  if (next.milestoneId && next.milestoneId !== existing.milestoneId) {
    planSameProject_(planOwned_('PlanMilestones', user, next.milestoneId, 'Milestone'), existing.projectId, 'That milestone');
  }
  var row = planItemStore_(planCopy_(existing), next);
  if (next.statusId !== existing.statusId) {
    var target = planSameProject_(planOwned_('PlanStatuses', user, next.statusId, 'Status'), existing.projectId, 'That status');
    row.statusId = target.id;
    row.rank = planColumnEnd_(user, target.id) + PLAN_RANK_STEP_;
    row.completedAt = planCompletedAt_(existing, target.kind, stamp);
  }
  row.updatedAt = noteStamp_(existing.updatedAt);
  planUpdate_('PlanItems', [row]);
  return { item: planItemOut_(user, row) };
}

/**
 * POST planItems.move { id, statusId?, afterId? | beforeId? | rank?, baseUpdatedAt }
 *   afterId   the card that will sit directly above the moved one
 *   beforeId  the card that will sit directly below it
 *   neither   the end of the column (or exactly `rank`, if given)
 * → { item, renumbered: [{ id, rank }] }
 */
function planItemsMove_(user, query, body) {
  body = body || {};
  query = query || {};
  var item = planOwned_('PlanItems', user, planPick_(query, body, 'id'), 'Card');
  planCheckBase_(item, query, body, 'This card', planItemOut_(user, item));

  var statusId = String(planPick_(query, body, 'statusId') || item.statusId);
  var status = planSameProject_(planOwned_('PlanStatuses', user, statusId, 'Status'), item.projectId, 'That status');
  var column = planMine_('PlanItems', user, item.projectId)
    .filter(function (r) { return r.statusId === status.id && r.id !== item.id; })
    .sort(planByRank_);
  var indexOf = function (id, field) {
    for (var i = 0; i < column.length; i += 1) if (column[i].id === String(id)) return i;
    throw bad_('"' + field + '" must be a card in the target column');
  };

  var afterId = planPick_(query, body, 'afterId');
  var beforeId = planPick_(query, body, 'beforeId');
  var a = afterId ? indexOf(afterId, 'afterId') : -1;
  var b = beforeId ? indexOf(beforeId, 'beforeId') : -1;
  if (afterId && beforeId && b !== a + 1) throw bad_('"afterId" and "beforeId" must be next to each other');

  var explicit = planPick_(query, body, 'rank');
  var newRank;
  var renumbered = [];
  var others = [];

  if (!afterId && !beforeId && explicit !== undefined && explicit !== null && explicit !== '') {
    newRank = num_(explicit, 'rank', { min: -1e15, max: 1e15 });
  } else {
    var pos = afterId ? a + 1 : beforeId ? b : column.length;
    var lo = pos > 0 ? column[pos - 1].rank : null;
    var hi = pos < column.length ? column[pos].rank : null;
    if (lo === null && hi === null) newRank = PLAN_RANK_STEP_;
    else if (lo === null) newRank = hi - PLAN_RANK_STEP_;
    else if (hi === null) newRank = lo + PLAN_RANK_STEP_;
    else newRank = (lo + hi) / 2;

    if (lo !== null && hi !== null && (hi - lo < PLAN_RANK_MIN_GAP_ || newRank <= lo || newRank >= hi)) {
      /* Out of room: renumber this one column, the moved card in its place. */
      var ordered = column.slice();
      ordered.splice(pos, 0, item);
      ordered.forEach(function (card, i) {
        var rank = PLAN_RANK_STEP_ * (i + 1);
        if (card === item) {
          newRank = rank;
        } else if (card.rank !== rank) {
          var next = planCopy_(card);
          next.rank = rank;
          others.push(next);
          renumbered.push({ id: card.id, rank: rank });
        }
      });
    }
  }

  var moved = planCopy_(item);
  moved.statusId = status.id;
  moved.rank = newRank;
  moved.completedAt = planCompletedAt_(item, status.kind, new Date().toISOString());
  moved.updatedAt = noteStamp_(item.updatedAt);
  planUpdate_('PlanItems', [moved].concat(others));
  return { item: planItemOut_(user, moved), renumbered: renumbered };
}

/** POST planItems.archive { id, archived: true|false, baseUpdatedAt } → { item } */
function planItemsArchive_(user, query, body) {
  body = body || {};
  query = query || {};
  var item = planOwned_('PlanItems', user, planPick_(query, body, 'id'), 'Card');
  planCheckBase_(item, query, body, 'This card', planItemOut_(user, item));
  var archived = bool_(planPick_(query, body, 'archived'), true);
  var row = planCopy_(item);
  row.archivedAt = archived ? (item.archivedAt || new Date().toISOString()) : '';
  row.updatedAt = noteStamp_(item.updatedAt);
  planUpdate_('PlanItems', [row]);
  return { item: planItemOut_(user, row) };
}

function planItemsDelete_(user, query, body) {
  body = body || {};
  query = query || {};
  var item = planOwned_('PlanItems', user, planPick_(query, body, 'id'), 'Card');
  planCheckBase_(item, query, body, 'This card', planItemOut_(user, item));
  planDelete_('PlanItems', [item]);
  return { id: item.id };
}

/* ---- planMilestones.save / delete ---- */

function planMilestoneFields_(body, current) {
  var pick = function (key, parse) { return planHas_(body, key) ? parse(body[key]) : current[key]; };
  var fields = {
    title: pick('title', function (v) { return planLine_(v, 'title', PLAN_NAME_MAX_, true); }),
    description: pick('description', function (v) { return planLong_(v, 'description'); }),
    dueDate: pick('dueDate', function (v) { return planDate_(v, 'dueDate'); }),
    state: pick('state', function (v) { return planEnum_(v, 'state', PLAN_MILESTONE_STATES_, 'open'); }),
    order: pick('order', function (v) { return planNumber_(v, 'order', current.order); })
  };
  if (!fields.title) throw bad_('"title" is required');
  return fields;
}

function planMilestonesSave_(user, query, body) {
  body = body || {};
  query = query || {};
  var id = String(planPick_(query, body, 'id') || '').trim();
  var stamp = new Date().toISOString();

  if (!id) {
    var project = planOwned_('PlanProjects', user, body.projectId, 'Project');
    var siblings = planMine_('PlanMilestones', user, project.id);
    if (siblings.length >= PLAN_MILESTONES_MAX_) {
      throw apiError_('A project can have at most ' + PLAN_MILESTONES_MAX_ + ' milestones', 400, 'LIMIT_REACHED');
    }
    var nextOrder = siblings.reduce(function (max, m) { return Math.max(max, m.order + 1); }, 0);
    var fields = planMilestoneFields_(body, { title: '', description: '', dueDate: '', state: 'open', order: nextOrder });
    var milestone = { id: uuid_(), userId: user.id, projectId: project.id, createdAt: stamp, updatedAt: stamp };
    for (var f in fields) milestone[f] = fields[f];
    planInsert_('PlanMilestones', [milestone]);
    return { milestone: planMilestonePublic_(milestone) };
  }

  var existing = planOwned_('PlanMilestones', user, id, 'Milestone');
  planCheckBase_(existing, query, body, 'This milestone', planMilestonePublic_(existing));
  if (planHas_(body, 'projectId') && body.projectId && String(body.projectId) !== existing.projectId) {
    throw bad_('A milestone cannot move to another project');
  }
  var next = planMilestoneFields_(body, planMilestonePublic_(existing));
  var row = planCopy_(existing);
  for (var k in next) row[k] = next[k];
  row.updatedAt = noteStamp_(existing.updatedAt);
  planUpdate_('PlanMilestones', [row]);
  return { milestone: planMilestonePublic_(row) };
}

/** Clears the milestone from its cards (they stay), then deletes it. */
function planMilestonesDelete_(user, query, body) {
  body = body || {};
  query = query || {};
  var milestone = planOwned_('PlanMilestones', user, planPick_(query, body, 'id'), 'Milestone');
  planCheckBase_(milestone, query, body, 'This milestone', planMilestonePublic_(milestone));
  var cleared = planMine_('PlanItems', user, milestone.projectId)
    .filter(function (item) { return item.milestoneId === milestone.id; })
    .map(function (item) {
      var next = planCopy_(item);
      next.milestoneId = '';
      next.updatedAt = noteStamp_(item.updatedAt);
      return next;
    });
  planUpdate_('PlanItems', cleared);
  planDelete_('PlanMilestones', [milestone]);
  return { id: milestone.id, items: planItemsOut_(user, cleared) };
}

/* ---- Real-sheet test ---- */

/**
 * Proves Planning against the real spreadsheet. Run from the Apps Script
 * editor, then View → Logs: one PASS / FAIL line per check and a total.
 *
 * SAFE BY CONSTRUCTION
 *  - Every row it writes belongs to a throwaway user ID
 *    ("zz-test-planning-" + a fresh UUID). Cleanup deletes only rows whose
 *    User ID is exactly that ID, in `finally`, so it runs even when a check
 *    fails or the test throws. Real users' rows are never written or deleted.
 *  - The column-move / extra-column checks run on scratch sheets named
 *    "zzPlanTest_<run>_…", which the test creates and deletes itself.
 *  - It holds the script lock while it runs, so the app's writes wait (up to
 *    20 s, then "busy"); run it when nobody is using the app.
 *  - Transactions, Goals and Notes are only read.
 */
function testPlanningRoundTrip() {
  var TEST_PREFIX = 'zz-test-planning-';
  var user = { id: TEST_PREFIX + uuid_() };
  var run = user.id.replace(/[^A-Za-z0-9]/g, '').slice(-8);
  var passed = 0;
  var failed = 0;
  var check = function (ok, what) {
    if (ok) passed += 1; else failed += 1;
    Logger.log((ok ? 'PASS  ' : 'FAIL  ') + what);
  };
  var refused = function (fn, code, what) {
    try {
      fn();
      check(false, what + ' (was accepted)');
      return null;
    } catch (err) {
      check(Boolean(err) && err.__code === code, what + ' → ' + (err && err.__code ? err.__code : String(err)));
      return err;
    }
  };
  var same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
  var fresh = function () { PLAN_CACHE_ = {}; };
  var headerRow = function (sheet) {
    return sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0]
      .map(function (h) { return String(h); });
  };
  var cellUnder = function (sheet, header, rowNumber) {
    var col = headerRow(sheet).indexOf(header) + 1;
    return col > 0 ? sheet.getRange(rowNumber, col).getValue() : undefined;
  };

  var ss = spreadsheet_();
  var planNames = Object.keys(PLAN_SHEETS_);
  var snapshot = function () {
    var out = {};
    ss.getSheets().forEach(function (sheet) {
      var name = sheet.getName();
      if (PLAN_SHEETS_[name] || name.indexOf('zzPlanTest_') === 0) return;
      out[name] = [sheet.getLastRow(), sheet.getLastColumn(), headerRow(sheet).join('|')];
    });
    return out;
  };

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var scratchNames = [];
  var before = snapshot();
  var left = -1;

  try {
    /* ---- A. Scratch sheets: creation, missing headers, moved and extra columns ---- */
    planNames.forEach(function (name) {
      PLAN_NAME_OVERRIDE_[name] = 'zzPlanTest_' + run + '_' + name;
      scratchNames.push(PLAN_NAME_OVERRIDE_[name]);
    });
    fresh();
    var madeScratch = createPlanningSheets_();
    check(madeScratch.created.length === 4, 'missing Planning sheets are created (4 of 4)');
    check(planNames.every(function (name) {
      var expected = planColumns_(name).map(function (c) { return c.header; });
      return same(headerRow(ss.getSheetByName(planSheetName_(name))), expected);
    }), 'new sheets get every header, in schema order');

    var msName = planSheetName_('PlanMilestones');
    ss.deleteSheet(ss.getSheetByName(msName));
    var partial = ss.insertSheet(msName);
    partial.getRange(1, 1, 2, 3).setValues([['ID', 'My notes', 'Title'], ["'m-1", 'keep me', "'Old title"]]);
    fresh();
    var ensured = planEnsure_('PlanMilestones');
    var partialHeaders = headerRow(partial);
    check(!ensured.created && ensured.added.length === planColumns_('PlanMilestones').length - 2,
      'missing headers are appended to an existing sheet (' + ensured.added.length + ' added)');
    check(partialHeaders[0] === 'ID' && partialHeaders[1] === 'My notes' && partialHeaders[2] === 'Title' &&
      partial.getRange(2, 2).getValue() === 'keep me' && partial.getRange(2, 3).getValue() === 'Old title',
      'existing headers and values are left where they were');

    fresh();
    var sp = planProjectsSave_(user, {}, { name: 'Scratch' });
    var first = planItemsSave_(user, {}, { projectId: sp.project.id, title: 'Before' }).item;
    var itemsSheet = ss.getSheetByName(planSheetName_('PlanItems'));
    var titleCol = headerRow(itemsSheet).indexOf('Title') + 1;
    itemsSheet.moveColumns(itemsSheet.getRange(1, titleCol, itemsSheet.getLastRow(), 1), 1);
    itemsSheet.insertColumnBefore(3);
    itemsSheet.getRange(1, 3).setValue('Extra');
    itemsSheet.getRange(2, 3).setValue('keep-me');
    check(headerRow(itemsSheet)[0] === 'Title' && headerRow(itemsSheet)[2] === 'Extra',
      'set-up: Title moved to column A, an "Extra" column added at C');
    fresh();
    var readBack = planProjectsList_(user, {}).items[0];
    check(readBack && readBack.title === 'Before' && readBack.statusId === first.statusId && readBack.id === first.id,
      'reads by header after a column is moved');
    fresh();
    var edited = planItemsSave_(user, {}, { id: first.id, baseUpdatedAt: first.updatedAt, title: 'After =1+1', priority: 'high' }).item;
    var second = planItemsSave_(user, {}, { projectId: sp.project.id, title: 'Second' }).item;
    fresh();
    var listed = planProjectsList_(user, {}).items;
    check(listed.length === 2 && listed[0].title === 'After =1+1' && listed[0].priority === 'high' &&
      listed[1].title === 'Second' && listed[1].id === second.id && edited.updatedAt === listed[0].updatedAt,
      'update and insert still land in the right columns after the move');
    check(cellUnder(itemsSheet, 'Title', 2) === 'After =1+1' && cellUnder(itemsSheet, 'ID', 2) === first.id &&
      cellUnder(itemsSheet, 'Priority', 2) === 'high' && cellUnder(itemsSheet, 'Title', 3) === 'Second',
      'cells sit under the right headers');
    check(itemsSheet.getRange(2, 3).getValue() === 'keep-me' && itemsSheet.getRange(3, 3).getValue() === '',
      'the extra column keeps its value and is never written');

    PLAN_NAME_OVERRIDE_ = {};
    fresh();

    /* ---- B. The real Planning sheets, with the throwaway user ---- */
    var made = createPlanningSheets_();
    check(planNames.every(function (name) {
      var sheet = ss.getSheetByName(name);
      if (!sheet) return false;
      var headers = headerRow(sheet).map(function (h) { return h.trim().toLowerCase(); });
      return planColumns_(name).every(function (c) { return headers.indexOf(c.header.toLowerCase()) !== -1; });
    }), 'the four Planning sheets exist with every header (created: ' +
      (made.created.join(', ') || 'none') + '; columns added: ' + (made.patched.join('; ') || 'none') + ')');

    var p = planProjectsSave_(user, {}, { name: 'Test project', linkedGoalId: 'zz-missing-goal' });
    check(same(p.statuses.map(function (s) { return s.kind; }), ['todo', 'todo', 'doing', 'done']) &&
      same(p.statuses.map(function (s) { return s.name; }), ['Planning', 'Ready', 'In progress', 'Done']),
      'a new project gets 4 default statuses with the right Kinds (English names by default)');
    check(p.project.linkedGoalMissing === true, 'a linked goal that does not exist is flagged linkedGoalMissing');
    var p2 = planProjectsSave_(user, {}, { name: 'โครงการทดสอบ', statusNames: ['วางแผน', 'พร้อม', 'กำลังทำ', 'เสร็จ'] });
    check(same(p2.statuses.map(function (s) { return s.name; }), ['วางแผน', 'พร้อม', 'กำลังทำ', 'เสร็จ']),
      'localized status names are used when sent');
    var planning = p.statuses[0];
    var ready = p.statuses[1];
    var doing = p.statuses[2];
    var done = p.statuses[3];

    var samples = ['=1+1', '+66812345678', '-5', '007', '2026-01-01', 'ภาษาไทย ทดสอบ', '🎉 emoji 👍',
      'line one\nline two', '# Heading\n\n- [ ] task\n**bold** `code` | pipe'];
    var textCards = samples.map(function (s) {
      return planItemsSave_(user, {}, {
        projectId: p.project.id, statusId: planning.id,
        title: s.indexOf('\n') === -1 ? s : 'multi-line',
        description: s,
        labels: s.indexOf('\n') === -1 && s.length <= 30 ? [s] : []
      }).item;
    });
    var proj = planProjectsSave_(user, {}, { id: p.project.id, baseUpdatedAt: p.project.updatedAt, name: '=1+1', description: samples.join('\n') }).project;
    fresh();
    var all = planProjectsList_(user, { projectId: p.project.id });
    var back = {};
    all.items.forEach(function (it) { back[it.id] = it; });
    check(textCards.every(function (c, i) {
      var b = back[c.id];
      return b && b.description === samples[i] && b.title === c.title && same(b.labels, c.labels);
    }), 'plain text round-trips exactly: ' + samples.length + ' samples in titles, descriptions and labels');
    check(all.projects[0].name === '=1+1' && all.projects[0].description === samples.join('\n') && all.projects[0].updatedAt === proj.updatedAt,
      'project name and Markdown description round-trip exactly');
    var itemsReal = ss.getSheetByName('PlanItems');
    var row1 = planTable_('PlanItems').rows.filter(function (r) { return r.id === textCards[0].id; })[0];
    var titleCell = itemsReal.getRange(row1._row, headerRow(itemsReal).indexOf('Title') + 1);
    check(titleCell.getFormula() === '' && titleCell.getValue() === '=1+1', '"=1+1" is stored as text, not a formula');

    var ms = planMilestonesSave_(user, {}, { projectId: p.project.id, title: '007', dueDate: '2026-03-01' }).milestone;
    var missingTx = 'zz-missing-tx-' + run;
    var full = planItemsSave_(user, {}, {
      projectId: p.project.id, statusId: planning.id, milestoneId: ms.id,
      title: 'Full card', description: '**md**', priority: 'high',
      labels: [' Alpha ', 'beta', 'alpha', '=x'], startDate: '2026-01-01', dueDate: '2026-02-28',
      checklist: [{ text: 'one', done: false }, { id: 'k2', text: '=two', done: true }],
      budget: 1500.5, linkedTxIds: [missingTx, missingTx], linkedNoteId: 'zz-missing-note'
    }).item;
    check(same(full.labels, ['Alpha', 'beta', '=x']), 'labels are trimmed and de-duplicated');
    check(full.checklist.length === 2 && full.checklist[0].id && full.checklist[1].id === 'k2' &&
      full.checklist[1].text === '=two' && full.checklist[1].done === true, 'checklist keeps ids, adds missing ones');
    check(full.budget === 1500.5 && full.startDate === '2026-01-01' && full.dueDate === '2026-02-28' && full.milestoneId === ms.id,
      'budget, dates and milestone are stored');
    fresh();
    var fullBack = planProjectsList_(user, { projectId: p.project.id }).items.filter(function (it) { return it.id === full.id; })[0];
    check(same(fullBack, full), 'the card reads back identical to what save answered');
    check(same(fullBack.missingTxIds, [missingTx]) && fullBack.spent === 0 && same(fullBack.linkedTxIds, [missingTx]),
      'a linked transaction ID that does not exist is listed in missingTxIds');
    check(fullBack.linkedNoteMissing === true, 'a linked note that does not exist is flagged linkedNoteMissing');

    var latest = {};
    var keep = function (it) { latest[it.id] = it; return it; };
    keep(full);
    var A = keep(planItemsSave_(user, {}, { projectId: p.project.id, statusId: doing.id, title: 'A' }).item);
    var B = keep(planItemsSave_(user, {}, { projectId: p.project.id, statusId: doing.id, title: 'B' }).item);
    var C = keep(planItemsSave_(user, {}, { projectId: p.project.id, statusId: doing.id, title: 'C' }).item);
    var move = function (it, extra) {
      var req = { id: it.id, baseUpdatedAt: latest[it.id].updatedAt };
      for (var k in extra) req[k] = extra[k];
      var res = planItemsMove_(user, {}, req);
      keep(res.item);
      return res;
    };
    var columnOrder = function (statusId) {
      fresh();
      return planProjectsList_(user, { projectId: p.project.id }).items
        .filter(function (it) { return it.statusId === statusId; })
        .map(function (it) { return it.title; });
    };

    var toDone = move(full, { statusId: done.id });
    check(toDone.item.statusId === done.id && Boolean(toDone.item.completedAt) && toDone.item.title === 'Full card' &&
      toDone.item.rank > 0 && Boolean(toDone.item.updatedAt), 'move to a done status sets completedAt; full card returned');
    var toDoing = move(full, { statusId: doing.id, afterId: A.id });
    check(toDoing.item.completedAt === '' && same(columnOrder(doing.id), ['A', 'Full card', 'B', 'C']),
      'move out of done clears completedAt; lands after the afterId card');
    move(C, { beforeId: A.id });
    check(same(columnOrder(doing.id), ['C', 'A', 'Full card', 'B']), 'move within a column with beforeId');

    var trigger = null;
    var others = null;
    for (var n = 0; n < 60 && !trigger; n += 1) {
      var mover = n % 2 === 0 ? B : full;
      fresh();
      others = planProjectsList_(user, { projectId: p.project.id }).items
        .filter(function (it) { return it.statusId === doing.id && it.id !== mover.id; });
      var res = move(mover, { afterId: A.id });
      if (res.renumbered.length) trigger = { res: res, mover: mover, moves: n + 1 };
    }
    check(Boolean(trigger), 'running out of room renumbers the column' + (trigger ? ' (after ' + trigger.moves + ' moves)' : ''));
    if (trigger) {
      fresh();
      var col = planProjectsList_(user, { projectId: p.project.id }).items.filter(function (it) { return it.statusId === doing.id; });
      var ranks = col.map(function (it) { return it.rank; });
      check(same(ranks, ranks.map(function (r, i) { return PLAN_RANK_STEP_ * (i + 1); })) &&
        col[1].id === A.id && col[2].id === trigger.mover.id,
        'renumbered ranks are 1024, 2048, …, the moved card right after A');
      check(others.every(function (o) {
        var now = col.filter(function (it) { return it.id === o.id; })[0];
        return now && now.updatedAt === o.updatedAt;
      }), 'renumbering leaves the other cards\' updatedAt unchanged');
      check(trigger.res.renumbered.every(function (r) {
        var now = col.filter(function (it) { return it.id === r.id; })[0];
        return now && now.rank === r.rank;
      }), 'renumbered lists the new ranks');
    }

    var staleBase = full.updatedAt;
    var conflict = refused(function () {
      planItemsSave_(user, {}, { id: full.id, baseUpdatedAt: staleBase, title: 'Lost' });
    }, 'CONFLICT', 'a stale update is refused');
    check(Boolean(conflict) && conflict.__current && conflict.__current.id === full.id &&
      conflict.__current.updatedAt === latest[full.id].updatedAt && conflict.__current.title === 'Full card',
      'the refusal carries the current row');
    refused(function () {
      planItemsMove_(user, {}, { id: full.id, baseUpdatedAt: staleBase, statusId: ready.id });
    }, 'CONFLICT', 'a stale move is refused');
    refused(function () {
      planItemsSave_(user, {}, { id: full.id, title: 'No base' });
    }, 'VALIDATION_ERROR', 'an update without baseUpdatedAt is refused');
    var forced = keep(planItemsSave_(user, {}, { id: full.id, force: true, title: 'Forced' }).item);
    check(forced.title === 'Forced', 'force: true overwrites');

    var R = keep(planItemsSave_(user, {}, { projectId: p.project.id, statusId: ready.id, title: 'R' }).item);
    var doingBefore = columnOrder(doing.id);
    refused(function () {
      planStatusesDelete_(user, {}, { id: doing.id, baseUpdatedAt: doing.updatedAt });
    }, 'MOVE_TO_REQUIRED', 'deleting a status with cards needs moveToStatusId');
    refused(function () {
      planStatusesDelete_(user, {}, { id: doing.id, baseUpdatedAt: doing.updatedAt, moveToStatusId: p2.statuses[0].id });
    }, 'WRONG_PROJECT', 'moveToStatusId from another project is refused');
    fresh();
    var doingCards = planProjectsList_(user, { projectId: p.project.id }).items.filter(function (it) { return it.statusId === doing.id; });
    var removed = planStatusesDelete_(user, {}, { id: doing.id, baseUpdatedAt: doing.updatedAt, moveToStatusId: ready.id });
    check(removed.items.length === doingCards.length && same(columnOrder(ready.id), ['R'].concat(doingBefore)),
      'with moveToStatusId the cards move to the end of that column, in order');
    check(removed.items.every(function (it) {
      var old = doingCards.filter(function (d) { return d.id === it.id; })[0];
      return it.statusId === ready.id && old && it.updatedAt !== old.updatedAt;
    }), 'moved cards get a new updatedAt and are returned');
    removed.items.forEach(keep);

    var toDoneKind = planStatusesSave_(user, {}, { id: ready.id, baseUpdatedAt: ready.updatedAt, kind: 'done' });
    check(toDoneKind.items.length === doingCards.length + 1 && toDoneKind.items.every(function (it) { return Boolean(it.completedAt); }),
      'changing a status Kind to done sets completedAt on its cards and returns them');
    var backKind = planStatusesSave_(user, {}, { id: ready.id, baseUpdatedAt: toDoneKind.status.updatedAt, kind: 'todo' });
    check(backKind.items.length === doingCards.length + 1 && backKind.items.every(function (it) { return it.completedAt === ''; }),
      'and changing it back clears completedAt');
    backKind.items.forEach(keep);

    var reorder = planStatusesReorder_(user, {}, { projectId: p.project.id, statusIds: [done.id, planning.id, ready.id] });
    check(same(reorder.statuses.map(function (s) { return s.id; }), [done.id, planning.id, ready.id]) &&
      same(reorder.statuses.map(function (s) { return s.order; }), [0, 1, 2]), 'statuses reorder');
    refused(function () {
      planStatusesReorder_(user, {}, { projectId: p.project.id, statusIds: [done.id, planning.id] });
    }, 'CONFLICT', 'a reorder that does not list every status is refused');

    fresh();
    var p2Statuses = planProjectsList_(user, { projectId: p2.project.id }).statuses;
    p2Statuses.slice(0, 3).forEach(function (s) {
      planStatusesDelete_(user, {}, { id: s.id, baseUpdatedAt: s.updatedAt });
    });
    refused(function () {
      planStatusesDelete_(user, {}, { id: p2Statuses[3].id, baseUpdatedAt: p2Statuses[3].updatedAt });
    }, 'LAST_STATUS', 'deleting the last status is refused');

    var msGone = planMilestonesDelete_(user, {}, { id: ms.id, baseUpdatedAt: ms.updatedAt });
    fresh();
    var afterMs = planProjectsList_(user, { projectId: p.project.id });
    check(msGone.items.length === 1 && msGone.items[0].id === full.id && msGone.items[0].milestoneId === '' &&
      afterMs.milestones.length === 0 && afterMs.items.some(function (it) { return it.id === full.id && it.milestoneId === ''; }),
      'deleting a milestone clears milestoneId on its cards and keeps the cards');
    keep(msGone.items[0]);

    var arch = keep(planItemsArchive_(user, {}, { id: full.id, baseUpdatedAt: latest[full.id].updatedAt, archived: true }).item);
    fresh();
    var hidden = planProjectsList_(user, { projectId: p.project.id }).items.some(function (it) { return it.id === full.id; });
    var shown = planProjectsList_(user, { projectId: p.project.id, includeArchived: 'true' }).items
      .filter(function (it) { return it.id === full.id; })[0];
    check(Boolean(arch.archivedAt) && !hidden && shown && shown.archivedAt === arch.archivedAt,
      'archiving hides a card from planProjects.list; includeArchived shows it');
    var unarch = keep(planItemsArchive_(user, {}, { id: full.id, baseUpdatedAt: arch.updatedAt, archived: false }).item);
    check(unarch.archivedAt === '', 'unarchive');

    fresh();
    var countBefore = planMine_('PlanItems', user).length;
    var fullBefore = planMine_('PlanItems', user).filter(function (r) { return r.id === full.id; })[0];
    var long = new Array(PLAN_NAME_MAX_ + 2).join('x');
    refused(function () { planItemsSave_(user, {}, { projectId: p.project.id, title: 'x', priority: 'super' }); },
      'VALIDATION_ERROR', 'an invalid priority is refused');
    refused(function () { planItemsSave_(user, {}, { projectId: p.project.id, title: long }); },
      'VALIDATION_ERROR', 'a title over ' + PLAN_NAME_MAX_ + ' characters is refused');
    refused(function () { planItemsSave_(user, {}, { projectId: p.project.id, title: 'x', statusId: p2Statuses[3].id }); },
      'WRONG_PROJECT', 'a status from another project is refused');
    refused(function () { planItemsSave_(user, {}, { projectId: p.project.id, title: 'x', dueDate: '2026-02-30' }); },
      'VALIDATION_ERROR', 'an impossible date is refused');
    refused(function () { planItemsSave_(user, {}, { projectId: p.project.id, title: 'x', budget: -1 }); },
      'VALIDATION_ERROR', 'a negative budget is refused');
    refused(function () { planItemsSave_(user, {}, { projectId: p.project.id, title: 'x', checklist: '{oops' }); },
      'VALIDATION_ERROR', 'a broken checklist is refused');
    refused(function () { planProjectsSave_(user, {}, { name: 'x', state: 'paused' }); },
      'VALIDATION_ERROR', 'an invalid project state is refused');
    refused(function () {
      planItemsSave_(user, {}, { id: full.id, baseUpdatedAt: latest[full.id].updatedAt, title: 'Changed', priority: 'nope' });
    }, 'VALIDATION_ERROR', 'an update with one invalid field is refused');
    fresh();
    var fullAfter = planMine_('PlanItems', user).filter(function (r) { return r.id === full.id; })[0];
    check(planMine_('PlanItems', user).length === countBefore && fullAfter.title === fullBefore.title &&
      fullAfter.updatedAt === fullBefore.updatedAt, 'refused writes wrote nothing');
    check(planProjectsList_({ id: user.id + '-other' }, {}).projects.length === 0, 'another user sees none of it');
    refused(function () { planProjectsList_({ id: user.id + '-other' }, { projectId: p.project.id }); },
      'NOT_FOUND', 'another user cannot load the project');

    fresh();
    var projNow = planProjectsList_(user, { projectId: p.project.id }).projects[0];
    var del = planProjectsDelete_(user, {}, { id: p.project.id, baseUpdatedAt: projNow.updatedAt });
    fresh();
    var leftover = ['PlanStatuses', 'PlanItems', 'PlanMilestones'].reduce(function (sum, name) {
      return sum + planTable_(name).rows.filter(function (r) { return r.projectId === p.project.id; }).length;
    }, 0) + planTable_('PlanProjects').rows.filter(function (r) { return r.id === p.project.id; }).length;
    check(leftover === 0 && del.deleted.items > 0 && del.deleted.statuses === 3,
      'deleting a project removes its statuses, cards and milestones');
  } catch (err) {
    check(false, 'stopped early: ' + (err && err.stack ? err.stack : err));
  } finally {
    PLAN_NAME_OVERRIDE_ = {};
    PLAN_CACHE_ = {};
    try {
      scratchNames.forEach(function (name) {
        var sheet = ss.getSheetByName(name);
        if (sheet && name.indexOf('zzPlanTest_' + run + '_') === 0) ss.deleteSheet(sheet);
      });
      /* Only ever rows whose User ID is exactly this run's throwaway ID. */
      if (user.id.indexOf(TEST_PREFIX) === 0 && user.id.length > TEST_PREFIX.length + 30) {
        planNames.forEach(function (name) {
          planForget_(name);
          var table = planTable_(name);
          if (table.sheet) planDelete_(name, table.rows.filter(function (r) { return r.userId === user.id; }));
        });
        PLAN_CACHE_ = {};
        left = planNames.reduce(function (sum, name) {
          return sum + planTable_(name).rows.filter(function (r) { return r.userId === user.id; }).length;
        }, 0);
      }
    } finally {
      lock.releaseLock();
    }
  }

  check(left === 0, 'cleanup removed every row with the test user ID');
  check(scratchNames.every(function (name) { return !ss.getSheetByName(name); }), 'scratch sheets removed');
  check(same(snapshot(), before), 'every other sheet is untouched (rows, columns, header row)');
  Logger.log('TOTAL: ' + passed + ' passed, ' + failed + ' failed' + (failed ? '' : ' — Planning OK'));
  return { passed: passed, failed: failed };
}

/* =========================================================================
 * One-time setup / diagnostics — run these from the Apps Script editor
 * ========================================================================= */

/** Verifies every sheet and header exists, and reports row counts. */
function setup() {
  var ss = spreadsheet_();
  var problems = [];

  Object.keys(SHEETS).forEach(function (name) {
    var sheet = ss.getSheetByName(name);
    if (!sheet) {
      problems.push('Missing sheet: ' + name);
      return;
    }
    var headers = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn()))
      .getValues()[0]
      .map(function (h) { return String(h || '').trim().toLowerCase(); });

    SHEETS[name].columns.forEach(function (col) {
      if (headers.indexOf(col.header.toLowerCase()) === -1) {
        problems.push('Sheet "' + name + '" is missing column "' + col.header + '"');
      }
    });
  });

  ['SESSION_SECRET', 'ADMIN_SECRET'].forEach(function (key) {
    if (!PropertiesService.getScriptProperties().getProperty(key)) {
      problems.push('Script Property "' + key + '" is not set');
    }
  });

  if (problems.length) {
    Logger.log('SETUP PROBLEMS:\n - ' + problems.join('\n - '));
  } else {
    Logger.log('Setup OK. ' + JSON.stringify(health_().rowCounts));
  }
  return problems;
}

/**
 * Adds one sheet from SHEETS with its header row. The single definition of
 * "a new sheet", shared by `createMissingSheets()` and `ensureSheet_()`, so a
 * sheet created on demand is identical to one created by hand.
 */
function insertSheetWithHeaders_(ss, name) {
  var headers = schema_(name).columns.map(function (col) { return col.header; });
  var sheet = ss.insertSheet(name);
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  return sheet;
}

/**
 * Creates the sheet if the workbook does not have it yet. Called from inside
 * a write, which already holds the script lock, so two first writes cannot
 * both insert it.
 */
function ensureSheet_(name) {
  var ss = spreadsheet_();
  if (ss.getSheetByName(name)) return;
  insertSheetWithHeaders_(ss, name);
  invalidate_(name);
}

/**
 * Proves the Notes text columns round-trip. Run from the Apps Script editor,
 * then View → Logs. Writes awkward strings through the same `serialize_` the
 * Notes table uses into a scratch sheet, reads them back with `getValues()`
 * (what `readTable_` uses), compares, and deletes the scratch sheet.
 */
function testNotesRoundTrip() {
  var samples = [
    '=1+1', '+66 81 234 5678', '-5', '@mention', "'quoted", "''two", '007', '1e5',
    '2026-08-01', '1/2', '12:30', 'TRUE', '50%', '  padded  ', 'line one\nline two',
    'ภาษาไทย ทดสอบ', '[{"type":"goal","id":"abc"}]', '2026-10-25T09:15:00.123Z'
  ];
  var ss = spreadsheet_();
  var name = 'NotesRoundTripTest';
  var old = ss.getSheetByName(name);
  if (old) ss.deleteSheet(old);
  var sheet = ss.insertSheet(name);
  var failures = [];
  try {
    sheet.getRange(1, 1, samples.length, 1).setValues(
      samples.map(function (s) { return [serialize_(s, 'text')]; })
    );
    SpreadsheetApp.flush();
    var back = sheet.getRange(1, 1, samples.length, 1).getValues();
    samples.forEach(function (s, i) {
      var got = coerce_(back[i][0], 'text');
      if (got !== s) failures.push(JSON.stringify(s) + ' came back as ' + JSON.stringify(got));
    });
  } finally {
    ss.deleteSheet(sheet);
  }
  Logger.log(failures.length
    ? 'ROUND TRIP FAILURES:\n - ' + failures.join('\n - ')
    : 'All ' + samples.length + ' samples round-tripped exactly.');
  return failures;
}

/**
 * End-to-end check of wallet fields on the real sheet. Run from the editor
 * after redeploying, then View → Logs. Uses the first active user, creates a
 * temporary wallet "QW TEST fields …", and deletes it again whatever happens.
 * Logs only labels and pass/fail, never the stored values.
 */
function testWalletFieldsRoundTrip() {
  var user = readTable_('Users').filter(function (u) { return u.active !== false; })[0];
  if (!user) { Logger.log('testWalletFieldsRoundTrip: no active user'); return; }
  ensureColumns_('Wallets');
  var samples = [
    ['Formula', '=1+1', 'text'],
    ['Phone', '+66812345678', 'phone'],
    ['Leading zeros', '007', 'account'],
    ['Expiry', '12/28', 'expiry'],
    ['ไทย', 'บัญชีออมทรัพย์ สาขาสยาม', 'text'],
    ['Quotes', 'He said "hi" & it\'s \'ok\'', 'text'],
    ['Emoji', '💳 🏦 ✅', 'name'],
    ['Apostrophe', "'starts with apostrophe", 'text'],
    ['Card', '4111111111111111', 'cardNumber']
  ];
  var sent = samples.map(function (s) {
    return { label: s[0], value: s[1], kind: s[2], masked: s[2] === 'cardNumber', show: true, copy: true };
  });
  var failures = [];
  var check = function (label, ok) { if (!ok) failures.push(label); };
  var wallet = null;
  try {
    wallet = walletsCreate_(user, { name: 'QW TEST fields ' + Date.now(), kind: 'bank', fields: sent });
    check('create returns every field', wallet.fields.length === samples.length);
    var compare = function (stage) {
      invalidate_('Wallets');
      var back = walletsGet_(user, { id: wallet.id });
      var got = back && back.fields ? back.fields : [];
      check(stage + ': field count', got.length === samples.length);
      samples.forEach(function (s, i) {
        var f = got[i] || {};
        check(stage + ': ' + s[0] + ' value', f.value === s[1]);
        check(stage + ': ' + s[0] + ' label', f.label === s[0]);
        check(stage + ': ' + s[0] + ' kind', f.kind === s[2]);
        check(stage + ': ' + s[0] + ' id', /^f_[a-z0-9]{4,16}$/.test(String(f.id)));
      });
      check(stage + ': card masked', (got[8] || {}).masked === true);
      return got;
    };
    var first = compare('after create');
    // An update that does not mention fields (an older client) must keep them.
    walletsUpdate_(user, { id: wallet.id }, { note: 'renamed note' });
    var kept = compare('after update without fields');
    check('ids stable across updates', first.map(function (f) { return f.id; }).join() ===
      kept.map(function (f) { return f.id; }).join());
    // Bad JSON in the cell reads as no fields, never an error.
    updateRow_('Wallets', wallet.id, { fields: '{not json' });
    invalidate_('Wallets');
    check('broken JSON reads as []', walletsGet_(user, { id: wallet.id }).fields.length === 0);
    // Clearing.
    walletsUpdate_(user, { id: wallet.id }, { fields: [] });
    invalidate_('Wallets');
    check('cleared', walletsGet_(user, { id: wallet.id }).fields.length === 0);
    // Limits.
    var tooMany = [];
    for (var i = 0; i <= WALLET_FIELDS_MAX; i += 1) tooMany.push({ label: 'F' + i, value: 'x' });
    var refused = false;
    try { walletsUpdate_(user, { id: wallet.id }, { fields: tooMany }); } catch (err) { refused = true; }
    check('more than ' + WALLET_FIELDS_MAX + ' fields refused', refused);
    // Never in the Data explorer.
    var raw = analyticsRawData_(user, { source: 'wallets' });
    check('explorer has no fields column', !raw.columns.some(function (c) { return c.key === 'fields'; }));
  } catch (err) {
    failures.push('threw: ' + err.message);
  } finally {
    if (wallet) deleteRow_('Wallets', wallet.id);
  }
  Logger.log(failures.length
    ? 'WALLET FIELDS FAILURES:\n - ' + failures.join('\n - ')
    : 'Wallet fields: all checks passed (' + samples.length + ' tricky values round-tripped exactly; temp wallet deleted).');
  return failures;
}

/**
 * Bill split partial payments / write-offs, end to end on a temp wallet and
 * bill (deleted afterwards, with every transaction they wrote). Run from the
 * editor; the log lists any failed check.
 */
function testBillSplitPartialRoundTrip() {
  var user = readTable_('Users').filter(function (u) { return u.active !== false; })[0];
  if (!user) { Logger.log('testBillSplitPartialRoundTrip: no active user'); return; }
  var failures = [];
  var check = function (label, ok) { if (!ok) failures.push(label); };
  var near = function (a, b) { return Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.005; };
  var wallet = null;
  var bills = [];
  var strayTx = [];
  var txExists = function (id) { invalidate_('Transactions'); return !!(id && findById_('Transactions', id)); };
  try {
    wallet = walletsCreate_(user, { name: 'QW TEST split ' + Date.now(), kind: 'cash' });
    var created = billSplitsCreate_(user, {
      title: 'QW TEST partial', totalAmount: 150, walletId: wallet.id,
      splits: [{ personName: 'A', amount: 50, futureKey: 'keep me' }, { personName: 'B', amount: 50 }]
    });
    var bill = created.billSplit;
    bills.push(bill.id);
    check('new bill open', bill.status === 'open' && near(bill.outstanding, 100));
    check('unknown key kept on create', bill.splits[0].futureKey === 'keep me');

    // Partial 30 of 50.
    var p1 = billSplitsRecordPayment_(user, { id: bill.id }, { index: 0, amount: 30, clientId: 'c1', receivingWalletId: wallet.id });
    check('partial: one income of 30', p1.transaction && near(p1.transaction.amount, 30) && !p1.extraTransaction);
    check('partial: note has bill ref', p1.transaction && p1.transaction.note.indexOf(shortRef_(bill.id)) > 0);
    var s0 = p1.billSplit.splits[0];
    check('partial: not paid, 20 left', s0.isPaid === false && near(shareState_(s0).remaining, 20));
    check('partial: bill outstanding 70', near(p1.billSplit.outstanding, 70) && near(p1.billSplit.recovered, 30));
    check('unknown key kept after payment', s0.futureKey === 'keep me');

    // Retry with the same clientId writes nothing.
    var retry = billSplitsRecordPayment_(user, { id: bill.id }, { index: 0, amount: 30, clientId: 'c1' });
    check('retry: alreadyRecorded, no new row', retry.alreadyRecorded === true && retry.transaction === null);
    invalidate_('BillSplits');
    check('retry: still one payment', shareState_(findById_('BillSplits', bill.id).splitsJSON[0]).payments.length === 1);

    // Second payment 25 when 20 is left: 20 repayment + 5 extra.
    var p2 = billSplitsRecordPayment_(user, { id: bill.id }, {
      index: 0, amount: 25, clientId: 'c2', extraCategory: 'Reimbursement', extraNote: 'Extra from A – QW TEST partial'
    });
    check('last: repayment 20', p2.transaction && near(p2.transaction.amount, 20));
    check('last: extra 5 with ref', p2.extraTransaction && near(p2.extraTransaction.amount, 5) &&
      p2.extraTransaction.note.indexOf(shortRef_(p2.transaction.id)) > 0);
    s0 = p2.billSplit.splits[0];
    check('last: A paid, 2 payments', s0.isPaid === true && shareState_(s0).payments.length === 2 && s0.repaymentTxId === p2.transaction.id);
    check('last: bill still open (B)', p2.billSplit.status === 'open' && near(p2.billSplit.outstanding, 50));
    var extraId = p2.extraTransaction && p2.extraTransaction.id;
    var settledAgain = billSplitsRecordPayment_(user, { id: bill.id }, { index: 0, amount: 10, clientId: 'c3' });
    check('paid share takes no more', settledAgain.alreadyPaid === true && settledAgain.transaction === null);

    // B pays 10 then the rest is written off: the bill closes.
    billSplitsRecordPayment_(user, { id: bill.id }, { index: 1, amount: 10, clientId: 'b1' });
    var wo = billSplitsWriteOff_(user, { id: bill.id }, { index: 1 });
    check('write-off: 40, no transaction', near(wo.writtenOff, 40));
    check('write-off: bill settled', wo.billSplit.status === 'settled' && near(wo.billSplit.outstanding, 0) && near(wo.billSplit.writtenOff, 40));
    check('write-off: B not isPaid', wo.billSplit.splits[1].isPaid === false);
    var mp = billSplitsMarkPaid_(user, { id: bill.id }, { index: 1 });
    check('markPaid on written-off share is a no-op', mp.alreadyPaid === true && mp.transaction === null);

    // Undo the write-off, then B's payment.
    var uw = billSplitsUndoWriteOff_(user, { id: bill.id }, { index: 1 });
    check('undo write-off: open, 40 owed again', uw.billSplit.status === 'open' && near(uw.billSplit.outstanding, 40));
    var up = billSplitsUndoPayment_(user, { id: bill.id }, { index: 1 });
    check('undo payment: row deleted', up.removedTransactionId && !txExists(up.removedTransactionId));
    check('undo payment: B owes 50', near(shareState_(up.billSplit.splits[1]).remaining, 50));

    // Undo A's last payment: extra reported, not deleted.
    var upA = billSplitsUndoPayment_(user, { id: bill.id }, { index: 0, txId: p2.transaction.id });
    check('undo A: extra reported and kept', upA.extraTxId === extraId && txExists(extraId));
    strayTx.push(extraId);
    check('undo A: back to 30 of 50', upA.billSplit.splits[0].isPaid === false && near(shareState_(upA.billSplit.splits[0]).paid, 30));
    var stale = false;
    try { billSplitsUndoPayment_(user, { id: bill.id }, { index: 0, txId: p2.transaction.id }); } catch (e) { stale = e.__code === 'PAYMENT_CHANGED'; }
    check('undo with a stale txId refused', stale);

    // markPaid on a partly paid share collects only the rest.
    var mpA = billSplitsMarkPaid_(user, { id: bill.id }, { index: 0 });
    check('markPaid after partial: 20', mpA.transaction && near(mpA.transaction.amount, 20) && mpA.billSplit.splits[0].isPaid === true);
    check('unknown key survived everything', mpA.billSplit.splits[0].futureKey === 'keep me');

    // markUnpaid removes every payment row.
    var ids = shareState_(mpA.billSplit.splits[0]).payments.map(function (p) { return p.txId; });
    var mu = billSplitsMarkUnpaid_(user, { id: bill.id }, { index: 0 });
    check('markUnpaid: all payment rows gone', ids.length === 2 && ids.every(function (id) { return !txExists(id); }));
    check('markUnpaid: share unpaid', mu.billSplit.splits[0].isPaid === false && near(shareState_(mu.billSplit.splits[0]).remaining, 50));

    // Old-format share: isPaid true + repaymentTxId, no payments key.
    var legacyTx = { id: uuid_(), userId: user.id, walletId: wallet.id, toWalletId: '', type: 'income', amount: 50,
      category: 'Reimbursement', note: 'A · QW TEST legacy', date: toDateKey_(new Date()),
      createdAt: new Date().toISOString(), installmentGroupId: '', installmentIndex: '' };
    insertRow_('Transactions', legacyTx);
    var legacy = billSplitsCreate_(user, { title: 'QW TEST legacy', totalAmount: 100, walletId: wallet.id, splits: [{ personName: 'A', amount: 50 }] });
    bills.push(legacy.billSplit.id);
    updateRow_('BillSplits', legacy.billSplit.id, {
      splitsJSON: [{ personName: 'A', amount: 50, isPaid: true, repaymentTxId: legacyTx.id, legacyKey: 1 }], status: 'settled'
    });
    invalidate_('BillSplits');
    var old = decorateBillSplit_(findById_('BillSplits', legacy.billSplit.id));
    check('old paid share reads as settled', old.status === 'settled' && near(old.recovered, 50) && near(old.outstanding, 0) && near(old.writtenOff, 0));
    check('old paid share = one full payment', shareState_(old.splits[0]).payments.length === 1 && shareState_(old.splits[0]).payments[0].txId === legacyTx.id);
    var oldUndo = billSplitsMarkUnpaid_(user, { id: legacy.billSplit.id }, { index: 0 });
    check('old share markUnpaid deletes its row', oldUndo.removedTransactionId === legacyTx.id && !txExists(legacyTx.id));
    check('old share keeps its unknown key', oldUndo.billSplit.splits[0].legacyKey === 1);
    var oldPaid = billSplitsMarkPaid_(user, { id: legacy.billSplit.id }, { index: 0 });
    check('old share markPaid: full 50 again', oldPaid.transaction && near(oldPaid.transaction.amount, 50) && oldPaid.billSplit.status === 'settled');
  } catch (err) {
    failures.push('threw: ' + err.message);
  } finally {
    bills.forEach(function (id) {
      try { billSplitsDelete_(user, { id: id }); } catch (e) { failures.push('cleanup bill: ' + e.message); }
    });
    invalidate_('Transactions');
    strayTx.forEach(function (id) { if (id && findById_('Transactions', id)) deleteRow_('Transactions', id); });
    if (wallet) {
      var left = deleteWhere_('Transactions', function (t) { return t.walletId === wallet.id; });
      if (left) failures.push('cleanup: ' + left + ' transaction(s) were left on the temp wallet (now removed)');
      deleteRow_('Wallets', wallet.id);
    }
  }
  Logger.log(failures.length
    ? 'BILL SPLIT PARTIAL FAILURES:\n - ' + failures.join('\n - ')
    : 'Bill split partial payments: all checks passed (temp wallet, 2 bills and their transactions deleted).');
  return failures;
}

/**
 * Creates any sheet in SHEETS that the workbook does not have yet, with the
 * exact header row readTable_() expects, and adds any column missing from a
 * sheet that already exists.
 *
 * Run this once after pulling a version that adds a table — Subscriptions, for
 * instance. Existing data is never touched: it only ever appends.
 */
function createMissingSheets() {
  var ss = spreadsheet_();
  var created = [];
  var patched = [];

  Object.keys(SHEETS).forEach(function (name) {
    var def = SHEETS[name];
    var headers = def.columns.map(function (col) { return col.header; });
    var sheet = ss.getSheetByName(name);

    if (!sheet) {
      insertSheetWithHeaders_(ss, name);
      created.push(name);
      return;
    }

    var existing = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn()))
      .getValues()[0]
      .map(function (h) { return String(h || '').trim().toLowerCase(); });

    var missing = headers.filter(function (header) {
      return existing.indexOf(header.toLowerCase()) === -1;
    });

    if (missing.length) {
      sheet.getRange(1, sheet.getLastColumn() + 1, 1, missing.length).setValues([missing]);
      patched.push(name + ' (+' + missing.join(', ') + ')');
    }
  });

  /* Planning's four sheets live outside SHEETS (see "Planning"); same rule:
     only ever creates a sheet or appends a header. */
  var planning = createPlanningSheets_();
  created = created.concat(planning.created);
  patched = patched.concat(planning.patched);

  Logger.log(created.length ? 'Created: ' + created.join(', ') : 'No sheets needed creating.');
  if (patched.length) Logger.log('Added columns to: ' + patched.join('; '));
  return { created: created, patched: patched };
}

/**
 * Prints exactly what the Budgets sheet holds and why each row does or does not
 * match a period. Run from the Apps Script editor, then View -> Logs.
 *
 * The line to look at is RAW TYPE: "object" means Sheets parsed the text
 * "2026-08" into a date when it was written, which is what broke matching.
 */
function debugBudgets() {
  var period = currentPeriod_();
  var sheet = sheet_('Budgets');
  var values = sheet.getDataRange().getValues();
  var headers = values[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  var col = headers.indexOf('period');

  Logger.log('Matching against period: ' + period);
  Logger.log('--- raw cells ---');
  for (var r = 1; r < values.length; r += 1) {
    var cell = values[r][col];
    Logger.log(
      'row ' + (r + 1) +
      ' | RAW TYPE: ' + (cell instanceof Date ? 'object (Date) <-- was parsed by Sheets' : typeof cell) +
      ' | RAW: ' + cell +
      ' | NORMALISED: "' + periodOf_(cell) + '"' +
      ' | MATCHES: ' + (periodOf_(cell) === period)
    );
  }

  var users = readTable_('Users');
  users.forEach(function (u) {
    var progress = computeBudgetProgress_(u.id, period);
    var tx = userRows_('Transactions', u.id).filter(function (t) { return inPeriod_(t.date, period); });
    Logger.log('--- ' + u.username + ' ---');
    Logger.log('  transactions in period: ' + tx.length +
               ' (expenses: ' + tx.filter(function (t) { return t.type === 'expense'; }).length + ')');
    Logger.log('  categories present: ' + JSON.stringify(tx.map(function (t) { return t.category; })));
    Logger.log('  budgets returned: ' + progress.length);
    progress.forEach(function (b) {
      Logger.log('    ' + b.scope + ' "' + b.targetId + '" limit=' + b.limit +
                 ' spent=' + b.spent + ' remaining=' + b.remaining + ' (' + b.percentUsed + '%)');
    });
  });
}

/**
 * One-shot cleanup: rewrites every Period cell as literal text.
 *
 * Not required for correctness -- periodOf_() already repairs these on read --
 * but it stops the column rendering as "Aug 1, 2026" in the sheet and makes the
 * stored value match what the API returns.
 */
function repairBudgetPeriods() {
  var sheet = sheet_('Budgets');
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) { Logger.log('Budgets sheet is empty'); return 0; }

  var headers = values[0].map(function (h) { return String(h || '').trim().toLowerCase(); });
  var col = headers.indexOf('period');
  if (col < 0) { Logger.log('No Period column'); return 0; }

  var range = sheet.getRange(2, col + 1, values.length - 1, 1);
  range.setNumberFormat('@'); // plain text, so Sheets stops re-parsing on future writes

  var fixed = 0;
  var out = [];
  for (var r = 1; r < values.length; r += 1) {
    var cell = values[r][col];
    var normalised = periodOf_(cell);
    if (String(cell) !== normalised) fixed += 1;
    out.push([normalised]);
  }
  range.setValues(out);
  invalidate_('Budgets');

  Logger.log('Repaired ' + fixed + ' of ' + out.length + ' Period cells');
  return fixed;
}

/** Generates strong values for the two Script Properties. Run once, then copy
 *  the output into Project Settings → Script Properties. */
function generateSecrets() {
  var make = function () {
    return Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        Utilities.getUuid() + Date.now() + Math.random()
      )
    ).replace(/=+$/, '');
  };
  Logger.log('SESSION_SECRET = ' + make());
  Logger.log('ADMIN_SECRET   = ' + make());
}

/**
 * Re-hashes one account into the GAS password format. Edit the two constants,
 * run once, then delete what you typed. Needed for every account migrated from
 * the Node backend, whose scrypt hashes cannot be verified here.
 */
function migratePassword() {
  var USERNAME = 'porgz';
  var NEW_PASSWORD = '***********************';

  var user = readTable_('Users').filter(function (u) {
    return u.username === String(USERNAME).toLowerCase();
  })[0];
  if (!user) {
    Logger.log('No user named "' + USERNAME + '"');
    return;
  }

  var hashed = hashPassword_(NEW_PASSWORD);
  updateRow_('Users', user.id, { salt: hashed.salt, passwordHash: hashed.stored });
  Logger.log('Password updated for ' + USERNAME + '. Sign in with the new password.');
}

/* =========================================================================
 * Demo account seeder
 *
 * Builds a complete, self-consistent demo user so every screen has something
 * real to show: four months of transactions for the trend charts, a brokerage
 * wallet with four open positions and one closed one, and budgets deliberately
 * sized to land on all three status colours.
 *
 * Run seedDemoAccount() once from the editor, then sign in as demo / demo.
 * Every row goes through insertRow_(), so the schema, coercion and the
 * apostrophe guards on date and period cells are all applied for us.
 * ========================================================================= */

function seedDemoAccount() {
  var USERNAME = 'demo';
  var PASSWORD = 'demo';

  if (readTable_('Users').filter(function (u) { return u.username === USERNAME; })[0]) {
    Logger.log('A user named "' + USERNAME + '" already exists. ' +
               'Run deleteDemoAccount() first if you want to rebuild it.');
    return null;
  }

  var now = new Date();
  var nowIso = now.toISOString();

  /* ---------------------------------------------------------------- *
   * Dates. Offsets are months back from today; 0 is the current month.
   * ---------------------------------------------------------------- */

  function monthStart(offset) {
    return new Date(now.getFullYear(), now.getMonth() + offset, 1);
  }

  function periodAt(offset) {
    return toDateKey_(monthStart(offset)).slice(0, 7);
  }

  /**
   * A date key inside the given month. The current month is clamped to today,
   * so seeding on the 3rd never writes transactions dated in the future.
   */
  function dayAt(offset, wanted) {
    var start = monthStart(offset);
    var lastDay = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    var latest = offset === 0 ? Math.min(now.getDate(), lastDay) : lastDay;
    var day = Math.min(Math.max(1, wanted), latest);
    return toDateKey_(new Date(start.getFullYear(), start.getMonth(), day));
  }

  /* ---------------------------------------------------------------- *
   * User + settings
   * ---------------------------------------------------------------- */

  var hashed = hashPassword_(PASSWORD);
  var userId = uuid_();

  insertRow_('Users', {
    id: userId,
    username: USERNAME,
    displayName: 'Demo User',
    salt: hashed.salt,
    passwordHash: hashed.stored,
    active: true,
    createdAt: monthStart(-3).toISOString()
  });

  var MONTHLY_INCOME = 65000;

  insertRow_('Settings', {
    userId: userId,
    theme: 'dark',
    accent: '#4f8cff',
    customVars: {},
    currency: 'THB',
    // Left blank so the app reports in THB only. Set this to 'USD' plus an
    // fxRate if you want the secondary-currency display on the dashboard.
    displayCurrency: '',
    fxRate: 1,
    fxRateUpdatedAt: '',
    locale: 'th-TH',
    // Percent budgets divide into this rather than into recorded income, which
    // keeps the numbers stable no matter which day of the month you seed on.
    monthlyIncome: MONTHLY_INCOME,
    categories: [
      'Salary', 'Bonus', 'Investment Income',
      'Rent', 'Groceries', 'Utilities', 'Transport', 'Health', 'Insurance',
      'Dining', 'Entertainment', 'Shopping', 'Subscriptions', 'Travel',
      'Education', 'Gifts', 'Fees', 'Save', 'Invest', 'Other'
    ],
    updatedAt: nowIso
  });

  /* ---------------------------------------------------------------- *
   * Wallets
   * ---------------------------------------------------------------- */

  var wallets = {
    bank:   { id: uuid_(), name: 'K-PLUS', mode: 'expense',    kind: 'bank',      opening: 50000, color: '#22c55e', icon: '\u{1F3E6}', note: 'Main salary account' },
    cash:   { id: uuid_(), name: 'Cash',   mode: 'expense',    kind: 'cash',      opening: 2000,  color: '#f59e0b', icon: '\u{1F4B5}', note: 'Wallet cash' },
    invest: { id: uuid_(), name: 'Dime!',  mode: 'investment', kind: 'brokerage', opening: 5000,  color: '#6366f1', icon: '\u{1F4C8}', note: 'US equities, settled in THB' }
  };

  ['bank', 'cash', 'invest'].forEach(function (key) {
    var w = wallets[key];
    insertRow_('Wallets', {
      id: w.id, userId: userId, name: w.name, mode: w.mode, kind: w.kind,
      currency: 'THB', openingBalance: w.opening, color: w.color, icon: w.icon,
      archived: false, note: w.note, createdAt: monthStart(-3).toISOString()
    });
  });

  /* ---------------------------------------------------------------- *
   * Transactions
   *
   * Columns: monthOffset, day, type, wallet, amount, category, note, toWallet
   *
   * Current-month expenses are sized against the budgets defined below:
   *   Groceries    5,200 of  8,000                 -> ok
   *   Dining       4,300 of  5,000                 -> warning
   *   Shopping     5,450 of  4,000                 -> over
   *   Cash wallet  1,870 of  2,500                 -> ok
   *   All spending 32,739 of 45,500 (70% of income) -> ok
   * ---------------------------------------------------------------- */

  var TX = [
    /* ---- current month ---- */
    [0,  1, 'income',   'bank', 65000, 'Salary',        'Monthly salary'],
    [0, 12, 'income',   'bank', 15000, 'Bonus',         'Mid-year performance bonus'],

    [0,  1, 'expense',  'bank', 12000, 'Rent',          'Condo rent'],
    [0,  4, 'expense',  'bank',  1850, 'Utilities',     'MEA electricity'],
    [0,  4, 'expense',  'bank',   599, 'Utilities',     'AIS Fibre'],
    [0,  3, 'expense',  'bank',  1450, 'Groceries',     'Big C weekly run'],
    [0,  9, 'expense',  'bank',   980, 'Groceries',     'Lotus top-up'],
    [0, 16, 'expense',  'bank',  1320, 'Groceries',     'Makro bulk buy'],
    [0, 23, 'expense',  'bank',  1450, 'Groceries',     'Villa Market'],
    [0,  2, 'expense',  'cash',   620, 'Dining',        'Som tam and gai yang'],
    [0,  7, 'expense',  'bank',  1180, 'Dining',        'Dinner with friends'],
    [0, 11, 'expense',  'cash',   450, 'Dining',        'Coffee and work'],
    [0, 18, 'expense',  'bank',   890, 'Dining',        'Sunday brunch'],
    [0, 24, 'expense',  'bank',  1160, 'Dining',        'Ramen night'],
    [0,  6, 'expense',  'bank',  3200, 'Shopping',      'Running shoes'],
    [0, 14, 'expense',  'bank',  1450, 'Shopping',      'Uniqlo restock'],
    [0, 21, 'expense',  'bank',   800, 'Shopping',      'Phone case and cable'],
    [0,  5, 'expense',  'cash',   420, 'Transport',     'BTS card top-up'],
    [0, 19, 'expense',  'cash',   380, 'Transport',     'Grab to the airport'],
    [0, 13, 'expense',  'bank',  1200, 'Health',        'Dental cleaning'],
    [0,  8, 'expense',  'bank',   350, 'Entertainment', 'Netflix and Spotify'],
    [0, 17, 'expense',  'bank',   990, 'Education',     'Udemy course'],

    [0,  2, 'transfer', 'bank',  3000, 'Other',         'Cash withdrawal', 'cash'],
    [0,  5, 'transfer', 'bank', 10000, 'Invest',        'Monthly DCA',     'invest'],

    /* ---- last month ---- */
    [-1,  1, 'income',   'bank', 62000, 'Salary',        'Monthly salary'],
    [-1,  1, 'expense',  'bank', 12000, 'Rent',          'Condo rent'],
    [-1,  4, 'expense',  'bank',  2300, 'Utilities',     'Electricity and internet'],
    [-1, 10, 'expense',  'bank',  6100, 'Groceries',     'Groceries for the month'],
    [-1, 14, 'expense',  'bank',  3800, 'Dining',        'Eating out'],
    [-1, 20, 'expense',  'bank',  2400, 'Shopping',      'Household bits'],
    [-1,  8, 'expense',  'bank',   350, 'Entertainment', 'Netflix and Spotify'],
    [-1, 22, 'expense',  'bank',   800, 'Health',        'Pharmacy'],
    [-1,  7, 'expense',  'cash',   900, 'Transport',     'BTS and Grab'],
    [-1,  2, 'transfer', 'bank',  2000, 'Other',         'Cash withdrawal', 'cash'],
    [-1,  5, 'transfer', 'bank', 12000, 'Invest',        'Monthly DCA',     'invest'],

    /* ---- two months ago: the expensive one, so the trend has a peak ---- */
    [-2,  1, 'income',   'bank', 62000, 'Salary',        'Monthly salary'],
    [-2,  1, 'expense',  'bank', 12000, 'Rent',          'Condo rent'],
    [-2,  4, 'expense',  'bank',  2600, 'Utilities',     'Electricity and internet'],
    [-2, 11, 'expense',  'bank',  5600, 'Groceries',     'Groceries for the month'],
    [-2, 15, 'expense',  'bank',  4900, 'Dining',        'Eating out'],
    [-2, 18, 'expense',  'bank',  6800, 'Shopping',      'New monitor'],
    [-2,  8, 'expense',  'bank',   350, 'Entertainment', 'Netflix and Spotify'],
    [-2, 25, 'expense',  'bank',  2500, 'Travel',        'Songkran trip'],
    [-2,  7, 'expense',  'cash',  1100, 'Transport',     'BTS and Grab'],
    [-2,  2, 'transfer', 'bank',  2000, 'Other',         'Cash withdrawal', 'cash'],
    [-2,  5, 'transfer', 'bank', 12000, 'Invest',        'Monthly DCA',     'invest'],

    /* ---- three months ago ---- */
    [-3,  1, 'income',   'bank', 62000, 'Salary',        'Monthly salary'],
    [-3, 20, 'income',   'bank', 20000, 'Bonus',         'Annual bonus'],
    [-3,  1, 'expense',  'bank', 12000, 'Rent',          'Condo rent'],
    [-3,  4, 'expense',  'bank',  2100, 'Utilities',     'Electricity and internet'],
    [-3, 12, 'expense',  'bank',  5900, 'Groceries',     'Groceries for the month'],
    [-3, 16, 'expense',  'bank',  3200, 'Dining',        'Eating out'],
    [-3, 19, 'expense',  'bank',  1900, 'Shopping',      'Clothes'],
    [-3,  8, 'expense',  'bank',   350, 'Entertainment', 'Netflix and Spotify'],
    [-3,  6, 'expense',  'cash',   850, 'Transport',     'BTS and Grab'],
    [-3,  2, 'transfer', 'bank',  2000, 'Other',         'Cash withdrawal', 'cash'],
    [-3,  5, 'transfer', 'bank', 15000, 'Invest',        'Opening the brokerage account', 'invest']
  ];

  TX.forEach(function (row) {
    insertRow_('Transactions', {
      id: uuid_(),
      userId: userId,
      walletId: wallets[row[3]].id,
      toWalletId: row[7] ? wallets[row[7]].id : '',
      type: row[2],
      amount: row[4],
      category: row[5],
      note: row[6],
      date: dayAt(row[0], row[1]),
      createdAt: nowIso
    });
  });

  /* ---------------------------------------------------------------- *
   * Investments
   *
   * buyPrice is per share in THB, the base currency — the same figure the buy
   * form produces once a USD price has been converted. The USD price it came
   * from is kept in the note so the arithmetic can be checked by eye.
   *
   * Columns: monthOffset, day, symbol, qty, thbPerShare, fees, tags, note
   * ---------------------------------------------------------------- */

  var HOLDINGS = [
    [-3, 15, 'NVDA',  2,  3500, 40, 'semis;ai',     'Bought at about $105 at 33.30 THB/USD'],
    [-2,  6, 'AAPL',  1,  6900, 30, 'bluechip',     'Bought at about $208 at 33.15 THB/USD'],
    [-2, 19, 'MSFT',  1, 14200, 45, 'bluechip;ai',  'Bought at about $428 at 33.18 THB/USD'],
    [-1,  9, 'GOOGL', 3,  5900, 35, 'bluechip;ads', 'Bought at about $178 at 33.15 THB/USD']
  ];

  HOLDINGS.forEach(function (row) {
    insertRow_('Investments', {
      id: uuid_(), userId: userId, walletId: wallets.invest.id,
      symbol: row[2], quantity: row[3], buyPrice: row[4], fees: row[5],
      buyDate: dayAt(row[0], row[1]),
      tags: row[6], status: 'hold', sellPrice: 0, sellDate: '',
      note: row[7], createdAt: nowIso
    });
  });

  // One closed position so the Investments page has realised PnL to show:
  // 2 x 7,800 + 50 fees = 15,650 cost, sold for 18,800 -> +3,150 realised.
  insertRow_('Investments', {
    id: uuid_(), userId: userId, walletId: wallets.invest.id,
    symbol: 'TSLA', quantity: 2, buyPrice: 7800, fees: 50,
    buyDate: dayAt(-3, 8),
    tags: 'ev;volatile', status: 'sold',
    sellPrice: 9400, sellDate: dayAt(-1, 20),
    note: 'Bought at about $236, sold at about $285. Realised +3,150 THB.',
    createdAt: nowIso
  });

  /* ---------------------------------------------------------------- *
   * Budgets
   *
   * Sized against the current-month spending above so the list shows one of
   * every status the UI can render.
   * ---------------------------------------------------------------- */

  var thisPeriod = periodAt(0);
  var lastPeriod = periodAt(-1);

  var BUDGETS = [
    // period,   scope,       targetId,    label,          mode,      value, note
    [thisPeriod, 'category', 'Groceries', 'Groceries',    'amount',   8000, 'Spent 5,200 — comfortably on track'],
    [thisPeriod, 'category', 'Dining',    'Dining',       'amount',   5000, 'Spent 4,300 — approaching the limit'],
    [thisPeriod, 'category', 'Shopping',  'Shopping',     'amount',   4000, 'Spent 5,450 — over budget'],
    [thisPeriod, 'wallet',   'cash',      'Cash',         'amount',   2500, 'Keeps pocket spending in check'],
    [thisPeriod, 'global',   '',          'All spending', 'percent',    70, '70% of monthly income'],
    // Last month too, so the period switcher and "Copy last month" have data.
    [lastPeriod, 'category', 'Groceries', 'Groceries',    'amount',   8000, ''],
    [lastPeriod, 'category', 'Dining',    'Dining',       'amount',   5000, '']
  ];

  BUDGETS.forEach(function (row) {
    var scope = row[1];
    insertRow_('Budgets', {
      id: uuid_(), userId: userId,
      period: row[0], scope: scope,
      // Wallet budgets point at a wallet id; category budgets at the name.
      targetId: scope === 'wallet' ? wallets[row[2]].id : row[2],
      targetLabel: row[3],
      mode: row[4], value: row[5], baseIncome: 0,
      note: row[6],
      createdAt: nowIso
    });
  });

  /* ---------------------------------------------------------------- *
   * Report what was built
   * ---------------------------------------------------------------- */

  var balances = computeWalletBalances_(userId, thisPeriod);
  var progress = computeBudgetProgress_(userId, thisPeriod);

  Logger.log('Seeded demo account — sign in as ' + USERNAME + ' / ' + PASSWORD);
  Logger.log('  transactions: ' + TX.length + '   investments: ' + (HOLDINGS.length + 1) +
             '   budgets: ' + BUDGETS.length);
  Logger.log('  wallets:');
  balances.forEach(function (w) {
    Logger.log('    ' + w.name + ': balance ' + w.balance +
               (w.investedCost ? ', invested ' + w.investedCost : ''));
  });
  Logger.log('  budgets for ' + thisPeriod + ':');
  progress.forEach(function (b) {
    Logger.log('    ' + b.targetLabel + ': ' + b.spent + ' / ' + b.limit +
               ' (' + b.percentUsed + '%) -> ' + b.status);
  });

  return { userId: userId, username: USERNAME, period: thisPeriod };
}

/**
 * Removes the demo user and everything belonging to it, so seedDemoAccount()
 * can be run again from clean. Touches nothing owned by any other account.
 */
function deleteDemoAccount() {
  var user = readTable_('Users').filter(function (u) { return u.username === 'demo'; })[0];
  if (!user) {
    Logger.log('No demo account to remove.');
    return 0;
  }

  var removed = 0;
  ['Transactions', 'Investments', 'Budgets', 'Wallets'].forEach(function (name) {
    removed += deleteWhere_(name, function (row) { return row.userId === user.id; });
  });
  removed += deleteWhere_('Settings', function (row) { return row.userId === user.id; });
  removed += deleteWhere_('Users', function (row) { return row.id === user.id; });

  Logger.log('Removed the demo account and ' + removed + ' rows.');
  return removed;
}
