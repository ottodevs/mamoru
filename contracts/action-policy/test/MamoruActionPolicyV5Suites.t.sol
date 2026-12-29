// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {FullMath} from "@uniswap/v3-core/contracts/libraries/FullMath.sol";
import {MamoruActionPolicy, ConfigId, MintParams, ExactInputSingleParams, IERC20Min} from "../src/MamoruActionPolicy.sol";
import {IUniswapV3Pool, TickMath, INPMFull, MamoruActionPolicyTest, IRouter02} from "./MamoruActionPolicy.t.sol";
import {T6FixesTest} from "./T6Fixes.t.sol";
import {MamoruActionPolicyV2Test, GUARDIAN} from "./MamoruActionPolicyV2.t.sol";
import {LeftClawV2Test, LeftClawV2Invariants, IFactoryLc, LcToken} from "./LeftClawV2.t.sol";
import {VM, GT_USDCP, WA_BAS_USDC, TOKEN_MESSENGER_V2, BASE_USDC, CCTP_DOMAIN_MONAD} from "./MamoruActionPolicyV3Suites.t.sol";

// otto/mamoru#410: every V1, T6, V2 and LeftClaw test against MamoruActionPolicyV5, on the same Base fork, with ONLY the
// per-operation depth reading replaced by "infinitely deep" (`deployV5Deep`). Those tests move 25-60k USDC in one swap
// and put several priced calls in one block, which is what V5's new rule refuses, so they cannot run on the real depth;
// with that one reading out of the way they pass as written, and so everything else V5 does is what V3 does. The rule
// itself is tested in MamoruActionPolicyV5.t.sol (mock pool) and V5DepthFork.t.sol (real pools).
// The three LeftClaw M-5 tests are V5's own here: they are the rule V5 replaces, and run on the real depth.

function deployV5(address smartSession, address npm, address router, address factory) returns (MamoruActionPolicy) {
    address[] memory vaults = new address[](2);
    (vaults[0], vaults[1]) = (GT_USDCP, WA_BAS_USDC);
    return MamoruActionPolicy(
        VM.deployCode(
            "MamoruActionPolicyV5.sol:MamoruActionPolicyV5",
            abi.encode(
                smartSession, npm, router, factory, GUARDIAN, vaults, TOKEN_MESSENGER_V2, BASE_USDC, CCTP_DOMAIN_MONAD
            )
        )
    );
}

interface IV5Depth {
    function DEPTH() external view returns (address);
    function depth(address, address, address, uint24, uint32, uint32, bool, bool, bool) external view returns (uint256);
}

function deployV5Deep(address smartSession, address npm, address router, address factory) returns (MamoruActionPolicy p) {
    p = deployV5(smartSession, npm, router, factory);
    VM.mockCall(
        IV5Depth(address(p)).DEPTH(), abi.encodeWithSelector(IV5Depth.depth.selector), abi.encode(type(uint256).max)
    );
}

contract MamoruActionPolicyTestOnV5 is MamoruActionPolicyTest {
    function _newPolicy() internal override returns (MamoruActionPolicy) {
        return deployV5Deep(SMART_SESSION, NPM, ROUTER, FACTORY);
    }

    function _validatesSpot() internal pure override returns (bool) {
        return true;
    }
}

contract T6FixesTestOnV5 is T6FixesTest {
    function _newPolicy() internal override returns (MamoruActionPolicy) {
        return deployV5Deep(SMART_SESSION, NPM, ROUTER, FACTORY);
    }

    function _validatesSpot() internal pure override returns (bool) {
        return true;
    }
}

contract MamoruActionPolicyV2TestOnV5 is MamoruActionPolicyV2Test {
    function _newPolicy() internal override returns (MamoruActionPolicy) {
        return deployV5Deep(SMART_SESSION, NPM, ROUTER, FACTORY);
    }
}

contract LeftClawTestOnV5 is LeftClawV2Test {
    function _newPolicy() internal override returns (MamoruActionPolicy) {
        return deployV5Deep(SMART_SESSION, NPM, ROUTER, FACTORY);
    }

    /// V5: the enable does not read the depth, so a daily budget far over the pool's depth is accepted (#410).
    function test_M5_poolDepthMustCoverTheWindowBudget() public override {
        VM.clearMockedCalls();
        IUniswapV3Pool(POOL_STABLE).increaseObservationCardinalityNext(uint16(TWAP));
        vm.prank(SMART_SESSION);
        policy.initializeWithMultiplexer(
            safe, ID, _initData(POOL_STABLE, STABLE_BAND, STABLE_ANCHOR, false, 1, 10_000_000e6, 10_000_000e6, new uint256[](0))
        );
        assertEq(policy.configOf(safe, POOL_STABLE).perWindow, 10_000_000e6);
    }

    /// V5: a side with nothing in it stops only what sells into it. Deep under the spot, thin over it: selling token0 (down)
    /// passes at a size the thin side refuses, and a mint, which takes the smaller side, is refused at that size.
    function test_M5_thinSideAgainstTheBudgetTokenIsRefused() public override {
        VM.clearMockedCalls();
        LcToken a = new LcToken();
        LcToken b = new LcToken();
        (LcToken t0, LcToken t1) = address(a) < address(b) ? (a, b) : (b, a);
        address pool = IFactoryLc(FACTORY).createPool(address(t0), address(t1), 500);
        IUniswapV3Pool(pool).initialize(TickMath.getSqrtRatioAtTick(0));
        IUniswapV3Pool(pool).increaseObservationCardinalityNext(uint16(TWAP));
        t0.approve(NPM, type(uint256).max);
        t1.approve(NPM, type(uint256).max);
        _age(1);
        INPMFull(NPM).mint(MintParams(address(t0), address(t1), 500, -200, 0, 0, 1_000_000e18, 0, 0, address(this), block.timestamp));
        INPMFull(NPM).mint(MintParams(address(t0), address(t1), 500, 0, 200, 1e18, 0, 0, 0, address(this), block.timestamp));
        _age(TWAP + 1);
        vm.prank(SMART_SESSION);
        policy.initializeWithMultiplexer(
            safe, ID, _initData(pool, BAND, NO_ANCHOR, false, 1, 10_000e18, 1_000_000e18, new uint256[](0))
        );
        assertEq(_side(pool, address(t0), address(t1), 100e18), 1, "in-range side is the thin one: capped by its mean");
        assertEq(_side(pool, address(t1), address(t0), 100e18), 1, "thin side");
        assertEq(_side(pool, address(t1), address(t0), 0.01e18), 0, "a size the thin side takes");
        MintParams memory m = MintParams(address(t0), address(t1), 500, -100, 100, 50e18, 50e18, 0, 0, safe, block.timestamp);
        assertEq(_check(address(policy), abi.encodeCall(MamoruActionPolicy.mint, (m))), 1, "mint takes the smaller side");
    }

    function _age(uint256 secs) internal {
        vm.roll(block.number + 1);
        vm.warp(block.timestamp + secs);
    }

    function _side(address pool, address tIn, address tOut, uint256 amount) internal returns (uint256 r) {
        uint256 snap = vm.snapshotState();
        (uint256 minOut, uint160 limit) = policy.swapBounds(safe, pool, tIn, amount);
        r = _check(ROUTER, _swapData(tIn, tOut, 500, amount, minOut, limit));
        vm.revertToState(snap);
    }

    /// V5: the bound of one swap is what a real one takes, net of the fee, to move the price one tick (STABLE_BAND / 10) in
    /// its own direction, and never more. Budget in USDC (token0), so USDC sold needs no quote. The mean cap is lifted here:
    /// V5DepthFork.t.sol has it.
    function test_M5_depthIsWhatTheSwapAcrossTheBandTakes() public override {
        VM.clearMockedCalls();
        uint160[] memory perLiquidity = new uint160[](2);
        perLiquidity[1] = 300;
        VM.mockCall(
            POOL_STABLE, abi.encodeWithSignature("observe(uint32[])"), abi.encode(new int56[](2), perLiquidity)
        );
        uint256 d = IV5Depth(IV5Depth(address(policy)).DEPTH())
            .depth(POOL_STABLE, USDC, USDT, STABLE_BAND, 300, 1, false, true, false);
        (uint160 sp,,,,,,) = IUniswapV3Pool(POOL_STABLE).slot0();
        uint160 end = uint160(FullMath.mulDivRoundingUp(sp, TickMath.getSqrtRatioAtTick(-1), 1 << 96));
        deal(USDC, attacker, 1e30);
        vm.startPrank(attacker);
        IERC20Min(USDC).approve(ROUTER, type(uint256).max);
        IRouter02(ROUTER).exactInputSingle(ExactInputSingleParams(USDC, USDT, 100, attacker, 1e29, 0, end));
        vm.stopPrank();
        uint256 net = (1e30 - IERC20Min(USDC).balanceOf(attacker)) * (1e6 - 100) / 1e6;
        assertGt(d, 0);
        assertLe(d, net + 5, "never more than the pool takes");
        assertApproxEqAbs(d, net, 5);
    }
}

/// The LeftClaw invariants (debt within capacity, spend within the approval, generation steps) with the real depth.
contract LeftClawV2InvariantsOnV5 is LeftClawV2Invariants {
    /// One caller: the handler does not read who calls it, and on a fork each new one is a read of the provider.
    constructor() {
        targetSender(address(0x5a7e));
    }

    function _newPolicy() internal override returns (MamoruActionPolicy) {
        return deployV5(SMART_SESSION, NPM, ROUTER, FACTORY);
    }
}
