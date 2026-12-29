// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {TickMath} from "@uniswap/v3-core/contracts/libraries/TickMath.sol";
import {MamoruActionPolicyV3} from "../src/MamoruActionPolicyV3.sol";
import {MamoruActionPolicyV5} from "../src/MamoruActionPolicyV5.sol";
import {V5Token} from "./V5DepthFork.t.sol";
import {
    BaseV3Fixture,
    IEntryPoint,
    IERC20,
    IRouter,
    PackedUserOperation,
    Session,
    MintParams,
    ExactInputSingleParams,
    V3SetupUserOpsBase,
    V3SetupGasMonad,
    V3SetupModeBase,
    IPool,
    INPMView,
    IPolicyDirect,
    CollectParams,
    DecreaseLiquidityParams
} from "./V3SetupFork.t.sol";
import {Vm, console2} from "forge-std/Test.sol";

// otto/mamoru#410: V3's setup-mode suites against MamoruActionPolicyV5: grants enabled inside the Safe setup, then real
// userOps through the EntryPoint under the caps of MamoruGasPolicy (3M verification gas), on the real depth of the pools.

function v5Artifact() pure returns (string memory) {
    return "MamoruActionPolicyV5.sol:MamoruActionPolicyV5";
}

contract V5SetupUserOpsBase is V3SetupUserOpsBase {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }
}

contract V5SetupGasMonad is V3SetupGasMonad {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }
}

contract V5SetupModeBase is V3SetupModeBase {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }

    /// V5: a daily budget over anything the pool holds is accepted both ways, and a swap within the bound passes.
    function test_setupModeDefersM5ToFirstUse() public override {
        Pool memory p = _eth();
        p.perWindow = type(uint128).max / 2;
        p.total = type(uint128).max / 2;
        _init(bytes32(uint256(1)), abi.encode(uint256(3), _initOf(p)));
        assertEq(_swapCheck(bytes32(uint256(1)), 100e6), 0, "setup mode");
        account = makeAddr("enabled later");
        _init(bytes32(uint256(1)), abi.encode(_initOf(p)));
        assertEq(_swapCheck(bytes32(uint256(1)), 100e6), 0, "normal enable");
    }

    /// V5: nothing is deferred, so the first use costs what every use costs (the storage writes aside).
    function test_setupModePassesAtFirstUseWhenLiveStateIsFine() public override {
        _init(bytes32(uint256(1)), abi.encode(uint256(3), _initOf(_eth())));
        for (uint256 k; k < 3; k++) {
            vm.warp(vm.getBlockTimestamp() + 2);
            uint256 g = gasleft();
            assertEq(_swapCheck(bytes32(uint256(1)), 50e6), 0);
            console2.log("checkAction(swap) + swapBounds gas:", g - gasleft());
        }
    }

    /// V5: with nothing in the pool, swap, mint and increase are refused at every use; decrease and collect pass.
    function test_deferredRefusesSwapMintIncreaseNeverExits() public override {
        _setupInit(bytes32(uint256(1)), _cfg(300e6));
        (uint256 tokenId, uint128 liq) = _ownerMint();
        vm.mockCall(POOL_ETH, abi.encodeWithSignature("liquidity()"), abi.encode(uint128(1)));
        assertEq(_swapCheck(bytes32(uint256(1)), 100e6), 1, "swap");
        assertEq(_check(address(v3), abi.encodeCall(MamoruActionPolicyV3.mint, (_mintParams()))), 1, "mint");
        assertEq(_check(address(v3), _increaseData(tokenId)), 1, "increase");
        assertEq(_check(NPM, abi.encodeCall(INPMView.collect, (CollectParams(tokenId, account, 1, 1)))), 0, "collect");
        (uint256 m0, uint256 m1) = v3.decreaseMins(account, POOL_ETH, tokenId, liq);
        bytes memory dec =
            abi.encodeWithSelector(bytes4(0x0c49ccbe), DecreaseLiquidityParams(tokenId, liq, m0, m1, block.timestamp));
        assertEq(_check(NPM, dec), 0, "decrease");
    }

    function test_firstMintClearsDeferralThenIncreasePasses() public override {
        _setupInit(bytes32(uint256(1)), _cfg(300e6));
        (uint256 tokenId,) = _ownerMint();
        assertEq(_check(address(v3), abi.encodeCall(MamoruActionPolicyV3.mint, (_mintParams()))), 0, "mint");
        assertEq(_check(address(v3), _increaseData(tokenId)), 0, "increase, same block, within the sum");
    }
}

interface IFactoryOrder {
    function createPool(address, address, uint24) external returns (address);
}

interface IPoolOrder {
    function initialize(uint160) external;
}

interface INpmOrder {
    function mint(MintParams calldata) external payable returns (uint256, uint128, uint256, uint256);
}

/// Decrease and swap, through SmartSession and the EntryPoint, with the account holding 99 parts in 100 of the pool. The
/// policy reads the depth at validation, before any call of the operation executes.
contract V5DecreaseThenSwapBase is BaseV3Fixture {
    V5Token t0;
    V5Token t1;
    address pool;
    address safe;
    bytes32 pid;
    uint256 id;
    uint128 liq;

    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }

    function setUp() public {
        _setUpBase();
        V5Token a = new V5Token(address(this));
        V5Token b = new V5Token(address(this));
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        pool = IFactoryOrder(FACTORY).createPool(address(t0), address(t1), 500);
        IPoolOrder(pool).initialize(TickMath.getSqrtRatioAtTick(3) + 12345);
        for (uint16 n = 250; n <= 2_000; n += 250) IPool(pool).increaseObservationCardinalityNext(n);
        t0.approve(NPM, type(uint256).max);
        t1.approve(NPM, type(uint256).max);
        _others(1_000e18);
        _pass(1);
        _others(1);
        _pass(1_801);
        Pool memory p =
            Pool(pool, address(t0), address(t1), address(t0), 100, 0, false, type(uint128).max / 2, type(uint128).max / 2);
        Session[] memory s = _one(_manageAny(p, NPM, ROUTER, bytes32(uint256(1))));
        (safe,) = _deploy(_deployCall(s, 78), 40_000_000);
        assertEq(_allEnabled(safe, s), 1);
        pid = _pid(s[0]);
        vm.deal(safe, 1 ether);
        // The owner's own mint, through the policy's `mint` so it is admitted: no session and no bound in that path.
        t0.transfer(safe, 99_000e18);
        t1.transfer(safe, 99_000e18);
        vm.startPrank(safe);
        t0.approve(address(v3), type(uint256).max);
        t1.approve(address(v3), type(uint256).max);
        (id, liq,,) = v3.mint(
            MintParams(address(t0), address(t1), 500, -1_000, 1_000, 99_000e18, 99_000e18, 0, 0, safe, block.timestamp)
        );
        vm.stopPrank();
        _pass(400); // the average has it too
    }

    function _others(uint256 amount) internal {
        INpmOrder(NPM).mint(
            MintParams(address(t0), address(t1), 500, -1_000, 1_000, amount + 1e6, amount + 1e6, 0, 0, address(this), block.timestamp)
        );
    }

    function _pass(uint256 secs) internal {
        vm.roll(block.number + 1);
        vm.warp(vm.getBlockTimestamp() + secs);
    }

    function _tick() internal view returns (int24 t) {
        (, t,,,,,) = IPool(pool).slot0();
    }

    function _out() internal view returns (Execution[] memory xs) {
        (uint256 m0, uint256 m1) = v3.decreaseMins(safe, pool, id, liq);
        xs = new Execution[](2);
        xs[0] = Execution(
            NPM, 0, abi.encodeWithSelector(DECREASE, DecreaseLiquidityParams(id, liq, m0, m1, block.timestamp))
        );
        xs[1] = Execution(
            NPM, 0, abi.encodeCall(INPMView.collect, (CollectParams(id, safe, type(uint128).max, type(uint128).max)))
        );
    }

    /// The approve and the swap of `amount` token1 into the budget token.
    function _sell(uint256 amount) internal view returns (Execution[] memory xs) {
        (uint256 minOut, uint160 limit) = v3.swapBounds(safe, pool, address(t1), amount);
        xs = new Execution[](2);
        xs[0] = Execution(address(t1), 0, abi.encodeCall(IERC20.approve, (ROUTER, amount)));
        xs[1] = Execution(
            ROUTER,
            0,
            abi.encodeCall(
                IRouter.exactInputSingle,
                (ExactInputSingleParams(address(t1), address(t0), 500, safe, amount, minOut, limit))
            )
        );
    }

    function _room() internal view returns (uint256 up) {
        (, up,) = MamoruActionPolicyV5(address(v3)).opRoom(safe, pool);
    }

    /// In one operation: the depth validation reads still has the position in it, so a swap of a tenth of that bound passes
    /// and, on what is left once the decrease has executed, moves the price nearly the whole range. This is what a stolen
    /// key can do with the order; the price limit and the minimum are what stop it there.
    function test_inOneOperationTheDepthIsTheOneBefore() public {
        uint256 room = _room();
        uint256 amount = room * 9 / 100;
        Execution[] memory a = _out();
        Execution[] memory b = _sell(amount);
        Execution[] memory xs = new Execution[](4);
        (xs[0], xs[1], xs[2], xs[3]) = (a[0], a[1], b[0], b[1]);
        int24 from = _tick();
        uint256 snap = vm.snapshotState();
        _run(safe, _batch(xs), pid);
        int24 moved = _tick() - from;
        console2.log("  one operation, ticks moved:", uint256(int256(moved)));
        assertGt(moved, 60, "far past the ten ticks");
        assertLe(moved, 100, "inside the range");

        // A size that goes past the range fills nothing: the operation reverts whole, liquidity still in the pool.
        vm.revertToState(snap);
        b = _sell(room / 4);
        (xs[2], xs[3]) = (b[0], b[1]);
        assertFalse(_ran(_batch(xs)), "the minimum");
        assertEq(_tick(), from);
    }

    /// As the engine does it: the decrease in its own operation, then a swap sized from `opRoom` read after it.
    function test_inTwoOperationsTheBoundHolds() public {
        uint256 before = _room();
        int24 from = _tick();
        _run(safe, _batch(_out()), pid);
        _pass(2);
        uint256 room = _room();
        assertApproxEqRel(room, before / 100, 0.01e18, "one part in a hundred is left");
        _rejected(safe, _batch(_sell(before * 9 / 100)), pid);
        _run(safe, _batch(_sell(room * 98 / 100)), pid);
        int24 moved = _tick() - from;
        console2.log("  two operations, ticks moved:", uint256(int256(moved)));
        assertLe(moved, 10);
        assertGt(moved, 5);
    }

    /// handleOps, whether the execution went through.
    function _ran(bytes memory callData) internal returns (bool success) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = _op(safe, callData, pid);
        vm.recordLogs();
        vm.prank(bundler, bundler);
        IEntryPoint(ENTRY_POINT).handleOps(ops, payable(bundler));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == USER_OP_EVENT && logs[i].emitter == ENTRY_POINT) {
                (, success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                return success;
            }
        }
        revert("no UserOperationEvent");
    }
}
