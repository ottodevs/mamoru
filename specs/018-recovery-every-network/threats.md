# 018: Threat model delta

What changes against today's one-Safe recovery. The engine's own bounds (spec 010) do not change.

## What each key can do

| Key | Alone | With 7 days and nobody cancelling |
|---|---|---|
| Creation or second passkey, wallet signer | everything (threshold 1) | the same |
| Recovery file with its password | nothing at once | becomes owner of every Safe |
| Mamoru's relayer | delay or not send, and choose when to send a request it holds | the same: it cannot sign one |
| Mamoru's engine key | what the policy allows | the same |

## Threats

| Threat | Today | Here | Answer |
|---|---|---|---|
| Stolen file and password | can recover the one Safe after 7 days | the same on every Safe | the delay, the alert and the banner on every device, a cancel that works with every flag off (RC-26); the watch reads every chain, the Safe on Ethereum too (otto/mamoru#652) |
| The owner cancels on one network and believes it is over | not possible, one Safe | the others can be finalized by anyone | RC-27: Mamoru stops everywhere and shows the cancels left. On chain it cannot be prevented until each one is cancelled |
| Someone with a stolen passkey cancels the real owner's recovery, again and again | possible | possible | a recovery does not beat a live stolen passkey. The answer is a second signer who removes it. The copy must not promise more |
| A partial recovery leaves two owners | not possible | possible when a chain fails or someone cancels after the home | all checked and stored before the first send (RC-23), every target read before each finalize (RC-30), never reported as done (RC-31), the one left behind is recovered alone (RC-37) |
| Someone deploys a Safe at the account's address on another network to block the recovery | no effect | would be a target if read from the chain | targets come from Mamoru's records (RC-10, RC-22) |
| A signer is removed because it was stolen | the creation passkey still signs in; its sessions last up to 30 days | ends | RC-09. A Safe where the removal has not landed still obeys it: the panel names that network. Removed outside Mamoru, on an account Mamoru never changed a signer of: it signs in once more, its owners are read right after and its sessions end; it approves nothing |
| The Worker is compromised and names an attacker's passkey at approval | the operator checks only the creation key | a new input reaches the operator | RC-03: a key counts only if its derived owner is in the Safe's set on chain. The attacker's key is not |
| The Worker is compromised during a recovery and swaps the new owner | the hash is recomputed in the browser and the text names the owner | the same, per target | the browser derives the owner from the key it just created, builds the typed data and never signs a hash from the server (RC-21) |
| The Worker is compromised and leaves a Safe out of the list | not possible, one Safe | the lost or stolen key keeps that Safe | the home's operator asks the other operators itself and refuses a list that lacks one of their Safes, even if the Worker never calls them (RC-22). One that is said to stay behind is named to the person, and the browser asks its network whether the reason is so; when that is not known, the person is told (RC-22). The home's operator can still leave Ethereum out with no word, and for Monad it needs the Worker too |
| The Worker is compromised while one Safe is recovered alone, where no new passkey is made | not possible | a signed request to an attacker's owner is enough: anyone can send it | the browser reads the home's owners from the chain itself and signs for no others (RC-37) |
| The Worker is compromised and names a later nonce of a Safe's module, or a Safe that does not hold the file yet | a request signed for later, good after an owner was removed | the same, per target | the browser asks three nodes of each network for the guardian, the module and the nonce before the file signs, and two of them have to agree (RC-20) |
| Who runs the public nodes that the browser asks learns who recovers what | not asked | each of Base's own, PublicNode, Cloudflare, Goldsky, dRPC and Tenderly sees the IP of the person, the account and the address of the file, when a recovery starts | accepted: the addresses are public on chain, and the IP is what any wallet gives them. The operator of the home asks them too, from its own IP and about no Safe of a person. No key, password, file or signature goes there |
| Two of the three public nodes that the page asks on Monad are one behind their names, and it lies: Goldsky and dRPC both pass a request on to nodes of others | not asked | the two that agree are one word. Alone it can only make the page refuse, or ask the person about a Safe that stays behind, for it has to agree with what Mamoru named; with an operator of ours that lies too, the file signs for a later nonce | accepted: that takes both. Tenderly, the third, does not pass them on. What is read for one Safe alone, the owners of the home, is asked on Base. Another node for Monad is in the runbook |
| One Safe is recovered alone to the owners of the home, and one of them is a contract that is something else on that network, or the home asks for more signatures since | not possible | who controls that address there would get the Safe, or fewer keys than the home asks for | the owner that a passkey has is known by its key; any other owner with code, on Base or there, is refused. The home is read again before the request is sent and before it is finalized: one that lost an owner, or asks for more, stops it and ops is told |
| One operator sends a request the others do not | not possible | a recovery that starts on one side only, which a person with no signer cannot cancel | one recorded decision; the home sends last (RC-23). If it still happens, the static page finishes the one that waits (RC-51) |
| An operator that is not honest prepares a set-up for a later nonce, says that it failed, and sends it after the file was taken off | possible | possible on more Safes | an approval is passed on only for the nonce that two providers read on that Safe, so the next transaction there ends it. Of the home too, for a set-up and a removal; a cancel is never stopped by a read |
| The kept signed request leaks | not stored | stored until it lands | it can only start the recovery the person asked for, to the passkey they made, with the same 7 days and alert. Deleted when the nonce moves |
| A signed request that never landed is used later, to a new passkey that was lost or given up | the record stays and is reported; when another takes its place on record (on another module, or for another passkey) ops releases it, or its Safe is freed with the nonce unspent, its module, nonce, file and new owner stay on record beside it, and ops is told when it can start | the same, per Safe | it stays valid until the nonce moves. Removing the file stops it only while the file is out: set up again, it is valid again. The app offers to close it (RC-28), and a file that left a Safe of the account never goes on again, known to have signed or not, nor on a module of it that it signed for before (RC-14). What is on record is what the operator took in and stored: one that a file signed and that never got there, or whose first save failed, is known to nobody but whoever has it. The file signs only for the Safes where it is a guardian at that moment (RC-20) |
| The page that opens the file is changed (XSS, a dependency, a copy of the static page) | the same page risk | more places | the key is in memory for one step; content policy, no third-party script, pinned dependencies, published hash of the static page. In the scope of #498 |
| The lost passkey still has a session | up to 30 days, read only, plus what needs no approval | ends when the home finalizes | RC-33 |
| An approval signed by the lost passkey is executed after the recovery | the Safe refuses it | the same, and it is dropped before | the Safe checks owners at execution; RC-33 cleans the state |
| A sibling deployed later by anyone, with the original owners | gives the lost passkey a Safe with nothing in it | the same | the app never funds it before it is recovered (RC-37, RC-40, RC-41) |
| The V4 remote obeys the lost passkey between the home's finalize and the end of owner-move | the same as an owner change today | the same | owner-move starts on the finalized home; the window is its duration |
| The signer factory on Monad is not the audited code | not used | needed | the replay is byte for byte and the code hash is pinned; foreign code is refused |
| Probing which addresses have a file | one public route | more data per answer | RC-25 |

## What this does not solve

- Losing the file and every signer. There is no other way in, and the copy says so.
- A person whose only signer is stolen, not lost. See the third row.
- A Safe that calls `invalidateNonce` on the recovery module outside Mamoru while a request waits. The event of its end then carries another
  nonce and does not say that it is the end of that request. Where only the event can say it, the account stays locked and ops is told, until a
  person looks. Nothing is freed or linked by it.
- After two providers denied an end of a recovery, a new passkey that is taken off the Safe again. If that is final before it is linked to the
  account, it is not linked: the account stays locked and ops is told, until a person looks. If it is mined and not final yet, or becomes final
  while the last answer about it is on its way, it is linked, as one that is taken off after the link is: it signs in to nothing and approves
  nothing, for each of these reads the owners, and ops is told once (otto/mamoru#652).
- Money sent to a network where the account has no Safe and its first set-up does not hold the guardian (RC-41).
