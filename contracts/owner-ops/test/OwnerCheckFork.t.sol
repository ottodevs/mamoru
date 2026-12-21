// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

/**
 * otto/mamoru#598, spec 017 task T1: one owner approval, checked by each Safe's own `checkSignatures`, on forks of
 * Base, Monad and Ethereum at pinned blocks. Anvil semantics, never a live chain.
 *
 * OwnerCheckProbe stands in for the module: CREATE2 through the canonical deployer (same address on every fork), an
 * EIP-712 digest whose domain has no chain id, `v` read only in the first `threshold` slots (0, 27 or 28), then
 * `Safe.checkSignatures(digest, preimage, signatures)`. The Safe is the same address on the three forks (same factory,
 * singleton, initializer and salt). Its owners: the deployed SafeWebAuthnSharedSigner holding one passkey, a
 * SafeWebAuthnSignerFactory signer holding another, and an EOA.
 *
 * Results: specs/017-one-approval-all-chains/results/t1-owner-check.md.
 *   ./install.sh && forge test --match-path test/OwnerCheckFork.t.sol -vv
 * RPCs: BASE_FORK_RPC_URL, MONAD_FORK_RPC_URL, ETHEREUM_FORK_RPC_URL (public endpoints by default).
 */
interface ISafe {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes memory signatures
    ) external payable returns (bool);
    function getTransactionHash(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address refundReceiver,
        uint256 nonce
    ) external view returns (bytes32);
    function nonce() external view returns (uint256);
    function checkSignatures(bytes32 dataHash, bytes memory data, bytes memory signatures) external view;
    function approveHash(bytes32 hashToApprove) external;
    function enableModule(address module) external;
    function addOwnerWithThreshold(address owner, uint256 threshold) external;
    function changeThreshold(uint256 threshold) external;
    function getThreshold() external view returns (uint256);
    function isModuleEnabled(address module) external view returns (bool);
    function getOwners() external view returns (address[] memory);
}

interface IProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce) external returns (address);
}

struct WebAuthnSigner {
    uint256 x;
    uint256 y;
    uint176 verifiers;
}

interface ISharedSigner {
    function configure(WebAuthnSigner calldata signer) external;
    function getConfiguration(address account) external view returns (WebAuthnSigner memory);
}

interface ISignerFactory {
    function createSigner(uint256 x, uint256 y, uint176 verifiers) external returns (address);
    function getSigner(uint256 x, uint256 y, uint176 verifiers) external view returns (address);
}

struct AttestationRequest {
    address moduleAddress;
    uint48 expirationTime;
    bytes data;
    uint256[] moduleTypes;
}

struct AttestationRecord {
    uint48 time;
    uint48 expirationTime;
    uint48 revocationTime;
    uint32 moduleTypes;
    address moduleAddress;
    address attester;
    address dataPointer;
    bytes32 schemaUID;
}

struct ModuleRecord {
    bytes32 resolverUID;
    address sender;
    bytes metadata;
}

struct RevocationRequest {
    address moduleAddress;
}

interface IModuleRegistry {
    error AlreadyAttested();
    error InsufficientAttestations();

    function attest(bytes32 schemaUID, AttestationRequest[] calldata requests) external;
    function revoke(RevocationRequest calldata request) external;
    function trustAttesters(uint8 threshold, address[] calldata attesters) external;
    function checkForAccount(address smartAccount, address module) external view;
    function checkForAccount(address smartAccount, address module, uint256 moduleType) external view;
    function findAttestation(address module, address attester) external view returns (AttestationRecord memory);
    function findModule(address module) external view returns (ModuleRecord memory);
    function deployModule(bytes32 salt, bytes32 resolverUID, bytes calldata initCode, bytes calldata metadata, bytes calldata resolverContext)
        external
        payable
        returns (address);
}

/// The module's owner check and nothing else. The typed struct is a stand-in; T2 has the real OwnerOp.
contract OwnerCheckProbe {
    bytes32 internal constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,address verifyingContract)");
    bytes32 internal constant PROBE_TYPEHASH = keccak256("Probe(string action,address subject,uint48 validUntil)");

    error BadV(uint256 slot, uint8 v);
    error ShortSignatures();

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Mamoru Owner Ops"), keccak256("1"), address(this)));
    }

    function preimage(string memory action, address subject, uint48 validUntil) public view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(PROBE_TYPEHASH, keccak256(bytes(action)), subject, validUntil));
        return abi.encodePacked(hex"1901", domainSeparator(), structHash);
    }

    function check(address safe, bytes memory pre, bytes memory sigs) external view returns (bytes32 digest) {
        digest = keccak256(pre);
        uint256 t = ISafe(safe).getThreshold();
        if (sigs.length < t * 65) revert ShortSignatures();
        for (uint256 i; i < t; i++) {
            uint8 v = uint8(sigs[i * 65 + 64]);
            if (v != 0 && v != 27 && v != 28) revert BadV(i, v);
        }
        ISafe(safe).checkSignatures(digest, pre, sigs);
    }
}

contract Inert {}

contract OwnerCheckForkTest is Test {
    address constant DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant SAFE_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address constant PROXY_FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address constant SHARED_SIGNER = 0x94a4F6affBd8975951142c3999aEAB7ecee555c2;
    address constant SIGNER_FACTORY = 0xF7488fFbe67327ac9f37D5F722d83Fc900852Fbf;
    address constant P256_VERIFIER = 0xc2b78104907F722DABAc4C69f826a522B2754De4;
    address constant REGISTRY = 0x000000000069E2a187AEFFb852bF3cCdC95151B2;
    address constant SMART_SESSION = 0x00000000002B0eCfbD0496EE71e01257dA0E37DE;
    address constant OWNABLE_VALIDATOR = 0x2483DA3A338895199E5e538530213157e931Bf06;
    bytes32 constant SCHEMA = 0x93d46fcca4ef7d66a413c7bde08bb1ff14bacbd04c4069bb24cd7c21729d7bf1;
    // packages/account/safe: the RIP-7212 precompile, then the pinned P256Verifier as fallback.
    uint176 constant VERIFIERS = uint176((uint256(0x100) << 160) | uint256(uint160(P256_VERIFIER)));
    uint256 constant N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;

    uint256 constant BASE_BLOCK = 73_305_000;
    uint256 constant MONAD_BLOCK = 132_713_000;
    uint256 constant ETH_BLOCK = 26_678_000;

    uint256[3] forks;
    string[3] names = ["base", "monad", "ethereum"];

    uint256 eoaKey = uint256(keccak256("mamoru 017 t1 eoa"));
    address eoa;
    uint256 sharedKey = uint256(keccak256("mamoru 017 t1 shared passkey")) % N;
    uint256 factoryKey = uint256(keccak256("mamoru 017 t1 factory passkey")) % N;

    OwnerCheckProbe probe;
    ISafe safe;
    address factorySigner;
    bytes32 factoryCodehash;
    bool[3] factoryReplayed;

    function setUp() public {
        eoa = vm.addr(eoaKey);
        forks[0] = vm.createFork(vm.envOr("BASE_FORK_RPC_URL", string("https://mainnet.base.org")), BASE_BLOCK);
        forks[1] = vm.createFork(vm.envOr("MONAD_FORK_RPC_URL", string("https://rpc.monad.xyz")), MONAD_BLOCK);
        forks[2] = vm.createFork(vm.envOr("ETHEREUM_FORK_RPC_URL", string("https://rpc.flashbots.net")), ETH_BLOCK);
        for (uint256 i; i < 3; i++) {
            _world(i);
        }
    }

    // ---------------------------------------------------------------- world

    function _world(uint256 i) internal {
        vm.selectFork(forks[i]);
        (bool ok, bytes memory ret) = DEPLOYER.call(abi.encodePacked(bytes32(0), type(OwnerCheckProbe).creationCode));
        require(ok, "probe deploy");
        address p = address(bytes20(ret));
        if (i == 0) probe = OwnerCheckProbe(p);
        assertEq(p, address(probe), "probe: same address on every fork");

        address[] memory owners = new address[](1);
        owners[0] = eoa;
        bytes memory init = abi.encodeCall(ISafe.setup, (owners, 1, address(0), "", address(0), address(0), 0, payable(address(0))));
        address s = IProxyFactory(PROXY_FACTORY).createProxyWithNonce(SAFE_L2, init, uint256(keccak256("mamoru 017 t1 safe")));
        if (i == 0) safe = ISafe(s);
        assertEq(s, address(safe), "safe: same address on every fork");

        _exec(s, s, abi.encodeCall(ISafe.enableModule, (p)), 0);
        (uint256 x1, uint256 y1) = vm.publicKeyP256(sharedKey);
        _exec(s, SHARED_SIGNER, abi.encodeCall(ISharedSigner.configure, (WebAuthnSigner(x1, y1, VERIFIERS))), 1);
        _exec(s, s, abi.encodeCall(ISafe.addOwnerWithThreshold, (SHARED_SIGNER, 1)), 0);

        // The factory has no code on Monad mainnet (T0): replay its canonical creation calldata, as the coordinator would.
        if (SIGNER_FACTORY.code.length == 0) {
            bytes memory input = vm.parseJsonBytes(vm.readFile("../../packages/scenarios/monad/webauthn-factory.json"), ".input");
            (ok,) = DEPLOYER.call(input);
            require(ok, "factory replay");
            factoryReplayed[i] = true;
        }
        if (i == 0) factoryCodehash = SIGNER_FACTORY.codehash;
        assertEq(SIGNER_FACTORY.codehash, factoryCodehash, "factory: Base's code");
        (uint256 x2, uint256 y2) = vm.publicKeyP256(factoryKey);
        address f = ISignerFactory(SIGNER_FACTORY).createSigner(x2, y2, VERIFIERS);
        if (i == 0) factorySigner = f;
        assertEq(f, factorySigner, "factory signer: same address on every fork");
        _exec(s, s, abi.encodeCall(ISafe.addOwnerWithThreshold, (f, 1)), 0);
        assertTrue(ISafe(s).isModuleEnabled(p));
        assertEq(ISafe(s).getOwners().length, 3);
    }

    /// An owner transaction signed by the EOA (threshold 1 while the world is built).
    function _exec(address s, address to, bytes memory data, uint8 op) internal {
        bytes32 h = ISafe(s).getTransactionHash(to, 0, data, op, 0, 0, 0, address(0), address(0), ISafe(s).nonce());
        (uint8 v, bytes32 r, bytes32 sv) = vm.sign(eoaKey, h);
        require(ISafe(s).execTransaction(to, 0, data, op, 0, 0, 0, address(0), payable(address(0)), abi.encodePacked(r, sv, v)), "exec");
    }

    // ---------------------------------------------------------------- signatures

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
        bytes memory authData = abi.encodePacked(keccak256("mamoru.test"), uint8(0x05), uint32(1)); // UP | UV
        string memory fields = '"origin":"https://mamoru.test","crossOrigin":false';
        bytes memory clientData = abi.encodePacked('{"type":"webauthn.get","challenge":"', _b64url(challenge), '",', fields, "}");
        bytes32 message = sha256(abi.encodePacked(authData, sha256(clientData)));
        (bytes32 r, bytes32 s) = vm.signP256(key, message);
        uint256 sv = uint256(s) > N / 2 ? N - uint256(s) : uint256(s);
        return abi.encode(authData, fields, uint256(r), sv);
    }

    function _ecdsa(bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(eoaKey, digest);
        return abi.encodePacked(r, s, v);
    }

    /// Safe signature bytes: static slots sorted by owner, contract signatures appended after them.
    function _pack(address[] memory owner, bytes[] memory sig, bool[] memory isContract) internal pure returns (bytes memory) {
        uint256 n = owner.length;
        for (uint256 a; a < n; a++) {
            for (uint256 b = a + 1; b < n; b++) {
                if (owner[b] < owner[a]) {
                    (owner[a], owner[b]) = (owner[b], owner[a]);
                    (sig[a], sig[b]) = (sig[b], sig[a]);
                    (isContract[a], isContract[b]) = (isContract[b], isContract[a]);
                }
            }
        }
        bytes memory statics;
        bytes memory dyn;
        for (uint256 k; k < n; k++) {
            if (isContract[k]) {
                statics = abi.encodePacked(statics, bytes32(uint256(uint160(owner[k]))), bytes32(n * 65 + dyn.length), uint8(0));
                dyn = abi.encodePacked(dyn, sig[k].length, sig[k]);
            } else {
                statics = abi.encodePacked(statics, sig[k]);
            }
        }
        return abi.encodePacked(statics, dyn);
    }

    function _one(address owner, bytes memory sig, bool isContract) internal pure returns (bytes memory) {
        address[] memory o = new address[](1);
        bytes[] memory s = new bytes[](1);
        bool[] memory c = new bool[](1);
        (o[0], s[0], c[0]) = (owner, sig, isContract);
        return _pack(o, s, c);
    }

    function _pre() internal view returns (bytes memory) {
        return probe.preimage("addOwner", address(0xA11CE), 1_900_000_000);
    }

    // ---------------------------------------------------------------- OAS-01, OAS-02, open question 1

    /// One passkey assertion whose challenge is the digest passes on the three forks; the digest is the same on all.
    function test_sharedSignerPasskey_oneDigestEveryChain() public {
        // One assertion, made once against fork 0's digest, then sent to every fork.
        vm.selectFork(forks[0]);
        bytes32 first = keccak256(_pre());
        bytes memory sigs = _one(SHARED_SIGNER, _assertion(sharedKey, first), true);
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            assertEq(keccak256(pre), first, "digest: chain independent");
            assertEq(probe.check(address(safe), pre, sigs), first, names[i]);
        }
    }

    /// The passkey's challenge must be keccak256(preimage): a challenge over the same struct with a chain id in the
    /// domain, or over the struct hash alone, is refused by the Safe (GS024).
    function test_sharedSignerPasskey_challengeMustBeTheDigest() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            bytes32 withChain = keccak256(
                abi.encodePacked(
                    hex"1901",
                    keccak256(
                        abi.encode(
                            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                            keccak256("Mamoru Owner Ops"),
                            keccak256("1"),
                            block.chainid,
                            address(probe)
                        )
                    ),
                    _slice32(pre, 34)
                )
            );
            // Signatures are built before expectRevert: the sha256 precompile call inside _assertion would take it.
            bytes memory chained = _one(SHARED_SIGNER, _assertion(sharedKey, withChain), true);
            bytes memory structOnly = _one(SHARED_SIGNER, _assertion(sharedKey, _slice32(pre, 34)), true);
            vm.expectRevert(bytes("GS024"));
            probe.check(address(safe), pre, chained);
            vm.expectRevert(bytes("GS024"));
            probe.check(address(safe), pre, structOnly);
        }
    }

    function test_factorySigner_everyChain() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            probe.check(address(safe), pre, _one(factorySigner, _assertion(factoryKey, keccak256(pre)), true));
            bytes memory otherKey = _one(factorySigner, _assertion(sharedKey, keccak256(pre)), true);
            vm.expectRevert(bytes("GS024"));
            probe.check(address(safe), pre, otherKey);
        }
        assertFalse(factoryReplayed[0], "base has the factory");
        assertTrue(factoryReplayed[1], "monad mainnet has no factory at the pinned block");
        assertFalse(factoryReplayed[2], "ethereum has the factory");
    }

    function test_eoa_everyChain() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            probe.check(address(safe), pre, _ecdsa(keccak256(pre)));
        }
    }

    // ---------------------------------------------------------------- OAS-03

    function test_thresholdTwo() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            _exec(address(safe), address(safe), abi.encodeCall(ISafe.changeThreshold, (2)), 0);
            bytes memory pre = _pre();
            bytes32 d = keccak256(pre);
            bytes memory single = _ecdsa(d);
            vm.expectRevert(OwnerCheckProbe.ShortSignatures.selector);
            probe.check(address(safe), pre, single);

            address[] memory o = new address[](2);
            bytes[] memory s = new bytes[](2);
            bool[] memory c = new bool[](2);
            (o[0], s[0], c[0]) = (SHARED_SIGNER, _assertion(sharedKey, d), true);
            (o[1], s[1], c[1]) = (eoa, _ecdsa(d), false);
            probe.check(address(safe), pre, _pack(o, s, c));

            // Two slots from the same owner are refused by the Safe (strictly increasing owners).
            (o[0], s[0], c[0]) = (eoa, _ecdsa(d), false);
            (o[1], s[1], c[1]) = (eoa, _ecdsa(d), false);
            vm.expectRevert(bytes("GS026"));
            probe.check(address(safe), pre, _pack(o, s, c));
        }
    }

    // ---------------------------------------------------------------- OAS-10, OAS-10b

    /// An approved hash (v 1) passes the Safe's own check when called directly, which is why the module refuses it.
    function test_vOne_approvedHash_refused() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            bytes32 d = keccak256(pre);
            vm.prank(eoa);
            safe.approveHash(d);
            bytes memory sig = abi.encodePacked(bytes32(uint256(uint160(eoa))), bytes32(0), uint8(1));
            safe.checkSignatures(d, pre, sig); // the Safe accepts it
            vm.expectRevert(abi.encodeWithSelector(OwnerCheckProbe.BadV.selector, 0, uint8(1)));
            probe.check(address(safe), pre, sig);
        }
    }

    function test_vOther_refused() public {
        uint8[5] memory bad = [uint8(2), 26, 29, 31, 32];
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            bytes memory sig = _ecdsa(keccak256(pre));
            for (uint256 k; k < bad.length; k++) {
                sig[64] = bytes1(bad[k]);
                vm.expectRevert(abi.encodeWithSelector(OwnerCheckProbe.BadV.selector, 0, bad[k]));
                probe.check(address(safe), pre, sig);
            }
        }
    }

    /// Threshold 1, a passkey signature whose dynamic part starts after a fake second slot with v 1: only the first
    /// slot is read, by the probe and by the Safe, so it passes.
    function test_unreadSlot_ignored() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes memory pre = _pre();
            bytes memory a = _assertion(sharedKey, keccak256(pre));
            bytes memory sigs = abi.encodePacked(
                bytes32(uint256(uint160(SHARED_SIGNER))),
                bytes32(uint256(130)),
                uint8(0),
                bytes32(uint256(uint160(eoa))),
                bytes32(0),
                uint8(1),
                a.length,
                a
            );
            probe.check(address(safe), pre, sigs);
        }
    }

    // ---------------------------------------------------------------- registry: attest twice

    /// What set engine meets when it attests a policy the Safe already attested. The registry
    /// (AttestationManager._storeAttestation) refuses a second live attestation of one module by one attester with
    /// AlreadyAttested, whatever the data; after a revoke it writes the data with SSTORE2 under the salt
    /// keccak256(attester, module, block.timestamp, block.chainid), so the same data in the same block collides.
    function test_registry_attestAgain() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            bytes32 resolver = IModuleRegistry(REGISTRY).findModule(SMART_SESSION).resolverUID;
            address m = IModuleRegistry(REGISTRY).deployModule(bytes32(uint256(17)), resolver, type(Inert).creationCode, "", "");
            AttestationRequest[] memory r = new AttestationRequest[](1);
            r[0] = AttestationRequest(m, 0, "", new uint256[](0));

            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);
            AttestationRecord memory first = IModuleRegistry(REGISTRY).findAttestation(m, address(safe));
            assertEq(first.time, block.timestamp);

            // A live attestation, attested again with the same or other data: AlreadyAttested.
            vm.prank(address(safe));
            vm.expectRevert(IModuleRegistry.AlreadyAttested.selector);
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);
            r[0].data = abi.encode(uint256(1));
            vm.prank(address(safe));
            vm.expectRevert(IModuleRegistry.AlreadyAttested.selector);
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);

            // Revoked, then attested again in the same block: the first data collides, other data is written.
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).revoke(RevocationRequest(m));
            r[0].data = "";
            vm.prank(address(safe));
            // A CREATE2 collision burns all the gas it is given: cap it.
            (bool ok,) = REGISTRY.call{gas: 3_000_000}(abi.encodeCall(IModuleRegistry.attest, (SCHEMA, r)));
            assertFalse(ok, "same data, same block, after revoke");
            // The same data one second later is written: the collision is the block, not the data.
            uint256 snap = vm.snapshotState();
            vm.warp(block.timestamp + 1);
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);
            vm.revertToState(snap);
            r[0].data = abi.encode(uint256(2));
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);
            AttestationRecord memory second = IModuleRegistry(REGISTRY).findAttestation(m, address(safe));
            assertEq(second.revocationTime, 0, names[i]);
            assertTrue(second.dataPointer != first.dataPointer);
        }
    }

    /// SmartSession's owner `enableSessions` checks every policy with `checkForAccount(account, policy)` and the session
    /// validator with `checkForAccount(account, validator, 7)` (ConfigLib, useRegistry true). Once the Safe trusts only
    /// itself (OA-27), it must also attest the pinned OwnableValidator, with module type 7 in the attestation.
    function test_registry_selfTrustNeedsValidatorType7() public {
        for (uint256 i; i < 3; i++) {
            vm.selectFork(forks[i]);
            address[] memory self = new address[](1);
            self[0] = address(safe);
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).trustAttesters(1, self);

            vm.expectRevert(IModuleRegistry.InsufficientAttestations.selector);
            IModuleRegistry(REGISTRY).checkForAccount(address(safe), OWNABLE_VALIDATOR, 7);

            AttestationRequest[] memory r = new AttestationRequest[](1);
            r[0] = AttestationRequest(OWNABLE_VALIDATOR, 0, "", new uint256[](0));
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);
            IModuleRegistry(REGISTRY).checkForAccount(address(safe), OWNABLE_VALIDATOR); // the policy-style check passes
            vm.expectRevert(IModuleRegistry.InsufficientAttestations.selector);
            IModuleRegistry(REGISTRY).checkForAccount(address(safe), OWNABLE_VALIDATOR, 7); // the validator check does not

            vm.warp(block.timestamp + 1);
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).revoke(RevocationRequest(OWNABLE_VALIDATOR));
            r[0].moduleTypes = new uint256[](1);
            r[0].moduleTypes[0] = 7;
            vm.prank(address(safe));
            IModuleRegistry(REGISTRY).attest(SCHEMA, r);
            IModuleRegistry(REGISTRY).checkForAccount(address(safe), OWNABLE_VALIDATOR, 7);
        }
    }

    function _slice32(bytes memory b, uint256 at) internal pure returns (bytes32 out) {
        assembly {
            out := mload(add(add(b, 0x20), at))
        }
    }
}
