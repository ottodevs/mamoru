// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {DeployMamoruActionPolicyV5} from "../script/DeployV5.s.sol";
import {DeployMamoruActionPolicyV3} from "../script/DeployV3.s.sol";
import {IModuleRegistry, IOraclePool} from "../script/Deploy.s.sol";
import {MamoruActionPolicyV5} from "../src/MamoruActionPolicyV5.sol";

/// The script's deployment is internal: this is the only place that calls it without the pins.
contract DeployV5Open is DeployMamoruActionPolicyV5 {
    function deployNow(address deployer, uint96 nonce, address guardian, Args memory a) external returns (address) {
        return _deploy(deployer, nonce, guardian, a);
    }
}

/// DeployV5.s.sol on forks of Base and Monad: V3's arguments, one `deployModule` call, the pinned address.
abstract contract DeployV5Base is Test {
    IModuleRegistry constant R = IModuleRegistry(0x000000000069E2a187AEFFb852bF3cCdC95151B2);
    DeployV5Open d;

    function _deployPinned() internal {
        d = new DeployV5Open();
        (, address want,) = d.expected(block.chainid);
        assertEq(want.code.length, 0, "nothing there before");
        bytes memory call = abi.encodeCall(
            d.deployNow, (d.PINNED_DEPLOYER(), d.PINNED_NONCE(), d.PINNED_GUARDIAN(), d.argsFor(block.chainid))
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
            (,,,, uint16 next,,) = IOraclePool(pools[i]).slot0();
            assertGe(next, d.CARDINALITY_TARGET(), "asked for");
        }

        // Only the deployer in the salt may use it.
        bytes32 uid = R.findModule(0x8177451511dE0577b911C254E9551D981C26dc72).resolverUID;
        bytes memory code = d.initCode(d.PINNED_GUARDIAN(), d.argsFor(block.chainid));
        bytes32 salt = d.saltFor(d.PINNED_DEPLOYER(), d.PINNED_NONCE() + 1);
        vm.prank(makeAddr("attacker"));
        vm.expectRevert(bytes4(0x81e69d9b)); // InvalidSalt()
        R.deployModule(salt, uid, code, "", "");

        // A second run finds everything there: no deployment, no observation bought, the same checks.
        vm.expectCall(address(R), abi.encodeWithSelector(IModuleRegistry.deployModule.selector), 0);
        vm.expectCall(pools[0], abi.encodeWithSelector(IOraclePool.increaseObservationCardinalityNext.selector), 0);
        (ok, out) = address(d).call(call);
        require(ok, "second run");
        assertEq(abi.decode(out, (address)), want);
    }
}

/// Monad runs apart (one EVM a run): forge test --match-contract DeployV5Monad --fork-url $MONAD_RPC_URL
contract DeployV5MonadTest is DeployV5Base {
    /// Raised is not grown: `verify` reads what the pool holds. WMON/USDC held 1,800 until about block 131.27M.
    function test_deployOnMonad() public {
        vm.createSelectFork(vm.envOr("MONAD_FORK_RPC_URL", string("https://rpc.monad.xyz")), 134_990_000);
        _deployPinned();
        d.verify();
        address pool = d.argsFor(143).pools[0];
        uint256 w = uint256(vm.load(pool, bytes32(0))); // slot0.observationCardinality, bits 200 to 215
        vm.store(pool, bytes32(0), bytes32(w & ~(uint256(type(uint16).max) << 200) | uint256(1_800) << 200));
        vm.expectRevert(bytes("DeployV5: a pool's ring has not grown yet: V5 refuses its entries until it does"));
        d.verify();
    }
}

contract DeployV5Test is DeployV5Base {
    function setUp() public {
        d = new DeployV5Open();
    }

    function test_argumentsAreV3s() public {
        DeployMamoruActionPolicyV3 v3 = new DeployMamoruActionPolicyV3();
        uint256[2] memory chains = [uint256(8453), 143];
        for (uint256 k; k < 2; k++) {
            DeployMamoruActionPolicyV5.Args memory a = d.argsFor(chains[k]);
            DeployMamoruActionPolicyV3.Args memory b = v3.argsFor(chains[k]);
            assertEq(
                abi.encode(a.npm, a.router, a.factory, a.vaults, a.tokenMessenger, a.burnToken, a.destinationDomain, a.pools),
                abi.encode(b.npm, b.router, b.factory, b.vaults, b.tokenMessenger, b.burnToken, b.destinationDomain, b.pools)
            );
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
            (bytes32 h, address want, bytes32 around) = d.expected(chains[k]);
            assertEq(d.surroundings(d.argsFor(chains[k])), around, "pools, resolver or vault assets moved");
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

    /// What the init code does not hold is pinned too: another pool, another vault asset, another resolver.
    function test_surroundingsArePinned() public view {
        (,, bytes32 around) = d.expected(8453);
        DeployMamoruActionPolicyV5.Args memory a = d.argsFor(8453);
        a.pools[2] = a.pools[1];
        assertTrue(d.surroundings(a) != around);
        a = d.argsFor(8453);
        a.vaultAssets[1] = address(1);
        assertTrue(d.surroundings(a) != around);
    }

    /// A run that stopped after the policy: the next one raises what is left.
    function test_goesOnAfterAPartialRun() public {
        vm.createSelectFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), 76_750_000);
        d = new DeployV5Open();
        DeployMamoruActionPolicyV5.Args memory a = d.argsFor(8453);
        bytes memory code = d.initCode(d.PINNED_GUARDIAN(), a);
        bytes32 salt = d.saltFor(d.PINNED_DEPLOYER(), d.PINNED_NONCE());
        bytes32 uid = d.RESOLVER_UID();
        vm.prank(d.PINNED_DEPLOYER());
        address policy = R.deployModule(salt, uid, code, "", "");
        // As if the stable pool had never been raised.
        uint256 w = uint256(vm.load(a.pools[0], bytes32(0)));
        w = w & ~(uint256(type(uint32).max) << 200) | uint256(1_000) << 200 | uint256(1_000) << 216;
        vm.store(a.pools[0], bytes32(0), bytes32(w));
        vm.expectRevert(bytes("DeployV5: a pool's ring has not grown yet: V5 refuses its entries until it does"));
        d.verify();
        assertEq(d.deployNow(d.PINNED_DEPLOYER(), d.PINNED_NONCE(), d.PINNED_GUARDIAN(), a), policy);
        (,,, uint16 held, uint16 next,,) = IOraclePool(a.pools[0]).slot0();
        assertEq(next, 2_000);
        assertEq(held, 1_000, "asked for, not held: this is what verify() is for");
        vm.expectRevert(bytes("DeployV5: a pool's ring has not grown yet: V5 refuses its entries until it does"));
        d.verify();
    }

    function test_deployOnBase() public {
        vm.createSelectFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), 76_750_000);
        _deployPinned();
        d.verify(); // Base's pools hold 2,000 already
    }
}
