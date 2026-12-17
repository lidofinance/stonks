import { ethers } from 'hardhat'
import { expect } from 'chai'
import { Signer } from 'ethers'
import { takeSnapshot, SnapshotRestorer, time } from '@nomicfoundation/hardhat-network-helpers'

import {
  ReportedRevenueSource,
  OracleRouter,
  BuybackAllocator,
  BuybackAllocator__factory,
} from '../../typechain-types'
import { getContracts } from '../../utils/contracts'
import { getTestOracleRouter, resetTestOracleRouter } from '../../utils/test-oracle-router'

const ONE_DAY = 86400n
const REPORTER_ROLE = ethers.id('Buybacks.ReportedRevenueSource.REPORTER_ROLE')
const ALLOWANCE = ethers.parseEther('1000000')
const LINE = ethers.encodeBytes32String('LIDO_EARN')

// BuybackAllocator config — large caps and no reserve, so the budget moves only with revenue.
const DAILY_CAP_USD = ethers.parseEther('1000000')
const YEARLY_CAP_USD = ethers.parseEther('10000000')
const MIN_SPEND_PER_CALL_USD = ethers.parseEther('1')
const SURPLUS_SHARE_BP = 5000n
const MAX_BASIS_POINTS = 10_000n

describe('ReportedRevenueSource — fork (real BuybackAllocator)', function () {
  let revenueSource: ReportedRevenueSource
  let oracleRouter: OracleRouter
  let stEthAddress: string

  let deployer: Signer
  let executor: Signer
  let admin: Signer
  let reporter: Signer

  let topSnapshot: SnapshotRestorer
  let snapshot: SnapshotRestorer

  async function deployAllocator(revenueSources: string[]): Promise<BuybackAllocator> {
    const allocator = await new BuybackAllocator__factory(deployer).deploy({
      admin: await deployer.getAddress(),
      treasury: await deployer.getAddress(),
      stEth: stEthAddress,
      oracleRouter: await oracleRouter.getAddress(),
      executor: await executor.getAddress(),
      dailyCapUSD: DAILY_CAP_USD,
      yearlyCapUSD: YEARLY_CAP_USD,
      reserveDailyRateUSD: 0n,
      minStEthPriceUSD: 0n,
      minSpendPerCallUSD: MIN_SPEND_PER_CALL_USD,
      surplusShareBP: SURPLUS_SHARE_BP,
      revenueSources,
    })
    await allocator.waitForDeployment()
    return allocator
  }

  async function deploySource(initialPeriodStart: bigint) {
    const factory = await ethers.getContractFactory('ReportedRevenueSource')
    const source = await factory.deploy(await admin.getAddress(), [
      { lineId: LINE, initialPeriodStart },
    ])
    await source.waitForDeployment()
    await source.connect(admin).grantRole(REPORTER_ROLE, await reporter.getAddress())
    const expiresAt = BigInt(await time.latest()) + 365n * ONE_DAY
    await source.connect(admin).setRevenueAllowance(LINE, ALLOWANCE, expiresAt)
    return source
  }

  async function reportDays(days: bigint, revenueUSD: bigint) {
    const start = (await revenueSource.revenueLines(LINE)).lastReportedPeriodEnd
    const end = start + days * ONE_DAY
    await time.increaseTo(end)
    await revenueSource.connect(reporter).reportRevenue(LINE, start, end, revenueUSD)
  }

  before(async function () {
    ;[deployer, executor, admin, reporter] = await ethers.getSigners()
    topSnapshot = await takeSnapshot()

    stEthAddress = getContracts().STETH
    oracleRouter = await getTestOracleRouter({ tokens: [stEthAddress] })
  })

  after(async function () {
    if (topSnapshot) await topSnapshot.restore()
    resetTestOracleRouter()
  })

  beforeEach(async function () {
    snapshot = await takeSnapshot()

    revenueSource = await deploySource(BigInt(await time.latest()))
  })

  afterEach(async function () {
    await snapshot.restore()
  })

  describe('registration:', function () {
    it('should be accepted by the constructor via the ERC165 IRevenueSource check', async function () {
      const allocator = await deployAllocator([await revenueSource.getAddress()])
      expect(await allocator.revenueSources()).to.deep.equal([await revenueSource.getAddress()])
    })

    it('should be accepted by addRevenueSource via the ERC165 IRevenueSource check', async function () {
      const allocator = await deployAllocator([])
      await allocator.activate()

      await expect(allocator.addRevenueSource(await revenueSource.getAddress()))
        .to.emit(allocator, 'RevenueSourceAdded')
        .withArgs(await revenueSource.getAddress())
    })
  })

  describe('revenue accounting:', function () {
    it('should bank the surplus share of a report into the budget at the next checkpoint', async function () {
      const allocator = await deployAllocator([])
      await allocator.activate()
      await allocator.addRevenueSource(await revenueSource.getAddress())
      expect(await allocator.lastTotalRevenueUSD()).to.equal(0n)

      const revenue = ethers.parseEther('50000')
      await reportDays(10n, revenue)
      await allocator.allocate()

      expect(await allocator.lastTotalRevenueUSD()).to.equal(revenue)
      expect(await allocator.budgetUSD()).to.equal((revenue * SURPLUS_SHARE_BP) / MAX_BASIS_POINTS)
    })

    it('should not count revenue reported before registration', async function () {
      const allocator = await deployAllocator([])
      await allocator.activate()

      const preRegistration = ethers.parseEther('30000')
      await reportDays(5n, preRegistration)
      await allocator.addRevenueSource(await revenueSource.getAddress())

      expect(await allocator.lastTotalRevenueUSD()).to.equal(preRegistration)
      await allocator.allocate()
      expect(await allocator.budgetUSD()).to.equal(0n)

      const postRegistration = ethers.parseEther('20000')
      await reportDays(5n, postRegistration)
      await allocator.allocate()

      expect(await allocator.lastTotalRevenueUSD()).to.equal(preRegistration + postRegistration)
      expect(await allocator.budgetUSD()).to.equal(
        (postRegistration * SURPLUS_SHARE_BP) / MAX_BASIS_POINTS
      )
    })

    it('should bank retroactive revenue from a past initial period start after registration', async function () {
      const end = BigInt(await time.latest())
      const start = end - 20n * ONE_DAY
      revenueSource = await deploySource(start)

      const allocator = await deployAllocator([])
      await allocator.activate()
      await allocator.addRevenueSource(await revenueSource.getAddress())
      expect(await allocator.lastTotalRevenueUSD()).to.equal(0n)

      const retroactive = ethers.parseEther('200000')
      await revenueSource.connect(reporter).reportRevenue(LINE, start, end, retroactive)
      await allocator.allocate()

      expect(await allocator.lastTotalRevenueUSD()).to.equal(retroactive)
      expect(await allocator.budgetUSD()).to.equal(
        (retroactive * SURPLUS_SHARE_BP) / MAX_BASIS_POINTS
      )
    })
  })
})
