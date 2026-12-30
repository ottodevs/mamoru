// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

import {IUniswapV3Pool} from "@uniswap/v3-core/contracts/interfaces/IUniswapV3Pool.sol";
import {TickMath} from "@uniswap/v3-core/contracts/libraries/TickMath.sol";
import {LiquidityAmounts} from "@uniswap/v3-periphery/contracts/libraries/LiquidityAmounts.sol";
import {MamoruActionPolicyV3} from "../src/MamoruActionPolicyV3.sol";
import {MamoruActionPolicyV5} from "../src/MamoruActionPolicyV5.sol";
import {V5Token} from "./V5DepthFork.t.sol";
import {
    BaseV3Fixture,
    V3SetupBase,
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

interface ISmartSessionPolicies {
    function getPermissionIDs(address account) external view returns (bytes32[] memory);
    function getEnabledActions(address account, bytes32 permissionId) external view returns (bytes32[] memory);
    function getActionPolicies(address account, bytes32 permissionId, bytes32 actionId)
        external
        view
        returns (address[] memory);
}

contract V5SetupUserOpsBase is V3SetupUserOpsBase {
    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }

    /// What the Worker reads to know which contract's pause counts (apps/mamoru-app, stop-reads.ts): the live SmartSession
    /// names the policy of every action of every session it lists, the vault and bridge families too.
    function test_smartSessionNamesThePolicyOfEachSession() public view {
        ISmartSessionPolicies s = ISmartSessionPolicies(SMART_SESSION);
        bytes32[] memory ids = s.getPermissionIDs(safe);
        assertGe(ids.length, 5);
        for (uint256 i; i < ids.length; i++) {
            bytes32[] memory actions = s.getEnabledActions(safe, ids[i]);
            assertGt(actions.length, 0);
            for (uint256 k; k < actions.length; k++) {
                address[] memory policies = s.getActionPolicies(safe, ids[i], actions[k]);
                assertEq(policies.length, 1);
                assertEq(policies[0], address(v3));
            }
        }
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

/// A real pool on which this test owns all the liquidity, and an account with a manage-any session there whose budget stops
/// nothing. Its operations go through SmartSession and the EntryPoint.
abstract contract V5FreshPoolUserOps is BaseV3Fixture {
    V5Token t0;
    V5Token t1;
    address pool;
    address safe;
    bytes32 pid;

    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }

    function _freshPoolAndSafe() internal {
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
}

/// Decrease and swap with the account holding 99 parts in 100 of the pool. The policy reads the depth at validation, before
/// any call of the operation executes.
contract V5DecreaseThenSwapBase is V5FreshPoolUserOps {
    uint256 id;
    uint128 liq;

    function setUp() public {
        _freshPoolAndSafe();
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

/// Somebody else's account in the bundle: takes any operation, holds liquidity in the pool, takes it out and puts it back.
contract V5Stranger {
    address immutable ENTRY;
    address immutable NPM;
    address immutable T0;
    address immutable T1;
    uint256 public id;
    uint128 public liq;

    constructor(address entry, address npm, address t0, address t1) {
        (ENTRY, NPM, T0, T1) = (entry, npm, t0, t1);
        V5Token(t0).approve(npm, type(uint256).max);
        V5Token(t1).approve(npm, type(uint256).max);
    }

    receive() external payable {}

    function validateUserOp(PackedUserOperation calldata, bytes32, uint256 missing) external returns (uint256) {
        require(msg.sender == ENTRY);
        if (missing != 0) {
            (bool ok,) = msg.sender.call{value: missing}("");
            require(ok);
        }
        return 0;
    }

    function put(uint256 amount) external {
        (id, liq,,) = INpmOrder(NPM).mint(
            MintParams(T0, T1, 500, -1_000, 1_000, amount, amount, 0, 0, address(this), block.timestamp)
        );
    }

    function take() external {
        (bool ok,) = NPM.call(
            abi.encodeWithSelector(bytes4(0x0c49ccbe), DecreaseLiquidityParams(id, liq, 0, 0, block.timestamp))
        );
        require(ok);
        INPMView(NPM).collect(CollectParams(id, address(this), type(uint128).max, type(uint128).max));
    }
}

/// What the bounds are worth when the liquidity they were measured on is gone at execution: the EntryPoint validates every
/// operation of a bundle first and executes them after. A stolen key is its own bundler.
contract V5InterleavedWalkBase is V5FreshPoolUserOps {
    V5Stranger stranger;
    uint256 constant STANDING = 99_000e18;

    function setUp() public {
        _freshPoolAndSafe();
        stranger = new V5Stranger(ENTRY_POINT, NPM, address(t0), address(t1));
        vm.deal(address(stranger), 100 ether);
        t0.transfer(address(stranger), 10 * STANDING);
        t1.transfer(address(stranger), 10 * STANDING);
        stranger.put(STANDING);
        t0.transfer(safe, 1_000_000e18);
        _pass(1_801); // standing for the whole long window: the averages have it
    }

    function _strangers(bytes memory callData, uint192 key) internal view returns (PackedUserOperation memory op) {
        op.sender = address(stranger);
        op.nonce = IEntryPoint(ENTRY_POINT).getNonce(address(stranger), key);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(200_000) << 128) | 2_000_000);
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1_000_000) << 128) | 50_000_000);
    }

    /// The most of token0 (the budget token: a buy) that the liquidity left takes before the edge of the range.
    function _toTheEdge(uint128 left) internal view returns (uint256 amount, uint256 minOut, uint160 limit) {
        (, limit) = v3.swapBounds(safe, pool, address(t0), 1e18);
        (uint160 sp,,,,,,) = IPool(pool).slot0();
        if (sp <= limit) return (0, 0, 0);
        amount = LiquidityAmounts.getAmount0ForLiquidity(limit, sp, left) * 1e6 / (1e6 - 500) * 9_999 / 10_000;
        if (amount < 1e12) return (0, 0, 0);
        (minOut, limit) = v3.swapBounds(safe, pool, address(t0), amount);
    }

    /// One bundle: the stranger's liquidity out, the session's buy, the liquidity back in. False when the range leaves no
    /// room to buy, or the buy did not go through.
    function _bundle() internal returns (uint256 sold) {
        (uint256 amount, uint256 minOut, uint160 limit) =
            _toTheEdge(IUniswapV3Pool(pool).liquidity() - stranger.liq());
        if (amount == 0) return 0;
        Execution[] memory xs = new Execution[](2);
        xs[0] = Execution(address(t0), 0, abi.encodeCall(IERC20.approve, (ROUTER, amount)));
        xs[1] = Execution(
            ROUTER,
            0,
            abi.encodeCall(
                IRouter.exactInputSingle,
                (ExactInputSingleParams(address(t0), address(t1), 500, safe, amount, minOut, limit))
            )
        );
        PackedUserOperation[] memory ops = new PackedUserOperation[](3);
        ops[0] = _strangers(abi.encodeCall(V5Stranger.take, ()), 0);
        ops[1] = _op(safe, _batch(xs), pid);
        ops[2] = _strangers(abi.encodeCall(V5Stranger.put, (STANDING)), 1);
        uint256 had = t0.balanceOf(safe);
        vm.prank(bundler, bundler);
        IEntryPoint(ENTRY_POINT).handleOps(ops, payable(bundler));
        return had - t0.balanceOf(safe);
    }

    /// The flow is measured on the liquidity standing at validation and spent on what is left at execution, so it stops
    /// nothing: buys go at the pace of the averages, as exits do (test_walkForAnHour_exits), about four bands an hour and
    /// not two. What the account sells for it is a hundredth of what the flow allows.
    function test_walkForAnHour_liquidityOutBetweenValidationAndExecution() public {
        vm.pauseGasMetering();
        int24 from = _tick();
        uint256 swaps;
        uint256 sold;
        (, uint256 flow) = MamoruActionPolicyV5(address(v3)).DEPTH().depth(
            pool, address(t0), address(t1), 100, 300, 1800, false, true, false, false
        );
        for (uint256 k; k < 720; k++) {
            uint256 s = _bundle();
            if (s != 0) swaps++;
            sold += s;
            if (k == 0) console2.log("  first bundle, ticks moved:", uint256(int256(from - _tick())));
            if (k % 120 == 119) console2.log("  minutes, ticks moved:", (k + 1) / 12, uint256(int256(from - _tick())));
            _pass(5);
        }
        int24 moved = from - _tick();
        console2.log("  swaps, sold in the hour / flow of half an hour (1e18):", swaps, sold / 1e18, flow / 1e18);
        assertGt(moved, 300, "past what the flow is there to stop: 201 in the hour");
        assertLe(moved, 500, "the pace of the averages");
        assertLt(sold, flow / 10);
        assertGt(IUniswapV3Pool(pool).liquidity(), 90 * uint256(stranger.liq()) / 100, "and the liquidity is back in");
    }
}

/// MONAD_GAS_CAPS (packages/policy): the same three limits as on Base. What a swap, a mint and an increase need of them
/// on WMON/USDC, through the sleeve's three sessions, on the EVM of the chain the run forks (see V5DepthMonadFork).
contract V5UserOpGasMonad is V3SetupBase {
    uint256 constant FORK_BLOCK = 134_990_000;
    address constant NPM = 0x7197E214c0b767cFB76Fb734ab638E2c192F4E53;
    address constant ROUTER = 0xfE31F71C1b106EAc32F1A19239c9a9A72ddfb900;
    address constant FACTORY = 0x204FAca1764B154221e35c0d20aBb3c525710498;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603;
    address constant POOL = 0x659bD0BC4167BA25c62E05656F78043E7eD4a9da; // WMON/USDC 0.3%
    uint256 constant CAP = 3_000_000; // maxVerificationGasLimit

    address safe;
    bytes32 pidSwap;
    bytes32 pidMint;
    bytes32 pidManage;

    function _newPolicy(bytes memory args) internal override returns (MamoruActionPolicyV3) {
        return MamoruActionPolicyV3(deployCode(v5Artifact(), args));
    }

    function setUp() public {
        vm.createSelectFork(vm.envOr("MONAD_FORK_RPC_URL", string("https://rpc.monad.xyz")), FORK_BLOCK);
        v3 = _newPolicy(
            abi.encode(SMART_SESSION, NPM, ROUTER, FACTORY, address(0x6A2d1A9), new address[](0), address(0), address(0), uint32(0))
        );
        _deployCommon();
        Session[] memory s =
            _uniTriple(Pool(POOL, WMON, USDC, USDC, 100, 0, true, 100_000e6, 500_000e6), NPM, ROUTER, 0x10);
        (safe,) = _deploy(_deployCall(s, 77), 100_000_000);
        assertTrue(safe != address(0), "deploy");
        assertEq(_allEnabled(safe, s), 3);
        (pidSwap, pidMint, pidManage) = (_pid(s[0]), _pid(s[1]), _pid(s[2]));
        vm.deal(safe, 100 ether);
        deal(USDC, safe, 10_000e6);
        deal(WMON, safe, 1_000_000e18);
    }

    /// The smallest verificationGasLimit the operation passes with, by bisection.
    function _need(bytes memory callData, bytes32 pid) internal returns (uint256 hi) {
        assertTrue(_passes(callData, pid, CAP), "within the cap");
        uint256 lo = 50_000;
        hi = CAP;
        while (hi - lo > 5_000) {
            uint256 mid = (lo + hi) / 2;
            if (_passes(callData, pid, mid)) hi = mid;
            else lo = mid;
        }
    }

    /// Validated under that limit and executed. Leaves the state as it was. Every probe starts cold.
    function _passes(bytes memory callData, bytes32 pid, uint256 limit) internal returns (bool ok) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = _op(safe, callData, pid);
        ops[0].accountGasLimits = bytes32((limit << 128) | 2_000_000);
        bytes32 h = IEntryPoint(ENTRY_POINT).getUserOpHash(ops[0]);
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(sessionKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h)));
        ops[0].signature = abi.encodePacked(bytes1(0x00), pid, r, s, v);
        uint256 snap = vm.snapshotState();
        for (uint256 k; k < cold.length; k++) {
            vm.cool(cold[k]);
        }
        vm.recordLogs();
        vm.prank(bundler, bundler);
        try IEntryPoint(ENTRY_POINT).handleOps(ops, payable(bundler)) {
            Vm.Log[] memory logs = vm.getRecordedLogs();
            for (uint256 i; i < logs.length; i++) {
                if (logs[i].topics[0] == USER_OP_EVENT && logs[i].emitter == ENTRY_POINT) {
                    (, ok,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                }
            }
            assertTrue(ok, "executed");
        } catch {}
        vm.revertToState(snap);
    }

    address[] cold;

    function _report(string memory label, bytes memory callData, bytes32 pid) internal {
        cold = [
            ENTRY_POINT, SAFE_SINGLETON, SAFE7579, SMART_SESSION, OWNABLE_VALIDATOR, TIME_FRAME, gasPolicy, address(v3), safe,
            address(MamoruActionPolicyV5(address(v3)).DEPTH()), NPM, ROUTER, FACTORY, WMON, USDC, POOL
        ];
        uint256 need = _need(callData, pid);
        console2.log(label, need);
        assertLt(need, CAP);
    }

    /// What this EVM charges for a slot read for the first time: 8,100 on Monad, 2,100 on Ethereum and Base.
    function test_gas_userOpsUnderTheCap() public {
        vm.cool(POOL);
        uint256 g = gasleft();
        IUniswapV3Pool(POOL).liquidity();
        console2.log("  first read of the pool, gas:", g - gasleft());

        (uint256 down, uint256 up, uint256 provide) = MamoruActionPolicyV5(address(v3)).opRoom(safe, POOL);
        console2.log("  room, USDC: down, up, provide", down / 1e6, up / 1e6, provide / 1e6);
        uint256 usdc = up * 9 / 10;
        (uint256 minOut, uint160 limit) = v3.swapBounds(safe, POOL, USDC, usdc);
        Execution[] memory xs = new Execution[](2);
        xs[0] = Execution(USDC, 0, abi.encodeCall(IERC20.approve, (ROUTER, usdc)));
        xs[1] = Execution(
            ROUTER,
            0,
            abi.encodeCall(IRouter.exactInputSingle, (ExactInputSingleParams(USDC, WMON, 3000, safe, usdc, minOut, limit)))
        );
        _report("  swap USDC to WMON (approve, swap):", _batch(xs), pidSwap);

        (, int24 tick,,,,,) = IPool(POOL).slot0();
        int24 lower = (tick / 60 - 25) * 60;
        int24 upper = (tick / 60 + 25) * 60;
        uint256 each = provide * 4 / 10;
        uint256 wmon = _wmonFor(each, tick);
        xs = new Execution[](3);
        xs[0] = Execution(WMON, 0, abi.encodeCall(IERC20.approve, (address(v3), wmon)));
        xs[1] = Execution(USDC, 0, abi.encodeCall(IERC20.approve, (address(v3), each)));
        xs[2] = Execution(
            address(v3),
            0,
            abi.encodeCall(
                MamoruActionPolicyV3.mint,
                (MintParams(WMON, USDC, 3000, lower, upper, wmon, each, 0, 0, safe, block.timestamp))
            )
        );
        _report("  mint (approve, approve, mint):", _batch(xs), pidMint);
        _report("  the same mint under manage-any:", _batch(xs), pidManage);
    }

    function _wmonFor(uint256 usdc, int24 tick) internal pure returns (uint256) {
        uint256 sp = TickMath.getSqrtRatioAtTick(tick);
        return ((usdc << 96) / sp << 96) / sp;
    }
}
