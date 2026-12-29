// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {DeployMamoruActionPolicyV5} from "../script/DeployV5.s.sol";
import {DeployMamoruActionPolicyV3} from "../script/DeployV3.s.sol";
import {IModuleRegistry, IOraclePool} from "../script/Deploy.s.sol";
import {MamoruActionPolicyV5} from "../src/MamoruActionPolicyV5.sol";

/// DeployV5.s.sol on forks of Base and Monad: V3's arguments, one `deployModule` call, the pinned address.
abstract contract DeployV5Base is Test {
    IModuleRegistry constant R = IModuleRegistry(0x000000000069E2a187AEFFb852bF3cCdC95151B2);
    DeployMamoruActionPolicyV5 d;

    function _deployPinned() internal {
        d = new DeployMamoruActionPolicyV5();
        (, address want) = d.expected(block.chainid);
        assertEq(want.code.length, 0, "nothing there before");
        bytes memory call = abi.encodeCall(
            d.deploy, (d.PINNED_DEPLOYER(), d.PINNED_NONCE(), d.PINNED_GUARDIAN(), d.argsFor(block.chainid))
        );
        uint256 gas = gasleft();
        (bool ok, bytes memory out) = address(d).call(call);
        console2.log("  gas of the deployment and its checks:", gas - gasleft());
        require(ok, "deploy");
        address policy = abi.decode(out, (address));
        assertEq(policy, want);
        assertEq(R.findModule(policy).sender, d.PINNED_DEPLOYER());
        assertLe(policy.code.length, 24_576);
        assertEq(MamoruActionPolicyV5(policy).DEPTH().impactTicks(100), 10);
        address[] memory pools = d.argsFor(block.chainid).pools;
        for (uint256 i; i < pools.length; i++) {
            (,,, uint16 held,,,) = IOraclePool(pools[i]).slot0();
            assertGe(held, 1_800, "the pool holds the ring V5 needs");
        }
        // Only the deployer in the salt may use it.
        bytes32 uid = R.findModule(0x8177451511dE0577b911C254E9551D981C26dc72).resolverUID;
        bytes memory code = d.initCode(d.PINNED_GUARDIAN(), d.argsFor(block.chainid));
        bytes32 salt = d.saltFor(d.PINNED_DEPLOYER(), d.PINNED_NONCE() + 1);
        vm.prank(makeAddr("attacker"));
        vm.expectRevert(bytes4(0x81e69d9b)); // InvalidSalt()
        R.deployModule(salt, uid, code, "", "");
    }
}

/// Monad runs apart (one EVM a run): forge test --match-contract DeployV5Monad --fork-url $MONAD_RPC_URL
contract DeployV5MonadTest is DeployV5Base {
    function test_deployOnMonad() public {
        vm.createSelectFork(vm.envOr("MONAD_FORK_RPC_URL", string("https://rpc.monad.xyz")), 134_990_000);
        _deployPinned();
    }
}

contract DeployV5Test is DeployV5Base {
    function setUp() public {
        d = new DeployMamoruActionPolicyV5();
    }

    function test_argumentsAreV3s() public {
        DeployMamoruActionPolicyV3 v3 = new DeployMamoruActionPolicyV3();
        uint256[2] memory chains = [uint256(8453), 143];
        for (uint256 k; k < 2; k++) {
            assertEq(abi.encode(d.argsFor(chains[k])), abi.encode(v3.argsFor(chains[k])));
        }
        assertEq(d.PINNED_DEPLOYER(), v3.PINNED_DEPLOYER());
        assertEq(d.PINNED_GUARDIAN(), v3.PINNED_GUARDIAN());
        vm.expectRevert(bytes("DeployV5: Base (8453) or Monad (143) only"));
        d.argsFor(1);
    }

    /// Fails when the creation code (its metadata hash: any source or compiler-setting change), the per-chain arguments,
    /// the pinned guardian, deployer or nonce change the predicted address of either chain.
    function test_pinnedAddressesHold() public view {
        uint256[2] memory chains = [uint256(8453), 143];
        for (uint256 k; k < 2; k++) {
            (bytes32 h, address want) = d.expected(chains[k]);
            bytes32 got = keccak256(d.initCode(d.PINNED_GUARDIAN(), d.argsFor(chains[k])));
            assertEq(got, h, "init code hash moved: re-pin deliberately");
            assertEq(d.predict(d.PINNED_DEPLOYER(), d.PINNED_NONCE(), got), want);
            assertEq(d.checkPinned(chains[k], d.PINNED_DEPLOYER(), d.PINNED_GUARDIAN(), d.PINNED_NONCE()), want);
        }
    }

    function test_unpinnedInputsRefused() public {
        (address dep, address g, uint96 n) = (d.PINNED_DEPLOYER(), d.PINNED_GUARDIAN(), d.PINNED_NONCE());
        vm.expectRevert(bytes("DeployV5: not pinned"));
        d.checkPinned(143, dep, makeAddr("guardian"), n);
        vm.expectRevert(bytes("DeployV5: not pinned"));
        d.checkPinned(143, makeAddr("deployer"), g, n);
        vm.expectRevert(bytes("DeployV5: not pinned"));
        d.checkPinned(143, dep, g, n + 1);
    }

    function test_deployOnBase() public {
        vm.createSelectFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), 76_750_000);
        _deployPinned();
    }
}
