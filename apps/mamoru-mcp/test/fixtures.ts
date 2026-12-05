// App payloads shaped like FundingView, YieldLedgerView, the vs-idle payload and { ops: OpView[] }
// (packages/domain/src/app-api.ts, apps/mamoru-app/src/api/accounts/vs-idle.ts).

export const BIDI_SYMBOL = 'US‮DC\u0000​'
export const FUNDING = {
  address: '0x1111111111111111111111111111111111111111',
  deployed: true,
  block: 123,
  usdc: '100000000',
  eth: '0',
  capUsdc: '5000000000',
  cbbtc: '0',
  gasReserveWei: '0',
  active: true,
  engine: {
    placing: false,
    nextReviewAt: '2026-12-05T12:00:00.000Z',
    reviewedAt: '2026-12-05T11:00:00.000Z',
    waiting: [{ bucket: 'eth-usdc', pool: 'WETH/USDC 0.05%', code: 'DECIDE_WAIT_DEPTH', amountUsdc: '25000000' }],
    rangeHolds: [{ tokenId: '42', code: 'DECIDE_RANGE_COOLDOWN' }],
  },
  approval: { validUntil: 1_800_000_000, renewDue: false, expired: false },
  positions: [],
  money: {
    totalUsdc: '1250500000',
    complete: true,
    inFlight: [{ id: 'b1', kind: 'cctp', from: 8453, to: 143, amountUsdc: '500000', stage: 'burned', feeUsdc: '0' }],
    chains: [
      {
        chainId: 8453,
        safe: '0x1111111111111111111111111111111111111111',
        explorerUrl: 'https://basescan.org',
        read: { block: 123, at: '2026-12-05T11:30:00.000Z', stale: false },
        idle: [{ token: BIDI_SYMBOL, amount: '100000000', decimals: 6, valueUsdc: '100000000' }],
        positions: [
          {
            chainId: 8453,
            tokenId: '42',
            pool: 'WETH/USDC⁦ 0.05%⁩',
            liquidity: '1',
            inRange: false,
            amountUsdc: '0',
            amountCbbtc: '0',
            valueUsdc: '900000000',
            range: { lower: -200, upper: 200, tick: 250 },
            amounts: [
              { token: 'WETH', amount: '100000000000000000', decimals: 18, valueUsdc: '400000000' },
              { token: BIDI_SYMBOL, amount: '500000000', decimals: 6, valueUsdc: '500000000' },
            ],
          },
        ],
        gas: { symbol: 'ETH', amount: '0' },
        totalUsdc: '1000000000',
      },
      {
        chainId: 143,
        safe: '0x1111111111111111111111111111111111111111',
        explorerUrl: 'https://monadscan.com',
        read: { block: 9, at: '2026-12-05T11:20:00.000Z', stale: false },
        idle: [],
        positions: [
          {
            chainId: 143,
            tokenId: 'morpho-usdc',
            pool: 'morpho-usdc',
            liquidity: '0',
            inRange: true,
            amountUsdc: '250000000',
            amountCbbtc: '0',
            valueUsdc: '250000000',
            vault: { name: 'morpho-usdc', label: 'Morpho USDC', shares: '1', withdrawableUsdc: '250000000' },
          },
        ],
        gas: { symbol: 'MON', amount: '0' },
        totalUsdc: '250000000',
      },
    ],
  },
}

export const YIELD = {
  asOf: '2026-12-05T11:00:00.000Z',
  accruedUsd: '1500000',
  collectedUsd: null,
  earnedSoFarUsd: '12345678',
  gasPaidWei: null,
  valueVsHoldUsd: null,
  feeAccruedUsd: null,
  earnedDaily: [
    { day: '2026-11-20', earnedUsd: '1000000' },
    { day: '2026-11-28', earnedUsd: '5000000' },
    { day: '2026-12-01', earnedUsd: '8000000' },
    { day: '2026-12-05', earnedUsd: '12345678' },
  ],
  earnedStatus: 'partial',
  notCounted: ['history'],
  earned24hUsd: '400000',
}

export const VS_IDLE = {
  asOf: '2026-12-05T11:00:00.000Z',
  totalUsd: 1250.5,
  netDeposited: { usd: 1200, status: 'complete' },
  since: '2026-11-01',
  breakdown: { feesUsd: 12.35, priceMoveUsd: -3.1, costsUsd: 0.5, mamoruFeeUsd: 0, netUsd: 8.75 },
  pendingUsd: 0,
  savingsUsd: 0,
  valueUsd: 1250.5,
  pools: [],
  apr: { pct: 5.4, reason: null },
  apr24h: { pct: null, reason: 'not-measured' },
  status: 'complete',
  notCounted: [],
  series: [],
  values: [],
}

export const OPS = {
  ops: [
    { opId: 'op-1', kind: 'enter', state: 'confirmed', step: 'enter_mint', updatedAt: '2026-12-01T10:00:00.000Z', amountUsdc: '100000000', txHash: `0x${'ab'.repeat(32)}`, block: 100 },
    { opId: 'op-2', kind: 'transfer', state: 'submitted', updatedAt: '2026-12-04T10:00:00.000Z', amountUsdc: '5000000', asset: BIDI_SYMBOL, txHash: 'not-a-hash' },
    { opId: 'op-3', kind: 'exit', state: 'failed', code: 'OP_REVERTED', updatedAt: '2026-12-03T10:00:00.000Z' },
  ],
}
