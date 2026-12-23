# 018: Threat model delta

What changes against today's one-Safe recovery. The engine's own bounds (spec 010) do not change.

## What each key can do

| Key | Alone | With 7 days and nobody cancelling |
|---|---|---|
| Creation or second passkey, wallet signer | everything (threshold 1) | the same |
| Recovery file with its password | nothing at once | becomes owner of every Safe |
| Mamoru's relayer | delay or not send | the same: it cannot sign a request |
| Mamoru's engine key | what the policy allows | the same |

## Threats

| Threat | Today | Here | Answer |
|---|---|---|---|
| Stolen file and password | can recover the one Safe after 7 days | the same on every Safe | the delay, the alert and the banner on every device, a cancel that works with every flag off (RC-26); the watch reads every chain |
| The owner cancels on one network and believes it is over | not possible, one Safe | the others can be finalized by anyone | RC-27: Mamoru stops everywhere and shows the cancels left. On chain it cannot be prevented until each one is cancelled |
| Someone with a stolen passkey cancels the real owner's recovery, again and again | possible | possible | a recovery does not beat a live stolen passkey. The answer is a second signer who removes it. The copy must not promise more |
| A partial recovery leaves two owners | not possible | possible when a chain fails after the start | all checked before the first send (RC-22), kept requests sent again (RC-23), finalize again, never reported as done (RC-31) |
| The Worker is compromised and names an attacker's passkey at approval | the operator checks only the creation key | a new input reaches the operator | RC-03: a key counts only if its derived owner is in the Safe's set on chain. The attacker's key is not |
| The Worker is compromised during a recovery and swaps the new owner | the hash is recomputed in the browser and the text names the owner | the same, per target | the browser derives the owner from the key it just created and refuses another |
| The kept signed request leaks | not stored | stored until it lands | it can only start the recovery the person asked for, to the passkey they made, with the same 7 days and alert. Deleted when the nonce moves |
| A signed request that never landed is used months later | the record stays and is reported | the same, per Safe | the module has no call to void it; it dies when the nonce moves or the file is removed. The attempt stays open and visible until then |
| The lost passkey still has a session | up to 30 days, read only, plus what needs no approval | ends at binding | RC-33 |
| An approval signed by the lost passkey is executed after the recovery | the Safe refuses it | the same, and it is dropped before | the Safe checks owners at execution; RC-33 cleans the state |
| A sibling deployed later by anyone, with the original owners | gives the lost passkey a Safe with nothing in it | the same | the app never funds it (RC-40, RC-41) |
| The signer factory on Monad is not the audited code | not used | needed | the replay is byte for byte and the code hash is pinned; foreign code is refused |
| Probing which addresses have a file | one public route | more data per answer | RC-25 |

## What this does not solve

- Losing the file and every signer. There is no other way in, and the copy says so.
- A person whose only signer is stolen, not lost. See the third row.
- Money sent to a network where the account has no Safe and its first set-up does not hold the guardian (RC-41).
