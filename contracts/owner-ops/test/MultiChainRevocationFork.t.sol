// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";
import {
    AccountFixture,
    Counter,
    Execution,
    FixedSignatureOwner,
    IEntryPoint,
    ISafeOwners,
    ISafe7579,
    ISmartSession,
    Session,
    StrangersAccount
} from "./AccountFixture.sol";
import {PackedUserOperation, Safe7579MultiChainValidator} from "../src/Safe7579MultiChainValidator.sol";
import {ISafe} from "./OwnerCheckFork.t.sol";

/**
 * otto/mamoru#598, spec 017: how an approval ends. The adversary is a front that gets one blind prompt from the owner and
 * signs a tree of its own: an operation for each of the next nonces, in a window that opens in 90 days.
 *
 *   forge test --isolate --match-path test/MultiChainRevocationFork.t.sol
 */
contract MultiChainRevocationForkTest is AccountFixture {
    uint256 constant LATER = CLOCK + 90 days;
    uint256 constant HIDDEN = 12;

    address attacker = makeAddr("attacker");

    function setUp() public {
        _setUpForks();
    }

    // ------------------------------------------------------------ the hidden tree

    /// One leaf for each of the next HIDDEN nonces at today's epoch, and for the second nonce one more per guess.
    function _hiddenTree(bytes32[] memory guesses) internal view returns (Tree memory t) {
        uint256 n = HIDDEN + guesses.length;
        t.ops = new PackedUserOperation[](n);
        t.leaves = new bytes32[](n);
        bytes32 epoch = validator.epochOf(address(safe));
        for (uint256 k; k < n; k++) {
            t.ops[k] = _op(address(safe), _bare(_addOwner(address(safe), attacker)));
            t.ops[k].nonce += k < HIDDEN ? k : 1;
            bytes32 named = k < HIDDEN ? epoch : guesses[k - HIDDEN];
            t.leaves[k] = validator.operationLeaf(ENTRY_POINT.getUserOpHash(t.ops[k]), named);
        }
        (t.validAfter, t.validUntil) = (uint48(LATER), uint48(LATER + 1 hours));
        _signTree(t);
    }

    function _hiddenTree() internal view returns (Tree memory) {
        return _hiddenTree(new bytes32[](0));
    }

    /// 90 days on, the operation at `index` runs and the attacker is an owner. The state is put back.
    function _stillAlive(Tree memory t, uint256 index) internal {
        uint256 before = vm.snapshotState();
        vm.warp(LATER);
        (bool ok,) = _send(t.ops[index], _treeSig(t, index));
        assertTrue(ok && ISafeOwners(address(safe)).isOwner(attacker), "the hidden operation runs");
        vm.revertToState(before);
    }

    /// 90 days on, no operation of the tree runs, now or after any number of nonces up to the last one it holds.
    function _dead(Tree memory t) internal {
        uint256 before = vm.snapshotState();
        vm.warp(LATER);
        uint192 key = uint192(uint256(uint160(address(validator))) << 32);
        for (uint256 step; step < HIDDEN; step++) {
            uint256 nonce = ENTRY_POINT.getNonce(address(safe), key);
            for (uint256 k; k < t.ops.length; k++) {
                _refused(
                    t.ops[k], _treeSig(t, k), t.ops[k].nonce == nonce ? BAD_SIGNATURE : "AA25 invalid account nonce"
                );
            }
            vm.prank(address(safe));
            ENTRY_POINT.incrementNonce(key);
        }
        vm.revertToState(before);
    }

    function _incrementNonceCall() internal view returns (bytes memory) {
        return _ms(
            0,
            address(ENTRY_POINT),
            abi.encodeCall(IEntryPoint.incrementNonce, (uint192(uint256(uint160(address(validator))) << 32)))
        );
    }

    function _pingCall() internal view returns (Execution memory) {
        return _call(address(counter), abi.encodeCall(Counter.ping, ()));
    }

    function _uninstallCall() internal view returns (bytes memory) {
        return _ms(
            0,
            address(safe),
            abi.encodeWithSignature(
                "uninstallModule(uint256,address,bytes)", 1, validator, abi.encode(address(1), bytes(""))
            )
        );
    }

    function _stopCall() internal view returns (bytes memory) {
        return _ms(0, SMART_SESSION, abi.encodeCall(ISmartSession.removeSession, (pid)));
    }

    /// An ordinary Safe transaction with these calls.
    function _ownerBatch(bytes memory calls) internal {
        _ownerTx(address(safe), MULTISEND, _multiSend(calls), 1);
    }

    // ------------------------------------------------------------ what ends it

    /// The next operation of the account ends it, whatever it is, and no guess at the next epoch helps: a counter, a hash
    /// of the old epoch, what `revokeAll` would give, the hash with a signature the front already had, or the hash with
    /// what it knows of the honest operation before the owner signs it: its hash and its root.
    function test_aHiddenTree_endsWithTheNextOperation() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 epoch = validator.epochOf(address(safe));
            Tree memory first = _hiddenTree();
            Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
            _on(i);
            bytes32[] memory guesses = new bytes32[](8);
            guesses[1] = bytes32(uint256(epoch) + 1);
            guesses[2] = keccak256(abi.encode(epoch));
            guesses[3] = keccak256(abi.encode(epoch, blockhash(block.number - 1), block.timestamp, address(safe)));
            guesses[4] = keccak256(abi.encodePacked(epoch, _treeSig(first, 0)));
            guesses[5] = keccak256(abi.encodePacked(epoch, first.sigs));
            guesses[6] = keccak256(abi.encodePacked(epoch, ENTRY_POINT.getUserOpHash(a.ops[i])));
            guesses[7] = keccak256(abi.encodePacked(epoch, a.root));
            Tree memory t = _hiddenTree(guesses);
            // What stays: until an operation or a revokeAll lands on this chain, it is good for its whole window.
            _stillAlive(t, 0);

            (bool ok,) = _send(a.ops[i], _sig(a, i, _byMain(a)));
            assertTrue(ok);
            _dead(t);
        }
    }

    /// An owner whose signature is known before the tree is built. The epoch hashes the whole signature of the operation,
    /// and its proof holds the other leaf, so the tree still cannot name the epoch it makes.
    function test_aFixedSignature_cannotChainATree() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            address[] memory owners = new address[](2);
            (owners[0], owners[1]) = (SHARED_SIGNER, address(new FixedSignatureOwner()));
            address s = _deployAccount(owners, 1, 10);
            _installByOwner(s);
            bytes32 epoch = validator.epochOf(s);
            Tree memory t;
            t.ops = new PackedUserOperation[](2);
            t.leaves = new bytes32[](2);
            t.sigs = _contractSig(owners[1], "");
            for (uint256 k; k < 2; k++) {
                t.ops[k] = _op(s, _bare(_pingCall()));
                t.ops[k].nonce += k;
                t.leaves[k] = validator.operationLeaf(
                    ENTRY_POINT.getUserOpHash(t.ops[k]), k == 0 ? epoch : keccak256(abi.encodePacked(epoch, t.sigs))
                );
            }
            (t.validAfter, t.validUntil) = (uint48(CLOCK), uint48(CLOCK + 1 hours));
            FixedSignatureOwner(owners[1])
                .approve(validator.approvalHash(_rootOf(t.leaves), t.validAfter, t.validUntil));
            (bool ok,) = _send(t.ops[0], _treeSig(t, 0));
            assertTrue(ok);
            _refused(t.ops[1], _treeSig(t, 1), BAD_SIGNATURE);
        }
    }

    /// Whoever sends an operation can write its signature another way, here with the twin of a P-256 signature. It lands,
    /// and the epoch is not the one the signer can compute: the app reads it.
    function test_theSenderCanChangeTheNextEpoch() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory twin = _contractSig(SHARED_SIGNER, _assertion(mainKey, _digest(a), true));
        for (uint256 i; i < 3; i++) {
            bytes memory sig = _sig(a, i, _byMain(a));
            _on(i);
            bytes32 epoch = validator.epochOf(address(safe));
            (bool ok,) = _send(a.ops[i], _sig(a, i, twin));
            assertTrue(ok && _isOwner(newSigner));
            assertNotEq(validator.epochOf(address(safe)), keccak256(abi.encodePacked(epoch, sig)));
        }
    }

    /// Raising the nonce moves on to the next hidden operation. `revokeAll` ends them all: here in an ordinary Stop.
    function test_aHiddenTree_outlivesIncrementNonce_andEndsWithRevokeAll() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            Tree memory t = _hiddenTree();
            _ownerBatch(abi.encodePacked(_stopCall(), _incrementNonceCall()));
            _stillAlive(t, 1);
            _ownerBatch(_revokeAllCall());
            _dead(t);
        }
    }

    /// Two operations of one approval, valid now, in one bundle: the EntryPoint validates both before it runs either, and
    /// the second is already void. So one approval runs at most one operation per chain.
    function test_oneOperationPerChain_inOneBundleToo() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            Tree memory t;
            t.ops = new PackedUserOperation[](2);
            t.leaves = new bytes32[](2);
            for (uint256 k; k < 2; k++) {
                t.ops[k] = _op(address(safe), _guarded(address(safe), _pingCall()));
                t.ops[k].nonce += k;
                t.leaves[k] = _leaf(t.ops[k]);
            }
            (t.validAfter, t.validUntil) = (uint48(CLOCK), uint48(CLOCK + 1 hours));
            _signTree(t);
            for (uint256 k; k < 2; k++) {
                t.ops[k].signature = _treeSig(t, k);
            }
            vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 1, BAD_SIGNATURE));
            vm.prank(relayer, relayer);
            ENTRY_POINT.handleOps(t.ops, payable(relayer));

            (bool ok,) = _send(t.ops[0], t.ops[0].signature);
            assertTrue(ok);
            _refused(t.ops[1], t.ops[1].signature, BAD_SIGNATURE);
            assertEq(counter.countOf(address(safe)), 1, names[i]);
        }
    }

    /// An operation that validates and then fails undoes its own calls, and the rest of the approval is void all the same.
    function test_aFailedOperationEndsItToo() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            Tree memory t = _hiddenTree();
            Approval memory a = _approval(address(safe), _addOwner(address(safe), SHARED_SIGNER)); // GS204
            _on(i);
            (bool ok,) = _send(a.ops[i], _sig(a, i, _byMain(a)));
            assertFalse(ok);
            _dead(t);
        }
    }

    function test_revokeAll_isTheCallersOwn() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 epoch = validator.epochOf(address(safe));
            vm.prank(attacker);
            validator.revokeAll();
            assertEq(validator.epochOf(address(safe)), epoch);
            assertEq(validator.revocationsOf(address(safe)), 1, "the install's");
            assertNotEq(validator.epochOf(attacker), bytes32(0));
        }
    }

    function test_revokeAll_isAnnounced() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 next = _nextByRevokeAll();
            vm.expectEmit(address(validator));
            emit Safe7579MultiChainValidator.ApprovalsRevoked(address(safe), 2, next);
            _ownerBatch(_revokeAllCall());
            assertEq(validator.epochOf(address(safe)), next);
            assertEq(validator.revocationsOf(address(safe)), 2);
        }
    }

    /// The call takes the caller's own count and no other, and an operation does not change that count.
    function test_requireNotRevoked_takesOneCount() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            _landOne(i);
            _ownerBatch(_revokeAllCall());
            for (uint256 expected; expected < 5; expected++) {
                if (expected != 2) {
                    vm.expectRevert(abi.encodeWithSelector(Safe7579MultiChainValidator.Revoked.selector, expected, 2));
                }
                vm.prank(address(safe));
                validator.requireNotRevoked(expected);
            }
        }
    }

    function _nextByRevokeAll() internal view returns (bytes32) {
        return keccak256(
            abi.encode(validator.epochOf(address(safe)), blockhash(block.number - 1), block.timestamp, address(safe))
        );
    }

    /// The account calls the validator itself, so no revert of the EntryPoint hides a write: a refusal changes nothing.
    function test_aRefusedValidation_changesNothing() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory good = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 h = ENTRY_POINT.getUserOpHash(a.ops[i]);
            bytes32 epoch = validator.epochOf(address(safe));
            bytes[] memory bad = new bytes[](5);
            bad[0] = _sig(a, i, _contractSig(SHARED_SIGNER, _assertion(newKey, _digest(a)))); // not the owner's key
            bad[1] = _sig(a, i, abi.encodePacked(good, uint8(0))); // another layout
            bad[2] = _sig(a, (i + 1) % 3, good); // another chain's proof
            bad[3] = abi.encodePacked(uint8(11), a.validAfter, a.validUntil, new bytes(11 * 32), good);
            bad[4] = _sig(a, i, good);
            bad[4][12] = bytes1(uint8(bad[4][12]) ^ 1); // another window
            for (uint256 k; k < bad.length; k++) {
                a.ops[i].signature = bad[k];
                vm.prank(address(safe));
                assertEq(validator.validateUserOp(a.ops[i], h), 1);
                assertEq(validator.epochOf(address(safe)), epoch, names[i]);
            }
            a.ops[i].signature = _sig(a, i, good);
            vm.prank(address(safe));
            assertEq(uint160(validator.validateUserOp(a.ops[i], h)), 0);
            assertNotEq(validator.epochOf(address(safe)), epoch, names[i]);
        }
    }

    /// Sent before its window or after it, an operation changes neither the epoch nor the nonce: nobody can spend an
    /// approval by sending it at the wrong time. In its window it runs.
    function test_earlyOrLate_changesNothing() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 epoch = validator.epochOf(address(safe));
            for (uint256 k; k < 2; k++) {
                vm.warp(k == 0 ? a.validAfter - 1 : a.validUntil + 1);
                _refused(a.ops[i], _sig(a, i, sigs), "AA22 expired or not due");
                assertEq(validator.epochOf(address(safe)), epoch, names[i]);
                assertEq(ENTRY_POINT.getNonce(address(safe), uint192(a.ops[i].nonce >> 64)), a.ops[i].nonce);
            }
            vm.warp(a.validUntil);
            (bool ok,) = _send(a.ops[i], _sig(a, i, sigs));
            assertTrue(ok && _isOwner(newSigner), names[i]);
        }
    }

    // ------------------------------------------------------------ installing

    /// Signed before the account had the validator, for the epoch every account starts with. An install that calls
    /// `revokeAll`, first or last in its batch, ends it; one that does not leaves it alive.
    function test_install_endsWhatWasSignedBefore() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        for (uint256 i; i < 3; i++) {
            _on(i);
            address s = _deployAccount(owners, 1, 8);
            Tree memory t;
            t.ops = new PackedUserOperation[](1);
            t.leaves = new bytes32[](1);
            t.ops[0] = _op(s, _bare(_addOwner(s, attacker)));
            t.leaves[0] = validator.operationLeaf(ENTRY_POINT.getUserOpHash(t.ops[0]), bytes32(0));
            (t.validAfter, t.validUntil) = (uint48(LATER), uint48(LATER + 1 hours));
            _signTree(t);

            uint256 before = vm.snapshotState();
            _ownerTx(s, MULTISEND, _multiSend(_bareInstallCalls(s)), 1);
            vm.warp(LATER);
            (bool ok,) = _send(t.ops[0], _treeSig(t, 0));
            assertTrue(ok && ISafeOwners(s).isOwner(attacker), "a bare install leaves it alive");
            vm.revertToState(before);

            for (uint256 first; first < 2; first++) {
                before = vm.snapshotState();
                bytes memory calls =
                    first == 1 ? abi.encodePacked(_revokeAllCall(), _bareInstallCalls(s)) : _installCalls(s);
                _ownerTx(s, MULTISEND, _multiSend(calls), 1);
                vm.warp(LATER);
                _refused(t.ops[0], _treeSig(t, 0), BAD_SIGNATURE);
                vm.revertToState(before);
            }
        }
    }

    /// Taking the validator out and putting it back keeps the epoch, so only `revokeAll` ends a pending approval.
    function test_uninstallAndReinstall() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            Tree memory t = _hiddenTree();
            _ownerBatch(_uninstallCall());
            uint256 before = vm.snapshotState();
            vm.warp(LATER);
            _refused(t.ops[0], _treeSig(t, 0), BAD_SIGNATURE);
            vm.revertToState(before);

            before = vm.snapshotState();
            _ownerBatch(_bareInstallCalls(address(safe)));
            _stillAlive(t, 0);
            vm.revertToState(before);

            _installByOwner(address(safe));
            assertEq(validator.revocationsOf(address(safe)), 2, "the count is kept too");
            _dead(t);
        }
    }

    // ------------------------------------------------------------ what a front can still name

    /// The limit of `revokeAll`: once the block before it is known, its epoch is too. A tree signed in that gap names it
    /// and outlives it; the next operation ends that one. This is why an operation's epoch comes from its signature.
    function test_revokeAll_canBeNamedOneBlockAhead() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 next = _nextByRevokeAll();
            Tree memory t = _namedTree(next, 0);
            _ownerBatch(_revokeAllCall());
            assertEq(validator.epochOf(address(safe)), next);
            _stillAlive(t, 0);
            _landOne(i);
            _deadOne(t);
        }
    }

    /// A front that already holds a signed operation can name the epoch it will make, in a tree signed after it. The
    /// second tree outlives the first operation and ends with the one after.
    function test_aTreeCanNameAnEarlierSignature() public {
        for (uint256 i; i < 3; i++) {
            Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
            bytes memory held = _sig(a, i, _byMain(a));
            _on(i);
            Tree memory t = _namedTree(keccak256(abi.encodePacked(validator.epochOf(address(safe)), held)), 1);
            (bool ok,) = _send(a.ops[i], held);
            assertTrue(ok);
            _stillAlive(t, 0);
            _landOne(i);
            _deadOne(t);
        }
    }

    function _namedTree(bytes32 epoch, uint256 nonceAhead) internal view returns (Tree memory t) {
        t.ops = new PackedUserOperation[](2);
        t.leaves = new bytes32[](2);
        for (uint256 k; k < 2; k++) {
            t.ops[k] = _op(address(safe), _bare(_addOwner(address(safe), attacker)));
            t.ops[k].nonce += nonceAhead + k;
            t.leaves[k] = validator.operationLeaf(ENTRY_POINT.getUserOpHash(t.ops[k]), epoch);
        }
        (t.validAfter, t.validUntil) = (uint48(LATER), uint48(LATER + 1 hours));
        _signTree(t);
    }

    /// Any operation of the account, approved by the main passkey, on this chain.
    function _landOne(uint256 i) internal {
        Approval memory a = _approval(address(safe), _pingCall());
        _on(i);
        (bool ok,) = _send(a.ops[i], _sig(a, i, _byMain(a)));
        assertTrue(ok);
    }

    /// After one more operation the second leaf has the account's nonce, and its epoch is gone.
    function _deadOne(Tree memory t) internal {
        vm.warp(LATER);
        _refused(t.ops[1], _treeSig(t, 1), BAD_SIGNATURE);
    }

    // ------------------------------------------------------------ one bundle: revoked after validation

    /// A bundle of a stranger's own: first the account's ordinary Safe transaction, inside an operation of the stranger,
    /// then the pending leg. The EntryPoint validates both before it runs either. True if the leg's calls ran; if they did
    /// not, the leg's first call is what stopped it.
    function _strangersBundle(bytes memory ownerTx, PackedUserOperation memory leg) internal returns (bool ran) {
        uint256 count = validator.revocationsOf(address(safe));
        address stranger = address(new StrangersAccount());
        PackedUserOperation[] memory ops = new PackedUserOperation[](2);
        ops[0].sender = stranger;
        ops[0].nonce = ENTRY_POINT.getNonce(stranger, 0);
        ops[0].callData = abi.encodeCall(StrangersAccount.run, (address(safe), ownerTx));
        ops[0].accountGasLimits = bytes32((uint256(100_000) << 128) | 2_000_000);
        ops[1] = leg;
        vm.recordLogs();
        vm.startStateDiffRecording();
        vm.prank(attacker, attacker);
        ENTRY_POINT.handleOps(ops, payable(attacker));
        Vm.AccountAccess[] memory calls = vm.stopAndReturnStateDiff();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 seen;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(ENTRY_POINT) || logs[i].topics[0] != USER_OP_EVENT) continue;
            (, bool ok,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
            if (seen++ == 0) assertTrue(ok, "the owner's transaction ran");
            else ran = ok;
        }
        assertEq(seen, 2);
        if (!ran) _stoppedByItsFirstCall(calls, logs, count);
    }

    /// Safe7579 answers ExecutionFailed() for a batch that reverts and drops the reason, so the EntryPoint's event cannot
    /// name `Revoked(count, count + 1)`. The leg's own calls can: the Safe asked for the count the tree was built with, the
    /// validator read the next one and reverted, and the Safe made no call after that.
    function _stoppedByItsFirstCall(Vm.AccountAccess[] memory calls, Vm.Log[] memory logs, uint256 count) internal {
        bytes memory ask = abi.encodeCall(Safe7579MultiChainValidator.requireNotRevoked, (count));
        uint256 asked;
        for (uint256 i; i < calls.length; i++) {
            Vm.AccountAccess memory c = calls[i];
            if (asked != 0) assertNotEq(c.accessor, address(safe), "a call after the first one");
            if (c.account != address(validator) || keccak256(c.data) != keccak256(ask)) continue;
            asked++;
            assertEq(c.accessor, address(safe));
            assertTrue(c.reverted, "the first call reverted");
            assertEq(c.storageAccesses.length, 1);
            assertEq(c.storageAccesses[0].slot, keccak256(abi.encode(address(safe), uint256(1))), "revocationsOf");
            assertEq(uint256(c.storageAccesses[0].previousValue), count + 1, "the count it read");
        }
        assertEq(asked, 1, "asked once");
        vm.expectRevert(abi.encodeWithSelector(Safe7579MultiChainValidator.Revoked.selector, count, count + 1));
        vm.prank(address(safe));
        validator.requireNotRevoked(count);

        uint256 reasons;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(ENTRY_POINT) || logs[i].topics[0] != REVERT_REASON_EVENT) continue;
            (, bytes memory reason) = abi.decode(logs[i].data, (uint256, bytes));
            assertEq(reason, abi.encodeWithSignature("ExecutionFailed()"));
            reasons++;
        }
        assertEq(reasons, 1);
    }

    bytes32 constant REVERT_REASON_EVENT = keccak256("UserOperationRevertReason(bytes32,address,uint256,bytes)");

    /// One approval of `c` on this fork, by the main passkey or by the added one, with the first call the app puts in every
    /// operation or without it.
    function _leg(uint256 i, Execution memory c, bool guarded, bool byNew)
        internal
        returns (PackedUserOperation memory op)
    {
        Approval memory a = _approval(address(safe), c);
        for (uint256 k; k < 3; k++) {
            if (!guarded) a.ops[k].callData = _bare(c);
            a.ops[k].accountGasLimits = bytes32((uint256(900_000) << 128) | 1_000_000);
        }
        _tree(a);
        bytes memory sigs = byNew ? _contractSig(newSigner, _assertion(newKey, _digest(a))) : _byMain(a);
        _on(i);
        op = a.ops[i];
        op.signature = _sig(a, i, sigs);
    }

    /// The pending leg runs on its own. After `calls`, an ordinary Safe transaction in the same bundle, it does not. The
    /// same leg without its first call does, so that call is what stops it.
    function _endsAValidatedLeg(uint256 i, bytes memory calls, Execution memory c, bool byNew) internal {
        PackedUserOperation memory leg = _leg(i, c, true, byNew);
        PackedUserOperation memory bare = _leg(i, c, false, byNew);
        bytes memory ownerTx = _ownerTxBytes(address(safe), MULTISEND, _multiSend(calls), 1);
        uint256 before = vm.snapshotState();
        (bool alone,) = _send(leg, leg.signature);
        assertTrue(alone, "on its own");
        vm.revertToState(before);
        before = vm.snapshotState();
        assertTrue(_strangersBundle(ownerTx, bare), "without the call it runs");
        vm.revertToState(before);
        assertFalse(_strangersBundle(ownerTx, leg), "the leg ran after revokeAll");
    }

    /// The owner approved a start, and then stopped with an ordinary Safe transaction. Nobody can make the start run after
    /// the Stop.
    function test_aStop_endsAValidatedLeg() public {
        _aStopEndsIt(false);
    }

    /// The same with `revokeAll` first in the Stop's batch, where the app puts it (OA-35).
    function test_aStopWithRevokeAllFirst_endsAValidatedLeg() public {
        _aStopEndsIt(true);
    }

    function _aStopEndsIt(bool first) internal {
        // The registry's answer about the test policy is not what this is about.
        vm.mockCall(REGISTRY, abi.encodeWithSignature("checkForAccount(address,address)"), "");
        Session[] memory ss = _session();
        ss[0].salt = keccak256("another engine");
        Execution memory start = _call(SMART_SESSION, abi.encodeCall(ISmartSession.enableSessions, (ss)));
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes memory calls = first
                ? abi.encodePacked(_revokeAllCall(), _stopCall())
                : abi.encodePacked(_stopCall(), _revokeAllCall());
            _endsAValidatedLeg(i, calls, start, false);
            assertFalse(ISmartSession(SMART_SESSION).isPermissionEnabled(pid, address(safe)), names[i]);
            assertFalse(ISmartSession(SMART_SESSION).isPermissionEnabled(_pid(ss[0]), address(safe)), names[i]);
        }
    }

    /// The added passkey approved one more owner, and is then removed. What it signed does not run after that. An owner
    /// change that leaves `revokeAll` out does not stop it: the call knows `revokeAll` and nothing else.
    function test_anOwnerChange_endsAValidatedLeg() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            _ownerTx(address(safe), address(safe), abi.encodeCall(ISafe.addOwnerWithThreshold, (newSigner, 1)), 0);
            bytes memory remove =
                _ms(0, address(safe), abi.encodeCall(ISafeOwners.removeOwner, (address(1), newSigner, 1)));
            uint256 before = vm.snapshotState();
            PackedUserOperation memory leg = _leg(i, _addOwner(address(safe), wallet), true, true);
            assertTrue(_strangersBundle(_ownerTxBytes(address(safe), MULTISEND, _multiSend(remove), 1), leg));
            vm.revertToState(before);

            _endsAValidatedLeg(i, abi.encodePacked(remove, _revokeAllCall()), _addOwner(address(safe), wallet), true);
            assertFalse(_isOwner(newSigner) || _isOwner(wallet), names[i]);
        }
    }

    /// Without the validator the account still runs what was validated before: Safe7579 stays. The call stops that too.
    function test_anUninstall_endsAValidatedLeg() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            _endsAValidatedLeg(
                i, abi.encodePacked(_uninstallCall(), _revokeAllCall()), _addOwner(address(safe), wallet), false
            );
            assertFalse(ISafe7579(address(safe)).isModuleInstalled(1, address(validator), ""), names[i]);
            assertFalse(_isOwner(wallet), names[i]);
        }
    }
}
