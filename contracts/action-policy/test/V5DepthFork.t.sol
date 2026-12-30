// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IUniswapV3Pool} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol";
import {TickMath} from "@uniswap/v3-core/contracts/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v3-core/contracts/libraries/FullMath.sol";
import {OracleLibrary} from "@uniswap/v3-periphery/contracts/libraries/OracleLibrary.sol";
import {LiquidityAmounts} from "@uniswap/v3-periphery/contracts/libraries/LiquidityAmounts.sol";
import {MamoruActionPolicyV5, MamoruV5Depth} from "../src/MamoruActionPolicyV5.sol";
import {
    MamoruActionPolicyV3,
    ConfigId,
    MintParams,
    ExactInputSingleParams,
    DecreaseLiquidityParams,
    CollectParams,
    IERC20Min
} from "../src/MamoruActionPolicyV3.sol";

/**
 * MamoruActionPolicyV5's per-operation bound (otto/mamoru#410) on real Uniswap v3 pools: Mamoru's own on forks of Base and
 * Monad, and a fresh one whose liquidity the test owns. Every swap that passes is really executed, and the pool says how
 * far the price went. Addresses: packages/registry/{base,monad}.json.
 */
interface IRouterV5 {
    function exactInputSingle(ExactInputSingleParams calldata) external payable returns (uint256);
}

interface INpmV5 {
    function mint(MintParams calldata) external payable returns (uint256, uint128, uint256, uint256);
    function decreaseLiquidity(DecreaseLiquidityParams calldata) external payable returns (uint256, uint256);
    function collect(CollectParams calldata) external payable returns (uint256, uint256);
}

interface IFactoryV5 {
    function createPool(address, address, uint24) external returns (address);
}

/// ERC-20 for the fresh pool: the deployer holds the supply.
contract V5Token {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(address to) {
        balanceOf[to] = type(uint200).max;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        return true;
    }
}

abstract contract V5ForkBase is Test {
    address constant SS = 0x00000000002B0eCfbD0496EE71e01257dA0E37DE;
    address constant GUARDIAN = address(0x6A2d1A9);
    ConfigId constant ID = ConfigId.wrap(bytes32(uint256(1)));
    uint256 constant Q96 = 1 << 96;

    address npm;
    address router;
    address factory;
    MamoruActionPolicyV5 policy;
    address safe = makeAddr("safe");

    function _deployPolicy() internal {
        policy = new MamoruActionPolicyV5(
            SS, npm, router, factory, GUARDIAN, new address[](0), address(0), address(0), 0
        );
    }

    function _init(address pool, uint24 band, uint24 anchor, bool in1, uint128 perWindow)
        internal
        pure
        returns (MamoruActionPolicyV5.Init memory)
    {
        return MamoruActionPolicyV5.Init({
            pool: pool,
            twapWindow: 1800,
            twapShortWindow: 300,
            bandTicks: band,
            generation: 1,
            anchorTick: 0,
            anchorBand: anchor,
            budgetIn1: in1,
            budgetWindow: 1 days,
            perWindow: perWindow,
            total: type(uint128).max,
            admit: new uint256[](0)
        });
    }

    function _enable(address pool, uint24 band, uint24 anchor, bool in1, uint128 perWindow) internal {
        vm.prank(SS);
        policy.initializeWithMultiplexer(safe, ID, abi.encode(_init(pool, band, anchor, in1, perWindow)));
    }

    function _sp(address pool) internal view returns (uint160 p) {
        (p,,,,,,) = IUniswapV3Pool(pool).slot0();
    }

    function _call(address pool, bool zeroForOne, uint256 amount) internal view returns (ExactInputSingleParams memory s) {
        IUniswapV3Pool v = IUniswapV3Pool(pool);
        (address a, address b) = zeroForOne ? (v.token0(), v.token1()) : (v.token1(), v.token0());
        (uint256 minOut, uint160 limit) = policy.swapBounds(safe, pool, a, amount);
        s = ExactInputSingleParams(a, b, v.fee(), safe, amount, minOut, limit);
    }

    function _validate(ExactInputSingleParams memory s) internal returns (bool) {
        vm.prank(SS);
        return policy.checkAction(ID, safe, router, 0, abi.encodeWithSelector(0x04e45aaf, s)) == 0;
    }

    function _execute(ExactInputSingleParams memory s) internal {
        deal(s.tokenIn, safe, s.amountIn);
        _send(s);
    }

    /// With what the account holds.
    function _send(ExactInputSingleParams memory s) internal {
        vm.startPrank(safe);
        IERC20Min(s.tokenIn).approve(router, s.amountIn);
        IRouterV5(router).exactInputSingle(s);
        vm.stopPrank();
    }

    /// The farthest price `n` ticks allow from `p`.
    function _end(uint160 p, uint24 n, bool up) internal pure returns (uint160) {
        uint160 r = TickMath.getSqrtRatioAtTick(-int24(n));
        return uint160(up ? FullMath.mulDiv(p, Q96, r) : FullMath.mulDivRoundingUp(p, r, Q96));
    }

    function _within(uint160 from, uint160 to, uint24 n) internal pure returns (bool) {
        return to >= from ? to <= _end(from, n, true) : to >= _end(from, n, false);
    }

    /// The largest swap the policy takes, in each direction, really executed: the price stays within the limit. One and a
    /// half times that is refused.
    function _largestSwapStaysWithinTheLimit(address pool, uint24 band, bool in1) internal {
        uint24 n = policy.DEPTH().impactTicks(band);
        uint160 p0 = _sp(pool);
        (uint256 down, uint256 up,) = policy.opRoom(safe, pool);
        console2.log("  room, budget units: token0 sold / token1 sold", down, up);
        for (uint256 k; k < 2; k++) {
            bool zeroForOne = k == 0;
            uint256 room = zeroForOne ? down : up;
            // In the token sold, at the spot.
            uint256 amount = room;
            if (zeroForOne && in1) amount = FullMath.mulDiv(FullMath.mulDiv(room, Q96, p0), Q96, p0);
            if (!zeroForOne && !in1) amount = FullMath.mulDiv(FullMath.mulDiv(room, p0, Q96), p0, Q96);
            uint256 snap = vm.snapshotState();
            // A 1 % band: the other token is valued up to ~2 % over the spot.
            uint256 ok = amount * 97 / 100;
            assertFalse(_validate(_call(pool, zeroForOne, amount * 3 / 2)), "1.5x the room must be refused");
            ExactInputSingleParams memory s = _call(pool, zeroForOne, ok);
            assertTrue(_validate(s), "97% of the room must pass");
            _execute(s);
            uint160 p1 = _sp(pool);
            assertTrue(_within(p0, p1, n), "moved past the limit");
            assertTrue(p1 != p0);
            console2.log("  ticks moved (x100), limit (x100):", _bps(p0, p1), uint256(n) * 100);
            vm.revertToState(snap);
        }
    }

    /// Price move in hundredths of a tick, about.
    function _bps(uint160 a, uint160 b) internal pure returns (uint256) {
        (uint256 hi, uint256 lo) = a > b ? (a, b) : (b, a);
        return (hi - lo) * 2 * 1e6 / lo;
    }
}

/// Mamoru's three pools on Base, at a block of 28 Dec 2026.
contract V5DepthBaseFork is V5ForkBase {
    uint256 constant FORK_BLOCK = 76_750_000;
    address constant POOL_STABLE = 0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1; // USDC/USDT 0.01 %
    address constant POOL_BTC = 0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef; // USDC/cbBTC 0.05 %
    address constant POOL_ETH = 0x6c561B446416E1A00E8E93E221854d6eA4171372; // WETH/USDC 0.3 %

    function setUp() public {
        vm.createSelectFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), FORK_BLOCK);
        npm = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
        router = 0x2626664c2603336E57B271c5C0b26F421741e481;
        factory = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
        _deployPolicy();
    }

    function test_btc() public {
        _enable(POOL_BTC, 100, 0, false, 1_000_000e6);
        _largestSwapStaysWithinTheLimit(POOL_BTC, 100, false);
    }

    function test_eth() public {
        _enable(POOL_ETH, 100, 0, true, 10_000_000e6);
        _largestSwapStaysWithinTheLimit(POOL_ETH, 100, true);
    }

    function test_stable() public {
        _enable(POOL_STABLE, 10, 40, false, 1_000_000e6);
        _largestSwapStaysWithinTheLimit(POOL_STABLE, 10, false);
    }
}

/// WMON/USDC on Monad, the ticket's pool, at a block of 28 Dec 2026. Forge gives a run one EVM, so Monad's tests run apart:
///   forge test --match-contract Monad --match-path 'test/{V5DepthFork,V5SetupFork,DeployV5}.t.sol' --fork-url $MONAD_RPC_URL
contract V5DepthMonadFork is V5ForkBase {
    uint256 constant FORK_BLOCK = 134_990_000;
    address constant POOL = 0x659bD0BC4167BA25c62E05656F78043E7eD4a9da; // WMON/USDC 0.3 %, USDC token1

    function setUp() public {
        vm.createSelectFork(vm.envOr("MONAD_FORK_RPC_URL", string("https://rpc.monad.xyz")), FORK_BLOCK);
        npm = 0x7197E214c0b767cFB76Fb734ab638E2c192F4E53;
        router = 0xfE31F71C1b106EAc32F1A19239c9a9A72ddfb900;
        factory = 0x204FAca1764B154221e35c0d20aBb3c525710498;
        _deployPolicy();
    }

    /// The live pool holds 2,000 observations (1,800 until about block 131.27M): what V5 asks for a 1,800 s window. At
    /// 1,800 it takes no entry, and an exit all the same.
    function test_theLiveRingIsEnoughAndTheOldOneWasNot() public {
        (,,, uint16 held,,,) = IUniswapV3Pool(POOL).slot0();
        assertEq(held, 2_000);
        _enable(POOL, 100, 0, true, 15_000e6);
        assertTrue(_validate(_call(POOL, false, 1e6)));

        // slot0's fourth value. (Not in the pool's storage: its index is past 1,800 now, and `observe` would lose its way.)
        _nextSecond();
        (uint160 sp, int24 tick, uint16 at,, uint16 next, uint8 fee, bool open) = IUniswapV3Pool(POOL).slot0();
        vm.mockCall(
            POOL, abi.encodeWithSignature("slot0()"), abi.encode(sp, tick, at, uint16(1_800), next, fee, open)
        );
        (uint256 down, uint256 up, uint256 provide) = policy.opRoom(safe, POOL);
        assertGt(down, 0, "WMON to USDC");
        assertEq(up + provide, 0);
        assertFalse(_validate(_call(POOL, false, 1e6)));
        assertTrue(_validate(_call(POOL, true, 1e18)));
    }

    function _nextSecond() internal {
        vm.roll(block.number + 1);
        vm.warp(vm.getBlockTimestamp() + 1);
    }

    /// The ticket on the live pool: V3 refuses the 449 USDC swap under a 15,000 USDC daily budget; V5 takes it, it
    /// executes, and the price moves at most 10 ticks. A 1,500 USDC swap is refused by V5 too.
    function test_ticketCaseOnTheLivePool() public {
        MamoruActionPolicyV5.Init memory i = _init(POOL, 100, 0, true, 15_000e6);
        MamoruActionPolicyV3 v3 = new MamoruActionPolicyV3(
            SS, npm, router, factory, GUARDIAN, new address[](0), address(0), address(0), 0
        );
        vm.startPrank(SS);
        vm.expectRevert(abi.encodeWithSelector(MamoruActionPolicyV3.BadInit.selector, 11));
        v3.initializeWithMultiplexer(safe, ID, abi.encode(i));
        v3.initializeWithMultiplexer(safe, ID, abi.encode(uint256(3), i));
        policy.initializeWithMultiplexer(safe, ID, abi.encode(uint256(3), i));
        vm.stopPrank();

        ExactInputSingleParams memory s = _call(POOL, false, 449e6);
        vm.prank(SS);
        assertEq(v3.checkAction(ID, safe, router, 0, abi.encodeWithSelector(0x04e45aaf, s)), 1, "V3 refuses");
        assertFalse(_validate(_call(POOL, false, 1_500e6)), "V5 refuses an oversized one");
        assertTrue(_validate(s), "V5 takes it");
        uint160 p0 = _sp(POOL);
        _execute(s);
        assertTrue(_within(p0, _sp(POOL), 10));
        console2.log("449 USDC on WMON/USDC moved the price, ticks x100:", _bps(p0, _sp(POOL)));
    }

    function test_wmon() public {
        _enable(POOL, 100, 0, true, 15_000e6);
        _largestSwapStaysWithinTheLimit(POOL, 100, true);
    }
}

/// A fresh real pool (Base's factory): the test owns all of its liquidity.
abstract contract V5FreshPool is V5ForkBase {
    V5Token t0;
    V5Token t1;
    address pool;
    uint256 baseId; // the liquidity it starts with
    uint128 baseL;

    function _fresh() internal {
        _fresh(2_000);
    }

    /// The runbook's target is 2,000; `ring` other than that only to show the limit.
    function _fresh(uint16 ring) internal {
        vm.createSelectFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), 76_750_000);
        npm = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
        router = 0x2626664c2603336E57B271c5C0b26F421741e481;
        factory = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
        _deployPolicy();
        V5Token a = new V5Token(address(this));
        V5Token b = new V5Token(address(this));
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        pool = IFactoryV5(factory).createPool(address(t0), address(t1), 500);
        IUniswapV3Pool(pool).initialize(TickMath.getSqrtRatioAtTick(3) + 12345);
        // In steps, as the deploy scripts do: all the slots at once is over the gas one call gets here.
        for (uint16 n = 300; n < ring; n += 300) IUniswapV3Pool(pool).increaseObservationCardinalityNext(n);
        IUniswapV3Pool(pool).increaseObservationCardinalityNext(ring);
        t0.approve(npm, type(uint256).max);
        t1.approve(npm, type(uint256).max);
        t0.approve(router, type(uint256).max);
        t1.approve(router, type(uint256).max);
        (baseId, baseL) = _add(-1_000, 1_000, 1_000_000e18);
        // The ring grows at the pool's first observation past its end (at once here: it held one), and needs 30 minutes
        // of history.
        _pass(1);
        _add(-1_000, 1_000, 1e18);
        _pass(1_801);
        if (ring > 1_800) _enable(pool, 100, 0, false, type(uint128).max / 2);
    }

    function _pass(uint256 secs) internal {
        vm.roll(block.number + 1);
        vm.warp(vm.getBlockTimestamp() + secs);
    }

    function _add(int24 lo, int24 hi, uint256 amount) internal returns (uint256 id, uint128 l) {
        (id, l,,) = INpmV5(npm).mint(
            MintParams(address(t0), address(t1), 500, lo, hi, amount, amount, 0, 0, address(this), block.timestamp)
        );
    }

    function _remove(uint256 id, uint128 l) internal {
        INpmV5(npm).decreaseLiquidity(DecreaseLiquidityParams(id, l, 0, 0, block.timestamp));
        INpmV5(npm).collect(CollectParams(id, address(this), type(uint128).max, type(uint128).max));
    }

    /// An entry's bound for that direction, in the token sold.
    function _depth(bool down) internal view returns (uint256 op) {
        (op,) = policy.DEPTH().depth(pool, address(t0), address(t1), 100, 300, 1800, !down, down, !down, false);
    }

    function _tick() internal view returns (int24 t) {
        (, t,,,,,) = IUniswapV3Pool(pool).slot0();
    }

    /// The most the policy takes now in that direction, in the token sold (the budget is in token0).
    function _most(bool down) internal view returns (uint256 amount) {
        (uint256 d, uint256 u,) = policy.opRoom(safe, pool);
        if (down) return d;
        if (u < 2) return 0;
        (int24 lo,) = policy.priceRange(safe, pool);
        return OracleLibrary.getQuoteAtTick(lo, uint128(u - 1), address(t0), address(t1));
    }

    /// Validates and executes the largest swap that the pool still fills whole before the edge of the range: what a stolen
    /// key would send. False when there is none.
    function _push(bool down) internal returns (bool) {
        uint256 amount = _most(down);
        uint256 edge = _toTheEdge(down);
        if (edge < amount) amount = edge;
        for (uint256 k; k < 4 && amount > 1e15; k++) {
            uint256 snap = vm.snapshotState();
            try this.pushOnce(down, amount) returns (bool ok) {
                if (ok) {
                    vm.deleteStateSnapshot(snap); // thousands of them in an hour's walk
                    return true;
                }
            } catch {}
            vm.revertToStateAndDelete(snap);
            amount = amount * 9 / 10;
        }
        return false;
    }

    /// What the pool takes, fee included, from the spot to the edge of the range. (Its liquidity is the same on every tick.)
    function _toTheEdge(bool down) internal view returns (uint256 a) {
        (, uint160 limit) = policy.swapBounds(safe, pool, down ? address(t0) : address(t1), 1e18);
        uint160 sp = _sp(pool);
        if (down ? sp <= limit : sp >= limit) return 0;
        uint128 l = IUniswapV3Pool(pool).liquidity();
        a = down
            ? LiquidityAmounts.getAmount0ForLiquidity(limit, sp, l)
            : LiquidityAmounts.getAmount1ForLiquidity(sp, limit, l);
        a = a * 1e6 / (1e6 - 500) * 9_999 / 10_000;
    }

    function pushOnce(bool down, uint256 amount) external returns (bool) {
        ExactInputSingleParams memory s = _call(pool, down, amount);
        if (!_validate(s)) return false;
        _execute(s);
        return true;
    }
}

contract V5DepthFreshPoolFork is V5FreshPool {
    function setUp() public {
        _fresh();
    }

    /// The measured depth is what the pool itself takes, fee aside, to go exactly to the limit, in each direction.
    function test_depthIsWhatThePoolTakes() public {
        _add(0, 10, 50_000e18); // ticks inside the walk, both sides
        _add(-10, 0, 20_000e18);
        _pass(1);
        vm.mockCall(pool, abi.encodeWithSignature("observe(uint32[])"), _hugeMean());
        for (uint256 k; k < 2; k++) {
            bool down = k == 0;
            uint256 d = _depth(down);
            uint256 snap = vm.snapshotState();
            uint256 b0 = down ? t0.balanceOf(address(this)) : t1.balanceOf(address(this));
            (address a, address b) = down ? (address(t0), address(t1)) : (address(t1), address(t0));
            IRouterV5(router).exactInputSingle(
                ExactInputSingleParams(a, b, 500, address(this), 1e30, 0, _end(_sp(pool), 10, !down))
            );
            uint256 spent = b0 - (down ? t0.balanceOf(address(this)) : t1.balanceOf(address(this)));
            uint256 net = spent * (1e6 - 500) / 1e6;
            assertLe(d, net + 5, "never more than the pool takes");
            assertApproxEqAbs(d, net, 5);
            vm.revertToState(snap);
        }
    }

    function _hugeMean() internal pure returns (bytes memory) {
        uint160[] memory s = new uint160[](2);
        s[1] = 300;
        return abi.encode(new int56[](2), s);
    }

    /// JIT on the real pool: a thousand times the liquidity, added in the same block, in range or beside it. The bound does
    /// not move. Left there for 10 of the 300 seconds, it is worth 300/290.
    function test_jitOnTheRealPool() public {
        uint256 down = _depth(true);
        uint256 up = _depth(false);
        uint256 snap = vm.snapshotState();
        _add(-10, 10, 1_000_000_000e18);
        assertLe(_depth(true), down, "in range, same block");
        assertLe(_depth(false), up);
        _pass(10);
        assertApproxEqRel(_depth(true), down * 300 / 290, 0.001e18, "10 s of 300");
        assertGe(down * 300 / 290 + 10, _depth(true));
        vm.revertToState(snap);
        _add(10, 20, 1_000_000_000e18);
        _add(-20, -10, 1_000_000_000e18);
        assertLe(_depth(true), down, "beside the spot, same block");
        assertLe(_depth(false), up);
        _pass(300);
        assertLe(_depth(true), down + 1, "beside it, however long: it is never the pool's in-range liquidity");
        assertLe(_depth(false), up + 1);
    }

    /// Liquidity taken out in the same block counts at once.
    function test_liquidityRemovedInTheBlock() public {
        (uint256 id, uint128 l) = _add(-1_000, 1_000, 9_000_000e18);
        _pass(301);
        uint256 with_ = _depth(true);
        _remove(id, l);
        assertApproxEqRel(_depth(true), with_ / 10, 0.001e18);
    }

    /// A batch of eight swaps, all validated on the same pool state as SmartSession does, then all executed: together they
    /// move the price at most the limit. Without the sum each of them alone would pass.
    function test_batchOfSwapsMovesThePriceOnce() public {
        (uint256 room,,) = policy.opRoom(safe, pool);
        uint160 p0 = _sp(pool);
        ExactInputSingleParams memory s = _call(pool, true, room / 3);
        uint256 passed;
        for (uint256 k; k < 8; k++) {
            if (_validate(s)) passed++;
        }
        assertEq(passed, 3);
        for (uint256 k; k < passed; k++) {
            _execute(s);
        }
        assertTrue(_within(p0, _sp(pool), 10));
        for (uint256 k = passed; k < 8; k++) {
            _execute(s); // what V3 would have let through
        }
        assertFalse(_within(p0, _sp(pool), 10));
    }

    /// The liquidity of the pool leaves for a moment and comes back: refused while it is away, and until the mean of the
    /// last five minutes has forgotten it. Decided on purpose: a mean that forgets faster is one JIT raises faster.
    function test_refusedAfterAVacuumUntilTheWindowPasses() public {
        uint256 before = _depth(true);
        vm.mockCall(pool, abi.encodeWithSignature("liquidity()"), abi.encode(uint128(0)));
        assertEq(_depth(true), 0);
        vm.clearMockedCalls();
        assertEq(_depth(true), before);
    }

    // ================================================================ the way out

    /// Out of a pool that has gone thin, on the real one. The others leave, the account takes its position out, and for two
    /// seconds the pool is nearly empty, so the average of five minutes is worth nothing; then a little liquidity stands.
    /// Decrease and collect passed, an entry of any useful size does not, and the token1 is sold for the budget token now,
    /// in slices of ten ticks, one every two seconds, while others bring the price back between them.
    function test_wayOutOfAThinPool() public {
        (uint256 id, uint128 l) = _position(50_000e18);
        _remove(baseId, baseL);
        _pass(400);
        (uint256 m0, uint256 m1) = policy.decreaseMins(safe, pool, id, l);
        _session(npm, abi.encodeWithSelector(0x0c49ccbe, DecreaseLiquidityParams(id, l, m0, m1, block.timestamp)));
        _session(npm, abi.encodeWithSelector(0xfc6f7865, CollectParams(id, safe, type(uint128).max, type(uint128).max)));
        _pass(2);
        _add(-1_000, 1_000, 30_000e18);
        assertLt(_most(true), _most(false) / 100, "no way in to speak of");
        uint256 left = t1.balanceOf(safe);
        assertGt(left, 40_000e18);
        uint256 slices;
        while (left != 0) {
            uint256 a = _most(false);
            assertGt(a, 100e18, "a way out in every block");
            if (a > left) a = left;
            uint160 p0 = _sp(pool);
            ExactInputSingleParams memory s = _call(pool, false, a);
            assertTrue(_validate(s), "a slice");
            _send(s);
            assertTrue(_within(p0, _sp(pool), 10));
            IRouterV5(router).exactInputSingle(
                ExactInputSingleParams(address(t0), address(t1), 500, address(this), 1e30, 0, p0)
            );
            left = t1.balanceOf(safe);
            slices++;
            _pass(2);
        }
        console2.log("  slices to sell the position's token1:", slices);
        assertLt(slices, 300, "ten minutes");
    }

    // ================================================================ the walk

    /// A stolen key, nobody else trading, and a budget that stops nothing: one swap of the most the policy takes at every
    /// timestamp for an hour (Base has five blocks a second, Monad about three: they share it). Into the volatile token the flow holds it to a band each half hour.
    function test_walkForAnHour_entries() public {
        int24 from = _tick();
        _walkAnHour(true);
        int24 moved = from - _tick();
        assertGt(moved, 100, "the walk is real");
        assertLe(moved, 201, "two bands in the hour");
        _pass(1_800);
        for (uint256 k; k < 80; k++) {
            _push(true);
            _pass(1);
        }
        assertLe(from - _tick(), 402, "and never more than a band in half an hour");
    }

    /// The same into the budget token. The flow does not stop an exit: what holds the pace is the two averages, and what
    /// holds the distance is the budget. The long average of a price climbing at r a second is 900 r behind it, and the
    /// range ends a band past the average: r = band / 900, four bands an hour, after the band there is at the start.
    function test_walkForAnHour_exits() public {
        int24 from = _tick();
        _walkAnHour(false);
        int24 moved = _tick() - from;
        assertGt(moved, 201, "faster than an entry");
        assertLe(moved, 500);
    }

    /// With a daily budget the pool's band covers (what V3 asks for at enable), exits go no farther than a band and what
    /// the bucket refills meanwhile.
    function test_walkForAnHour_exitsUnderABudgetV3Takes() public {
        (, uint256 flow) = policy.DEPTH().depth(pool, address(t0), address(t1), 100, 300, 1800, false, true, true, false);
        MamoruActionPolicyV5.Init memory i = _init(pool, 100, 0, false, uint128(flow));
        i.generation = 2;
        vm.prank(SS);
        policy.initializeWithMultiplexer(safe, ID, abi.encode(i));
        int24 from = _tick();
        _walkAnHour(false);
        assertLe(_tick() - from, 106);
    }

    function _walkAnHour(bool down) internal {
        vm.pauseGasMetering(); // an hour is over the gas forge gives one test
        int24 from = _tick();
        uint256 swaps;
        for (uint256 k; k < 3_600; k++) {
            if (_push(down)) swaps++;
            if (k % 600 == 599) console2.log("  minutes, ticks moved:", (k + 1) / 60, _abs(_tick() - from));
            _pass(1);
        }
        console2.log("  swaps:", swaps);
    }

    function _abs(int24 x) internal pure returns (uint256) {
        return uint256(int256(x < 0 ? -x : x));
    }

    // ================================================================ several accounts

    /// Fifteen accounts behind one key, all validated on one state of the pool, then all executed, each at its own bound.
    /// Together they move the price past ten ticks: the bound is each account's. None fills past the edge of the range.
    function test_manyAccountsInOneBundle() public {
        ExactInputSingleParams[] memory s = new ExactInputSingleParams[](15);
        uint160 p0 = _sp(pool);
        address first = safe;
        for (uint256 k; k < s.length; k++) {
            safe = address(uint160(0x5a7e0000 + k));
            _enable(pool, 100, 0, false, type(uint128).max / 2);
            s[k] = _call(pool, true, _most(true));
            assertTrue(_validate(s[k]));
        }
        uint256 filled;
        for (uint256 k; k < s.length; k++) {
            safe = address(uint160(0x5a7e0000 + k));
            try this.execute(s[k]) {
                filled++;
            } catch {}
        }
        safe = first;
        console2.log("  accounts filled, ticks x100:", filled, _bps(p0, _sp(pool)));
        assertFalse(_within(p0, _sp(pool), 50));
        assertTrue(_within(p0, _sp(pool), 100), "not past the range");
        assertLt(filled, s.length);
    }

    function execute(ExactInputSingleParams memory s) external {
        _execute(s);
    }

    // ================================================================ the ring

    /// Someone writes an observation every second, the last one at this very timestamp. A ring of as many slots as the
    /// window has seconds has lost the start of it; one more is enough. So V5 asks for more slots than seconds.
    function test_ringUnderAWriteEverySecond() public {
        _fresh(1_800);
        _writeEverySecond(2 * 1_800);
        (,,, uint16 held,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(held, 1_800);
        uint32[] memory ago = new uint32[](2);
        ago[0] = 1_800;
        vm.expectRevert(bytes("OLD"));
        IUniswapV3Pool(pool).observe(ago);
        vm.expectRevert(abi.encodeWithSelector(MamoruActionPolicyV3.ObservationCardinalityTooLow.selector, 1_800, 1_800));
        this.enableHere();

        _fresh(1_801);
        _writeEverySecond(2 * 1_801);
        (,,, held,,,) = IUniswapV3Pool(pool).slot0();
        assertEq(held, 1_801);
        IUniswapV3Pool(pool).observe(ago);
        (uint256 down, uint256 up, uint256 provide) = policy.opRoom(safe, pool);
        assertGt(down, 0);
        assertGt(up, 0);
        assertGt(provide, 0);
    }

    function enableHere() external {
        _enable(pool, 100, 0, false, 1e18);
    }

    function _writeEverySecond(uint256 n) internal {
        for (uint256 k; k < n; k++) {
            _pass(1);
            bool down = k % 2 == 0;
            (address a, address b) = down ? (address(t0), address(t1)) : (address(t1), address(t0));
            IRouterV5(router).exactInputSingle(
                ExactInputSingleParams(a, b, 500, address(this), 1e30, 0, _end(_sp(pool), 2, !down)) // the tick has to change
            );
        }
    }

    // ----------------------------------------------------------------

    /// A position of the account's, admitted by the owner's approval.
    function _position(uint256 amount) internal returns (uint256 id, uint128 l) {
        (id, l,,) = INpmV5(npm).mint(
            MintParams(address(t0), address(t1), 500, -500, 500, amount, amount, 0, 0, safe, block.timestamp)
        );
        MamoruActionPolicyV5.Init memory i = _init(pool, 100, 0, false, type(uint128).max / 2);
        i.generation = 2;
        i.admit = new uint256[](1);
        i.admit[0] = id;
        vm.prank(SS);
        policy.initializeWithMultiplexer(safe, ID, abi.encode(i));
    }

    /// One call of the session: validated by the policy, then sent by the account.
    function _session(address target, bytes memory data) internal {
        vm.prank(SS);
        assertEq(policy.checkAction(ID, safe, target, 0, data), 0);
        vm.prank(safe);
        (bool ok,) = target.call(data);
        assertTrue(ok);
    }
}

/// Random sessions on a real pool: batches of swaps in either direction, other people's swaps and liquidity, time.
contract V5PoolHandler is Test {
    V5InvariantFork immutable t;
    uint256 public batches;
    uint256 public accepted;
    uint256 public refused;
    uint256 public worst; // most ticks x100 one batch moved the price
    bool public broken;

    constructor(V5InvariantFork _t) {
        t = _t;
    }

    function batch(uint256 seed, uint8 n) external {
        n = uint8(bound(n, 1, 6));
        (uint256 a, uint256 r, uint256 ticks, bool ok) = t.runBatch(seed, n);
        batches++;
        accepted += a;
        refused += r;
        if (ticks > worst) worst = ticks;
        if (!ok) broken = true;
    }

    function someoneSwaps(uint256 seed) external {
        t.someoneSwaps(seed);
    }

    function someoneAddsOrRemoves(uint256 seed) external {
        t.someoneAddsOrRemoves(seed);
    }

    function wait(uint256 secs) external {
        t.passTime(bound(secs, 1, 900));
    }
}

contract V5InvariantFork is V5FreshPool {
    V5PoolHandler handler;
    uint256 constant PER_WINDOW = 40_000e18;
    uint256 startedAt;
    uint256 spent;
    uint256[] ids;
    uint128[] ls;

    function setUp() public {
        _fresh();
        MamoruActionPolicyV5.Init memory i = _init(pool, 100, 0, false, uint128(PER_WINDOW));
        i.generation = 2;
        vm.prank(SS);
        policy.initializeWithMultiplexer(safe, ID, abi.encode(i));
        startedAt = vm.getBlockTimestamp();
        handler = new V5PoolHandler(this);
        targetContract(address(handler));
    }

    modifier onlyHandler() {
        require(msg.sender == address(handler));
        _;
    }

    /// Validates `n` random swaps on one pool state, then executes the accepted ones, as one userOp does.
    function runBatch(uint256 seed, uint256 n) external onlyHandler returns (uint256 a, uint256 r, uint256 ticks, bool ok) {
        passTime_(1 + seed % 5);
        ExactInputSingleParams[] memory acc = new ExactInputSingleParams[](n);
        uint160 p0 = _sp(pool);
        (uint256 room,,) = policy.opRoom(safe, pool);
        for (uint256 k; k < n; k++) {
            uint256 h = uint256(keccak256(abi.encode(seed, k)));
            uint256 amount = bound(h, 1, room + room / 2 + 1);
            try this.tryValidate((seed >> 9) & 1 == 0, amount) returns (bool pass, ExactInputSingleParams memory s) {
                if (pass) {
                    acc[a++] = s;
                    spent += amount;
                } else {
                    r++;
                }
            } catch {
                r++;
            }
        }
        for (uint256 k; k < a; k++) {
            deal(acc[k].tokenIn, safe, acc[k].amountIn);
            vm.startPrank(safe);
            IERC20Min(acc[k].tokenIn).approve(router, acc[k].amountIn);
            try IRouterV5(router).exactInputSingle(acc[k]) {} catch {} // a minimum missed: nothing moved
            vm.stopPrank();
        }
        uint160 p1 = _sp(pool);
        ticks = _bps(p0, p1);
        ok = _within(p0, p1, 10);
    }

    function tryValidate(bool down, uint256 amount) external returns (bool pass, ExactInputSingleParams memory s) {
        s = _call(pool, down, amount);
        pass = _validate(s);
    }

    function someoneSwaps(uint256 seed) external onlyHandler {
        bool down = seed & 1 == 0;
        (address a, address b) = down ? (address(t0), address(t1)) : (address(t1), address(t0));
        uint160 p = _sp(pool);
        uint160 lim = down ? TickMath.getSqrtRatioAtTick(-900) : TickMath.getSqrtRatioAtTick(900);
        if (down ? p <= lim : p >= lim) return;
        IRouterV5(router).exactInputSingle(
            ExactInputSingleParams(a, b, 500, address(this), bound(seed >> 1, 1e6, 20_000e18), 0, lim)
        );
    }

    function someoneAddsOrRemoves(uint256 seed) external onlyHandler {
        if (seed & 1 == 0 && ids.length != 0) {
            _remove(ids[ids.length - 1], ls[ls.length - 1]);
            ids.pop();
            ls.pop();
            return;
        }
        (, int24 tick,,,,,) = IUniswapV3Pool(pool).slot0();
        int24 mid = tick / 10 * 10;
        int24 w = int24(uint24(1 + (seed >> 8) % 6)) * 10;
        int24 off = (int24(uint24((seed >> 16) % 5)) - 2) * 10;
        (uint256 id, uint128 l) = _add(mid + off - w, mid + off + w, bound(seed >> 32, 1e18, 10_000_000e18));
        ids.push(id);
        ls.push(l);
    }

    function passTime(uint256 secs) external onlyHandler {
        passTime_(secs);
    }

    function passTime_(uint256 secs) internal {
        _pass(secs);
    }

    /// What passes in one block never moves the pool's price past the limit, whatever others did before.
    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_oneBlockMovesThePriceAtMostTheLimit() public view {
        assertFalse(handler.broken());
    }

    /// The 24 h budget holds over any number of small operations: a full bucket plus what has refilled since. (Amounts of
    /// token1 are worth token0 to within the 900 ticks others may push the price here: 10 %.)
    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_dailyFlowHolds() public view {
        uint256 cap = PER_WINDOW + PER_WINDOW * (vm.getBlockTimestamp() - startedAt) / 1 days;
        assertLe(spent * 90 / 100, cap);
        assertLe(policy.spendOf(safe, pool).total, cap);
    }

    function afterInvariant() public view {
        console2.log("batches / accepted / refused", handler.batches(), handler.accepted(), handler.refused());
        console2.log("worst move, ticks x100", handler.worst());
    }
}
