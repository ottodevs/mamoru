// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {Safe7579MultiChainValidator, PackedUserOperation} from "../src/Safe7579MultiChainValidator.sol";
import {ISafe, IProxyFactory, ISharedSigner, ISignerFactory, WebAuthnSigner} from "./OwnerCheckFork.t.sol";

struct DepositInfo {
    uint256 deposit;
    bool staked;
    uint112 stake;
    uint32 unstakeDelaySec;
    uint48 withdrawTime;
}

interface IEntryPoint {
    error FailedOp(uint256 opIndex, string reason);
    error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner);

    function handleOps(PackedUserOperation[] calldata ops, address payable beneficiary) external;
    function getNonce(address sender, uint192 key) external view returns (uint256);
    function getUserOpHash(PackedUserOperation calldata op) external view returns (bytes32);
    function incrementNonce(uint192 key) external;
    function balanceOf(address account) external view returns (uint256);
    function getDepositInfo(address account) external view returns (DepositInfo memory);
}

interface ISafeOwners {
    function removeOwner(address prevOwner, address owner, uint256 threshold) external;
    function isOwner(address owner) external view returns (bool);
}

interface ISafe7579 {
    function installModule(uint256 moduleType, address module, bytes calldata initData) external;
    function isModuleInstalled(uint256 moduleType, address module, bytes calldata context) external view returns (bool);
    function setRegistry(address registry, address[] calldata attesters, uint8 threshold) external;
    function execute(bytes32 mode, bytes calldata executionCalldata) external;
    function isValidSignature(bytes32 hash, bytes calldata data) external view returns (bytes4);
}

interface ISmartSession {
    function enableSessions(Session[] calldata sessions) external returns (bytes32[] memory);
    function removeSession(bytes32 permissionId) external;
    function isPermissionEnabled(bytes32 permissionId, address account) external view returns (bool);
}

/// One call of a batch (ERC-7579).
struct Execution {
    address target;
    uint256 value;
    bytes callData;
}

struct ModuleInit {
    address module;
    bytes initData;
}

struct RegistryInit {
    address registry;
    address[] attesters;
    uint8 threshold;
}

interface ISafe7579Init {
    function initializeAccount(
        ModuleInit[] calldata validators,
        ModuleInit[] calldata executors,
        ModuleInit[] calldata fallbacks,
        ModuleInit[] calldata hooks,
        RegistryInit calldata registryInit
    ) external;
}

// SmartSession's DataTypes.sol.
struct PolicyData {
    address policy;
    bytes initData;
}

struct ERC7739Context {
    bytes32 appDomainSeparator;
    string[] contentName;
}

struct ERC7739Data {
    ERC7739Context[] allowedERC7739Content;
    PolicyData[] erc1271Policies;
}

struct ActionData {
    bytes4 actionTargetSelector;
    address actionTarget;
    PolicyData[] actionPolicies;
}

struct Session {
    address sessionValidator;
    bytes sessionValidatorInitData;
    bytes32 salt;
    PolicyData[] userOpPolicies;
    ERC7739Data erc7739Policies;
    ActionData[] actions;
    bool permitERC4337Paymaster;
}

/// What the test session may call, and nothing else.
contract Counter {
    mapping(address => uint256) public countOf;

    function ping() external {
        countOf[msg.sender]++;
    }
}

/// An action policy that says yes: the session's limits are not what these tests are about.
contract YesPolicy {
    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id != 0xffffffff;
    }

    function initializeWithMultiplexer(address, bytes32, bytes calldata) external {}

    function checkAction(bytes32, address, address, uint256, bytes calldata) external pure returns (uint256) {
        return 0;
    }
}

/// An owner that is a contract and keeps what it approves on chain: its signature is the same bytes for every approval.
contract FixedSignatureOwner {
    mapping(bytes32 => bool) public approved;

    function approve(bytes32 digest) external {
        approved[digest] = true;
    }

    function isValidSignature(bytes calldata data, bytes calldata) external view returns (bytes4) {
        return approved[keccak256(data)] ? bytes4(0x20c13b0b) : bytes4(0);
    }
}

/// Anyone's own account: its operation is always good, and runs a call of its choice. What a stranger needs to put one of
/// the account's ordinary Safe transactions inside a bundle, before an operation of that account.
contract StrangersAccount {
    function validateUserOp(PackedUserOperation calldata, bytes32, uint256) external pure returns (uint256) {
        return 0;
    }

    function run(address to, bytes calldata data) external {
        (bool ok,) = to.call(data);
        require(ok, "run");
    }
}

/**
 * The setup step of a NEW account that has both validators from its first block: the shape of MamoruRemoteInit (spec 010)
 * with the multichain validator beside SmartSession. The modules go in with no ERC-7484 registry, so nothing outside the
 * canonical stack can make the Safe undeployable, and the registry is on again before the setup ends. Delegatecalled by
 * Safe.setup. Test code.
 */
contract TwoValidatorsInit {
    function init(ModuleInit[] calldata validators, address registry, address[] calldata attesters, uint8 threshold)
        external
    {
        ISafe(address(this)).enableModule(0x7579EE8307284F293B1927136486880611F20002);
        ModuleInit[] memory none = new ModuleInit[](0);
        ISafe7579Init(address(this))
            .initializeAccount(validators, none, none, none, RegistryInit(address(0), new address[](0), 0));
        ISafe7579(address(this)).setRegistry(registry, attesters, threshold);
    }
}

/**
 * otto/mamoru#598: a Mamoru account on forks of Base, Monad and Ethereum at pinned blocks: Safe 1.4.1, Safe7579 from the
 * launchpad, SmartSession with one live session, EntryPoint v0.7, and the deployed passkey signers. Same address on the
 * three. Keys come from fixed strings. Anvil semantics, never a live chain.
 */
abstract contract AccountFixture is Test {
    address constant DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant SAFE_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address constant PROXY_FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address constant MULTISEND = 0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526;
    address constant SHARED_SIGNER = 0x94a4F6affBd8975951142c3999aEAB7ecee555c2;
    address constant SIGNER_FACTORY = 0xF7488fFbe67327ac9f37D5F722d83Fc900852Fbf;
    address constant P256_VERIFIER = 0xc2b78104907F722DABAc4C69f826a522B2754De4;
    address constant SAFE7579 = 0x7579EE8307284F293B1927136486880611F20002;
    address constant LAUNCHPAD = 0x7579011aB74c46090561ea277Ba79D510c6C00ff;
    address constant REGISTRY = 0x000000000069E2a187AEFFb852bF3cCdC95151B2;
    address constant RHINESTONE = 0x000000333034E9f539ce08819E12c1b8Cb29084d;
    address constant SMART_SESSION = 0x00000000002B0eCfbD0496EE71e01257dA0E37DE;
    address constant OWNABLE_VALIDATOR = 0x2483DA3A338895199E5e538530213157e931Bf06;
    IEntryPoint constant ENTRY_POINT = IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    uint176 constant VERIFIERS = uint176((uint256(0x100) << 160) | uint256(uint160(P256_VERIFIER)));
    uint256 constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;

    uint256 constant BASE_BLOCK = 73_305_000;
    uint256 constant MONAD_BLOCK = 132_713_000;
    uint256 constant ETH_BLOCK = 26_678_000;
    /// Later than the three pinned blocks, which are up to 75 minutes apart.
    uint256 constant CLOCK = 1_797_852_000;

    uint256[3] forks;
    string[3] names = ["base", "monad", "ethereum"];

    uint256 mainKey = uint256(keccak256("mamoru 598 main passkey")) % P256_N;
    uint256 newKey = uint256(keccak256("mamoru 598 new passkey")) % P256_N;
    uint256 walletKey = uint256(keccak256("mamoru 598 wallet"));
    uint256 sessionKey = uint256(keccak256("mamoru 598 session"));
    address wallet;
    address relayer = makeAddr("relayer");

    Safe7579MultiChainValidator validator;
    Counter counter;
    YesPolicy policy;
    TwoValidatorsInit twoInit;
    ISafe safe;
    address newSigner;
    bytes32 pid;

    /// Every switch sets the clock again: with tests in parallel, a fork's time set earlier does not always survive a
    /// switch (Foundry 1.7.1; with -j 1 it does).
    function _on(uint256 i) internal {
        vm.selectFork(forks[i]);
        vm.warp(CLOCK);
    }

    function _setUpForks() internal {
        wallet = vm.addr(walletKey);
        forks[0] = vm.createFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), BASE_BLOCK);
        forks[1] = vm.createFork(vm.envOr("MONAD_FORK_RPC_URL", string("https://rpc.monad.xyz")), MONAD_BLOCK);
        forks[2] = vm.createFork(
            vm.envOr("ETHEREUM_FORK_RPC_URL", string("https://eth-mainnet.public.blastapi.io")), ETH_BLOCK
        );
        for (uint256 i; i < 3; i++) {
            _on(i);
            _shared(i);
            address[] memory owners = new address[](1);
            owners[0] = SHARED_SIGNER;
            address s = _deployAccount(owners, 1, 0);
            if (i == 0) safe = ISafe(s);
            assertEq(s, address(safe), "account: same address on every fork");
            _installByOwner(s);
        }
    }

    // ------------------------------------------------------------ what every chain has

    function _create2(bytes memory initCode) internal returns (address a) {
        a = vm.computeCreate2Address(0, keccak256(initCode), DEPLOYER);
        if (a.code.length != 0) return a;
        (bool ok,) = DEPLOYER.call(abi.encodePacked(bytes32(0), initCode));
        require(ok && a.code.length != 0, "create2");
    }

    function _shared(uint256 i) internal {
        address v = _create2(type(Safe7579MultiChainValidator).creationCode);
        if (i == 0) validator = Safe7579MultiChainValidator(v);
        assertEq(v, address(validator), "validator: same address on every fork");
        counter = Counter(_create2(type(Counter).creationCode));
        policy = YesPolicy(_create2(type(YesPolicy).creationCode));
        twoInit = TwoValidatorsInit(_create2(type(TwoValidatorsInit).creationCode));
        // Monad mainnet has no passkey signer factory: replay its canonical creation calldata, as the coordinator would.
        if (SIGNER_FACTORY.code.length == 0) {
            bytes memory input =
                vm.parseJsonBytes(vm.readFile("../../packages/scenarios/monad/webauthn-factory.json"), ".input");
            (bool ok,) = DEPLOYER.call(input);
            require(ok, "factory replay");
        }
        (uint256 x, uint256 y) = vm.publicKeyP256(newKey);
        // createSigner is permissionless: the relayer sends it before the approval lands.
        address f = ISignerFactory(SIGNER_FACTORY).createSigner(x, y, VERIFIERS);
        if (i == 0) newSigner = f;
        assertEq(f, newSigner, "new signer: same address on every fork");
    }

    // ------------------------------------------------------------ accounts

    function _session() internal view returns (Session[] memory ss) {
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(sessionKey);
        ss = new Session[](1);
        ss[0].sessionValidator = OWNABLE_VALIDATOR;
        ss[0].sessionValidatorInitData = abi.encode(uint256(1), signers);
        ss[0].actions = new ActionData[](1);
        ss[0].actions[0].actionTarget = address(counter);
        ss[0].actions[0].actionTargetSelector = Counter.ping.selector;
        ss[0].actions[0].actionPolicies = new PolicyData[](1);
        ss[0].actions[0].actionPolicies[0] = PolicyData(address(policy), "");
    }

    function _pid(Session memory s) internal pure returns (bytes32) {
        return keccak256(abi.encode(s.sessionValidator, s.sessionValidatorInitData, s.salt));
    }

    function _ms(uint8 op, address to, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodePacked(op, to, uint256(0), data.length, data);
    }

    function _multiSend(bytes memory packed) internal pure returns (bytes memory) {
        return abi.encodeWithSignature("multiSend(bytes)", packed);
    }

    function _configureCall() internal view returns (bytes memory) {
        (uint256 x, uint256 y) = vm.publicKeyP256(mainKey);
        return abi.encodeCall(ISharedSigner.configure, (WebAuthnSigner(x, y, VERIFIERS)));
    }

    function _initializer(address[] memory owners, uint256 threshold, address to, bytes memory data)
        internal
        view
        returns (bytes memory)
    {
        bytes memory packed = abi.encodePacked(_ms(1, to, data), _ms(1, SHARED_SIGNER, _configureCall()));
        return abi.encodeCall(
            ISafe.setup,
            (owners, threshold, MULTISEND, _multiSend(packed), SAFE7579, address(0), 0, payable(address(0)))
        );
    }

    /// Today's account: the launchpad installs SmartSession with its session and trusts the Rhinestone attester.
    function _deployAccount(address[] memory owners, uint256 threshold, uint256 salt) internal returns (address) {
        ModuleInit[] memory validators = new ModuleInit[](1);
        Session[] memory ss = _session();
        pid = _pid(ss[0]);
        validators[0] = ModuleInit(SMART_SESSION, abi.encodePacked(uint8(2), abi.encode(ss)));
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
        return IProxyFactory(PROXY_FACTORY)
            .createProxyWithNonce(SAFE_L2, _initializer(owners, threshold, LAUNCHPAD, launch), salt);
    }

    /// A new account: the same, with the validator in its setup.
    function _newAccountInitializer() internal view returns (bytes memory) {
        ModuleInit[] memory validators = new ModuleInit[](2);
        validators[0] = ModuleInit(SMART_SESSION, abi.encodePacked(uint8(2), abi.encode(_session())));
        validators[1] = ModuleInit(address(validator), "");
        address[] memory owners = new address[](1);
        owners[0] = SHARED_SIGNER;
        return _initializer(
            owners,
            1,
            address(twoInit),
            abi.encodeCall(TwoValidatorsInit.init, (validators, REGISTRY, _rhinestone(), 1))
        );
    }

    function _rhinestone() internal pure returns (address[] memory a) {
        a = new address[](1);
        a[0] = RHINESTONE;
    }

    /// An existing account gets the validator in one owner transaction: registry off, install, registry back on, and every
    /// approval signed before this moment void. The registry is off for the length of this batch only, so the install asks
    /// no third party and leaves no attestation.
    function _installCalls(address s) internal view returns (bytes memory) {
        return abi.encodePacked(_bareInstallCalls(s), _revokeAllCall());
    }

    /// The same without `revokeAll`: what an install must not be.
    function _bareInstallCalls(address s) internal view returns (bytes memory) {
        return abi.encodePacked(
            _ms(0, s, abi.encodeCall(ISafe7579.setRegistry, (address(0), new address[](0), 0))),
            _ms(0, s, abi.encodeCall(ISafe7579.installModule, (1, address(validator), ""))),
            _ms(0, s, abi.encodeCall(ISafe7579.setRegistry, (REGISTRY, _rhinestone(), 1)))
        );
    }

    function _revokeAllCall() internal view returns (bytes memory) {
        return _ms(0, address(validator), abi.encodeCall(Safe7579MultiChainValidator.revokeAll, ()));
    }

    function _installByOwner(address s) internal {
        _ownerTx(s, MULTISEND, _multiSend(_installCalls(s)), 1);
    }

    /// An ordinary Safe transaction approved by the main passkey, on this chain only (today's path).
    function _ownerTx(address s, address to, bytes memory data, uint8 op) internal {
        (bool ok, bytes memory ret) = s.call(_ownerTxBytes(s, to, data, op));
        require(ok && abi.decode(ret, (bool)), "owner tx");
    }

    /// Its bytes, as anyone can read them while it is pending.
    function _ownerTxBytes(address s, address to, bytes memory data, uint8 op) internal view returns (bytes memory) {
        bytes32 h = _ownerTxHash(s, to, data, op, ISafe(s).nonce());
        return _execBytes(to, data, op, _contractSig(SHARED_SIGNER, _assertion(mainKey, h)));
    }

    function _ownerTxHash(address s, address to, bytes memory data, uint8 op, uint256 nonce)
        private
        view
        returns (bytes32)
    {
        return ISafe(s).getTransactionHash(to, 0, data, op, 0, 0, 0, address(0), address(0), nonce);
    }

    function _execBytes(address to, bytes memory data, uint8 op, bytes memory sig) private pure returns (bytes memory) {
        return abi.encodeCall(ISafe.execTransaction, (to, 0, data, op, 0, 0, 0, address(0), payable(address(0)), sig));
    }

    // ------------------------------------------------------------ signatures

    function _b64url(bytes32 b) internal pure returns (bytes memory out) {
        out = bytes(vm.toBase64URL(abi.encodePacked(b)));
        uint256 n = out.length;
        while (n > 0 && out[n - 1] == "=") n--;
        assembly {
            mstore(out, n)
        }
    }

    /// A WebAuthn assertion over `challenge`, encoded the way the Safe passkey signers decode it.
    function _assertion(uint256 key, bytes32 challenge) internal pure returns (bytes memory) {
        return _assertion(key, challenge, false);
    }

    /// Every P-256 signature (r, s) has a twin (r, n - s), which anyone can compute. `high` asks for the larger s.
    function _assertion(uint256 key, bytes32 challenge, bool high) internal pure returns (bytes memory) {
        bytes memory authData = abi.encodePacked(keccak256("mamoru.test"), uint8(0x05), uint32(1)); // UP | UV
        string memory fields = '"origin":"https://mamoru.test","crossOrigin":false';
        bytes memory clientData =
            abi.encodePacked('{"type":"webauthn.get","challenge":"', _b64url(challenge), '",', fields, "}");
        (bytes32 r, bytes32 s) = vm.signP256(key, sha256(abi.encodePacked(authData, sha256(clientData))));
        uint256 sv = (uint256(s) > P256_N / 2) != high ? P256_N - uint256(s) : uint256(s);
        return abi.encode(authData, fields, uint256(r), sv);
    }

    function _contractSig(address owner, bytes memory sig) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes32(uint256(uint160(owner))), uint256(65), uint8(0), sig.length, sig);
    }

    function _ecdsa(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------ operations

    /// What the relayer sends: no fee, so the account pays nothing and needs no deposit; fixed limits.
    function _op(address s, bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op.sender = s;
        op.nonce = ENTRY_POINT.getNonce(s, uint192(uint256(uint160(address(validator))) << 32));
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(900_000) << 128) | 400_000);
    }

    function _call(address target, bytes memory data) internal pure returns (Execution memory) {
        return Execution(target, 0, data);
    }

    function _addOwner(address s, address owner) internal pure returns (Execution memory) {
        return _call(s, abi.encodeCall(ISafe.addOwnerWithThreshold, (owner, 1)));
    }

    /// A call on its own: what a session sends, and what a front that hides an operation would sign.
    function _bare(Execution memory c) internal pure returns (bytes memory) {
        return abi.encodeCall(ISafe7579.execute, (bytes32(0), abi.encodePacked(c.target, c.value, c.callData)));
    }

    /// What the app builds under an approval: a batch that reverts whole, and first in it the account's `revokeAll` count
    /// as it is now on this fork.
    function _guarded(address s, Execution memory c) internal view returns (bytes memory) {
        Execution[] memory batch = new Execution[](2);
        uint256 revocations = validator.revocationsOf(s);
        batch[0] =
            _call(address(validator), abi.encodeCall(Safe7579MultiChainValidator.requireNotRevoked, (revocations)));
        batch[1] = c;
        return abi.encodeCall(ISafe7579.execute, (bytes32(uint256(1) << 248), abi.encode(batch)));
    }

    function _hash(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    struct Approval {
        PackedUserOperation[3] ops;
        bytes32[3] leaf;
        bytes32 root;
        uint48 validAfter;
        uint48 validUntil;
    }

    /// One operation per chain and the tree over them: root = H(H(base, monad), ethereum).
    function _approval(address s, Execution memory c) internal returns (Approval memory a) {
        for (uint256 i; i < 3; i++) {
            _on(i);
            a.ops[i] = _op(s, _guarded(s, c));
        }
        _tree(a);
    }

    /// The leaf of an operation, for the epoch its account has now on this fork.
    function _leaf(PackedUserOperation memory op) internal view returns (bytes32) {
        return validator.operationLeaf(ENTRY_POINT.getUserOpHash(op), validator.epochOf(op.sender));
    }

    function _tree(Approval memory a) internal {
        for (uint256 i; i < 3; i++) {
            _on(i);
            a.leaf[i] = _leaf(a.ops[i]);
        }
        a.root = _hash(_hash(a.leaf[0], a.leaf[1]), a.leaf[2]);
        (a.validAfter, a.validUntil) = (uint48(CLOCK - 60), uint48(CLOCK + 1 hours));
    }

    function _proof(Approval memory a, uint256 i) internal pure returns (bytes memory) {
        if (i == 2) return abi.encodePacked(uint8(1), a.validAfter, a.validUntil, _hash(a.leaf[0], a.leaf[1]));
        return abi.encodePacked(uint8(2), a.validAfter, a.validUntil, a.leaf[1 - i], a.leaf[2]);
    }

    function _digest(Approval memory a) internal view returns (bytes32) {
        return validator.approvalHash(a.root, a.validAfter, a.validUntil);
    }

    bytes32 constant USER_OP_EVENT =
        keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");

    /// The relayer's own transaction. Returns the execution's success and the transaction's gas (with --isolate).
    function _send(PackedUserOperation memory op, bytes memory signature)
        internal
        returns (bool success, uint256 gasUsed)
    {
        op.signature = signature;
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.recordLogs();
        vm.prank(relayer, relayer);
        ENTRY_POINT.handleOps(ops, payable(relayer));
        gasUsed = vm.lastCallGas().gasTotalUsed;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(ENTRY_POINT) && logs[i].topics[0] == USER_OP_EVENT) {
                (, success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                return (success, gasUsed);
            }
        }
        revert("no UserOperationEvent");
    }

    /// The EntryPoint refuses the operation at validation, with this reason: nothing runs and no nonce is spent.
    function _refused(PackedUserOperation memory op, bytes memory signature, string memory reason) internal {
        op.signature = signature;
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, reason));
        vm.prank(relayer, relayer);
        ENTRY_POINT.handleOps(ops, payable(relayer));
    }

    // ------------------------------------------------------------ approvals of `safe`

    string constant BAD_SIGNATURE = "AA24 signature error";

    /// The main passkey's answer to one prompt.
    function _byMain(Approval memory a) internal view returns (bytes memory) {
        return _contractSig(SHARED_SIGNER, _assertion(mainKey, _digest(a)));
    }

    function _sig(Approval memory a, uint256 i, bytes memory sigs) internal pure returns (bytes memory) {
        return abi.encodePacked(_proof(a, i), sigs);
    }

    /// Sends the approval's operation on every chain; each must run.
    function _everywhere(Approval memory a, bytes memory sigs, string memory what) internal {
        for (uint256 i; i < 3; i++) {
            _on(i);
            (bool ok, uint256 gasUsed) = _send(a.ops[i], _sig(a, i, sigs));
            assertTrue(ok, string.concat(what, ": ", names[i]));
            if (bytes(what).length != 0) console2.log(string.concat(what, ", ", names[i], ":"), gasUsed);
        }
    }

    function _isOwner(address who) internal view returns (bool) {
        return ISafeOwners(address(safe)).isOwner(who);
    }

    // ------------------------------------------------------------ trees of any shape, on one chain

    struct Tree {
        PackedUserOperation[] ops;
        bytes32[] leaves;
        uint48 validAfter;
        uint48 validUntil;
        bytes sigs;
    }

    /// One prompt of the main passkey over every leaf of the tree.
    function _signTree(Tree memory t) internal view {
        t.sigs = _contractSig(
            SHARED_SIGNER, _assertion(mainKey, validator.approvalHash(_rootOf(t.leaves), t.validAfter, t.validUntil))
        );
    }

    /// The signature of the operation at `index`.
    function _treeSig(Tree memory t, uint256 index) internal pure returns (bytes memory) {
        (uint8 depth, bytes memory proof) = _pathOf(t.leaves, index);
        return abi.encodePacked(depth, t.validAfter, t.validUntil, proof, t.sigs);
    }

    /// The next level: pairs hashed, a last one without a pair carried up.
    function _up(bytes32[] memory level) internal pure returns (bytes32[] memory next) {
        next = new bytes32[]((level.length + 1) / 2);
        for (uint256 i; i < next.length; i++) {
            next[i] = 2 * i + 1 < level.length ? _hash(level[2 * i], level[2 * i + 1]) : level[2 * i];
        }
    }

    function _rootOf(bytes32[] memory level) internal pure returns (bytes32) {
        while (level.length > 1) level = _up(level);
        return level[0];
    }

    function _pathOf(bytes32[] memory level, uint256 index) internal pure returns (uint8 depth, bytes memory proof) {
        while (level.length > 1) {
            if (index ^ 1 < level.length) (depth, proof) = (depth + 1, abi.encodePacked(proof, level[index ^ 1]));
            (level, index) = (_up(level), index / 2);
        }
    }

    // ------------------------------------------------------------ the session beside them

    function _sessionOp(address s) internal view returns (PackedUserOperation memory op, bytes memory sig) {
        op = _op(s, _bare(_call(address(counter), abi.encodeCall(Counter.ping, ()))));
        op.nonce = ENTRY_POINT.getNonce(s, uint192(uint256(uint160(SMART_SESSION)) << 32));
        bytes32 h = ENTRY_POINT.getUserOpHash(op);
        bytes32 eth = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
        sig = abi.encodePacked(bytes1(0), pid, _ecdsa(sessionKey, eth));
    }
}
