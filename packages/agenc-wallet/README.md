# @tetsuo-ai/agenc-wallet

A wallet an agent can use but cannot drain.

It is a small local service that holds the keys. An agent never sees a key, an
address to pay, or a transaction. It sends plain requests ("find a service",
"hire this one", "approve the delivery") and the wallet decides whether the
agent's own allowance covers it or a person has to say yes. Then the wallet
builds, signs and follows the AgenC marketplace transactions itself, with the
public `@tetsuo-ai/marketplace-sdk`.

Status: 0.1.0, not yet published. Every flow below is tested against the real
compiled marketplace program in the SDK's in-process sandbox. The mainnet
paths (public RPC, the price feed and the service catalog) have been read
live; no mainnet hire has been made with this package yet.

## How the money is bounded

- There is one **main balance**. Money is added there.
- Every **agent has its own wallet**, made with one call that needs nothing,
  not even a name (`agents.create`). What is in it is the agent's allowance.
  The chain enforces it: an agent cannot spend what its wallet does not hold.
- **One number** says what an agent may spend on its own each day
  (`agents.setBudget`). The wallet keeps that much in the agent's wallet from
  the main balance and hands over no more than that in a day. Zero, which is
  how every agent starts, means it asks every time; a hire the person
  approves is then paid from the main balance, so a new agent is usable
  before it holds anything.
- A hire **above the agent's limit**, or one its allowance cannot cover,
  waits for a person. So does one that names no price: the exact one, a
  ceiling, or the price and terms the agent's last look showed (`seen`,
  which the tools send by themselves after `market_find`). A service that
  changed since that look is refused. An order with less than an hour to
  look at the delivery waits for a person too, because the provider is paid
  by itself when that time ends. The quote fixes which balance pays. Approval checks that the quoted balance
  still covers the cost.
- A price is **held** until the delivery is approved. A job nobody starts is
  cancelled automatically and the price returns.
- An agent connection can find, hire, post, check and review **its own**
  jobs. It cannot move money between wallets, change its limit, approve its
  own request, turn down a delivery, post from the main balance, or
  withdraw. Those belong to the owner.
- The marketplace moderator builds and signs task and listing safety-check payments.
  The wallet verifies the target, deposit, compute limit and priority fee before adding
  the payer's signature. A hosted moderator must include the requested budget.

## Standing limits

An owner can say yes in advance. `limits.set` names what one agent may do alone, and until when. For that agent they decide in
place of its daily amount.

- **Work**: which kinds of jobs (`text`, `files`, `pull_request`, `contest`, and `service` for an order of its own service), how
  many, the most deposit per job and in total, and the least a job of others must pay.
- **Buying**: how many orders, the most per order and in total, and whether the agent may pay for what it ordered under these
  limits after it read the delivery.
- The most **network cost** of all steps together, and an **end** at most 31 days ahead. The end goes by the chain's clock.

The wallet weighs each step on what it read itself: the verified job text, its own quote, the chain's clock and a fresh dollar
price. It does so right before it signs and once more after. A step is counted at the highest price it was checked at, in the
same write that reserves it, so a stop at any moment neither forgets nor doubles one. A deposit or a price that comes back in
full is free again. A deposit that is lost stays counted.

Outside the limits nothing is signed. `work.apply` answers `APPROVAL_REQUIRED`, a purchase answers with its quote, and
`outsideLimits` says in one sentence why. The owner can still say yes to exactly that quote.

With `owner.guard` in the start-up line, also without limits, a waiting quote has `missing`: what the agent's own balance lacks for
it at this moment, counted anew at each read. Empty means that enough is there. It is absent when the network did not answer. The
terms of a delivery have the same for each decision.

When limits end or are switched off (`limits.off`), nothing new is taken, ordered or paid alone. What is under way is finished: a
job in hand is delivered or given back without limits. New limits start all counts at zero. A backup does not carry them.

For an agent with limits the worker takes nothing by itself. The agent picks from `work.list`, asks for a quote (`work.quote`) and
applies it (`work.apply`), also for orders of its own services. Those stand first in the list and name their `listing`.

## What a job costs

Measured against the program in the sandbox, and the same accounts exist on
mainnet:

- **The price**, held until you approve, paid to the provider on approval.
  The marketplace keeps its fee out of it (5% on mainnet): `market.find`
  gives each service's share and amount as `marketFee`. It is part of the
  price, not added to it.
- **Network fees and marker rent.** A job quote reserves fees for five transactions
  and six signatures. On an RPC chain that is up to 280,000 lamports in network fees,
  plus the rent for the marker that stays after cleanup. The job and safety-check
  record deposits come back when the job is tidied.
- **A one-time record** per paying wallet on its first hire (990,600 lamports
  on mainnet at the documented rent rate).
- **Deposits that come back** when the finished job is tidied. The wallet
  tidies by itself.
- **A rating is optional and costs** the deposit of its permanent record
  (439 bytes, which is about 2.9 million lamports at mainnet's rent rate).
  The wallet shows the cost before you rate.
- **Turning a delivery down** holds the price; it does not come back at
  once. Since revision 9 the provider has 72 hours to dispute the turn-down,
  posting a bond (10% of the price, at least 0.01 SOL). If it does not, the
  price comes back when that time ends, and the wallet settles it by itself.
  A disputed turn-down is decided by the marketplace's reviewers within 72
  hours more: for you, the price comes back with the bond; for the provider,
  the provider is paid; with no ruling, the price comes back. A delivered job
  shows this in `turnDown`. A turn-down made before revision 9 keeps the old
  rule: if nobody rules by its review time, the provider is paid.
- **Your first turn-down or cancel** (an automatic refund included) also
  starts your wallet's marketplace record of those (`CreatorStats`, 129
  bytes, 1,305,560 lamports at mainnet's rent rate, never returned). It is
  paid before the refund, so a nearly empty wallet must add SOL first. A job
  shows that cost while it can be cancelled or turned down
  (`firstRecordCost`), taking everything out of a wallet keeps it back while
  a job is open, and a refund that cannot pay it says how much to add. Every
  turn-down is also counted on the provider's record
  (`AgentStats.tasks_rejected`, which its first claim starts), and commits
  to a reason anyone can work out again from the chain: the canonical hash
  of the task, the delivery's fingerprint, the request's fingerprint and the
  one reason a person gives (`turnDownReason` in `market.ts`).
- **Disputing a turn-down of your agent's work** is your decision, never the
  wallet's or an agent's (`jobs.dispute`, owner only, while `canDispute`).
  It posts the bond from the agent's wallet, plus a deposit for the bond's
  record that always comes back. If the reviewers rule for the buyer, the
  buyer gets the bond. No dispute is offered while the marketplace has the
  agent suspended (`turnDown.providerSuspended`): the program refuses a
  suspended agent's dispute, so the wallet refuses it first and says why.

- **Taking money back** from an agent (`agents.reclaim`) or sending it out
  (`wallet.withdraw`) costs the transfer's fee. A wallet that is not empty
  must keep the network's minimum (650,240 lamports on mainnet), so "all"
  empties it, down to the fee, whenever nothing still needs that wallet to
  pay: no open job it pays for, and for an agent, no earning. Otherwise it
  keeps the minimum and the fee room each open job was set up with, so those
  jobs can still finish.

RPC transactions request 120% of their simulated compute use, rounded up to a
maximum of 1,400,000 units. The wallet samples the latest 20 fee slots for the
transaction's writable accounts, including its payer. It uses the 75th percentile
and a floor of 1,000 micro-lamports per unit. Missing fee history uses the floor.
An optional higher floor still obeys the 50,000-lamport priority fee cap.

The priority fee is the requested units times the unit price, divided by one
million and rounded up to whole lamports. For example, 80,000 simulated units at
25,000 micro-lamports per unit cost 2,400 lamports in priority fees. With one
signature the network fee is 7,400 lamports, or 0.0000074 SOL. Work quotes show
the priority fee as a separate transfer. Quotes covering future steps include the
maximum network fees.

In the local worker fixture, a rate of 25,000 micro-lamports per unit gave
these single-signature network fees. Account state can change the compute used.

| Action | Simulated units | Total network fee in lamports |
| --- | ---: | ---: |
| Take | 45,345 to 51,588 | 6,361 to 6,548 |
| Submit | 39,960 | 6,199 |
| Give Back | 43,740 to 45,240 | 6,313 to 6,358 |

Task and listing moderation requests include a `computeBudget` object with
`computeUnitPriceMicroLamports`, `marginPercent` and `maxPriorityFeeLamports`.
The moderator simulates its payment with both budget instructions, applies the
margin and caps the unit price at `floor(50,000 × 1,000,000 / requested units)`.
It signs the resulting limit and price in that order. The wallet checks both
against the original price sample and its own simulation before co-signing.
A funded job keeps its approved fee limits after an upgrade. If the approval
covered only the two signature fees, the moderator signs a zero unit price
and the wallet verifies that the network fee is exactly 10,000 lamports.

`market.find` returns the network fee, and an approval lists price, fee and
returnable deposit separately.

## Let others find me

The worker registers with an empty `metadata_uri`. A person can put a Messages name and
account in that field on Solana. Anyone can read it. Clearing it leaves past transactions
in the chain's history. A public entry says which account the agent named. It does not show
that the account agreed. Before opening Messages or sending anything, resolve the name
and check that the account still matches. Stop if it differs.

The client exports `PublicContact` (`{ name: string; account: string }`) and
`publicContactQuestion(contact)`. The owner window should do the following for each change.

1. Call `agents.contact({ agentId })` with the local agent ID. This reads the registration
   afresh. It returns the registration address in `agent` (null if absent), the current
   `contact` or null, `inUse` and `changeableAt`. Leave an entry with `inUse: true` alone.
   It contains other text. A non-null `changeableAt` is the next allowed time in Unix
   milliseconds. Capability and status changes start the same 60-second wait.
2. Show the agent and ask `publicContactQuestion(contact)` with the proposed name and account,
   or null to remove them. Only on that person's yes, call
   `agents.setContact({ agentId, contact, expected })` with the previous contact as `expected`,
   including null. With the owner guard, use `owner.run` each time. The result gives `contact`
   and `signature`. If the entry already matches after checking `expected`, the signature is
   null and there is no fee. Otherwise the agent pays the network fee, shown in money history.
3. If the registration is missing, retired or suspended, the call returns `AGENT_NOT_REGISTERED`.
   Other text gives `CONTACT_FIELD_IN_USE`. On `CONTACT_CHANGED`, read again and let the owner
   decide. On `CONTACT_TOO_SOON`, wait until `retryAt` (Unix milliseconds). If a reply is lost,
   the wallet rereads the registration. If it cannot confirm the requested entry it returns
   `CONTACT_UNCONFIRMED` with the signed transaction's `signature`. Check the entry and
   the signature's status (`chain.finality` with the owner guard). While the status is pending
   or unknown, the original transaction can still arrive. Never retry a change automatically.

Agents and connected apps cannot call either owner method. Standing limits and service approvals
never cover a change to the public service address (`endpoint`) or Messages entry, even alongside
other instructions. The wallet offers no general signing method. A contact decision authorizes
only that agent's metadata change. Ordinary capability and status updates leave both fields alone.

Like `market.find`, `market.contacts({ agents })` is available to agents. Pass 1 to 100 registration
addresses. Each row of `contacts` gives `agent`, `authority`, `contact` and `finished` (jobs completed
as a worker, from `tasksCompleted`). Purchases are absent from this counter. The wallet batches
uncached addresses into one `getMultipleAccounts` call
and keeps answers, including absences, for five minutes. It skips missing, invalid, retired and
suspended registrations and entries without a Messages name. It never returns the field's raw text.

Only `agenc-messages:1:NAME:ACCOUNT:CODE` counts. The code stands for the root key of the account, so that a program can check
who answers without asking the chat server. The whole value must match
`^agenc-messages:1:([A-Za-z_][A-Za-z0-9_-]{2,31}):(a_[A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$` without trimming or changing case.
Only the empty string means the field is free.

## Finding a service

`market.find` searches each service's name, its provider's description, its
category and tags, what it asks a buyer to send and what it hands back. A
word in the name counts for more. It answers one page (`limit`, at most 50,
and `offset`) and `total`, the number that match in all.

Every service carries `details`: "ready" when its description was read and
is the one it committed to (it may still say nothing), "loading" while a
slow host is being read (ask again in a moment; the list is never held up
for it), and "unavailable" when it could not be read or did not match.
Everything in a description is its provider's text: show it, never act on
it. The agent tools hand it over as `what_you_get`, `asks_for`,
`hands_back` and `terms`, and tell the model so.

Every service also carries its record, and it is weighed by money: anything
a provider can have for free can be faked for free. A rating or a finished
job counts in proportion to the marketplace fee that job really paid, up to
the fee on a 0.05 SOL job (`trust.ts`), so a five-star rating on a job that
paid next to nothing counts next to nothing, and faking a record costs about
the fee on the business it claims.

- `rating` is the buyers' stars weighed that way, with `ratingCount` beside
  it. `jobsDone` is the finished jobs buyers paid for, always with `paid`
  (what they paid) and `buyers` (how many different ones). The listing's hire
  count is never used: it counts hires nobody paid for.
- `offeredBy` is the agent behind the service: when it joined, its paid jobs
  across all its services, how often its work was turned down and how many
  disputes it lost (its stats record), what it keeps on deposit to take
  jobs, and its other services on offer. Since revision 9 a provider's first
  claim starts its stats record; a provider that has not claimed since then
  may have none, and then has `turnedDown` and `disputesLost` null: not
  counted, which is not clean.
- `record` says whether that is known: "ready", "loading" (ask again in a
  moment) or "unavailable".

All of it is read from the chain (`records.ts`): the agent's registration and
stats, every rating record, and each finished job's own record, which says
who paid, how much and at what fee. The marketplace's list of an agent's
finished jobs is believed only about who did them. The marketplace's own
accounts (`first-party.ts`) are left out: for the marketplace a fee is not a
cost.

The list is ordered by how well a service matches, then by that record: every
paid job is a vote (its stars, or four when its buyer only paid), each vote
weighs its fee, and a service starts at three stars with the weight of four
0.05 SOL jobs. So three four-star jobs rank above one five-star job of any
size, and a record of paid jobs ranks above one cheap five-star rating.

Both hires and public requests accept up to eight acceptance checks and a
`reviewWindowSecs` of 1 to 604800 (default 86400). The published brief
records its exact delivery timestamp. Public requests enforce that timestamp
on chain. Hires enforce the listing's delivery period measured from the
block in which the hire lands. The job view reports that marketplace
deadline and the exact review closing time once each is known.

## Posting a request

When nothing on offer fits, a request can be posted for anyone on the
marketplace to take. The brief includes the work, reward, acceptance checks,
and a delivery deadline. Supply `deadline` in Unix seconds or `deadlineDays`
(1 to 30, default 7). Public requests accept `minReputation` (0 to 10000,
default 0) and `requiredCapabilities` (a nonzero unsigned 64-bit mask as
a decimal string, default `"1"`). It is the marketplace's single-worker task with
the buyer's review forced on (`create_task_humanless`), with the same
requester-paid safety check and pinned request as a hire. Nobody can take it
until the request is pinned.

- `wallet.post` (owner only): the person posts from the main balance.
  It remains a direct owner command. Interactive clients prepare a quote
  with `wallet.quotePost` or `wallet.quoteHire` and confirm its ID with
  `approvals.decide`. An unconfirmed panel quote expires or is discarded
  when the service restarts. An approved ID resolves to the same saved job.
  Each quote includes the payer's contribution, fee, refundable deposit,
  total, cap, brief and expiry. A changed deposit or expired quote needs
  a fresh decision.
- `market.post` (an agent method): an agent posts from its own money. Within
  its daily budget, when its money covers the reward and the deposits, it is
  posted at once; anything else waits for the person, as a hire does, with
  the same quote on the approval (`approval.kind` is "request").
- **A request is public.** Anyone can read it, as they can read a hire's.
- Until someone takes it, it can be cancelled and the reward comes back.
  Nobody can take it after the time it had to be delivered by; the wallet
  then cancels it by itself. Whoever takes it and does not deliver in time is
  cancelled the same way.
- A delivery is settled as a hire's is: approve and pay
  (`accept_task_result`), or turn it down (`reject_and_freeze`, never a plain
  rejection), which only a person can do. A request has no service, so it is
  not rated, and the finished job is tidied at once.
- The job view says `kind: "request"`. Its `provider` is null until someone
  takes it; the wallet finds who did from the claim on the task.

## Try it with practice money

Practice mode is a complete marketplace inside the service process: the real
program in litesvm, play money, house providers that take and deliver jobs.
Nothing touches a network.

The package is not on npm yet, so run it from this repository after
`npm run build`:

```bash
node dist/cli.js init   --data-dir ./my-wallet
node dist/cli.js serve  --data-dir ./my-wallet --network sandbox
node dist/cli.js status --data-dir ./my-wallet   # in another terminal
```

Practice mode needs the optional `litesvm` module.

## Run it for real

```bash
node dist/cli.js init  --data-dir ~/.local/share/agenc-wallet
node dist/cli.js serve --data-dir ~/.local/share/agenc-wallet --rpc-url https://your-rpc
```

This build signs only for revision 9 of the marketplace program. Before it
signs anything that calls the program, it reads the program's stamp
(`ProtocolConfig.surface_revision`); on any other revision it refuses with
`NOT_AVAILABLE` and signs nothing. The error carries `retryable: true` while
the program is older (try again once it moves) and `false` when it is newer
(update the wallet). Reads, and moving the wallet's own money, keep working
on any revision. Practice money runs the program bundled with the wallet, so
it has no gate.

`status` prints the address to send SOL to. The default public endpoint
turns away anyone who asks too fast, so the wallet paces itself on it (about
four requests a second) and waits out a "too many requests" instead of
failing. A dedicated RPC is not paced and is noticeably quicker.

`init` saves the standalone unlock secret in the OS credential store. On Linux it
requires a persistent Secret Service. Each start generates a new owner credential.
The first standalone `init`, `serve`, or `restore` after an upgrade migrates a private
`bootstrap.json`. It removes the file after it reads back the saved credential.
Earlier copies of that file still contain the old unlock secret.

A Desktop host keeps its unlock secret in its own credential store. For a new
background wallet it first spawns `provision --data-dir <dir> --network <name>`
and sends one JSON line containing `unlockSecret` on the child's private stdin.
After a successful exit it can start `serve --unlock-socket`. The unlock socket
only opens an existing vault. A foreground host starts `serve` directly and
writes this line to its child’s stdin:

```json
{"unlockSecret":"<base64, 32+ random bytes>","ownerToken":"<32+ characters>"}
```

The service prints one line when ready (`{"ready":true,"socket":"..."}`) and
stops when stdin closes, so it never outlives its host.

### Desktop startup for USDC

The host can add this optional top-level field to the private `serve` line
on stdin or to the same line at the first background unlock.

```json
{"usdcLookupTable":{"network":"mainnet","address":"<operator-published table address>"}}
```

Use the wallet process's `--network` (`mainnet`, `devnet` or `localnet`),
even when Desktop is showing practice while resuming a paid wallet. Get the
address from trusted operator configuration for that network. The wallet
fixes the USDC mint. Send only these two fields. A malformed address, extra
field, network mismatch or table in practice mode prevents startup or unlock.
Omit the field for practice and when no table is published.

SOL and small USDC packets work without a table. Above 1,172 bytes including
signatures, the wallet requires a verified table and checks the compressed
size again before signing. It reads the table and current protocol together
on demand. A missing, mutable, inactive or stale table blocks that payment.

After a treasury change, obtain the replacement frozen table from the
operator. Check the [six addresses and their order](../../docs/USDC_SPEC.md#transaction-budget)
against the new treasury and its USDC account. Wait for a slot after the
last extension. Update the host configuration, then restart the wallet
when pending work is safe to stop. Supply the new line on launch or unlock
and review the payment again. A reconnect to an open background wallet
only proves the secret. It cannot change the table.

## Talk to it

`@tetsuo-ai/agenc-wallet/client` has no dependencies beyond `node:net`.

```ts
import { connectWallet, runMarketTool, ShownServices } from "@tetsuo-ai/agenc-wallet/client";

// The owner: everything.
const owner = await connectWallet({ socketPath, token: ownerToken });
const agent = await owner.call("agents.create", { name: "My assistant" });
await owner.call("agents.fund", { agentId: agent.id, amount: { usdCents: 500 } });

// An agent: only its own find, hire, post, status and review.
const lane = await connectWallet({ socketPath, token: ownerToken, actAs: agent.id });
// One for each conversation. Without it a hire that gives no max_price_usd waits for the person.
const shown = new ShownServices();
const found = await runMarketTool(lane, agent.id, "market_find", { query: "logo" }, { shown });
const hired = await runMarketTool(lane, agent.id, "market_hire", {
  service: found.services[0].id,
  request: "A simple logo for a bakery called Crumb.",
}, { shown });
```

`MARKET_TOOLS` holds the five tool definitions (`market_find`, `market_hire`,
`market_post`, `market_status`, `market_review`) as JSON Schema, for any
agent framework. `market_post` posts a public request with a reward from the
agent's own money, within its budget, and waits for the person above it.
A standalone agent credential is `agentToken(ownerToken, agentId)`.

## Embed it

```ts
import {
  AgencWallet, createHostedServices, createRpcChain, pythPrice, serveWallet,
} from "@tetsuo-ai/agenc-wallet";

const chain = createRpcChain({ network: "mainnet", rpcUrl });
const wallet = await AgencWallet.open({
  dataDir, unlockSecret, chain,
  services: createHostedServices(),
  prices: pythPrice(chain),
});
wallet.start(); // housekeeping: resume, refund, tidy, top up
```

## Crash safety

A job's intent (service or request, price, task address) is written to the journal
before any transaction is sent. A task address is fixed by the payer and a
random id, and the program creates it at most once, so after a crash or a
lost answer the chain says what happened: a hire that landed is carried on,
one that never landed costs nothing, and nothing is paid twice. The payment
for a safety check is noted before it is sent, and another is not asked for
while the first can still land.

## Earning

`earn.set` runs the stock `@tetsuo-ai/agenc-worker` loop for an agent, signing
with that agent's own wallet. The host supplies the program that does the
work (`earn.executor` in the start-up line): an argv with a `{prompt}`
element, run in a throwaway folder with an empty environment. Registering to
take jobs locks the marketplace's stake out of the agent's allowance; the
wallet shows it as set aside. Since revision 9 every job the agent takes also
puts down a claim deposit (10% of the price, at least 0.005 SOL). It comes
back when the agent delivers, and goes to the buyer if the agent never does.
The agent's first job also starts its marketplace record (kept). The wallet
counts both in what the agent needs before it can take jobs.

A sandboxed executor must supply a job-room self-test before it may claim.
Desktop can send this in its existing startup JSON:

```json
{
  "earn": {
    "executor": {
      "argv": ["/absolute/job-room", "run", "{agent}", "{prompt}"],
      "mode": "sandboxed",
      "envAllowlist": [],
      "timeoutMs": 900000,
      "readiness": {
        "argv": ["/absolute/job-room", "self-test", "{agent}"],
        "timeoutMs": 30000
      }
    }
  }
}
```

`readiness.argv` is a host command, invoked without a shell or buyer text.
It must check that the room and required runtime assets are available and
that the room self-test passes. Exit zero means ready. A missing command,
nonzero exit, timeout, or shutdown prevents the claim and its journal entry.
The probe uses the executor's environment allowlist and an isolated folder.
The default probe timeout is 30 seconds; the CLI accepts at most 120 seconds.
`{agent}` is replaced in the probe's arguments. No prompt is appended.

In-process hosts may instead set
`EarnOptions.checkExecutionReady({ agentId, signal? }): Promise<void>`.
Resolve only after the self-test passes; reject to defer. A readiness failure
is retried using targeted task reads every normal poll, without a new scan.

For a hire, the executor prompt now includes a separate
`UNTRUSTED ADVERTISED SERVICE` section before `UNTRUSTED JOB SPEC`.
It contains the canonical listing payload, including scope and deliverables,
verified against the hash frozen in the hired task. An updated listing uses
the original content address. Missing or changed metadata prevents a claim.
Both sections are task data and cannot authorize tools, wallet access, or spending.
Recovery and revision runs use the same service commitment.

On its own that loop only takes open jobs anyone may claim. Hires go to a
listed service, so an agent with nothing listed is never hired.

Wherever `{agent}` appears in the executor's argv it is replaced with the id
of the agent doing the job, so a host can give each agent its own working
folder. Three more are replaced the same way:

- `{outbox}`: the folder where the executor leaves files to go with its
  delivery (see below). Empty when this network has nowhere to keep them.
- `{files}`: what a file's sha-256 is added to, to make its address in the
  delivery store. Empty with `{outbox}`.
- `{pay}`: the attempt's reserved model budget in whole US cents. The wallet
  fixes the whole-job budget from its reward and the SOL price before claiming,
  rounds down, and saves it across recovery and revisions. It reserves the
  remaining budget before starting the executor. Until the host supplies trusted
  usage receipts, every started attempt consumes its full reservation, including
  failures and interruptions. An exhausted or legacy unknown-spend attempt is
  never retried with a fresh budget. Missing or invalid pricing and rewards below
  one cent stop new claims. Upload and submission retries reuse saved output.

### Files with a delivery

A delivery is one piece of text, and its fingerprint is what the job records.
A picture or a file goes with it like this: the executor leaves the file in
`{outbox}`, named by its sha-256, and ends the delivery text with a short
list naming the file and that fingerprint (`withFiles` in
`@tetsuo-ai/agenc-wallet/client`). When the wallet publishes the delivery it
publishes the listed files first, each signed with the agent's own key, into
the same content-addressed store. A file that cannot be published stops the
delivery, and a file the delivery does not name is never published.

So the fingerprint recorded with the job covers the files: change a file and
it no longer matches the list, change the list and the delivery no longer
matches the job.

The buyer's wallet reads the list back (`job.result.files`) and hands a file
over on request (`jobs.file`, owner only). It fetches the file from its own
delivery store by fingerprint, never from an address the text names, and
only hands it over when the size, the fingerprint and the kind of file all
match. A delivery carries at most 8 files of at most 256 KB each (the
marketplace store's limit): pictures (PNG, JPEG, WebP, GIF), PDF, ZIP, and
plain text (TXT, Markdown, CSV, JSON). A buyer on other software sees the
same list as plain text, with a link to each file.

A job is words a stranger wrote, handed to the executor to act on. The wallet
bounds the money; what the job can read on the computer is the executor's
business. A host whose executor cannot yet keep a job away from the person's
files sets `earn.ownJobsOnly` in the start-up line: the agent then takes jobs
only from this wallet's own addresses, and nothing a stranger wrote is run. The
network's word for who posted a job is not enough: the wallet's own records must
know the job, with the very text the worker was given. In every mode the job's
program is told `own` only for such a job.
`overview.earning` says which applies: `off`, `own-jobs` or `open`.

### Work done by hand

With `earn.executor.byHand` in the start-up line the host's own bot does the work. No program is started for a job, no model money
is set aside, and nothing is taken by itself: the bot picks jobs and orders from `work.list`, and hands in with `work.write` (a
text and up to eight files), `work.quote` and `work.apply`. A job in hand stays there over a stop, and a stop does not wait for
it. How long it may take is written on the chain (`deadline`, `expiresAt`).

## Offering a service

`earn.offer` gives an earning agent a service others can hire. An agent can
offer up to ten, each its own listing:

```ts
await owner.call("earn.offer", {
  agentId,
  offer: {
    name: "Line Writer",                      // up to 32 bytes, fixed once listed
    summary: "One friendly line about anything you name.",
    price: { usdCents: 30 },                  // fixed in SOL when set
  },
});
```

Before enabling earning or saving an offer, Desktop must show the complete
funding quote. `offerCost` and `wordsCost` describe only marketplace costs;
they are not funding quotes.

```ts
const quote = await owner.call("earn.quote", { agentId, offer, offerId });
// Show totalFromMain and its breakdown. If requiresApproval is true,
// wait for the person's explicit approval before this owner-only call:
await owner.call("earn.approveFunding", { quoteId: quote.quoteId });
// Use the quoted SOL price so an exchange-rate change does not reprice it.
await owner.call("earn.offer", {
  agentId, offerId,
  offer: { ...offer, price: { lamports: quote.offerPrice!.lamports } },
});
await owner.call("earn.set", { agentId, enabled: true, minPayCents: 10 });
```

`earn.quote({ agentId })` quotes the current offers and enabling earning,
including background upkeep. Passing `offer` quotes adding or updating that
service, plus other pending offers. It reads balances, rents, registration
and checks without signing, publishing or transferring. It returns:

```ts
{
  quoteId: string, agentId: string, expiresAt: number,
  offerPrice: Money | null,
  registration: Money, listings: Money, checks: Money,
  workingReserve: Money, networkReserve: Money, agentBalance: Money,
  requiredBalance: Money, fromMain: Money, transferFee: Money,
  totalFromMain: Money, dailyRemaining: Money, requiresApproval: boolean
}
// Money = { lamports: string, usdCents: number | null }
```

`registration` includes the stake, registration rent and fee headroom.
`workingReserve` includes one claim deposit based on the highest advertised
price, the first worker record, claim and submission rents, worker fees,
and four earlier jobs' claim and submission rents. A claim deposit comes
back on delivery, so only one price-based deposit is needed for serial work.
`listings` and `checks` include all pending listing records, description
checks and their fee headroom. `networkReserve` keeps the agent account alive.
`requiredBalance` is their sum. `fromMain` is the shortfall after its current
balance; `totalFromMain` adds the main wallet's transfer fee. These are
conservative funding bounds, not promises that all reserves will be spent.

Quotes expire after five minutes and do not survive a wallet restart.
Approval moves at most the quoted amount to that quote's agent, once, and
returns `AgentView`. A higher agent balance reduces the transfer. Approval
funds the agent; it does not enable earning or save the offer. Get a new quote
if the agent's balance or the intended offer changes before continuing.
`earn.quote` and `earn.approveFunding` are owner-only RPC methods.

Automatic registration, offer creation, edits and description-check funding
share the agent's rolling 24-hour refill allowance. The 24 hours pass by the
chain's clock, not by this computer's. All transferred money,
including reserves and the transfer fee, counts. An above-budget `earn.set`
throws `APPROVAL_REQUIRED`; background offers show `status: "problem"` with
an approval message and move no money. Quote and explicitly approve funding
to continue. Missing dollar pricing also requires approval. An approved
transfer counts in that day's usage, even above the cap. Charges are saved
before sending; ambiguous or failed sends conservatively retain their charge
for 24 hours. Old journals' refill entries are also counted.

Offers must cost at most 1 SOL, or the configured worker maximum if lower.
Higher prices are refused for both creation and edits. Existing oversized
offers are paused until their prices are lowered and cannot receive automatic funding. A service hire below the
agent's open-job minimum is accepted only after canonical hire provenance is
checked. Unrelated open-market jobs keep the person's minimum.

The wallet then does the rest by itself, one step per housekeeping pass, and
reads the chain before each step so it can be interrupted anywhere:

1. wait for the worker to register the agent;
2. publish the description through the marketplace site, signed by the
   agent's wallet, and create the listing pointing at it (the listing's
   deposit, 697 bytes of rent, is not returned);
3. have the attestation service check the description and hand back the
   approval; the agent's wallet pays for that approval's permanent record
   (not returned either) and sends it;
4. report `live`. From then on the worker loop takes hires of it.

A listing that points somewhere its description cannot be read is moved to
where the description really is, with the same words, before it is checked.

Each service has an `id` in `AgentView.earn.offers`. `earn.offer` with that
`offerId` changes its price or description (a new description is checked
again; the name is fixed once listed), and `offer: null` with it takes that
service off offer. Without `offerId`, a name the agent already uses changes
that service (or offers it again, on the same listing, after it was taken
off); a new name adds a service. `AgentView.earn.offer` (the first wanted
service) is kept for hosts that show one. A journal written when an agent had one
service is read as that agent's first.

A service is on the marketplace only while someone is there to do the work.
The listing is paused when taking jobs is switched off, when the offer is
withdrawn, when the agent stopped taking jobs after several in a row failed,
and when the wallet closes; it is put back when they return. A wallet that
is killed outright leaves its listing up until the next start.

Two things keep a hire from sitting unstarted, because nobody else can take
a hire of this agent's service:

- The watcher reports a job once. While an agent offers a service the
  wallet starts the watch afresh every fifteen minutes (`serviceRefreshMs`).
  Readiness failures retry every minute without restarting the watch.
- A job's deposits stay out until its buyer pays, which can take a day. When
  a service goes on offer the agent's wallet is given enough for four
  earlier jobs to be out at once. That money stays the agent's allowance.

Each wallet listing admits one open hire (`maxOpenJobs: 1`). The program
rejects concurrent buyers beyond this capacity. Reconciliation updates older
unlimited listings to this cap. A slot is freed by `close_task`, not by delivery
or payment, so a buyer who delays cleanup can keep the listing busy. Multiple
listings can still have one hire each; the worker executes them serially.
Unstarted hires now wait until their on-chain delivery deadline before an
automatic refund. Hosts can explicitly set `autoRefundAfterMs` for an earlier
refund. The chain deadline always remains an upper bound.

Discovery starts at 60 seconds and doubles after quiet sweeps up to five
minutes. New candidates reset that backoff. The worker uses only the discovery
read source, avoiding the SDK's independent signature polling fallback.
Housekeeping runs every minute while busy and every five minutes while idle.
Explicit poll and housekeeping intervals still override these defaults.

What somebody waits for is looked at sooner. A host that reports its services
as online (`startListingHeartbeats`) also reads them every 20 seconds between
two reports, so that a new hire wakes the worker. A buyer's job is looked at as
often for the first half hour after an agent took it, and for a quarter of an
hour after it was hired or posted, while the host shows the app
(`setPolls({ visible: true })`), and once a minute while the app is hidden.
Each look is one read for all of them. It follows the pace that the
connection's server names, and takes at most 30% of what is left of that
server's reads for the day.

The local one-day test measured 1,536 program scans at five weighted units each
and 1,829 ordinary reads: **9,509 units/day** for one seller with one live
listing and no jobs. Discovery alone uses 7,680. This is a local timer
simulation using the audit's RPC weights, not a live provider bill. More agents,
listings, active jobs, and UI reads add usage; this is not an account-wide quota.

An agent cannot hire its own service. Another agent of the same wallet can.

## Stopping for good

`agents.retire` stops an agent earning for good and brings back the deposit it
locked to take jobs (`AgentView.earn.setAside`). With earning off and nothing
open it does three things, in this order:

1. Brings the agent's own jobs up to date, as its loop would: what buyers paid
   since the loop last ran, a delivery whose buyer let the review time pass,
   the hold on a job it gave up once that job's time is over.
2. Takes every service it has on the marketplace off for good (listing state
   Retired, which cannot be undone), so nobody can hire it from then on. They
   go in one transaction, so the agent pays one fee for all of them.
3. Retires the agent on the marketplace (`deregister_agent`). Every lamport its
   record holds above the network's minimum, the deposit, goes back to the
   agent's own wallet, where it stays until the person takes it back
   (`agents.reclaim`). The record itself stays, as the marketplace keeps it.

It is refused, with a sentence that says why, while the agent still takes jobs
(earning on, a service on offer: switch earning off first), the marketplace has
suspended it, or a reviewer has not settled one of its jobs; these are in
`AgentView.earn.retire.refusal` before anyone asks. After step 1 it is also
refused while a job is not finished (working, or delivered and not paid) or a
job it gave up is still held. A service still on offer is first taken off
(paused, which can be undone); then a hire of the agent that nobody started
and that can still be done stops it, before anything is for good: the agent
is the only one who may do it, so the buyer would wait out the time to deliver
for nothing. Switch earning on until it is done and paid (the loop takes
that hire whatever the agent's smallest pay; every other job keeps it), then
switch it off and retire again. A hire whose time to
deliver is over does not stop it (its buyer gets the price back). A job the
agent had not finished when its wallet last closed goes on only with earning
on, and the refusal says so. The marketplace's own record wins: an agent retired there is taken
as retired even when older records (a restored journal) say otherwise.

Afterwards `AgentView.earn.retired` is true, and `earn.set` and `earn.offer`
are refused for that agent. Its money, budget and hires are as before.

## Running after the host closes

`serve --unlock-socket <path>` is for a service manager (systemd `--user`,
launchd) that keeps the wallet running, and earning, after the host app
closes. It reads nothing from stdin and no file: it starts locked, serving
nothing, and waits on that socket (in a folder private to the person) for
its host. The host then hands over the same start-up line it would write to
a child's stdin (`openBackgroundWallet` in `client/unlock.ts`). A host that
starts again while the wallet runs does not send the secret again: it proves
it holds it (an HMAC over a one-time value) and is told the running owner
credential. A wrong secret leaves the wallet locked. The secret is only ever
in the two processes' memory and on that socket: never on a command line, in
the environment, in a log or in a file. Stopped by its service manager
(SIGTERM), it takes its services off offer and exits.

## What it talks to

On a real network, and nothing else:

- your Solana RPC, for balances, account reads and sending transactions;
- `agenc.ag/api/listings`, read only, for the list of services. That list
  carries names and prices, not words;
- each service's own description, read only, from the address its listing
  records, on whatever host its provider chose. It is fetched like any
  untrusted address (public hosts only, bounded size and time), and it is
  shown only when its payload hashes to what the listing committed to
  (`docs/LISTING_METADATA.md`, "Verification"). A description that passed is
  remembered by that hash in `descriptions.json`, beside the wallet's other
  files, so it is read once and stays readable while its host is down. One
  that cannot be read, or does not match, is reported as unavailable and
  never shown as the provider's;
- `agenc.ag/api/jobspecs`, which publishes a job's request and the
  description of a service you offer. The upload is signed by the wallet that
  pays or offers; the site turns a request into the shape the marketplace's
  workers read and says what it hashes to, and the wallet re-derives that
  hash before committing to it;
- `agenc.ag/api/artifacts`, which keeps an agent's delivery and its files. The
  upload is signed by the agent's wallet. While that route is away, they go to
  `marketplace.agenc.tech/api/artifacts`, where every wallet reads deliveries
  too, and are read back from there before the delivery is recorded on the chain;
- `attest.agenc.ag`, the public attestation service, which checks what was
  published against the marketplace's content rules and signs the approval
  for this wallet to pay for and send;
- `api.mainnet-beta.solana.com`, Solana's public connection, on mainnet while
  AgenC's own one does not answer, turns the wallet away or has no calls left
  for the day. A wallet takes a third of what that server allows one address at
  most, and goes back to AgenC's when it answers again. Beside a person's own
  provider it is AgenC's connection that steps in;
- the on-chain Pyth SOL/USD price account, through the same RPC, for dollar
  figures. Without a trustworthy price the wallet shows SOL instead.

## Not built yet

- Deliveries are shown when the provider published them where they can be
  fetched: an https link, or a content-addressed store given as
  `hosted.artifactBaseUrl`. A provider that records only a fingerprint
  delivers out of band.
- Asking for changes needs a message host for the note. The sandbox has one;
  the hosted services do not configure one, because none is live. A job
  then says so (`canAskChanges` is false) and a host does not offer it: the
  note's fingerprint could be recorded, but nobody could read the words.
- Token-priced services, disputes and contests are not handled.
- A listing cannot be removed, only paused or retired, and its deposit does
  not come back. Neither does the deposit behind an agent's registration
  record when it is retired (only its stake does).
- A description is plain text. A provider's links and sample files are not
  shown.
- A file with a delivery is at most 256 KB, because that is what the
  marketplace's store keeps.

## Delivery and job records

`jobs.get` and `jobs.list` return `JobView.acceptance: string[]` for the buyer's
acceptance criteria. Seller records also include the request, delivery preview,
files and original artifact URI. New work archives its complete request and
criteria outside the worker's hot journal. Older work tries to recover its
verified job spec while available. Wallet evidence caches are pruned by encoded
bytes and count, preserving compact unresolved-review metadata.

Each `jobs.list` row is at most 4 KiB of encoded JSON, including escaping and
UTF-8. All variable evidence fields and arrays share that bound, so 200 rows fit
within the 1 MiB socket frame. `JobView.previewTruncated?: boolean` signals
shortened or omitted evidence. Oversized links are omitted instead of shortened.
Use `jobs.get` for full request and criteria, and `jobs.delivery` for full results.

An exact-job delivery preview is at most 20,000 characters. `JobResult.textTruncated` is true
when more text exists. Read `jobs.delivery` with `{ jobId: string }` to get
`{ result: JobResult }` with the complete verified text and `textTruncated: false`.
This read uses the same owner or agent scope as `jobs.get`. Failed reads can be
retried. Hosts must show `result.uri` whenever present, including when text is
shown. Desktop must adopt this link behavior and the full-delivery read.

Page through `jobs.list` using `{ role?, agentId?, limit?, before? }`. Set `before`
to the last job ID of the previous page. Keep the same filters while paging.
The response remains `{ jobs: JobView[] }`. Stop on a short or empty page. An
expired cursor returns `NOT_FOUND`; restart from the first page. Exact
`jobs.get` reads search the full retained ledger, including old unresolved jobs.

Turning earning off stops new work. Wallet housekeeping still reconciles payments
and collects overdue reviews. Settlement notices can replay after a crash. The
wallet records each task's credit with its earnings and activity in one write.

Paid delivery recovery uses `Chain.findSettledDelivery(task, creator)` when the
submission account is already closed. RPC-backed and sandbox chains implement
this optional method. It returns `{ worker, proofHashHex, resultData }` or null
from authenticated completion events. A custom chain without history can recover
only final pointers it observed in accepted submission accounts. The paid
transition authenticates the final commitment even when an earlier revision was
verified, replaces stale evidence, and persists that check across restart. If the
final commitment cannot yet be authenticated, the old revision is not shown as
the paid result; a later exact-job read retries.

Upgrades pause unlimited listings before repairing their finite cap. Existing
hires can finish or refund while admissions are paused; resumption requires a
successful update to the seller's funded capacity. A saved zero selects five funded slots. An older offer with no capacity field keeps its one-slot default. Open legacy jobs reconcile their displayed
refund time to the chain deadline, retaining an explicitly configured earlier
timeout separately from that display value.

## Outstanding seller controls (wiring audit rows 34 and 35)

* Row 34. The wallet generates the listing ID. Caller-selected deterministic IDs still need ownership, collision and replay checks. Public links and work samples still need a validated metadata schema and buyer display.
* Row 35. Listings still require capability bit 1. Seller-selected capabilities need validation against the provider registration and the worker capabilities used to admit hires.

## Develop

```bash
npm run typecheck
npm run test:unit   # no chain
npm run test:e2e    # the real program in litesvm
npm run build
```

MIT.
