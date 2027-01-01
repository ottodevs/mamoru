// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {AccountFixture, Counter, IEntryPoint, ISafeOwners, ISafe7579, ISmartSession} from "./AccountFixture.sol";
import {PackedUserOperation, Safe7579MultiChainValidator} from "../src/Safe7579MultiChainValidator.sol";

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
            t.ops[k] = _op(address(safe), _addOwner(address(safe), attacker));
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

    function _stopCall() internal view returns (bytes memory) {
        return _ms(0, SMART_SESSION, abi.encodeCall(ISmartSession.removeSession, (pid)));
    }

    /// An ordinary Safe transaction with these calls.
    function _ownerBatch(bytes memory calls) internal {
        _ownerTx(address(safe), MULTISEND, _multiSend(calls), 1);
    }

    // ------------------------------------------------------------ what ends it

    /// The next operation of the account ends it, whatever it is, and no guess at the next epoch helps: a counter, a hash
    /// of the old epoch, what `revokeAll` would give, or the hash with a signature the front already had.
    function test_aHiddenTree_endsWithTheNextOperation() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 epoch = validator.epochOf(address(safe));
            Tree memory first = _hiddenTree();
            bytes32[] memory guesses = new bytes32[](6);
            guesses[1] = bytes32(uint256(epoch) + 1);
            guesses[2] = keccak256(abi.encode(epoch));
            guesses[3] = keccak256(abi.encode(epoch, blockhash(block.number - 1), block.timestamp, address(safe)));
            guesses[4] = keccak256(abi.encodePacked(epoch, _treeSig(first, 0)));
            guesses[5] = keccak256(abi.encodePacked(epoch, first.sigs));
            Tree memory t = _hiddenTree(guesses);
            // What stays: until an operation or a revokeAll lands on this chain, it is good for its whole window.
            _stillAlive(t, 0);

            Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
            _on(i);
            (bool ok,) = _send(a.ops[i], _sig(a, i, _byMain(a)));
            assertTrue(ok);
            _dead(t);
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
                t.ops[k] = _op(address(safe), _single(address(counter), abi.encodeCall(Counter.ping, ())));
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
            assertNotEq(validator.epochOf(attacker), bytes32(0));
        }
    }

    // ------------------------------------------------------------ installing

    /// Signed before the account had the validator, for the epoch every account starts with. An install that calls
    /// `revokeAll` ends it; one that does not leaves it alive.
    function test_install_endsWhatWasSignedBefore() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        for (uint256 i; i < 3; i++) {
            _on(i);
            address s = _deployAccount(owners, 1, 8);
            Tree memory t;
            t.ops = new PackedUserOperation[](1);
            t.leaves = new bytes32[](1);
            t.ops[0] = _op(s, _addOwner(s, attacker));
            t.leaves[0] = validator.operationLeaf(ENTRY_POINT.getUserOpHash(t.ops[0]), bytes32(0));
            (t.validAfter, t.validUntil) = (uint48(LATER), uint48(LATER + 1 hours));
            _signTree(t);

            uint256 before = vm.snapshotState();
            _ownerTx(s, MULTISEND, _multiSend(_bareInstallCalls(s)), 1);
            vm.warp(LATER);
            (bool ok,) = _send(t.ops[0], _treeSig(t, 0));
            assertTrue(ok && ISafeOwners(s).isOwner(attacker), "a bare install leaves it alive");
            vm.revertToState(before);

            _installByOwner(s);
            vm.warp(LATER);
            _refused(t.ops[0], _treeSig(t, 0), BAD_SIGNATURE);
        }
    }

    /// Taking the validator out and putting it back keeps the epoch, so only `revokeAll` ends a pending approval.
    function test_uninstallAndReinstall() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            Tree memory t = _hiddenTree();
            _ownerBatch(
                _ms(
                    0,
                    address(safe),
                    abi.encodeWithSignature(
                        "uninstallModule(uint256,address,bytes)", 1, validator, abi.encode(address(1), bytes(""))
                    )
                )
            );
            uint256 before = vm.snapshotState();
            vm.warp(LATER);
            _refused(t.ops[0], _treeSig(t, 0), BAD_SIGNATURE);
            vm.revertToState(before);

            before = vm.snapshotState();
            _ownerBatch(_bareInstallCalls(address(safe)));
            _stillAlive(t, 0);
            vm.revertToState(before);

            _installByOwner(address(safe));
            _dead(t);
        }
    }

    // ------------------------------------------------------------ what a front can still name

    /// The limit of `revokeAll`: once the block before it is known, its epoch is too. A tree signed in that gap names it
    /// and outlives it; the next operation ends that one. This is why an operation's epoch comes from its signature.
    function test_revokeAll_canBeNamedOneBlockAhead() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes32 next = keccak256(
                abi.encode(
                    validator.epochOf(address(safe)), blockhash(block.number - 1), block.timestamp, address(safe)
                )
            );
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
            t.ops[k] = _op(address(safe), _addOwner(address(safe), attacker));
            t.ops[k].nonce += nonceAhead + k;
            t.leaves[k] = validator.operationLeaf(ENTRY_POINT.getUserOpHash(t.ops[k]), epoch);
        }
        (t.validAfter, t.validUntil) = (uint48(LATER), uint48(LATER + 1 hours));
        _signTree(t);
    }

    /// Any operation of the account, approved by the main passkey, on this chain.
    function _landOne(uint256 i) internal {
        Approval memory a = _approval(address(safe), _single(address(counter), abi.encodeCall(Counter.ping, ())));
        _on(i);
        (bool ok,) = _send(a.ops[i], _sig(a, i, _byMain(a)));
        assertTrue(ok);
    }

    /// After one more operation the second leaf has the account's nonce, and its epoch is gone.
    function _deadOne(Tree memory t) internal {
        vm.warp(LATER);
        _refused(t.ops[1], _treeSig(t, 1), BAD_SIGNATURE);
    }
}
