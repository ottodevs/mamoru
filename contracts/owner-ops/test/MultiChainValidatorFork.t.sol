// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {console2} from "forge-std/Test.sol";
import {
    AccountFixture,
    Counter,
    IEntryPoint,
    ISafeOwners,
    ISafe7579,
    ISmartSession,
    ModuleInit
} from "./AccountFixture.sol";
import {PackedUserOperation} from "../src/Safe7579MultiChainValidator.sol";
import {ISafe, IProxyFactory, IModuleRegistry, AttestationRequest} from "./OwnerCheckFork.t.sol";

interface IRegistryReads {
    function findTrustedAttesters(address smartAccount) external view returns (address[] memory);
}

/**
 * otto/mamoru#598, spec 017: one approval, three chains, through the deployed Safe7579 and EntryPoint v0.7.
 *
 *   ./install.sh
 *   forge test --isolate --match-path test/MultiChainValidatorFork.t.sol -vv
 * (--isolate: each call is its own transaction, so the gas figures are cold and include the intrinsic gas.)
 * RPCs: BASE_FORK_RPC_URL, MONAD_FORK_RPC_URL, ETHEREUM_FORK_RPC_URL (public archive endpoints by default).
 */
contract MultiChainValidatorForkTest is AccountFixture {
    function setUp() public {
        _setUpForks();
    }

    // ------------------------------------------------------------ one approval, every chain

    function test_onePasskeyApproval_addsASigner() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        _everywhere(a, _byMain(a), "add a signer with a passkey");
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertTrue(_isOwner(newSigner) && _isOwner(SHARED_SIGNER), names[i]);
            assertEq(safe.getThreshold(), 1);
        }
    }

    /// The new passkey approves from the moment it is an owner, and the removed one stops at the same moment: no list of
    /// keys here has to follow.
    function test_onePasskeyApproval_removesASigner() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        _everywhere(a, _byMain(a), "");
        // getOwners() is [new, main], so the one before main is the new signer.
        a = _approval(
            address(safe),
            _single(address(safe), abi.encodeCall(ISafeOwners.removeOwner, (newSigner, SHARED_SIGNER, 1)))
        );
        _everywhere(a, _contractSig(newSigner, _assertion(newKey, _digest(a))), "remove a signer with a passkey");
        a = _approval(address(safe), _addOwner(address(safe), wallet));
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertFalse(_isOwner(SHARED_SIGNER), names[i]);
            _refused(a.ops[i], _sig(a, i, _byMain(a)), BAD_SIGNATURE);
        }
    }

    function test_oneWalletSignature_addsAndRemoves() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), wallet));
        _everywhere(a, _byMain(a), "");
        a = _approval(address(safe), _addOwner(address(safe), newSigner));
        _everywhere(a, _ecdsa(walletKey, _digest(a)), "add a signer with a wallet");
        // [new, wallet, main]
        a = _approval(
            address(safe), _single(address(safe), abi.encodeCall(ISafeOwners.removeOwner, (wallet, SHARED_SIGNER, 1)))
        );
        _everywhere(a, _ecdsa(walletKey, _digest(a)), "remove a signer with a wallet");
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertFalse(_isOwner(SHARED_SIGNER), names[i]);
            assertTrue(_isOwner(newSigner) && _isOwner(wallet), names[i]);
        }
    }

    /// Threshold 2: one signature is refused, both pass, and the same owner twice is refused.
    function test_thresholdTwo() public {
        Approval memory a =
            _approval(address(safe), _single(address(safe), abi.encodeCall(ISafe.addOwnerWithThreshold, (wallet, 2))));
        _everywhere(a, _byMain(a), "");
        a = _approval(
            address(safe), _single(address(safe), abi.encodeCall(ISafe.addOwnerWithThreshold, (newSigner, 2)))
        );
        bytes memory passkey = _assertion(mainKey, _digest(a));
        bytes memory ecdsa = _ecdsa(walletKey, _digest(a));
        bytes memory slot = abi.encodePacked(bytes32(uint256(uint160(SHARED_SIGNER))), uint256(130), uint8(0));
        bytes memory tail = abi.encodePacked(passkey.length, passkey);
        bytes memory both =
            wallet < SHARED_SIGNER ? abi.encodePacked(ecdsa, slot, tail) : abi.encodePacked(slot, ecdsa, tail);
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(a.ops[i], _sig(a, i, ecdsa), BAD_SIGNATURE);
            _refused(a.ops[i], _sig(a, i, _contractSig(SHARED_SIGNER, passkey)), BAD_SIGNATURE);
            _refused(a.ops[i], _sig(a, i, abi.encodePacked(ecdsa, ecdsa)), BAD_SIGNATURE);
        }
        _everywhere(a, both, "add a signer, threshold 2");
    }

    /// Threshold 2 with two passkeys: two contract signatures, one after the other in the order of their slots. Any other
    /// place for the second one is refused, and so are the two swapped.
    function test_thresholdTwo_twoPasskeys() public {
        Approval memory a = _approval(
            address(safe), _single(address(safe), abi.encodeCall(ISafe.addOwnerWithThreshold, (newSigner, 2)))
        );
        _everywhere(a, _byMain(a), "");
        a = _approval(address(safe), _single(address(safe), abi.encodeCall(ISafe.addOwnerWithThreshold, (wallet, 2))));
        bool mainFirst = SHARED_SIGNER < newSigner;
        (address lo, address hi) = mainFirst ? (SHARED_SIGNER, newSigner) : (newSigner, SHARED_SIGNER);
        bytes memory one = _assertion(mainFirst ? mainKey : newKey, _digest(a));
        bytes memory two = _assertion(mainFirst ? newKey : mainKey, _digest(a));
        uint256 second = 130 + 32 + one.length;
        bytes memory good = abi.encodePacked(_slot(lo, 130), _slot(hi, second), one.length, one, two.length, two);
        bytes memory gap =
            abi.encodePacked(_slot(lo, 130), _slot(hi, second + 32), one.length, one, two.length + 32, two.length, two);
        bytes memory swapped =
            abi.encodePacked(_slot(lo, 130 + 32 + two.length), _slot(hi, 130), two.length, two, one.length, one);
        bytes memory longer = abi.encodePacked(good, uint8(0));
        _safeTakesItAndWeDoNot(a, gap);
        _safeTakesItAndWeDoNot(a, swapped);
        _safeTakesItAndWeDoNot(a, longer);
        _everywhere(a, good, "add a signer, two passkeys");
    }

    function _slot(address owner, uint256 at) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes32(uint256(uint160(owner))), at, uint8(0));
    }

    /// Different work on each chain under one approval: here a chain that only raises its nonce.
    function test_oneApproval_differentOperations() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        a.ops[2].callData = _single(address(counter), abi.encodeCall(Counter.ping, ()));
        _tree(a);
        _everywhere(a, _byMain(a), "");
        assertEq(counter.countOf(address(safe)), 1);
        assertFalse(_isOwner(newSigner));
    }

    // ------------------------------------------------------------ beside the sessions

    function test_sessionsKeepWorking() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertTrue(ISmartSession(SMART_SESSION).isPermissionEnabled(pid, address(safe)));
            (PackedUserOperation memory op, bytes memory sig) = _sessionOp(address(safe));
            (bool ok,) = _send(op, sig);
            assertTrue(ok);
            (ok,) = _send(a.ops[i], _sig(a, i, sigs));
            assertTrue(ok);
            (op, sig) = _sessionOp(address(safe));
            (ok,) = _send(op, sig);
            assertTrue(ok);
            assertEq(counter.countOf(address(safe)), 2, names[i]);
        }
    }

    /// Stop on every chain with one approval: the session is gone on the three and its key moves nothing.
    function test_onePasskeyApproval_stopsTheSession() public {
        Approval memory a =
            _approval(address(safe), _single(SMART_SESSION, abi.encodeCall(ISmartSession.removeSession, (pid))));
        _everywhere(a, _byMain(a), "stop the session with a passkey");
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertFalse(ISmartSession(SMART_SESSION).isPermissionEnabled(pid, address(safe)), names[i]);
            (PackedUserOperation memory op, bytes memory sig) = _sessionOp(address(safe));
            op.signature = sig;
            PackedUserOperation[] memory ops = new PackedUserOperation[](1);
            ops[0] = op;
            // SmartSession reverts on an unknown permission; Safe7579 answers ExecutionFailed().
            vm.expectRevert(
                abi.encodeWithSelector(
                    IEntryPoint.FailedOpWithRevert.selector,
                    0,
                    "AA23 reverted",
                    abi.encodeWithSignature("ExecutionFailed()")
                )
            );
            vm.prank(relayer, relayer);
            ENTRY_POINT.handleOps(ops, payable(relayer));
        }
    }

    /// The session key owns nothing: its signature, in either form, is not an approval.
    function test_sessionKeyCannotApprove() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), vm.addr(sessionKey)));
        bytes memory sigs = _ecdsa(sessionKey, _digest(a));
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
            bytes32 eth = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", a.leaf[i]));
            _refused(a.ops[i], abi.encodePacked(bytes1(0), pid, _ecdsa(sessionKey, eth)), BAD_SIGNATURE);
        }
    }

    /// An approval never signs a message for the account (ERC-1271), even with the owner's valid signature over the hash.
    function test_neverSignsMessages() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes32 h = _digest(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes memory data = abi.encodePacked(address(validator), _sig(a, i, _byMain(a)));
            assertEq(ISafe7579(address(safe)).isValidSignature(h, data), bytes4(0xffffffff));
        }
    }

    // ------------------------------------------------------------ refusals

    function test_refuses_anotherChainsOperation() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            uint256 other = (i + 1) % 3;
            // The operations are equal but for the chain: each proof is good on its own chain only.
            _refused(a.ops[other], _sig(a, other, sigs), BAD_SIGNATURE);
        }
    }

    function test_refuses_anOperationOutsideTheTree() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            PackedUserOperation memory op = _op(address(safe), _addOwner(address(safe), makeAddr("attacker")));
            _refused(op, _sig(a, i, sigs), BAD_SIGNATURE);
            op = _op(address(safe), a.ops[i].callData);
            op.accountGasLimits = bytes32((uint256(900_000) << 128) | 399_999);
            _refused(op, _sig(a, i, sigs), BAD_SIGNATURE);
            op = _op(address(safe), a.ops[i].callData);
            op.gasFees = bytes32(uint256(1)); // a fee the owner did not sign
            vm.deal(address(safe), 1 ether);
            _refused(op, _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    function test_refuses_aTamperedProofOrWindow() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            bytes memory sig = _sig(a, i, sigs);
            sig[20] = ~sig[20]; // a byte of the first sibling
            _refused(a.ops[i], sig, BAD_SIGNATURE);
            sig = _sig(a, i, sigs);
            sig[12] = bytes1(uint8(sig[12]) ^ 1); // the last byte of validUntil
            _refused(a.ops[i], sig, BAD_SIGNATURE);
            sig = _sig(a, i, sigs);
            sig[0] = bytes1(uint8(sig[0]) - 1); // one level less: the rest of the proof reads as signatures
            _refused(a.ops[i], sig, BAD_SIGNATURE);
        }
    }

    function test_refuses_aReplay() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        _everywhere(a, sigs, "");
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(a.ops[i], _sig(a, i, sigs), "AA25 invalid account nonce");
            a.ops[i].nonce++;
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    function test_refuses_aKeyThatIsNotAnOwner() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(a.ops[i], _sig(a, i, _ecdsa(walletKey, _digest(a))), BAD_SIGNATURE);
            _refused(a.ops[i], _sig(a, i, _contractSig(newSigner, _assertion(newKey, _digest(a)))), BAD_SIGNATURE);
            _refused(a.ops[i], _sig(a, i, _contractSig(SHARED_SIGNER, _assertion(newKey, _digest(a)))), BAD_SIGNATURE);
        }
    }

    function test_refuses_outsideTheWindow() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            vm.warp(a.validAfter - 1);
            _refused(a.ops[i], _sig(a, i, sigs), "AA22 expired or not due");
            vm.warp(a.validUntil + 1);
            _refused(a.ops[i], _sig(a, i, sigs), "AA22 expired or not due");
        }
    }

    /// Both ends are inside (the EntryPoint compares with < and >), and a window of exactly a day is allowed.
    function test_theEdgesOfTheWindow() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        a.validUntil = a.validAfter + 1 days;
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            for (uint256 end; end < 2; end++) {
                _on(i);
                uint256 before = vm.snapshotState();
                vm.warp(end == 0 ? a.validAfter : a.validUntil);
                (bool ok,) = _send(a.ops[i], _sig(a, i, sigs));
                assertTrue(ok, names[i]);
                vm.revertToState(before);
            }
        }
    }

    /// Signed by the owner, and still refused: "forever" (0), a window over a day, and one that ends before it starts.
    function test_refuses_aWindowThatIsNotBounded() public {
        for (uint256 k; k < 3; k++) {
            Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
            a.validUntil = k == 0 ? 0 : k == 1 ? a.validAfter + 1 days + 1 : a.validAfter - 1;
            bytes memory sigs = _byMain(a);
            for (uint256 i; i < 3; i++) {
                _on(i);
                _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
            }
        }
    }

    /// Two accounts of the same owner: an approval names one of them.
    function test_refuses_anotherAccountOfTheSameOwner() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        address twin;
        for (uint256 i; i < 3; i++) {
            _on(i);
            twin = _deployAccount(owners, 1, 1);
            _installByOwner(twin);
        }
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            a.ops[i].sender = twin;
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    function test_refuses_malformedSignatures_withoutARevert() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory good = _byMain(a);
        bytes32 d = _digest(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(a.ops[i], "", BAD_SIGNATURE);
            _refused(a.ops[i], hex"00", BAD_SIGNATURE);
            _refused(a.ops[i], _proof(a, i), BAD_SIGNATURE);
            _refused(
                a.ops[i],
                abi.encodePacked(uint8(11), a.validAfter, a.validUntil, new bytes(11 * 32), good),
                BAD_SIGNATURE
            );
            _refused(a.ops[i], _sig(a, i, abi.encodePacked(good, uint8(0))), BAD_SIGNATURE); // padded
            // An approved hash the Safe itself would take (v 1).
            vm.prank(SHARED_SIGNER);
            safe.approveHash(d);
            _refused(
                a.ops[i],
                _sig(a, i, abi.encodePacked(bytes32(uint256(uint160(SHARED_SIGNER))), bytes32(0), uint8(1))),
                BAD_SIGNATURE
            );
        }
    }

    /// Every chain refuses what the owner did sign, when the contract's own bounds do not allow it.
    function _everywhereRefused(Approval memory a) internal {
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    /// From 0 to 0 is no window at all to this contract and "forever" to the EntryPoint.
    function test_refuses_aSignedForever() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        (a.validAfter, a.validUntil) = (0, 0);
        _everywhereRefused(a);
    }

    /// Ten levels pass and eleven do not, both with the owner's signature over the real root.
    function test_proofDepth() public {
        for (uint256 i; i < 3; i++) {
            Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
            _on(i);
            bytes memory proof;
            bytes32 root = a.leaf[i];
            for (uint256 level; level < 11; level++) {
                if (level == 10) a.root = root;
                bytes32 sibling = keccak256(abi.encode(level));
                root = _hash(root, sibling);
                proof = abi.encodePacked(proof, sibling);
            }
            bytes32 tenRoot = a.root;
            a.root = root;
            bytes memory head = abi.encodePacked(a.validAfter, a.validUntil);
            _refused(a.ops[i], abi.encodePacked(uint8(11), head, proof, _byMain(a)), BAD_SIGNATURE);
            // A proof cut short is a refusal too, not a revert.
            _refused(a.ops[i], abi.encodePacked(uint8(10), head, a.leaf[0]), BAD_SIGNATURE);
            a.root = tenRoot;
            assembly {
                mstore(proof, 320)
            }
            (bool ok,) = _send(a.ops[i], abi.encodePacked(uint8(10), head, proof, _byMain(a)));
            assertTrue(ok, names[i]);
        }
    }

    /// The Safe reads a contract signature wherever its slot points, so it takes this one: the real signature sits inside
    /// an outer one that adds up. Here it has one place only, or anyone could add bytes around it.
    function test_refuses_aSignatureInsideAnother() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory passkey = _assertion(mainKey, _digest(a));
        bytes memory nested = abi.encodePacked(
            bytes32(uint256(uint160(SHARED_SIGNER))),
            uint256(97),
            uint8(0),
            passkey.length + 32,
            passkey.length,
            passkey
        );
        _safeTakesItAndWeDoNot(a, nested);
    }

    /// Called directly, outside the EntryPoint, by two accounts of the same owner that still have the epoch every account
    /// starts with: the operation's account and the caller must be the same Safe. And a refusal is a value, never a revert.
    function test_refuses_aCallerThatIsNotTheAccount() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        for (uint256 i; i < 3; i++) {
            _on(i);
            address account = _deployAccount(owners, 1, 1);
            address twin = _deployAccount(owners, 1, 9);
            assertEq(validator.epochOf(account), validator.epochOf(twin));
            Tree memory t;
            t.ops = new PackedUserOperation[](1);
            t.leaves = new bytes32[](1);
            t.ops[0] = _op(account, _addOwner(account, newSigner));
            t.leaves[0] = _leaf(t.ops[0]);
            (t.validAfter, t.validUntil) = (uint48(CLOCK), uint48(CLOCK + 1 hours));
            _signTree(t);
            t.ops[0].signature = _treeSig(t, 0);
            bytes32 h = ENTRY_POINT.getUserOpHash(t.ops[0]);
            vm.prank(twin);
            assertEq(validator.validateUserOp(t.ops[0], h), 1);
            vm.prank(account);
            uint256 r = validator.validateUserOp(t.ops[0], h);
            assertEq(r, (uint256(t.validAfter) << 208) | (uint256(t.validUntil) << 160));
        }
    }

    /// Safe7579 routes by the nonce, so this never happens through it: an operation with another validator's nonce, signed
    /// by the owner, is refused by the contract itself.
    function test_refuses_anotherValidatorsNonce() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        for (uint256 i; i < 3; i++) {
            a.ops[i].nonce = uint256(uint160(SMART_SESSION)) << 96;
        }
        _tree(a);
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            a.ops[i].signature = _sig(a, i, sigs);
            bytes32 h = ENTRY_POINT.getUserOpHash(a.ops[i]);
            vm.prank(address(safe));
            assertEq(validator.validateUserOp(a.ops[i], h), 1);
        }
    }

    /// A wallet's eth_sign (v 31 or 32) over the digest: the Safe takes it, an approval does not.
    function test_refuses_ethSign() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), wallet));
        _everywhere(a, _byMain(a), "");
        a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sig =
            _ecdsa(walletKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", _digest(a))));
        sig[64] = bytes1(uint8(sig[64]) + 4);
        _safeTakesItAndWeDoNot(a, sig);
    }

    /// The Safe reads the owner of a contract signature from the low 160 bits and ignores the rest. Here the rest is zero.
    function test_refuses_bitsAboveTheOwner() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        sigs[0] = 0x01;
        _safeTakesItAndWeDoNot(a, sigs);
    }

    function _safeTakesItAndWeDoNot(Approval memory a, bytes memory sigs) internal {
        bytes memory preimage = validator.approvalPreimage(a.root, a.validAfter, a.validUntil);
        for (uint256 i; i < 3; i++) {
            _on(i);
            safe.checkSignatures(keccak256(preimage), preimage, sigs);
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    // ------------------------------------------------------------ one order: what voids a pending approval

    function test_onlyLaneZero() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
            for (uint256 k; k < 3; k++) {
                a.ops[k].nonce |= uint256(1) << 64;
            }
            _tree(a);
            bytes memory sigs = _byMain(a);
            _on(i);
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    /// Two approvals with the same nonce: whichever lands first voids the other.
    function test_aLaterApprovalVoidsAPendingOne() public {
        Approval memory pending = _approval(address(safe), _addOwner(address(safe), wallet));
        bytes memory pendingSigs = _byMain(pending);
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        _everywhere(a, _byMain(a), "");
        for (uint256 i; i < 3; i++) {
            _on(i);
            _refused(pending.ops[i], _sig(pending, i, pendingSigs), "AA25 invalid account nonce");
        }
    }

    /// A passkey removed by an ordinary Safe transaction (or a recovery) leaves no approval behind it.
    function test_ownerRemovedElsewhere_pendingApprovalIsVoid() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        _everywhere(a, _byMain(a), "");
        a = _approval(address(safe), _addOwner(address(safe), wallet));
        bytes memory sigs = _contractSig(newSigner, _assertion(newKey, _digest(a)));
        for (uint256 i; i < 3; i++) {
            _on(i);
            _ownerTx(
                address(safe), address(safe), abi.encodeCall(ISafeOwners.removeOwner, (address(1), newSigner, 1)), 0
            );
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
        }
    }

    // ------------------------------------------------------------ who pays, and who may send

    /// With no fee in the operation the account pays nothing and needs no deposit: the sender of handleOps pays the gas.
    function test_theSenderPaysTheGas() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            vm.deal(address(safe), 1 ether);
            (bool ok,) = _send(a.ops[i], _sig(a, i, sigs));
            assertTrue(ok);
            assertEq(address(safe).balance, 1 ether, names[i]);
            assertEq(ENTRY_POINT.balanceOf(address(safe)), 0, names[i]);
        }
    }

    /// Mamoru off: a stranger sends the same signed bytes.
    function test_anyoneMaySend() public {
        relayer = makeAddr("stranger");
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        _everywhere(a, _byMain(a), "");
    }

    /// A sender that gives too little gas cannot spend the nonce: the whole transaction reverts.
    function test_aStarvedCallSpendsNothing() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            PackedUserOperation[] memory ops = new PackedUserOperation[](1);
            ops[0] = a.ops[i];
            ops[0].signature = _sig(a, i, sigs);
            uint256 refused;
            uint256 before = vm.snapshotState();
            for (uint256 gasGiven = 60_000; gasGiven <= 900_000; gasGiven += 10_000) {
                vm.prank(relayer, relayer);
                (bool sent,) = address(ENTRY_POINT).call{gas: gasGiven}(
                    abi.encodeCall(IEntryPoint.handleOps, (ops, payable(relayer)))
                );
                assertEq(sent, _isOwner(newSigner), "sent if and only if done");
                if (!sent) {
                    refused++;
                    assertEq(ENTRY_POINT.getNonce(address(safe), uint192(ops[0].nonce >> 64)), ops[0].nonce);
                }
                vm.revertToState(before);
                before = vm.snapshotState();
            }
            assertTrue(refused > 10 && refused < 84, "the sweep crosses the limit");
            (bool ok,) = _send(a.ops[i], _sig(a, i, sigs));
            assertTrue(ok, names[i]);
        }
    }

    /// What the EntryPoint does and spec 017's module would not: an operation that validates and then fails has spent its
    /// nonce. Nothing changed in the account, and it takes a new approval.
    function test_aFailedExecutionSpendsTheApproval() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), SHARED_SIGNER)); // already an owner: GS204
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            (bool ok,) = _send(a.ops[i], _sig(a, i, sigs));
            assertFalse(ok, names[i]);
            assertEq(safe.getOwners().length, 1);
            _refused(a.ops[i], _sig(a, i, sigs), "AA25 invalid account nonce");
        }
    }

    // ------------------------------------------------------------ getting the validator into an account

    /// An existing account: one owner transaction, and the account's registry, attesters and threshold are the ones it had.
    function test_install_keepsTheRegistryAsItWas() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        for (uint256 i; i < 3; i++) {
            _on(i);
            address s = _deployAccount(owners, 1, 6);
            // Every slot the registry reads to decide for this account: its attesters and their threshold.
            vm.record();
            IModuleRegistry(REGISTRY).checkForAccount(s, SMART_SESSION, 1);
            (bytes32[] memory slots,) = vm.accesses(REGISTRY);
            bytes32[] memory was = new bytes32[](slots.length);
            for (uint256 k; k < slots.length; k++) {
                was[k] = vm.load(REGISTRY, slots[k]);
            }
            address[] memory attesters = IRegistryReads(REGISTRY).findTrustedAttesters(s);
            assertEq(attesters, _rhinestone());
            assertEq(_registryOf(s), REGISTRY);

            _installByOwner(s);

            assertTrue(ISafe7579(s).isModuleInstalled(1, address(validator), ""));
            assertTrue(ISafe7579(s).isModuleInstalled(1, SMART_SESSION, ""));
            assertTrue(validator.isInitialized(s));
            assertEq(_registryOf(s), REGISTRY);
            assertEq(IRegistryReads(REGISTRY).findTrustedAttesters(s), attesters);
            for (uint256 k; k < slots.length; k++) {
                assertEq(vm.load(REGISTRY, slots[k]), was[k], names[i]);
            }
            _refusesAnUnknownModule(s);
        }
    }

    /// Safe7579 keeps each account's registry in a mapping without a getter: found by its value, then read by its slot.
    function _registryOf(address account) internal view returns (address) {
        for (uint256 slot; slot < 32; slot++) {
            if (address(uint160(uint256(vm.load(SAFE7579, keccak256(abi.encode(address(safe), slot)))))) == REGISTRY) {
                return address(uint160(uint256(vm.load(SAFE7579, keccak256(abi.encode(account, slot))))));
            }
        }
        revert("registry slot");
    }

    function _refusesAnUnknownModule(address account) internal {
        vm.prank(account);
        vm.expectRevert(IModuleRegistry.InsufficientAttestations.selector);
        ISafe7579(account).installModule(1, address(policy), "");
    }

    /// The other way in, the one the engine's policies use today: register the module, trust the Safe itself, self-attest,
    /// install. It works, and it depends on the registry's resolver, which a third party can change.
    function test_install_withASelfAttestation() public {
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        for (uint256 i; i < 3; i++) {
            _on(i);
            address s = _deployAccount(owners, 1, 2);
            bytes32 resolver = IModuleRegistry(REGISTRY).findModule(SMART_SESSION).resolverUID;
            (bool ok,) = REGISTRY.call(
                abi.encodeWithSignature("registerModule(bytes32,address,bytes,bytes)", resolver, validator, "", "")
            );
            assertTrue(ok, "register");
            address[] memory trusted = new address[](2);
            (trusted[0], trusted[1]) = RHINESTONE < s ? (RHINESTONE, s) : (s, RHINESTONE);
            AttestationRequest[] memory r = new AttestationRequest[](1);
            r[0] = AttestationRequest(address(validator), 0, "", new uint256[](1));
            r[0].moduleTypes[0] = 1;
            _ownerTx(
                s,
                MULTISEND,
                _multiSend(
                    abi.encodePacked(
                        _ms(0, REGISTRY, abi.encodeCall(IModuleRegistry.trustAttesters, (1, trusted))),
                        _ms(0, REGISTRY, abi.encodeCall(IModuleRegistry.attest, (SCHEMA_, r))),
                        _ms(0, s, abi.encodeCall(ISafe7579.installModule, (1, address(validator), "")))
                    )
                ),
                1
            );
            assertTrue(ISafe7579(s).isModuleInstalled(1, address(validator), ""), names[i]);
        }
    }

    bytes32 constant SCHEMA_ = 0x93d46fcca4ef7d66a413c7bde08bb1ff14bacbd04c4069bb24cd7c21729d7bf1;

    /// Today's launchpad setup cannot carry it: the Rhinestone attester does not know it, so the Safe is not created.
    function test_install_notThroughTodaysLaunchpadSetup() public {
        ModuleInit[] memory validators = new ModuleInit[](1);
        validators[0] = ModuleInit(address(validator), "");
        ModuleInit[] memory none = new ModuleInit[](0);
        bytes memory launch = abi.encodeWithSignature(
            "addSafe7579(address,(address,bytes)[],(address,bytes)[],(address,bytes)[],(address,bytes)[],address[],uint8)",
            SAFE7579,
            validators,
            none,
            none,
            none,
            _rhinestone(),
            uint8(1)
        );
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        bytes memory init = _initializer(owners, 1, LAUNCHPAD, launch);
        for (uint256 i; i < 3; i++) {
            _on(i);
            // The reason, which the Safe and its factory drop on the way out.
            vm.expectRevert(IModuleRegistry.InsufficientAttestations.selector);
            IModuleRegistry(REGISTRY).checkForAccount(address(safe), address(validator), 1);
            vm.expectRevert(bytes(""));
            IProxyFactory(PROXY_FACTORY).createProxyWithNonce(SAFE_L2, init, 3);
        }
    }

    /// A new account with the validator in its setup: it exists on Base only, and one approval creates it on the other two
    /// chains (the operation's initCode) and adds the signer on all three.
    function test_newAccount_oneApprovalDeploysAndAddsASigner() public {
        bytes memory create = abi.encodeCall(IProxyFactory.createProxyWithNonce, (SAFE_L2, _newAccountInitializer(), 4));
        _on(0);
        (, bytes memory ret) = PROXY_FACTORY.call(create);
        address s = abi.decode(ret, (address));
        Approval memory a = _approval(s, _addOwner(s, newSigner));
        for (uint256 i = 1; i < 3; i++) {
            a.ops[i].initCode = abi.encodePacked(PROXY_FACTORY, create);
            a.ops[i].accountGasLimits = bytes32((uint256(2_000_000) << 128) | 400_000);
        }
        _tree(a);
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertEq(s.code.length != 0, i == 0);
            (bool ok, uint256 gasUsed) = _send(a.ops[i], _sig(a, i, sigs));
            assertTrue(ok, names[i]);
            assertTrue(ISafeOwners(s).isOwner(newSigner), names[i]);
            assertTrue(ISmartSession(SMART_SESSION).isPermissionEnabled(pid, s), names[i]);
            // The setup turned the registry on again after the two modules went in.
            assertEq(_registryOf(s), REGISTRY);
            assertEq(IRegistryReads(REGISTRY).findTrustedAttesters(s), _rhinestone());
            _refusesAnUnknownModule(s);
            console2.log(
                string.concat(i == 0 ? "add a signer, " : "create the account and add a signer, ", names[i], ":"),
                gasUsed
            );
        }
    }

    /// The owner takes the validator out with an ordinary transaction, Mamoru off; approvals stop and sessions go on.
    function test_uninstall() public {
        Approval memory a = _approval(address(safe), _addOwner(address(safe), newSigner));
        bytes memory sigs = _byMain(a);
        for (uint256 i; i < 3; i++) {
            _on(i);
            // Newest first in Safe7579's list: the one before it is the sentinel.
            _ownerTx(
                address(safe),
                address(safe),
                abi.encodeWithSignature(
                    "uninstallModule(uint256,address,bytes)", 1, validator, abi.encode(address(1), bytes(""))
                ),
                0
            );
            assertFalse(ISafe7579(address(safe)).isModuleInstalled(1, address(validator), ""));
            _refused(a.ops[i], _sig(a, i, sigs), BAD_SIGNATURE);
            (PackedUserOperation memory op, bytes memory sig) = _sessionOp(address(safe));
            (bool ok,) = _send(op, sig);
            assertTrue(ok, names[i]);
        }
    }

    // ------------------------------------------------------------ what it costs beside today's path

    function test_gas_besideTodaysPath() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            _ownerTx(address(safe), address(safe), abi.encodeCall(ISafe.addOwnerWithThreshold, (newSigner, 1)), 0);
            console2.log(
                string.concat("today, one Safe transaction per chain, ", names[i], ":"), vm.lastCallGas().gasTotalUsed
            );
            address[] memory owners = new address[](1);
            owners[0] = SHARED_SIGNER;
            address s = _deployAccount(owners, 1, 5);
            _installByOwner(s);
            console2.log(
                string.concat("install the validator in an existing account, ", names[i], ":"),
                vm.lastCallGas().gasTotalUsed
            );
        }
    }
}
