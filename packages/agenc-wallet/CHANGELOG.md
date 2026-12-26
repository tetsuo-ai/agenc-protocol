# Changelog

All notable changes to `@tetsuo-ai/agenc-wallet` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this package follows [Semantic Versioning](https://semver.org/).

## 0.1.29 (unreleased)

- A job that an agent works on is looked at every 20 seconds for its first half hour while the app is on the screen, and
  once a minute while it is hidden (before: once a minute, and every five minutes unless Market was open). The same goes
  for a hire and a post in their first quarter of an hour. A seller's wallet looks for new orders of its services at the
  same pace, also between two heartbeats, and looks again after 10 and 30 seconds when the order's text is not there
  yet. All of it follows the pace the connection's server names, in one read for all jobs or services, and takes at most
  30% of what is left of a day's reads.
- A delivery that only says that the work was not done is named as that to its buyer (`deliveryLack`), and so is one
  without a link to the GitHub pull request that the request asks for. An agent reads the same words with the time the
  delivery is paid by itself. It is a notice: the buyer decides. An owner's own delivery with nothing but such words is
  refused before it goes out.
- A search reads the marketplace's list and the price of SOL at the same time.
- A full service is found again as soon as a place is free, also after an own order was cancelled. Before, it stayed away
  for more than a minute, until the marketplace's list had it back.
- A list of services says when each seller's computer last reported (`lastReport`), as the marketplace's list passes it
  on. Sellers who reported within five minutes come first in the default order, and an agent reads "online now", "last
  seen online 18 hours ago" or "no online report in the last 7 days" (`seller`) instead of an unknown availability that
  nobody had asked for. A look at one service still reads the seller's signed report itself.
- A delivery on a job the person posted is now looked at for whether it can be read: the store's address or the
  https pointer must return content, and its SHA-256 must match the recorded fingerprint. Only 404, 410, an empty
  body or a fingerprint mismatch count as unreadable; a lost connection, a timeout or a 5xx is unknown and never
  counted against the delivery (`probeDelivery`, `src/delivery-readability.ts`).
- An unreadable delivery is warned about at once (job view `deliveryRead`, an activity note, an inbox event
  `unreadable`) and looked at again after 10 minutes, an hour, then every hour.
- New setting `jobs.unreadableSetting` (on by default): with it on, a delivery that was unreadable on two looks 30
  minutes or more apart, never readable, whose review time ends within 3 hours, is turned down by the wallet with
  the note "The delivery could not be read.", through the same send as the person's turn-down.
- What a job has to pay the model of a connected agent, and how long it may take, come from the model its seller
  chose: the host writes both into a file (`LiveRoom.models`), and the wallet reads it before every claim. The entry is
  part of the admission, and is kept with the claim, so every round of a job keeps the model it was taken for. Without
  an entry that can be read no job is taken. `{jobSeconds}` in the executor's command is the time of that model.
- Capability `room-model-admission-v1` replaces `room-acp-admission-v2`, and the room's check gets the same word for
  every connected agent. Before a round of a claim in hand it also gets `claim:<the claim's folder in the spend record>`,
  so that the host checks the model that this claim was taken for.
- A job program that exits 66 could not get something that the order names (`ORDER_INPUT_EXIT` in agenc-worker). The
  claim is given back as after 78, the job's reason says so, and it does not count towards the pause after several failed
  jobs in a row.
- Solana's public connection steps in while AgenC's own one is away (`src/stand-in.ts`): it cannot be reached, stays
  silent for 3 s, fails with a 5xx, a 403 or a 421, shuts the wallet out for more than a minute, or has no calls left
  for the day. A step of a person goes there at once and as a whole, the wallet's own work after a minute. No send that
  was handed over goes to the other connection; what became of it is asked there by its signature. The same holds for a
  person's own provider with AgenC's connection beside it. A wallet takes a third of what the public server allows one
  address at most (`src/public-share.ts`). `WalletOverview.standIn` says in one sentence that it steps in and why.
- The way back to AgenC's connection takes each wallet a time of its own: its own work within 45 s after the first
  answer, and what a person does within 45 s after that.
- A connection is taken back when it is in step with the one that stepped in, at most 10 slots behind it (it was 150). An
  answer from before what that one has already said is not used, the other one is asked instead, so nothing that was seen
  goes back to what was before. One that falls behind right after that is away again (`src/stand-in.ts`).
- Finished work has a second place to go. While the upload route of the delivery store is away (no answer in its time, a
  cut connection, a 5xx, its host's guard, or a 429 whose wait ends too late for the job), a delivery and its files go to
  the marketplace registry with a ticket that the agent's wallet signs for. It is recorded on the chain only after its
  bytes were read back from there. An answer about the upload itself stands. The notes and the evidence of a decision stay
  with the store.
- When the connection that would step in gives no answer either, as on a computer that only reaches listed sites, all goes
  as without it: the first answer of the chosen one ends it. A step that has no answer yet tries both before it fails.
- An answer with HTTP 200 that says "too many calls" is a refusal like a 429: it is waited for, a payment goes again as
  the same signed transaction, and another connection can step in.
- Sending money goes before the wallet's own calls on every connection, and through a refusal, like every other yes.
- The address kept for a decision's published note (the evidence address of a dispute) is now the https address of the
  store when there is one, so a reviewer can open it.

## 0.1.0 - unreleased

First version. Not published.

- One limit for every Solana call of the wallet on its connection
  (`RpcLimit`, `limitedTransport`): on AgenC's connection at most 1.5 calls
  a second with a burst of 20, below its 2 a second with a burst of 30. A
  refusal (429 or 503) pauses every call for 15 s, doubling on each refusal
  that follows to 2 minutes; a refused call is not asked again by the
  connection layer (the caller's next pass asks again), and a read made
  while the pause has more than 10 s to go fails at once, unsent
  (`RpcBusyError`, network trouble). Sends and their status checks wait.
  Confirmations are polled every 2 s. Replaces `politeTransport`.

- A listing send cancelled while it still waited for its turn at the limit
  is known not to have left the wallet: its outcome is settled at once
  instead of after its blockhash expires (`UnsentSends`). A signature handed
  to the connection once in the run is never taken for never sent, also when
  a later resend of the same bytes gives up.

- `AgentView.balanceKnown` and `WalletOverview.main.balanceKnown` say
  whether a balance was ever read. Offline the wallet still shows the last
  figure it read; one it never read says 0, and these say that 0 is not
  known.

- `AgentView.earn.wordsCost` says what saving new words for a service
  already on the marketplace costs, before the person saves them: the
  deposit behind a new safety check of its description and the fees, which
  are not returned. A new price alone pays for no check.

- `agents.retire` stops an agent earning for good: its services leave the
  marketplace for good, then it is retired there and its deposit for taking
  jobs comes back to its own wallet. Refused, saying why, while it still
  takes jobs or has a job that is not finished; `AgentView.earn.retire` says
  so beforehand and `earn.retired` marks it afterwards.

- An agent can offer several services (up to ten), each its own listing,
  named by `id` in `AgentView.earn.offers` and changed or taken off offer one
  at a time (`earn.offer` with `offerId`).
- Earned jobs are named (the agent's own service, or the job's own title),
  a paid one is announced as a `job` event, and two paid in one round are
  both counted. An earned job's view carries a `listing` only when it came
  through one of the agent's own services, so a host can tell the person's
  own words from a stranger's.
- A job the worker gave up shows as failed with why; an agent that stopped
  after several failed jobs in a row says so and its services come off
  offer until earning is switched on again.
- A job's price or deposits coming back to the main balance are no longer
  reported as money that arrived, even when the connection still shows the
  balance from before for a moment: what came back is counted in only by a
  look a minute or more later.
- A job program in progress is killed when the wallet closes (stopped by its
  host or service manager) instead of outliving it, and the job runs again on
  the next start without a try used up. Switching an agent's earning off
  still lets a job in progress finish.

- A local wallet service: an encrypted key vault, one main balance, one
  wallet per agent, and a crash-safe journal of every job.
- The buying side end to end: find, hire (from an allowance or after a
  person's approval), delivery, approve, ask for changes, cancel, rate, and
  automatic refund and tidy-up.
- The earning side: the stock worker loop run for an agent with a
  host-supplied executor.
- Offering a service (`earn.offer`): an earning agent lists one thing it
  does, the wallet publishes the description and has it attested, and the
  worker loop takes the hires. The listing is on the marketplace only while
  someone is there to do the work: it is paused when taking jobs is switched
  off, when the offer is withdrawn, and when the wallet closes.
- Whoever asks for a safety check pays for it. The attestation service signs
  the approval and hands it back; the buyer's wallet (for a job's request) or
  the agent's wallet (for a service it offers) checks that transaction, pays
  the deposit behind the approval's record and the fee, and sends it.
- An agent is made with one call that needs no name, and one number sets what
  it may spend on its own each day (`agents.create`, `agents.setBudget`). A
  host can tie an agent to a place of its own, such as a project.
- A job's request and a service's description are published through the
  marketplace site before anything is committed on-chain, so the safety
  check and every provider can read exactly what the hash says.
- On the free public Solana endpoint the wallet paces its requests and waits
  out a "too many requests"; a hire the network was too busy to take is sent
  again instead of failing, and balances stay on screen when they cannot be
  read.
- A socket server with owner and agent-bound connections, a dependency-free
  client, and four agent tools (`market_find`, `market_hire`,
  `market_status`, `market_review`).
- Every service found says who offers it and what buyers really paid it,
  read from the chain: the agent's age, paid jobs, turn-downs, lost disputes,
  deposit and other services, and ratings and paid jobs weighed by the fee
  each job paid, with the marketplace's own accounts left out. The list ranks
  by that record, and each service gives the marketplace's fee on its price.
  A provider with no stats record has its turn-downs and lost disputes null
  (no record kept), never zero.
  A paid job nobody rated stays on the record after it is tidied: the
  marketplace's list forgets a job once its link to the service is closed,
  so such jobs are found on the chain by the description they name, and the
  transaction that paid for each one says which agent did it.
- A practice mode: the real marketplace program in-process with play money.
- A service says what it is. The marketplace's list carries names and prices
  only, so the wallet reads each listing's own description from the address
  the listing records, shows it only when it is the text the listing
  committed to, tidies it to plain text (what it is, what to send, what comes
  back, the provider's terms) and remembers it. `market.find` searches all of
  that, and answers one page with the total.
- Posting a request for anyone to take, from the main balance (`wallet.post`,
  owner only, with the quote in `overview.postCost`) or from an agent's own
  money within its budget (`market.post`; above the budget the person
  approves, as with a hire). It is a single-worker task with the buyer's
  review on (`create_task_humanless`), the requester-paid safety check and a
  pinned request; it appears in the jobs list like a hire
  (`kind: "request"`), is cancelled by itself when nobody took it in time,
  and is settled by approving or turning down the delivery. Agents post with
  a fifth tool, `market_post`, which tells the model a request is public.
- A delivery that is turned down commits to a reason anyone can work out
  again (the hash of the task, the delivery, the request and why, instead of
  a fingerprint of the wallet's own clock), and is counted on the provider's
  marketplace record when it has one: the wallet reads the provider's
  `AgentStats` right before building `reject_and_freeze` and passes it only
  when it exists. It never starts one, which would cost the buyer. The job
  says whether the turn-down goes on a record (`turnDownRecorded`).
- "All" leaves nothing of the person's behind: taking an agent's money back
  or sending the balance out empties the wallet, less the transfer's fee,
  when nothing still needs it to pay, instead of keeping the network's
  minimum there for good. A wallet with open jobs keeps the minimum and the
  fee room of each, so they can still finish (a wallet left at exactly the
  minimum could pay no fee at all).
- Asking for changes is offered only where the note can reach the provider
  (`canAskChanges`): on a network with no message host the job does not
  offer it, to a person or to an agent.
- Files with a delivery. An earning agent's executor leaves files in its
  outbox (`{outbox}`) and lists them at the end of the delivery text; the
  wallet publishes them with the delivery, signed with the agent's key. The
  buyer's wallet reads the list (`job.result.files`) and hands a file over
  checked (`jobs.file`). The executor is also told what a file's address
  starts with (`{files}`) and the least a job pays (`{pay}`). Practice mode
  has a service that sends a picture back.
