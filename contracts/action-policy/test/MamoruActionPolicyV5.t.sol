// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {TickMath} from "@uniswap/v3-core/contracts/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v3-core/contracts/libraries/FullMath.sol";
import {MamoruActionPolicyV5, MamoruV5Depth} from "../src/MamoruActionPolicyV5.sol";
import {
    MamoruActionPolicyV3,
    ConfigId,
    MintParams,
    ExactInputSingleParams,
    IncreaseLiquidityParams,
    DecreaseLiquidityParams,
    CollectParams,
    INPM
} from "../src/MamoruActionPolicyV3.sol";
import {MockV3Pool, MockFactory, MockNPM} from "./V5Mocks.sol";

/**
 * MamoruActionPolicyV5's per-operation bound (otto/mamoru#410) on a pool whose every reading the test sets. What the pool
 * would really do is asked of Uniswap's own step function (MockV3Pool.priceAfter). Real pools: V5DepthFork.t.sol.
 */
abstract contract V5Fixture is Test {
    address constant SS = address(0x5e55);
    address constant ROUTER = address(0x2007e2);
    address constant GUARDIAN = address(0x6A2d1A9);
    // Ordered as the pools order them. Only the address order matters to the policy; the decimals live in the prices.
    address constant T0 = address(0x1000);
    address constant T1 = address(0x2000);
    uint256 constant Q96 = 1 << 96;
    uint24 constant BAND = 100;
    ConfigId constant ID = ConfigId.wrap(bytes32(uint256(1)));

    MamoruActionPolicyV5 policy;
    MockFactory factory;
    MockNPM npm;
    MockV3Pool pool;
    address account = makeAddr("account");

    function _deploy(uint24 fee, int24 spacing) internal {
        factory = new MockFactory();
        npm = new MockNPM();
        pool = new MockV3Pool(T0, T1, fee, spacing);
        factory.set(pool);
        policy = new MamoruActionPolicyV5(
            SS, address(npm), ROUTER, address(factory), GUARDIAN, new address[](0), address(0), address(0), 0
        );
        vm.warp(1_800_000_000);
        vm.roll(1_000_000);
    }

    function _init(address p, uint24 band, bool in1, uint64 gen, uint128 perWindow, uint128 total)
        internal
        pure
        returns (MamoruActionPolicyV5.Init memory)
    {
        return MamoruActionPolicyV5.Init({
            pool: p,
            twapWindow: 1800,
            twapShortWindow: 300,
            bandTicks: band,
            generation: gen,
            anchorTick: 0,
            anchorBand: 0,
            budgetIn1: in1,
            budgetWindow: 1 days,
            perWindow: perWindow,
            total: total,
            admit: new uint256[](0)
        });
    }

    function _enable(address who, ConfigId id, MamoruActionPolicyV5.Init memory i) internal {
        vm.prank(SS);
        policy.initializeWithMultiplexer(who, id, abi.encode(i));
    }

    function _enable(uint24 band, bool in1, uint128 perWindow) internal {
        _enable(account, ID, _init(address(pool), band, in1, 1, perWindow, type(uint128).max));
    }

    function _swapCall(address who, bool zeroForOne, uint256 amountIn) internal view returns (bytes memory) {
        (address a, address b) = zeroForOne ? (T0, T1) : (T1, T0);
        (uint256 minOut, uint160 limit) = policy.swapBounds(who, address(pool), a, amountIn);
        return abi.encodeWithSelector(
            0x04e45aaf, ExactInputSingleParams(a, b, pool.fee(), who, amountIn, minOut, limit)
        );
    }

    function _check(address who, address target, bytes memory data) internal returns (uint256) {
        vm.prank(SS);
        return policy.checkAction(ID, who, target, 0, data);
    }

    function _swap(bool zeroForOne, uint256 amountIn) internal returns (uint256) {
        return _check(account, ROUTER, _swapCall(account, zeroForOne, amountIn));
    }

    function _mint(uint256 a0, uint256 a1) internal returns (uint256) {
        int24 s = pool.tickSpacing();
        int24 mid = pool.tick() / s * s;
        MintParams memory m =
            MintParams(T0, T1, pool.fee(), mid - 10 * s, mid + 10 * s, a0, a1, 0, 0, account, block.timestamp);
        return _check(account, address(policy), abi.encodeCall(policy.mint, (m)));
    }

    function _admit(uint256 id, uint128 l) internal {
        int24 s = pool.tickSpacing();
        int24 mid = pool.tick() / s * s;
        npm.set(id, MockNPM.Pos(account, T0, T1, pool.fee(), mid - 10 * s, mid + 10 * s, l));
    }

    function _increase(uint256 id, uint256 a0, uint256 a1) internal returns (uint256) {
        return _check(
            account,
            address(policy),
            abi.encodeCall(policy.increase, (IncreaseLiquidityParams(id, a0, a1, 0, 0, block.timestamp)))
        );
    }

    /// The bound of one operation and of the flow, asked for as the policy does: a swap into the budget token is an exit.
    function _limits(bool down, bool up) internal view returns (uint256 op, uint256 flow) {
        MamoruActionPolicyV5.Config memory c = policy.configOf(account, address(pool));
        bool exit = down != up && down == c.budgetIn1;
        return policy.DEPTH().depth(address(pool), T0, T1, c.bandTicks, 300, 1800, c.budgetIn1, down, up, exit);
    }

    function _depth(bool down, bool up) internal view returns (uint256 op) {
        (op,) = _limits(down, up);
    }

    /// The cheatcode, not `block.timestamp`: viaIR takes that for a constant of the call and reads it once.
    function _nextBlock() internal {
        vm.roll(block.number + 1);
        vm.warp(vm.getBlockTimestamp() + 2);
    }

    /// The price `n` ticks from `p`, to the sqrt price unit, rounded towards `p`.
    function _target(uint160 p, uint24 n, bool up) internal pure returns (uint160) {
        uint160 r = TickMath.getSqrtRatioAtTick(-int24(n));
        return uint160(up ? FullMath.mulDiv(p, Q96, r) : FullMath.mulDivRoundingUp(p, r, Q96));
    }
}

contract MamoruActionPolicyV5Test is V5Fixture {
    // USDC(6)/cbBTC(8) 0.05 %, USDC token0: a pool of the shape of Base's (read 28 Dec 2026: tick -61,811, L 1.318e12).
    uint160 constant BTC_P = 3603700000000000000000000000;
    uint128 constant BTC_L = 1_317_800_000_000;

    function setUp() public {
        _deploy(500, 10);
        pool.rest(BTC_P, BTC_L);
    }

    // ================================================================ the ticket

    /// The ticket's numbers (#410): WMON(18)/USDC(6) 0.3 %, about 7.5k USDC of depth over 100 ticks, a 15,000 USDC daily
    /// budget, a first swap of 449 USDC. V3 refuses it at enable and, enabled in the account's setup, at every use; V5
    /// takes it, and refuses a swap that moves the price past the limit.
    function test_ticket_449UsdcSwapRefusedByV3PassesOnV5() public {
        _deploy(3000, 60);
        // The pool's price of that week is not needed: today's (tick -323,509) with the liquidity that gives ~7.5k.
        uint160 p = 7487600000000000000000;
        pool.rest(p, uint128(FullMath.mulDiv(7_500e6, Q96, _target(p, 100, true) - p)));
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, true, 1, 15_000e6, 100_000e6);

        // V3, same pool, same Init.
        MamoruActionPolicyV3 v3 = new MamoruActionPolicyV3(
            SS, address(npm), ROUTER, address(factory), GUARDIAN, new address[](0), address(0), address(0), 0
        );
        vm.startPrank(SS);
        vm.expectRevert(abi.encodeWithSelector(MamoruActionPolicyV3.BadInit.selector, 11));
        v3.initializeWithMultiplexer(account, ID, abi.encode(i));
        v3.initializeWithMultiplexer(account, ID, abi.encode(uint256(3), i)); // as Monad's accounts: in the setup
        (uint256 minOut, uint160 limit) = v3.swapBounds(account, address(pool), T1, 449e6);
        bytes memory swap449 = abi.encodeWithSelector(
            0x04e45aaf, ExactInputSingleParams(T1, T0, 3000, account, 449e6, minOut, limit)
        );
        assertEq(v3.checkAction(ID, account, ROUTER, 0, swap449), 1, "V3: 449 USDC refused (AA23)");
        vm.stopPrank();
        (uint256 left,) = v3.budgetLeft(account, address(pool));
        assertEq(left, 15_000e6, "V3: with the whole daily budget unspent");

        // V5, both ways of enabling.
        _enable(account, ID, i);
        assertEq(_check(account, ROUTER, swap449), 0, "V5: 449 USDC passes");
        address other = makeAddr("setup account");
        vm.prank(SS);
        policy.initializeWithMultiplexer(other, ID, abi.encode(uint256(3), i));
        assertEq(_check(other, ROUTER, _swapCall(other, false, 449e6)), 0, "V5: and enabled in the setup");

        // The same pool, an operation past 10 ticks: refused although it is a fifteenth of the daily budget.
        _nextBlock();
        assertGt(pool.priceAfter(false, 1_000e6), _target(p, 10, true), "1,000 USDC moves the price more than 10 ticks");
        assertEq(_swap(false, 1_000e6), 1, "V5: 1,000 USDC refused");
        assertEq(_swap(false, 449e6), 0, "and 449 USDC still passes");
    }

    // ================================================================ the bound

    function test_impactTicks() public view {
        MamoruV5Depth d = policy.DEPTH();
        assertEq(d.impactTicks(100), 10); // volatile pools
        assertEq(d.impactTicks(10), 1); // stable pool
        assertEq(d.impactTicks(2), 1); // MIN_BAND
        assertEq(d.impactTicks(19), 1);
        assertEq(d.impactTicks(500), 50); // MAX_BAND
    }

    /// The depth itself passes, one unit more does not.
    function test_boundIsExact_eachDirection() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint256 down = _depth(true, false);
        console2.log("USDC of depth over 10 ticks, down:", down / 1e6);
        (uint256 roomDown, uint256 roomUp,) = policy.opRoom(account, address(pool));
        assertEq(roomDown, down);
        assertEq(_swap(true, down + 1), 1, "one unit over the depth");
        assertEq(_swap(true, down), 0, "the depth itself");
        assertGe(pool.priceAfter(true, down), _target(BTC_P, 10, false), "moves the price at most 10 ticks");

        // cbBTC in: valued in USDC at the edge of the range that values it highest, so it is refused a little early.
        _nextBlock();
        (, roomUp,) = policy.opRoom(account, address(pool));
        uint256 btc = FullMath.mulDiv(roomUp, uint256(BTC_P) * BTC_P / Q96, Q96); // at the spot price
        assertEq(_swap(false, btc), 1, "worth the room at the spot, more at the range edge");
        assertEq(_swap(false, btc * 98 / 100), 0, "2 % less passes (band 1 %)");
        assertLe(pool.priceAfter(false, btc * 98 / 100), _target(BTC_P, 10, true));
    }

    /// A swap whose size is right for one side is judged by that side only; a mint by the smaller one.
    function test_directionsAreSeparate() public {
        _enable(BAND, false, type(uint128).max / 2);
        // Almost nothing above the spot: the next boundary up takes the liquidity away.
        int24 above = pool.tick() / 10 * 10; // negative tick: truncation gives the boundary above
        pool.setNet(above, -int128(BTC_L - 1_000));
        uint256 down = _depth(true, false);
        uint256 up = _depth(false, true);
        assertLt(up, down / 5, "thin above");
        uint256 snap = vm.snapshotState();
        assertEq(_swap(true, down), 0, "selling USDC goes down: the thin side does not hold it");
        vm.revertToState(snap);
        assertEq(_swap(false, 0.05e8), 1, "selling cbBTC goes up: refused");
        (uint256 both, uint256 flow) = _limits(true, true);
        assertApproxEqAbs(both, up, 2, "a mint takes the smaller side");
        // cbBTC is valued at the end of the move: with nothing past the boundary, a whole band's worth reads under a tenth's.
        assertLt(flow, both);
        both = flow;
        assertEq(_mint(both + 1, 0), 1);
        assertEq(_mint(both, 0), 0);
    }

    /// The walk applies each crossed tick, both ways, and stops at the last one.
    function test_ticksCrossedOnTheWay() public {
        _enable(1_00, false, type(uint128).max / 2);
        uint256 flat = _depth(true, false);
        int24 below = pool.tick() / 10 * 10 - 10;
        pool.setNet(below, int128(BTC_L / 2)); // going down, half the liquidity leaves at that boundary
        uint256 less = _depth(true, false);
        assertLt(less, flat);
        assertGt(less, flat / 2);
        assertGe(pool.priceAfter(true, less), _target(BTC_P, 10, false));
        pool.setNet(below, -int128(BTC_L)); // twice as much under it: the mean caps it, so nothing is gained
        assertEq(_depth(true, false), flat, "liquidity next to the spot counts at most as the mean");
        // Past the 10 ticks nothing counts.
        pool.setNet(below, 0);
        pool.setNet(below - 10, int128(BTC_L));
        assertEq(_depth(true, false), flat);
    }

    /// The spot exactly on a boundary, both ways the pool can stand there (tick = b, or b - 1 after crossing it down).
    function test_spotExactlyOnABoundary() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint160 p = TickMath.getSqrtRatioAtTick(-61_810);
        pool.rest(p, BTC_L);
        pool.setNet(-61_810, int128(BTC_L)); // all of the liquidity starts here: nothing under it
        assertEq(pool.tick(), -61_810);
        assertEq(_depth(true, false), 0, "going down crosses the boundary first");
        assertGt(_depth(false, true), 0);
        vm.mockCall(
            address(pool), abi.encodeCall(pool.slot0, ()), abi.encode(p, int24(-61_811), 0, 2_000, 2_000, 0, true)
        );
        pool.setLive(0); // the pool after crossing it downwards: no liquidity in range
        assertEq(_depth(true, false), 0);
        assertGt(_depth(false, true), 0, "and going up it comes back");
    }

    // ================================================================ manipulation

    /// JIT: liquidity added in this block is in `liquidity()` and in the ticks, and in none of the past seconds.
    function test_jitLiquidityDoesNotRaiseTheBound() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint256 before = _depth(true, false);
        pool.setLive(BTC_L * 1_000);
        assertEq(_depth(true, false), before);
        assertEq(_swap(true, before + 1), 1);
    }

    /// Liquidity gone in this block counts at once.
    function test_removedLiquidityLowersTheBoundAtOnce() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint256 before = _depth(true, false);
        pool.setLive(BTC_L / 10);
        assertApproxEqAbs(_depth(true, false), before / 10, 2);
        assertEq(_swap(true, before / 2), 1);
    }

    /// A pushed spot: outside the range the policy refuses as V3 does; inside, the depth is measured from the pushed price
    /// and is still at most the mean's.
    function test_pushedSpot() public {
        _enable(BAND, false, type(uint128).max / 2);
        bytes memory call = _swapCall(account, true, 1_000e6);
        pool.push(_target(BTC_P, 150, false));
        assertEq(_check(account, ROUTER, call), 1, "outside the band");
        pool.push(_target(BTC_P, 50, false));
        uint256 d = _depth(true, false);
        assertEq(_swap(true, d), 0);
        assertGe(pool.priceAfter(true, d), _target(pool.sqrtP(), 10, false));
    }

    function test_noLiquidity() public {
        _enable(BAND, false, type(uint128).max / 2);
        pool.setLive(0);
        assertEq(_swap(true, 1), 1, "no liquidity now");
        pool.setLive(BTC_L);
        pool.setMean(0);
        assertEq(_swap(true, 1e6), 1, "no liquidity over the last minutes");
        assertEq(_mint(1e6, 0), 1);
        (uint256 down, uint256 up, uint256 provide) = policy.opRoom(account, address(pool));
        assertEq(down + provide, 0);
        assertGt(up, 0, "an exit needs what is there now, not the average");
    }

    /// The ring the pool holds, not the one asked for: `observationCardinalityNext` is anyone's to raise. More of them
    /// than the window has seconds (V5DepthFork.t.sol shows why with a write every second). An exit does not ask.
    function test_ringHeldNotAsked() public {
        _enable(BAND, false, type(uint128).max / 2);
        pool.setRing(1_800, 65_535);
        assertEq(_swap(true, 1e6), 1);
        assertEq(_mint(1e6, 0), 1);
        assertEq(_swap(false, 1_000), 0, "exit");
        _nextBlock();
        pool.setRing(1_801, 1_801);
        assertEq(_swap(true, 1e6), 0);
    }

    /// Observation slots not written yet: the pool's `observe` reverts (OLD), so the call fails validation.
    function test_historyTooShortFailsValidation() public {
        _enable(BAND, false, type(uint128).max / 2);
        bytes memory call = _swapCall(account, true, 1e6);
        vm.mockCallRevert(address(pool), abi.encodeWithSelector(pool.observe.selector), "OLD");
        vm.prank(SS);
        vm.expectRevert(bytes("OLD"));
        policy.checkAction(ID, account, ROUTER, 0, call);
        _noRoom("no history");
        vm.expectRevert(bytes("OLD"));
        policy.opRoomOrRevert(account, address(pool));
    }

    function _noRoom(string memory why) internal view {
        (uint256 d, uint256 u, uint256 m) = policy.opRoom(account, address(pool));
        assertEq(d + u + m, 0, why);
    }

    /// The liquidity accumulator wraps at 2^160: a window across the wrap reads the same mean.
    function test_accumulatorWrap() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint256 before = _depth(true, false);
        pool.setAccumulator(5);
        assertEq(_depth(true, false), before);
    }

    // ================================================================ splitting

    /// SmartSession validates every call of a batch before it executes one: n calls at the limit are one of n times it.
    function test_splitInOneBatchIsSummed() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint256 room = _depth(true, false);
        uint256 part = room / 4;
        for (uint256 k; k < 3; k++) {
            assertEq(_swap(true, part), 0);
        }
        (uint256 left,,) = policy.opRoom(account, address(pool));
        assertEq(left, room - 3 * part);
        assertEq(_swap(true, left + 1), 1);
        assertEq(_swap(true, left), 0);
        assertEq(_swap(true, 1), 1, "nothing left in this block");
        assertEq(_swap(false, 100), 1, "in the other direction neither: the sum has no sign");
        assertEq(_mint(1, 0), 1);
        _nextBlock();
        assertEq(_swap(true, room), 0, "a new block, a new operation");
    }

    /// Another userOp of the same bundle, or another transaction of the same block, or a block with the same timestamp
    /// (Monad's are under a second): the same sum.
    function test_splitInOneTimestampIsSummed() public {
        _enable(BAND, false, type(uint128).max / 2);
        uint256 room = _depth(true, false);
        assertEq(_swap(true, room), 0);
        vm.roll(block.number + 1);
        assertEq(_swap(true, room), 1);
    }

    function test_swapMintAndIncreaseShareTheSum() public {
        _admit(7, 1);
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, false, 1, 1e30, 1e30);
        i.admit = new uint256[](1);
        i.admit[0] = 7;
        _enable(account, ID, i);
        uint256 d = _depth(true, true);
        uint256 third = d / 3 - 1;
        assertEq(_swap(true, third), 0);
        assertEq(_mint(third, 0), 0);
        assertEq(_increase(7, third, 0), 0);
        assertEq(_increase(7, 10, 0), 1);
        assertEq(_mint(10, 0), 1);
        assertEq(_swap(false, 1), 1, "selling cbBTC, the smaller side here: one satoshi is too much");
    }

    /// Two accounts, two sums: one cannot use up the other's.
    function test_sumIsPerAccount() public {
        _enable(BAND, false, 1e30);
        address other = makeAddr("other");
        _enable(other, ID, _init(address(pool), BAND, false, 1, 1e30, 1e30));
        uint256 room = _depth(true, false);
        assertEq(_swap(true, room), 0);
        assertEq(_check(other, ROUTER, _swapCall(other, true, room)), 0);
    }

    /// A renewal in the same block does not give a second operation.
    function test_renewalKeepsTheSum() public {
        _enable(BAND, false, 1e30);
        uint256 room = _depth(true, false);
        assertEq(_swap(true, room), 0);
        _enable(account, ID, _init(address(pool), BAND, false, 2, 1e30, 1e30));
        assertEq(_swap(true, 1e6), 1);
    }

    /// Nor does one that changes the unit the sums are counted in: they are full then, and the bucket is empty.
    function test_renewalInTheOtherUnitStartsFull() public {
        _enable(BAND, false, 1e30);
        assertEq(_swap(true, 1e6), 0);
        _enable(account, ID, _init(address(pool), BAND, true, 2, 1e15, 1e30));
        _noRoom("bucket empty");
        vm.warp(vm.getBlockTimestamp() + 900);
        (uint256 down, uint256 up, uint256 provide) = policy.opRoom(account, address(pool));
        assertGt(down, 0, "an exit, now into cbBTC, waits for the bucket alone");
        assertEq(up + provide, 0, "the flow is full for the long window");
        vm.warp(vm.getBlockTimestamp() + 900);
        (, up, provide) = policy.opRoom(account, address(pool));
        assertGt(up, 0);
        assertGt(provide, 0);
    }

    // ================================================================ the 24 h budget is its own limit

    /// Many operations, one per block, each within the bound: the 24 h budget stops them, and refills at its own rate.
    function test_dailyBudgetStopsManySmallOperations() public {
        uint256 room;
        {
            _enable(BAND, false, 1e30);
            room = _depth(true, false);
        }
        uint128 budget = uint128(room * 5 / 2);
        _enable(account, ID, _init(address(pool), BAND, false, 2, budget, type(uint128).max));
        assertEq(_swap(true, room), 0);
        _nextBlock();
        assertEq(_swap(true, room), 0);
        _nextBlock();
        assertEq(_swap(true, room), 1, "the operation fits the pool, the day does not");
        (uint256 left,) = policy.budgetLeft(account, address(pool));
        assertEq(_swap(true, left), 0);
        vm.warp(vm.getBlockTimestamp() + 12 hours);
        (left,) = policy.budgetLeft(account, address(pool));
        assertEq(left, uint256(budget) * 12 hours / 1 days);
    }

    /// The budget of the Safe on Monad: 1.5 x its cap refilled over two days. SECURITY.md "The worst day": at most 2.25 x the cap
    /// in the first 24 hours, however it is spent.
    function test_budgetOverTwoDays() public {
        uint128 cap;
        {
            _enable(BAND, false, 1e30);
            cap = uint128(_depth(true, false) / 2);
        }
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, false, 2, cap * 3 / 2, cap * 10);
        i.budgetWindow = 2 days;
        _enable(account, ID, i);
        uint256 spent = uint256(cap) * 3 / 2;
        assertEq(_swap(true, spent), 0, "it starts full");
        for (uint256 h; h < 24; h++) {
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            (uint256 left,) = policy.budgetLeft(account, address(pool));
            assertApproxEqAbs(left, uint256(cap) * 3 / 2 / 48, 2, "a 48th of it an hour");
            assertEq(_swap(true, left + 1), 1);
            assertEq(_swap(true, left), 0);
            spent += left;
        }
        assertApproxEqAbs(spent, uint256(cap) * 9 / 4, 50);
        assertLe(spent, uint256(cap) * 9 / 4);
    }

    /// A refusal by either limit changes neither account of it.
    function test_refusalChargesNothing() public {
        _enable(BAND, false, 2_000e6);
        assertEq(_swap(true, 1_000e6), 0);
        (uint256 w, uint256 t) = policy.budgetLeft(account, address(pool));
        (uint256 rd, uint256 ru,) = policy.opRoom(account, address(pool));
        assertEq(_swap(true, 1_001e6), 1, "over the day");
        pool.setLive(1);
        assertEq(_swap(true, 1e6), 1, "over the operation");
        pool.setLive(BTC_L);
        (uint256 w2, uint256 t2) = policy.budgetLeft(account, address(pool));
        (uint256 rd2, uint256 ru2,) = policy.opRoom(account, address(pool));
        assertEq(abi.encode(w, t, rd, ru), abi.encode(w2, t2, rd2, ru2));
    }

    /// Enabling reads the ring asked for, as V3, and no liquidity: a pool that is empty right now takes the approval.
    function test_enableDoesNotReadTheDepth() public {
        pool.setLive(0);
        pool.setMean(0);
        _enable(BAND, false, type(uint128).max / 2);
        pool.setRing(100, 1_800);
        vm.expectRevert(
            abi.encodeWithSelector(MamoruActionPolicyV5.ObservationCardinalityTooLow.selector, uint16(1_800), uint32(1800))
        );
        vm.prank(SS);
        policy.initializeWithMultiplexer(
            account, ID, abi.encode(_init(address(pool), BAND, false, 2, 1e30, 1e30))
        );
        pool.setRing(100, 1_801);
        _enable(account, ID, _init(address(pool), BAND, false, 2, 1e30, 1e30));
    }

    /// A pool holds at most 65,535 observations: a longer window than one less could never have enough of them.
    function test_longWindowFitsTheRing() public {
        pool.setRing(65_535, 65_535);
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, false, 1, 1e30, 1e30);
        i.twapWindow = 65_535;
        vm.prank(SS);
        vm.expectRevert(abi.encodeWithSelector(MamoruActionPolicyV5.BadInit.selector, 1));
        policy.initializeWithMultiplexer(account, ID, abi.encode(i));
        i.twapWindow = 65_534;
        _enable(account, ID, i);
        assertEq(_swap(true, 1e6), 0);
    }

    /// Enabled in the account's setup, the policy reads nothing of the pool but what it is (V3's rule, #116): a frozen
    /// initializer deploys the same way whatever the market.
    function test_setupEnableReadsNoLiveState() public {
        vm.mockCallRevert(address(pool), abi.encodeWithSelector(pool.slot0.selector), "live");
        vm.mockCallRevert(address(pool), abi.encodeWithSelector(pool.liquidity.selector), "live");
        vm.mockCallRevert(address(pool), abi.encodeWithSelector(pool.observe.selector), "live");
        vm.mockCallRevert(address(pool), abi.encodeWithSelector(pool.ticks.selector), "live");
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, false, 1, 1e30, 1e30);
        vm.prank(SS);
        policy.initializeWithMultiplexer(account, ID, abi.encode(uint256(3), i));
        vm.clearMockedCalls();
        assertEq(_swap(true, 1e6), 0);
        // And a ring that is short then is refused where it matters, at the use.
        _nextBlock();
        pool.setRing(1_800, 1_800);
        assertEq(_swap(true, 1e6), 1);
    }

    /// Decrease, collect and burn never wait for the depth, the ring, the sums or the budget.
    function test_exitsNeverReadTheBound() public {
        _admit(7, 1e9);
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, false, 1, 1e6, 1e6);
        i.admit = new uint256[](1);
        i.admit[0] = 7;
        _enable(account, ID, i);
        assertEq(_swap(true, 1e6), 0, "the budget is spent");
        pool.setLive(0);
        pool.setMean(0);
        pool.setRing(1, 1);
        (uint256 m0, uint256 m1) = policy.decreaseMins(account, address(pool), 7, 1e9);
        assertEq(
            _check(
                account,
                address(npm),
                abi.encodeWithSelector(0x0c49ccbe, DecreaseLiquidityParams(7, 1e9, m0, m1, block.timestamp))
            ),
            0,
            "decrease"
        );
        assertEq(
            _check(account, address(npm), abi.encodeWithSelector(0xfc6f7865, CollectParams(7, account, 1, 1))),
            0,
            "collect"
        );
        assertEq(_check(account, address(npm), abi.encodeWithSelector(0x42966c68, uint256(7))), 0, "burn");
    }

    // ================================================================ the flow

    /// Ten operations of ten ticks are a band: the eleventh waits until the first are half an hour old.
    function test_flowIsABandEachLongWindow() public {
        _enable(BAND, false, 1e30);
        (uint256 op, uint256 flow) = _limits(true, false);
        assertApproxEqRel(flow, op * 10, 0.01e18, "a band of depth");
        uint256 t0 = vm.getBlockTimestamp();
        uint256 sold;
        for (uint256 k; k < 40; k++) {
            uint256 room = _room();
            if (room == 0) break;
            assertEq(_swap(true, room), 0);
            sold += room;
            _nextBlock();
        }
        assertEq(sold, flow, "to the unit");
        assertEq(_swap(true, 1), 1, "and nothing more");
        assertEq(_mint(1, 0), 1);
        vm.warp(t0 + 1_800);
        assertEq(_swap(true, 1), 1, "the last of them are not that old yet");
        vm.warp(t0 + 1_800 + 60);
        assertEq(_room(), op, "a new window");
        assertEq(_swap(true, op), 0);
    }

    /// The depth of the flow is read now: liquidity that has left makes what was sold before count for more.
    function test_flowIsReadAtUse() public {
        _enable(BAND, false, 1e30);
        (uint256 op,) = _limits(true, false);
        for (uint256 k; k < 5; k++) {
            assertEq(_swap(true, op), 0);
            _nextBlock();
        }
        pool.setLive(BTC_L * 4 / 10);
        assertEq(_swap(true, 1), 1, "half a band sold, four tenths of one left");
        pool.setLive(BTC_L);
        pool.setMean(BTC_L * 4 / 10);
        assertEq(_swap(true, 1), 1, "the same by the average");
    }

    /// An exit is not refused by the flow, and is counted in it.
    function test_flowCountsExits() public {
        _enable(BAND, false, 1e30);
        (, uint256 up,) = policy.opRoom(account, address(pool));
        uint256 btc = FullMath.mulDiv(up, uint256(BTC_P) * BTC_P / Q96, Q96) * 98 / 100;
        for (uint256 k; k < 30; k++) {
            assertEq(_swap(false, btc), 0, "three bands of exits, one a block");
            _nextBlock();
        }
        assertEq(_swap(true, 1), 1, "and no entry until they are old");
        assertEq(_mint(1, 0), 1);
        vm.warp(vm.getBlockTimestamp() + 2_100);
        assertEq(_swap(true, 1e6), 0);
    }

    // ================================================================ exits

    /// The average gone (liquidity left for some minutes and came back thin): no entry, no mint, and the way to the budget
    /// token open, a slice of ten ticks a block.
    function test_exitWithTheAverageCollapsed() public {
        _enable(BAND, false, 1e30);
        pool.setMean(1);
        pool.setLive(BTC_L / 100);
        pool.setRing(1_800, 1_800); // and the ring one short
        (uint256 down, uint256 up, uint256 provide) = policy.opRoom(account, address(pool));
        assertEq(down + provide, 0);
        assertGt(up, 0);
        assertEq(_swap(true, 1), 1);
        assertEq(_mint(1, 0), 1);
        uint256 btc = FullMath.mulDiv(up, uint256(BTC_P) * BTC_P / Q96, Q96);
        for (uint256 k; k < 20; k++) {
            assertEq(_swap(false, btc * 3 / 2), 1, "over the slice");
            assertEq(_swap(false, btc * 98 / 100), 0, "a slice");
            assertLe(pool.priceAfter(false, btc * 98 / 100), _target(BTC_P, 10, true));
            _nextBlock();
        }
    }

    /// What still refuses an exit: nothing to sell into, the spot out of the range, the range empty, the budget spent, the
    /// guardian's pause, a retired approval.
    function test_whatStillRefusesAnExit() public {
        _enable(BAND, false, 100e6);
        bytes memory exit = _swapCall(account, false, 1_000); // 1,000 satoshis, about 0.9 USDC
        uint256 snap = vm.snapshotState();
        assertEq(_check(account, ROUTER, exit), 0);
        vm.revertToState(snap);
        pool.setLive(0);
        assertEq(_check(account, ROUTER, exit), 1, "no liquidity");
        vm.revertToState(snap);
        pool.push(_target(BTC_P, 101, true));
        assertEq(_check(account, ROUTER, exit), 1, "spot outside the range");
        _noRoom("spot outside the range");
        vm.revertToState(snap);
        assertEq(_swap(true, 100e6), 0);
        _nextBlock();
        assertEq(_check(account, ROUTER, exit), 1, "budget spent");
        vm.revertToState(snap);
        vm.prank(GUARDIAN);
        policy.pause(account);
        assertEq(_check(account, ROUTER, exit), 1, "paused");
        _noRoom("paused");
        vm.expectRevert(abi.encodeWithSelector(MamoruActionPolicyV5.AccountPaused.selector, account));
        policy.opRoomOrRevert(account, address(pool));
    }

    /// Decided so: an exit reads what is there now, so liquidity added in the block raises it (no more than V3, which had
    /// no bound here). What holds it is the range: price limit and minimum.
    function test_exitReadsJitLiquidity() public {
        _enable(BAND, false, 1e30);
        uint256 up = _depth(false, true);
        pool.setLive(BTC_L * 3);
        assertGt(_depth(false, true), up);
        (, uint160 limit) = policy.swapBounds(account, address(pool), T1, 1e8);
        assertLe(limit, _target(BTC_P, 101, true));
    }

    // ================================================================ rounding

    /// A sale worth less than one unit of the budget token is charged one, and cannot name a minimum of nothing.
    function test_dustIsChargedAndNeverGivenAway() public {
        _deploy(3000, 60);
        pool.rest(6315514977455373512872, 4531159579271300323); // WMON(18)/USDC(6), about 0.0064 USDC
        _enable(BAND, true, 1_000e6);
        (uint256 minOut, uint160 limit) = policy.swapBounds(account, address(pool), T0, 1e13);
        assertEq(minOut, 1, "1e13 wei of WMON are worth 0.06 units");
        bytes memory zero =
            abi.encodeWithSelector(0x04e45aaf, ExactInputSingleParams(T0, T1, 3000, account, 1e13, 0, limit));
        assertEq(_check(account, ROUTER, zero), 1, "a minimum of zero");
        for (uint256 k; k < 5; k++) {
            assertEq(_swap(true, 1e13), 0);
        }
        (uint256 left,) = policy.budgetLeft(account, address(pool));
        assertEq(left, 1_000e6 - 5, "one unit each");
        assertEq(_swap(false, 1e6), 0);
        (left,) = policy.budgetLeft(account, address(pool));
        assertEq(left, 999e6 - 5, "the budget token itself is exact");
    }

    /// The same with the budget token as token0 and the dust sold as token1.
    function test_dustIsCharged_budgetInToken0() public {
        _deploy(3000, 60);
        pool.rest(990352031428304219919299379200000000, 4531159579271300323); // USDC(6)/WMON(18), about 0.0064 USDC
        _enable(BAND, false, 1_000e6);
        (uint256 minOut,) = policy.swapBounds(account, address(pool), T1, 1e13);
        assertEq(minOut, 1);
        for (uint256 k; k < 5; k++) {
            assertEq(_swap(false, 1e13), 0);
        }
        (uint256 left,) = policy.budgetLeft(account, address(pool));
        assertEq(left, 1_000e6 - 5, "one unit each");
    }

    // ================================================================ several accounts

    /// The bound is one account's. K of them, the same key behind all, each take their operation in one bundle, on one
    /// reading of the pool: together they move it K times as far, and no farther than the range each of them is held to.
    function test_manyAccountsInOneBundle() public {
        _enable(BAND, false, 1e30);
        uint256 op = _depth(true, false);
        for (uint256 k; k < 5; k++) {
            address who = address(uint160(0x5a7e0000 + k));
            _enable(who, ID, _init(address(pool), BAND, false, 1, 1e30, 1e30));
            assertEq(_check(who, ROUTER, _swapCall(who, true, op)), 0);
        }
        uint160 p = pool.priceAfter(true, 5 * op);
        assertLt(p, _target(BTC_P, 49, false), "five operations, five times ten ticks");
        assertGt(p, _target(BTC_P, 51, false));
    }

    // ================================================================ opRoom

    function test_opRoomNeedsTheCurrentConfig() public {
        _noRoom("never enabled");
        vm.expectRevert(abi.encodeWithSelector(MamoruActionPolicyV5.NoConfig.selector, account, address(pool)));
        policy.opRoomOrRevert(account, address(pool));
        _enable(BAND, false, 1e30);
        assertGt(_room(), 0);
        vm.prank(SS); // another pool's or family's renewal retires this approval
        policy.initializeWithMultiplexer(account, ConfigId.wrap(bytes32(uint256(2))), abi.encode(uint256(1), uint64(2)));
        _noRoom("retired");
    }

    function test_onlySmartSession() public {
        _enable(BAND, false, 1e30);
        assertEq(policy.checkAction(ID, account, ROUTER, 0, _swapCall(account, true, 1e6)), 1);
        assertEq(_depth(true, false), _room(), "and nothing is counted");
    }

    /// The bucket refills, the approval's total does not: near its end the room is what is left of it.
    function test_opRoomEndsWithTheTotal() public {
        _enable(account, ID, _init(address(pool), BAND, false, 1, 10e6, 15e6));
        assertEq(_room(), 10e6, "a full bucket");
        assertEq(_swap(true, 10e6), 0);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        (uint256 window, uint256 total) = policy.budgetLeft(account, address(pool));
        assertEq(window, 10e6);
        assertEq(total, 5e6);
        assertEq(_room(), 5e6);
        assertEq(_swap(true, 5e6 + 1), 1, "one unit over");
        assertEq(_swap(true, 5e6), 0);
        _noRoom("the total is spent");
    }

    function _room() internal view returns (uint256 d) {
        (d,,) = policy.opRoom(account, address(pool));
    }

    function test_fitsEip170() public view {
        console2.log("MamoruActionPolicyV5 / MamoruV5Depth runtime bytes:", address(policy).code.length, address(policy.DEPTH()).code.length);
        assertLe(address(policy).code.length, 24_576);
        assertLe(address(policy.DEPTH()).code.length, 24_576);
    }
}

/// The bound over the whole price and liquidity space, against Uniswap's own step function.
contract MamoruActionPolicyV5Fuzz is V5Fixture {
    int24[4] internal spacings = [int24(1), 10, 60, 200];

    function _random(uint256 seed, int24 t, uint128 l, bool deep) internal returns (uint24 band) {
        int24 s = spacings[seed % 4];
        _deploy(500, s);
        band = uint24(bound(uint256(keccak256(abi.encode(seed, "band"))), 2, 500));
        uint160 a = TickMath.getSqrtRatioAtTick(t);
        uint160 b = TickMath.getSqrtRatioAtTick(t + 1);
        pool.rest(a + uint160(uint256(keccak256(abi.encode(seed, "p"))) % (b - a)), l); // anywhere inside the tick
        // Ticks around the spot, each adding or taking up to the whole liquidity.
        int24 mid = pool.tick() / s * s;
        for (int24 k = -60; k <= 60; k++) {
            uint256 h = uint256(keccak256(abi.encode(seed, k)));
            if (h % 3 != 0) continue;
            int24 at = mid + k * s;
            if (at <= TickMath.MIN_TICK || at >= TickMath.MAX_TICK) continue;
            int128 n = int128(uint128((h >> 8) % l));
            pool.setNet(at, (h >> 4) & 1 == 0 ? n : -n);
        }
        if (!deep) pool.setMean(uint256(keccak256(abi.encode(seed, "mean"))) % (uint256(l) * 2) + 1);
    }

    /// Selling the measured depth of one token into the pool never moves it past N ticks, whatever the ticks, the price,
    /// the spacing and the mean; and with the mean out of the way it reaches them (to the rounding of a unit per step).
    /// forge-config: default.fuzz.runs = 2000
    function testFuzz_depthNeverMovesThePricePastTheLimit(uint256 seed, int24 t, uint128 l, bool up) public {
        t = int24(bound(t, -700_000, 700_000));
        l = uint128(bound(l, 1e3, 1e30));
        uint24 band = _random(seed, t, l, seed % 2 == 0);
        // In the unit of the token sold, so no quote rounds in between.
        (uint256 d, uint256 f) = policy.DEPTH().depth(address(pool), T0, T1, band, 300, 1800, up, !up, up, false);
        (uint256 live,) = policy.DEPTH().depth(address(pool), T0, T1, band, 300, 1800, up, !up, up, true);
        vm.assume(live < type(uint128).max && f < type(uint128).max);
        assertLe(d, live, "the mean only lowers it");
        assertLe(d, f, "one operation fits the flow");
        uint24 n = policy.DEPTH().impactTicks(band);
        _notPast(n, up, d);
        _notPast(n, up, live);
        _notPast(band, up, f);
    }

    function _notPast(uint24 n, bool up, uint256 sold) internal view {
        uint160 end = _target(pool.sqrtP(), n, up);
        uint160 p = pool.priceAfter(!up, sold);
        if (up) assertLe(p, end);
        else assertGe(p, end);
    }

    /// The same, asked of the policy: whatever `checkAction` lets through in one block, in either token, budget in either
    /// unit, one call or several, moves the price at most N ticks.
    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_whatPassesMovesThePriceAtMostTheLimit(
        uint256 seed,
        int24 t,
        uint128 l,
        bool up,
        bool in1,
        uint256[4] memory amounts
    ) public {
        t = int24(bound(t, -300_000, 300_000));
        l = uint128(bound(l, 1e6, 1e28));
        uint24 band = _random(seed, t, l, seed % 2 == 0);
        _enable(band, in1, type(uint128).max / 2);
        (uint256 room, uint256 roomUp,) = policy.opRoom(account, address(pool));
        if (up) room = roomUp;
        // The room in the token sold, at the spot, times up to 1.5.
        uint256 px = FullMath.mulDiv(pool.sqrtP(), pool.sqrtP(), Q96);
        if (px == 0) px = 1;
        if (up && !in1) room = _mulCap(room, px, Q96);
        if (!up && in1) room = _mulCap(room, Q96, px);
        uint256 sold;
        for (uint256 k; k < 4; k++) {
            uint256 a = bound(amounts[k], 1, room * 3 / 2 + 1);
            vm.prank(SS);
            (bool ok, bytes memory r) = address(policy).call(
                abi.encodeCall(policy.checkAction, (ID, account, ROUTER, 0, _swapCall(account, !up, a)))
            );
            if (ok && abi.decode(r, (uint256)) == 0) sold += a;
        }
        uint160 end = _target(pool.sqrtP(), policy.DEPTH().impactTicks(band), up);
        uint160 p = pool.priceAfter(!up, sold);
        if (up) assertLe(p, end);
        else assertGe(p, end);
    }

    function _mulCap(uint256 a, uint256 b, uint256 c) internal pure returns (uint256) {
        if (a > type(uint120).max) a = type(uint120).max;
        uint256 x = FullMath.mulDiv(a, b, c);
        return x > type(uint120).max ? type(uint120).max : x;
    }

    /// Any state at all, up to the ends of the price range and of uint128: a number or 0, never an overflow that a later
    /// call could turn into a bound that passes.
    /// forge-config: default.fuzz.runs = 2000
    function testFuzz_noOverflow(uint256 seed, uint160 p, uint128 l, uint128 mean, bool up) public {
        p = uint160(bound(p, TickMath.MIN_SQRT_RATIO, TickMath.MAX_SQRT_RATIO - 1));
        _deploy(500, spacings[seed % 4]);
        pool.rest(p, l);
        pool.setMean(mean);
        uint24 band = uint24(bound(seed >> 8, 2, 500));
        (uint256 d, uint256 f) = policy.DEPTH().depth(address(pool), T0, T1, band, 300, 1800, up, !up, up, false);
        assertLe(d, type(uint128).max);
        assertLe(f, type(uint128).max);
        if (l == 0) assertEq(d + f, 0);
        (d,) = policy.DEPTH().depth(address(pool), T0, T1, band, 300, 1800, up, !up, up, true);
        assertLe(d, type(uint128).max);
        if (l == 0) assertEq(d, 0);
    }

    /// More liquidity in the block, on any side, never gives more room than the mean does.
    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_addedLiquidityNeverRaisesTheBoundOverTheMean(uint256 seed, int24 t, uint128 l, uint128 add, bool up)
        public
    {
        t = int24(bound(t, -700_000, 700_000));
        l = uint128(bound(l, 1e6, 1e28));
        _deploy(500, spacings[seed % 4]);
        pool.rest(TickMath.getSqrtRatioAtTick(t) + 1, l);
        (uint256 op, uint256 flow) = policy.DEPTH().depth(address(pool), T0, T1, BAND, 300, 1800, up, !up, up, false);
        pool.setLive(uint128(bound(add, l, type(uint128).max)));
        int24 s = pool.tickSpacing();
        int24 mid = pool.tick() / s * s;
        pool.setNet(mid + s, int128(uint128(bound(add, 0, 1e30))));
        pool.setNet(mid - s, -int128(uint128(bound(add, 0, 1e30))));
        (uint256 op2, uint256 flow2) = policy.DEPTH().depth(address(pool), T0, T1, BAND, 300, 1800, up, !up, up, false);
        assertLe(op2, op);
        assertLe(flow2, flow);
    }

    uint256[] internal _at;
    uint256[] internal _sold;

    /// Random entries at random moments, under a depth that changes: what passes in any `twapWindow` seconds that end at an
    /// accepted one is at most the depth of the band read there; and an entry is refused by the flow only for calls less
    /// than a window and a sixth old.
    /// forge-config: default.fuzz.runs = 300
    function testFuzz_flowOverAnyWindow(uint256 seed, uint32 window) public {
        window = uint32(bound(window, 600, 65_534));
        _deploy(500, 10);
        pool.rest(3603700000000000000000000000, 1_317_800_000_000);
        pool.setRing(65_535, 65_535);
        MamoruActionPolicyV5.Init memory i = _init(address(pool), BAND, false, 1, 1e30, 1e30);
        (i.twapWindow, i.twapShortWindow) = (window, window / 5);
        _enable(account, ID, i);
        for (uint256 k; k < 60; k++) {
            uint256 h = uint256(keccak256(abi.encode(seed, k)));
            uint256 ts = vm.getBlockTimestamp() + (h & 1 == 0 ? (h >> 8) % 60 : (h >> 8) % window);
            vm.warp(ts);
            pool.setLive(uint128(1_317_800_000_000 * ((h >> 80) % 100 + 1) / 100));
            (uint256 op, uint256 flow) =
                policy.DEPTH().depth(address(pool), T0, T1, BAND, i.twapShortWindow, window, false, true, false, false);
            uint256 v = (h >> 120) % (op * 5 / 4) + 1;
            uint256 sixth = (uint256(window) + 5) / 6;
            (uint256 now_, uint256 inWindow, uint256 atMost) = (v, v, v);
            for (uint256 n; n < _at.length; n++) {
                if (_at[n] == ts) now_ += _sold[n];
                if (_at[n] + window > ts) inWindow += _sold[n];
                if (_at[n] + window + sixth > ts) atMost += _sold[n];
            }
            if (_swap(true, v) == 0) {
                assertLe(now_, op);
                assertLe(inWindow, flow);
                _at.push(ts);
                _sold.push(v);
            } else {
                assertTrue(now_ > op || atMost > flow, "refused with room left");
            }
        }
    }

    /// `opRoom` is the policy's answer: in any state, an entry of the room passes and one unit more does not, and where it
    /// says 0 nothing passes. In the budget token, for a swap and for a mint.
    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_opRoomIsWhatPasses(uint256 seed, bool in1) public {
        _deploy(500, 10);
        pool.rest(TickMath.getSqrtRatioAtTick(int24(int256(seed % 40_000)) - 20_000) + 7, uint128(1e12 + (seed >> 16) % 1e18));
        _enable(account, ID, _init(address(pool), BAND, in1, 1, _some(seed, 1), _some(seed, 1) * 3));
        for (uint256 k; k < 6; k++) {
            uint256 h = uint256(keccak256(abi.encode(seed, k)));
            vm.warp(vm.getBlockTimestamp() + (h % 3) * 300);
            if ((h >> 8) % 4 == 0) pool.setLive(uint128((h >> 16) % (2 * uint256(pool.liquidity()) + 1)));
            if ((h >> 48) % 4 == 0) pool.setMean((h >> 56) % 1e18);
            if ((h >> 88) % 6 == 0) pool.setRing(uint16(1_799 + (h >> 96) % 4), 2_000);
            if ((h >> 104) % 5 == 0) pool.push(_target(pool.sqrtP(), uint24((h >> 112) % 120), (h >> 120) & 1 == 0));
            if ((h >> 128) % 5 == 0) pool.setMeanTick(pool.tick() + int24(int256((h >> 136) % 260)) - 130);
            if ((h >> 144) % 9 == 0) {
                vm.prank(GUARDIAN);
                policy.pause(account);
            }
            (uint256 down, uint256 up, uint256 provide) = policy.opRoom(account, address(pool));
            _isExact(in1 ? up : down, !in1, false);
            _isExact(provide, !in1, true);
            if ((in1 ? down : up) == 0) assertEq(_tryEntry(1e6, in1, false), 1, "no exit");
            uint256 room = in1 ? up : down;
            if (room != 0) _tryEntry((h >> 160) % room + 1, !in1, false); // and the state goes on
        }
    }

    function _some(uint256 seed, uint256 k) internal pure returns (uint128) {
        return uint128(uint256(keccak256(abi.encode(seed, "budget", k))) % 1e18 + 1);
    }

    function _isExact(uint256 room, bool zeroForOne, bool provide) internal {
        uint256 snap = vm.snapshotState();
        assertEq(_tryEntry(room + 1, zeroForOne, provide), 1, "one unit over the room");
        vm.revertToState(snap);
        if (room != 0) assertEq(_tryEntry(room, zeroForOne, provide), 0, "the room");
        vm.revertToState(snap);
    }

    /// 1 when validation refuses or reverts.
    function _tryEntry(uint256 amount, bool zeroForOne, bool provide) internal returns (uint256) {
        try this.entry(amount, zeroForOne, provide) returns (uint256 x) {
            return x;
        } catch {
            return 1;
        }
    }

    function entry(uint256 amount, bool zeroForOne, bool provide) external returns (uint256) {
        if (provide) return zeroForOne ? _mint(amount, 0) : _mint(0, amount);
        return _swap(zeroForOne, amount);
    }
}

/// Decimals and price magnitudes: the bound in USDC-like units is the same money whatever the pair's decimals.
contract MamoruActionPolicyV5Decimals is V5Fixture {
    /// price of token0 in token1 = num/den in raw units; the budget token is the 6-decimal one.
    /// `rawPerUsd`: raw units of the other token worth 1 USD.
    function _case(uint256 num, uint256 den, bool in1, uint256 rawPerUsd) internal {
        _deploy(3000, 60);
        // sqrt(num/den) * 2^96
        uint160 p = uint160(_sqrt(FullMath.mulDiv(num, 1 << 192, den)));
        // 1,000 USD of depth per tick, about: L = value * 2^96 / sqrt price move
        uint256 usdMove = in1 ? _target(p, 10, true) - p : 0;
        uint128 l = in1
            ? uint128(FullMath.mulDiv(10_000e6, Q96, usdMove))
            : uint128(FullMath.mulDiv(FullMath.mulDiv(10_000e6, p, Q96), _target(p, 10, false), p - _target(p, 10, false)));
        pool.rest(p, l);
        _enable(BAND, in1, 1_000_000e6);
        (uint256 down, uint256 up,) = policy.opRoom(account, address(pool));
        assertApproxEqRel(in1 ? up : down, 10_000e6, 0.001e18, "stable side: 10k");
        assertApproxEqRel(in1 ? down : up, 10_000e6, 0.003e18, "other side: 10k, valued at the end of the move");
        // One other token at a time: 9,700 USD worth passes, 10,100 does not.
        assertEq(_swap(in1, 10_100 * rawPerUsd), 1);
        assertEq(_swap(in1, 9_700 * rawPerUsd), 0);
        _nextBlock();
        assertEq(_swap(!in1, 10_100e6), 1);
        assertEq(_swap(!in1, 9_900e6), 0);
    }

    function _sqrt(uint256 x) internal pure returns (uint256 y) {
        y = x;
        uint256 z = x / 2 + 1;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
    }

    function test_18and6_budgetIn1() public {
        _case(2_000e6, 1e18, true, 1e18 / 2_000); // WETH/USDC
    }

    function test_18and6_lowPrice() public {
        _case(8_900, 1e18, true, uint256(1e24) / 8_900); // WMON/USDC at 0.0089
    }

    function test_6and8_budgetIn0() public {
        _case(1e8, 100_000e6, false, 1e8 / 100_000); // USDC/cbBTC
    }

    function test_6and18_budgetIn0() public {
        _case(1e18, 2_000e6, false, 1e18 / 2_000); // USDC/WETH, the other order
    }

    function test_6and6() public {
        _case(1, 1, false, 1e6); // USDC/USDT
        _case(1, 1, true, 1e6);
    }
}
