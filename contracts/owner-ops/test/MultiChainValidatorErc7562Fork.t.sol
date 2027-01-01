// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Vm, console2} from "forge-std/Test.sol";
import {AccountFixture} from "./AccountFixture.sol";
import {PackedUserOperation} from "../src/Safe7579MultiChainValidator.sol";

interface IAccountValidate {
    function validateUserOp(PackedUserOperation calldata op, bytes32 userOpHash, uint256 missingAccountFunds)
        external
        returns (uint256);
}

/**
 * otto/mamoru#598: would a standards-compliant public bundler take the operation, so the relayer is not the only way in?
 *
 * The checker of contracts/action-policy/test/V4Erc7562Fork.t.sol over every opcode of the account's `validateUserOp`
 * (Safe -> Safe7579 -> validator -> Safe.checkSignatures -> the owner's signer contract), called as the EntryPoint calls
 * it: OP-011 (banned opcodes), OP-012 (GAS only before a call), OP-061 (no value), STO-010 / STO-021 (storage of the
 * account, or associated with it). No bundler runs here.
 *
 *   forge test --match-path test/MultiChainValidatorErc7562Fork.t.sol -vvv \
 *     --gas-limit 9000000000000 --memory-limit 8589934592
 * (Without these flags the tests skip: the debug tracer exists only with -vvv, and the trace is analysed in the EVM.)
 */
contract MultiChainValidatorErc7562ForkTest is AccountFixture {
    address account;

    function setUp() public {
        _setUpForks();
        // One owner of each kind: the passkey in the account's setup, a passkey's own signer contract, a wallet.
        address[] memory owners = new address[](3);
        (owners[0], owners[1], owners[2]) = (SHARED_SIGNER, newSigner, wallet);
        for (uint256 i; i < 3; i++) {
            _on(i);
            account = _deployAccount(owners, 1, 7);
            _installByOwner(account);
        }
    }

    function _tracing() internal returns (bool on) {
        if (gasleft() > 100_000_000_000) {
            (on,) = address(vm).call(abi.encodeWithSignature("startDebugTraceRecording()"));
        }
        if (!on) vm.skip(true, "run with -vvv --gas-limit 9000000000000 --memory-limit 8589934592");
    }

    function _banned(uint8 op) internal pure returns (bool) {
        return (op >= 0x40 && op <= 0x45) || (op >= 0x47 && op <= 0x4a) || op == 0x31 || op == 0x32 || op == 0x3a
            || op == 0xf0 || op == 0xf5 || op == 0xff;
    }

    /// Violations of the rules above in a recorded trace; each is printed.
    function _violations(Vm.DebugStep[] memory steps) internal view returns (uint256 n) {
        bytes32[] memory bases = new bytes32[](steps.length);
        uint256 nb;
        for (uint256 i; i < steps.length; i++) {
            Vm.DebugStep memory s = steps[i];
            if (s.contractAddr == address(this)) continue;
            if (s.opcode == 0x20) {
                bytes memory m = s.memoryInput;
                if (m.length >= 32 && bytes32(m) == bytes32(uint256(uint160(account)))) bases[nb++] = keccak256(m);
                continue;
            }
            bool bad = _banned(s.opcode);
            if (s.opcode == 0x5a) {
                uint8 next = i + 1 < steps.length ? steps[i + 1].opcode : 0;
                bad = !(next == 0xf1 || next == 0xf2 || next == 0xf4 || next == 0xfa);
            }
            if (s.opcode == 0xf1 && s.stack.length > 2 && s.stack[2] != 0) bad = true;
            if ((s.opcode == 0x54 || s.opcode == 0x55) && s.contractAddr != account) {
                bad = true;
                for (uint256 k; k < nb && bad; k++) {
                    uint256 b = uint256(bases[k]);
                    if (s.stack[0] >= b && s.stack[0] - b < 128) bad = false;
                }
            }
            if (bad) {
                n++;
                console2.log("violation: contract, opcode, top of stack");
                console2.log(s.contractAddr, s.opcode, s.stack.length > 0 ? s.stack[0] : 0);
            }
        }
    }

    function _check(string memory what, uint256 kind) internal {
        Approval memory a = _approval(account, _addOwner(account, makeAddr("a fourth owner")));
        bytes32 d = _digest(a);
        bytes memory sigs = kind == 0
            ? _contractSig(SHARED_SIGNER, _assertion(mainKey, d))
            : kind == 1 ? _contractSig(newSigner, _assertion(newKey, d)) : _ecdsa(walletKey, d);
        for (uint256 i; i < 3; i++) {
            _on(i);
            a.ops[i].signature = abi.encodePacked(_proof(a, i), sigs);
            bytes32 h = ENTRY_POINT.getUserOpHash(a.ops[i]);
            bytes32 epoch = validator.epochOf(account);
            if (!_tracing()) return;
            vm.prank(address(ENTRY_POINT));
            uint256 r = IAccountValidate(account).validateUserOp(a.ops[i], h, 0);
            Vm.DebugStep[] memory steps = vm.stopAndReturnDebugTraceRecording();
            assertEq(uint160(r), 0, "validates");
            assertNotEq(validator.epochOf(account), epoch, "the epoch's write is in the trace");
            assertGt(steps.length, 1000, "a real trace");
            assertEq(_violations(steps), 0, string.concat(what, ", ", names[i]));
            console2.log(string.concat(what, ", ", names[i], ": opcodes"), steps.length);
        }
    }

    function test_sharedPasskeySigner() public {
        _check("the setup passkey", 0);
    }

    function test_factoryPasskeySigner() public {
        _check("an added passkey", 1);
    }

    function test_walletOwner() public {
        _check("a wallet", 2);
    }

    /// STO-021 allows the epoch's slot because the account exists. While an operation creates its account, STO-022 asks for
    /// a staked factory, and Safe's is not: a public bundler refuses that operation, as it already would for the storage
    /// SmartSession writes in the same setup. It goes through `handleOps`, which applies no such rule.
    function test_theSafeFactoryIsNotStaked() public {
        for (uint256 i; i < 3; i++) {
            _on(i);
            assertFalse(ENTRY_POINT.getDepositInfo(PROXY_FACTORY).staked, names[i]);
        }
    }

    /// The checker itself: a clock read and another account's slot are both caught.
    function test_theCheckerCatchesViolations() public {
        _on(0);
        Probe p = new Probe();
        if (!_tracing()) return;
        p.readsTheClock();
        assertEq(_violations(vm.stopAndReturnDebugTraceRecording()), 1);
        if (!_tracing()) return;
        counter.countOf(wallet);
        assertEq(_violations(vm.stopAndReturnDebugTraceRecording()), 1);
        if (!_tracing()) return;
        counter.countOf(account);
        assertEq(_violations(vm.stopAndReturnDebugTraceRecording()), 0);
    }
}

contract Probe {
    function readsTheClock() external view returns (uint256) {
        return block.timestamp;
    }
}
