import { ethers } from 'hardhat'
import { expect } from 'chai'
import { Signer } from 'ethers'
import { takeSnapshot, SnapshotRestorer, time } from '@nomicfoundation/hardhat-network-helpers'

import { ReportedRevenueSource, ReportedRevenueSource__factory } from '../../../typechain-types'
import { DEFAULT_ADMIN_ROLE, missingRoleMessage } from '../../helpers/buyback-executor'

const ONE_DAY = 86400n

const REPORTER_ROLE = ethers.id('Buybacks.ReportedRevenueSource.REPORTER_ROLE')

const ALLOWANCE = ethers.parseEther('100000') // $100k
const ALLOWANCE_DURATION = 365n * ONE_DAY

const LINE = ethers.encodeBytes32String('LIDO_EARN')
const OTHER_LINE = ethers.encodeBytes32String('OTHER_LINE')

const IERC165_ID = '0x01ffc9a7'
const IACCESS_CONTROL_ID = '0x7965db0b'
const IACCESS_CONTROL_ENUMERABLE_ID = '0x5a05180f'

describe('ReportedRevenueSource', function () {
  let factory: ReportedRevenueSource__factory
  let subject: ReportedRevenueSource

  let admin: Signer
  let reporter: Signer
  let stranger: Signer

  let topSnapshot: SnapshotRestorer

  async function deploySubject(
    adminAddress?: string,
    initialRevenueLines: ReportedRevenueSource.InitialRevenueLineStruct[] = []
  ) {
    const instance = await factory.deploy(
      adminAddress ?? (await admin.getAddress()),
      initialRevenueLines
    )
    await instance.waitForDeployment()
    return instance
  }

  // Without `initialPeriodStart` the first period starts at the latest block timestamp.
  async function addRevenueLine(lineId: string = LINE, initialPeriodStart?: bigint) {
    return subject
      .connect(admin)
      .addRevenueLine(lineId, initialPeriodStart ?? BigInt(await time.latest()))
  }

  // Without `expiresAt` the allowance lasts a year from the latest block timestamp.
  async function setAllowance(
    allowance: bigint = ALLOWANCE,
    expiresAt?: bigint,
    lineId: string = LINE
  ): Promise<bigint> {
    const deadline = expiresAt ?? BigInt(await time.latest()) + ALLOWANCE_DURATION
    await subject.connect(admin).setRevenueAllowance(lineId, allowance, deadline)
    return deadline
  }

  async function deployWithReporter(initialPeriodStart?: bigint) {
    subject = await deploySubject()
    await addRevenueLine(LINE, initialPeriodStart)
    await subject.connect(admin).grantRole(REPORTER_ROLE, await reporter.getAddress())
    await setAllowance()
    return subject
  }

  async function report(
    periodStart: bigint,
    periodEnd: bigint,
    revenueUSD: bigint,
    lineId: string = LINE
  ) {
    return subject.connect(reporter).reportRevenue(lineId, periodStart, periodEnd, revenueUSD)
  }

  async function lastReportedPeriodEnd(lineId: string = LINE) {
    return (await subject.revenueLines(lineId)).lastReportedPeriodEnd
  }

  // Moves time to `days` after the revenue line's last report and returns the period it closes.
  async function warpPeriod(days: bigint, lineId: string = LINE): Promise<[bigint, bigint]> {
    const start = await lastReportedPeriodEnd(lineId)
    const end = start + days * ONE_DAY
    await time.increaseTo(end)
    return [start, end]
  }

  before(async function () {
    topSnapshot = await takeSnapshot()
    ;[admin, reporter, stranger] = await ethers.getSigners()

    factory = await ethers.getContractFactory('ReportedRevenueSource')
  })

  after(async function () {
    await topSnapshot.restore()
  })

  describe('deployment:', function () {
    let snapshot: SnapshotRestorer

    beforeEach(async function () {
      snapshot = await takeSnapshot()
      subject = await deploySubject()
    })

    afterEach(async function () {
      await snapshot.restore()
    })

    it('should revert with InvalidAdminAddress when admin is zero', async function () {
      await expect(deploySubject(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        factory,
        'InvalidAdminAddress'
      )
    })

    it('should grant DEFAULT_ADMIN_ROLE to the admin alone', async function () {
      expect(await subject.hasRole(DEFAULT_ADMIN_ROLE, await admin.getAddress())).to.equal(true)
      expect(await subject.getRoleMemberCount(DEFAULT_ADMIN_ROLE)).to.equal(1n)
    })

    it('should derive REPORTER_ROLE from its namespaced label and leave it ungranted', async function () {
      expect(await subject.REPORTER_ROLE()).to.equal(REPORTER_ROLE)
      expect(await subject.getRoleMemberCount(REPORTER_ROLE)).to.equal(0n)
    })

    it('should initialize the cumulative at zero', async function () {
      expect(await subject.getCumulativeRevenueUSD()).to.equal(0n)
    })

    describe('initial revenue lines:', function () {
      it('should add no revenue line for an empty array', async function () {
        await expect(subject.deploymentTransaction()).to.not.emit(subject, 'RevenueLineAdded')
        expect(await lastReportedPeriodEnd(LINE)).to.equal(0n)
        expect((await subject.getRevenueLines()).length).to.equal(0)
      })

      it('should add each revenue line with its initial period start and no allowance', async function () {
        const now = BigInt(await time.latest())
        const startA = now - 10n * ONE_DAY
        const startB = now - 4n * ONE_DAY
        subject = await deploySubject(undefined, [
          { lineId: LINE, initialPeriodStart: startA },
          { lineId: OTHER_LINE, initialPeriodStart: startB },
        ])

        await expect(subject.deploymentTransaction())
          .to.emit(subject, 'RevenueLineAdded')
          .withArgs(LINE, startA)
          .and.to.emit(subject, 'RevenueLineAdded')
          .withArgs(OTHER_LINE, startB)

        const lineA = await subject.revenueLines(LINE)
        expect(lineA.allowanceUSD).to.equal(0n)
        expect(lineA.allowanceExpiresAt).to.equal(0n)
        expect(lineA.lastReportedPeriodEnd).to.equal(startA)
        expect(lineA.cumulativeRevenueUSD).to.equal(0n)

        const lineB = await subject.revenueLines(OTHER_LINE)
        expect(lineB.allowanceUSD).to.equal(0n)
        expect(lineB.allowanceExpiresAt).to.equal(0n)
        expect(lineB.lastReportedPeriodEnd).to.equal(startB)
        expect(lineB.cumulativeRevenueUSD).to.equal(0n)

        expect(await subject.getCumulativeRevenueUSD()).to.equal(0n)
      })

      it('should revert with InvalidRevenueLineId when a line ID is zero', async function () {
        const start = BigInt(await time.latest())
        await expect(
          deploySubject(undefined, [
            { lineId: LINE, initialPeriodStart: start },
            { lineId: ethers.ZeroHash, initialPeriodStart: start },
          ])
        ).to.be.revertedWithCustomError(factory, 'InvalidRevenueLineId')
      })

      it('should revert with RevenueLineAlreadyExists for a duplicate line ID', async function () {
        const start = BigInt(await time.latest())
        await expect(
          deploySubject(undefined, [
            { lineId: LINE, initialPeriodStart: start },
            { lineId: LINE, initialPeriodStart: start - ONE_DAY },
          ])
        )
          .to.be.revertedWithCustomError(factory, 'RevenueLineAlreadyExists')
          .withArgs(LINE)
      })

      it('should revert with InvalidInitialPeriodStart when a start is zero', async function () {
        const start = BigInt(await time.latest())
        await expect(
          deploySubject(undefined, [
            { lineId: LINE, initialPeriodStart: start },
            { lineId: OTHER_LINE, initialPeriodStart: 0n },
          ])
        )
          .to.be.revertedWithCustomError(factory, 'InvalidInitialPeriodStart')
          .withArgs(0n)
      })

      it('should revert with InvalidInitialPeriodStart when a start is in the future', async function () {
        const future = BigInt(await time.latest()) + ONE_DAY
        await expect(deploySubject(undefined, [{ lineId: LINE, initialPeriodStart: future }]))
          .to.be.revertedWithCustomError(factory, 'InvalidInitialPeriodStart')
          .withArgs(future)
      })
    })
  })

  describe('#addRevenueLine', function () {
    let snapshot: SnapshotRestorer

    beforeEach(async function () {
      snapshot = await takeSnapshot()
      subject = await deploySubject()
      await subject.connect(admin).grantRole(REPORTER_ROLE, await reporter.getAddress())
    })

    afterEach(async function () {
      await snapshot.restore()
    })

    describe('authorization:', function () {
      it('should revert when called by a stranger', async function () {
        const start = BigInt(await time.latest())
        await expect(subject.connect(stranger).addRevenueLine(LINE, start)).to.be.revertedWith(
          missingRoleMessage(await stranger.getAddress(), DEFAULT_ADMIN_ROLE)
        )
      })

      it('should revert when called by the reporter', async function () {
        const start = BigInt(await time.latest())
        await expect(subject.connect(reporter).addRevenueLine(LINE, start)).to.be.revertedWith(
          missingRoleMessage(await reporter.getAddress(), DEFAULT_ADMIN_ROLE)
        )
      })
    })

    it('should add the revenue line with no allowance and a zero cumulative', async function () {
      const start = BigInt(await time.latest())
      await addRevenueLine(LINE, start)
      const line = await subject.revenueLines(LINE)
      expect(line.lineId).to.equal(LINE)
      expect(line.allowanceUSD).to.equal(0n)
      expect(line.allowanceExpiresAt).to.equal(0n)
      expect(line.lastReportedPeriodEnd).to.equal(start)
      expect(line.cumulativeRevenueUSD).to.equal(0n)
    })

    it('should revert with InvalidRevenueLineId for a zero line ID', async function () {
      await expect(addRevenueLine(ethers.ZeroHash)).to.be.revertedWithCustomError(
        subject,
        'InvalidRevenueLineId'
      )
    })

    it('should check the line ID before the initial period start', async function () {
      await expect(addRevenueLine(ethers.ZeroHash, 0n)).to.be.revertedWithCustomError(
        subject,
        'InvalidRevenueLineId'
      )
    })

    it('should revert with InvalidInitialPeriodStart when the start is zero', async function () {
      await expect(addRevenueLine(LINE, 0n))
        .to.be.revertedWithCustomError(subject, 'InvalidInitialPeriodStart')
        .withArgs(0n)
    })

    it('should revert with InvalidInitialPeriodStart when the start is in the future', async function () {
      const future = BigInt(await time.latest()) + ONE_DAY
      await expect(addRevenueLine(LINE, future))
        .to.be.revertedWithCustomError(subject, 'InvalidInitialPeriodStart')
        .withArgs(future)
    })

    it('should check the initial period start before the line existence', async function () {
      await addRevenueLine()
      await expect(addRevenueLine(LINE, 0n))
        .to.be.revertedWithCustomError(subject, 'InvalidInitialPeriodStart')
        .withArgs(0n)
    })

    it('should accept a start equal to the block timestamp', async function () {
      const addAt = BigInt(await time.latest()) + 10n
      await time.setNextBlockTimestamp(addAt)
      await addRevenueLine(LINE, addAt)
      expect(await lastReportedPeriodEnd()).to.equal(addAt)
    })

    it('should start the first period at initialPeriodStart', async function () {
      const start = BigInt(await time.latest()) - 30n * ONE_DAY
      await addRevenueLine(LINE, start)
      expect(await lastReportedPeriodEnd()).to.equal(start)
    })

    it('should emit RevenueLineAdded with the initial period start', async function () {
      const start = BigInt(await time.latest()) - ONE_DAY
      await expect(addRevenueLine(LINE, start))
        .to.emit(subject, 'RevenueLineAdded')
        .withArgs(LINE, start)
    })

    it('should revert with RevenueLineAlreadyExists and keep the revenue line when added twice', async function () {
      const start = BigInt(await time.latest()) - 10n * ONE_DAY
      await addRevenueLine(LINE, start)
      const expiresAt = await setAllowance()
      await report(start, start + ONE_DAY, ALLOWANCE / 2n)

      await expect(addRevenueLine(LINE, start - ONE_DAY))
        .to.be.revertedWithCustomError(subject, 'RevenueLineAlreadyExists')
        .withArgs(LINE)

      const line = await subject.revenueLines(LINE)
      expect(line.allowanceUSD).to.equal(ALLOWANCE / 2n)
      expect(line.allowanceExpiresAt).to.equal(expiresAt)
      expect(line.lastReportedPeriodEnd).to.equal(start + ONE_DAY)
      expect(line.cumulativeRevenueUSD).to.equal(ALLOWANCE / 2n)
    })
  })

  describe('#reportRevenue', function () {
    let snapshot: SnapshotRestorer

    beforeEach(async function () {
      snapshot = await takeSnapshot()
      subject = await deployWithReporter()
    })

    afterEach(async function () {
      await snapshot.restore()
    })

    describe('authorization:', function () {
      it('should revert when called by a stranger', async function () {
        const [start, end] = await warpPeriod(1n)
        await expect(
          subject.connect(stranger).reportRevenue(LINE, start, end, 0n)
        ).to.be.revertedWith(missingRoleMessage(await stranger.getAddress(), REPORTER_ROLE))
      })

      it('should revert when called by the admin', async function () {
        const [start, end] = await warpPeriod(1n)
        await expect(subject.connect(admin).reportRevenue(LINE, start, end, 0n)).to.be.revertedWith(
          missingRoleMessage(await admin.getAddress(), REPORTER_ROLE)
        )
      })
    })

    describe('revenue line checks:', function () {
      it('should revert with UnknownRevenueLine for a revenue line that was not added', async function () {
        const [start, end] = await warpPeriod(1n)
        await expect(report(start, end, 0n, OTHER_LINE))
          .to.be.revertedWithCustomError(subject, 'UnknownRevenueLine')
          .withArgs(OTHER_LINE)
        await expect(report(0n, end, 0n, OTHER_LINE))
          .to.be.revertedWithCustomError(subject, 'UnknownRevenueLine')
          .withArgs(OTHER_LINE)
      })

      it('should check the period before the revenue line', async function () {
        const [start, end] = await warpPeriod(1n)
        await expect(report(start, start, 0n, OTHER_LINE))
          .to.be.revertedWithCustomError(subject, 'PeriodEndNotAfterPeriodStart')
          .withArgs(start, start)
        await expect(report(start, end + ONE_DAY, 0n, OTHER_LINE))
          .to.be.revertedWithCustomError(subject, 'PeriodEndInFuture')
          .withArgs(end + ONE_DAY)
      })
    })

    describe('period checks:', function () {
      it('should revert with PeriodStartMismatch when the start is before the last report', async function () {
        const [start, end] = await warpPeriod(1n)
        await expect(report(start - 1n, end, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
          .withArgs(start - 1n, start)
      })

      it('should revert with PeriodStartMismatch when the start is after the last report', async function () {
        const [start, end] = await warpPeriod(1n)
        await expect(report(start + 1n, end, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
          .withArgs(start + 1n, start)
      })

      it('should revert with PeriodEndNotAfterPeriodStart when the end equals the start', async function () {
        const [start] = await warpPeriod(1n)
        await expect(report(start, start, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodEndNotAfterPeriodStart')
          .withArgs(start, start)
      })

      it('should revert with PeriodEndNotAfterPeriodStart when the end is before the start', async function () {
        const [start] = await warpPeriod(1n)
        await expect(report(start, start - 1n, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodEndNotAfterPeriodStart')
          .withArgs(start - 1n, start)
      })

      it('should check the period end before the period start', async function () {
        const [start] = await warpPeriod(1n)
        await expect(report(start + 1n, start + 1n, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodEndNotAfterPeriodStart')
          .withArgs(start + 1n, start + 1n)
      })

      it('should revert with PeriodEndInFuture when the end is one second past the block timestamp', async function () {
        const start = await lastReportedPeriodEnd()
        const blockAt = start + ONE_DAY
        await time.setNextBlockTimestamp(blockAt)
        await expect(report(start, blockAt + 1n, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodEndInFuture')
          .withArgs(blockAt + 1n)
      })

      it('should accept an end equal to the block timestamp', async function () {
        const start = await lastReportedPeriodEnd()
        const end = start + ONE_DAY
        await time.setNextBlockTimestamp(end)
        await expect(report(start, end, 0n))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, 0n)
        expect(await lastReportedPeriodEnd()).to.equal(end)
      })

      it('should check the period start before the allowance', async function () {
        const [start, end] = await warpPeriod(1n)
        await setAllowance(0n)
        await expect(report(start + 1n, end, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
          .withArgs(start + 1n, start)
      })
    })

    describe('allowance checks:', function () {
      it('should revert with NoAllowance before any allowance is granted', async function () {
        subject = await deploySubject()
        await addRevenueLine()
        await subject.connect(admin).grantRole(REPORTER_ROLE, await reporter.getAddress())
        const [start, end] = await warpPeriod(1n)

        await expect(report(start, end, 0n))
          .to.be.revertedWithCustomError(subject, 'NoAllowance')
          .withArgs(LINE)
      })

      it('should revert with AllowanceExpired one second past the deadline', async function () {
        const [start, end] = await warpPeriod(1n)
        const expiresAt = end + 10n
        await setAllowance(ALLOWANCE, expiresAt)
        await time.setNextBlockTimestamp(expiresAt + 1n)

        await expect(report(start, end, 0n))
          .to.be.revertedWithCustomError(subject, 'AllowanceExpired')
          .withArgs(expiresAt)
      })

      it('should accept a report landing at the deadline', async function () {
        const [start, end] = await warpPeriod(1n)
        const expiresAt = end + 10n
        await setAllowance(ALLOWANCE, expiresAt)
        await time.setNextBlockTimestamp(expiresAt)

        await expect(report(start, end, ALLOWANCE))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, ALLOWANCE)
      })

      it('should check the deadline before the allowance', async function () {
        const [start, end] = await warpPeriod(1n)
        const expiresAt = end + 10n
        await setAllowance(ALLOWANCE, expiresAt)
        await time.setNextBlockTimestamp(expiresAt + 1n)

        await expect(report(start, end, ALLOWANCE + 1n))
          .to.be.revertedWithCustomError(subject, 'AllowanceExpired')
          .withArgs(expiresAt)
      })

      it('should revert with RevenueExceedsAllowance one wei above the allowance', async function () {
        const [start, end] = await warpPeriod(1n)

        await expect(report(start, end, ALLOWANCE + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
          .withArgs(ALLOWANCE + 1n, ALLOWANCE)
      })

      it('should accept revenue exactly at the allowance and leave none', async function () {
        const [start, end] = await warpPeriod(1n)

        await expect(report(start, end, ALLOWANCE))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, ALLOWANCE)
        expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(0n)
        expect(await subject.getCumulativeRevenueUSD()).to.equal(ALLOWANCE)
      })

      it('should subtract each report from the allowance', async function () {
        const first = ethers.parseEther('30000')
        const second = ethers.parseEther('50000')

        const [start1, end1] = await warpPeriod(1n)
        await report(start1, end1, first)
        expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(ALLOWANCE - first)

        const [start2, end2] = await warpPeriod(1n)
        await report(start2, end2, second)
        expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(ALLOWANCE - first - second)

        const [start3, end3] = await warpPeriod(1n)
        await expect(report(start3, end3, ALLOWANCE - first - second + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
          .withArgs(ALLOWANCE - first - second + 1n, ALLOWANCE - first - second)
      })

      it('should accept only zero reports under a zero allowance', async function () {
        await setAllowance(0n)
        const [start, end] = await warpPeriod(1n)

        await expect(report(start, end, 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
          .withArgs(1n, 0n)
        await expect(report(start, end, 0n))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, 0n)
      })

      it('should bound a report by the allowance regardless of the period length', async function () {
        // The chain is already past the cursor, so a one-second period ends in the past.
        const start = await lastReportedPeriodEnd()
        const end = start + 1n
        await time.increase(1)

        await expect(report(start, end, ALLOWANCE + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
          .withArgs(ALLOWANCE + 1n, ALLOWANCE)
        await expect(report(start, end, ALLOWANCE))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, ALLOWANCE)
      })
    })

    describe('past initial period start:', function () {
      let start: bigint
      let end: bigint

      beforeEach(async function () {
        end = BigInt(await time.latest())
        start = end - 30n * ONE_DAY
        subject = await deployWithReporter(start)
      })

      it('should accept a first report from the past start up to the allowance', async function () {
        await expect(report(start, end, ALLOWANCE))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, ALLOWANCE)
        expect(await subject.getCumulativeRevenueUSD()).to.equal(ALLOWANCE)
        expect(await lastReportedPeriodEnd()).to.equal(end)
      })

      it('should revert with RevenueExceedsAllowance one wei above the allowance', async function () {
        await expect(report(start, end, ALLOWANCE + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
          .withArgs(ALLOWANCE + 1n, ALLOWANCE)
      })
    })

    describe('happy path:', function () {
      it('should accept a zero report and advance the period', async function () {
        const [start, end] = await warpPeriod(2n)

        await expect(report(start, end, 0n))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, 0n)
          .and.to.emit(subject, 'RevenueAdded')
          .withArgs(0n, 0n)

        expect(await lastReportedPeriodEnd()).to.equal(end)
        expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(ALLOWANCE)
        expect(await subject.getCumulativeRevenueUSD()).to.equal(0n)
      })

      it('should grow the cumulative across reports and emit RevenueReported and RevenueAdded', async function () {
        const first = ethers.parseEther('5000')
        const second = ethers.parseEther('7000')

        const [start1, end1] = await warpPeriod(1n)
        await expect(report(start1, end1, first))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start1, end1, first)
          .and.to.emit(subject, 'RevenueAdded')
          .withArgs(first, first)

        const [start2, end2] = await warpPeriod(1n)
        expect(start2).to.equal(end1)
        await expect(report(start2, end2, second))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start2, end2, second)
          .and.to.emit(subject, 'RevenueAdded')
          .withArgs(second, first + second)

        expect(await subject.getCumulativeRevenueUSD()).to.equal(first + second)
        expect((await subject.revenueLines(LINE)).cumulativeRevenueUSD).to.equal(first + second)
        expect(await lastReportedPeriodEnd()).to.equal(end2)
      })

      it('should revert a second report built on the same start with PeriodStartMismatch', async function () {
        // Two Easy Track motions created from the same state: the stale one must not book a period.
        const start = await lastReportedPeriodEnd()
        const end1 = start + ONE_DAY
        const end2 = start + 2n * ONE_DAY
        await time.increaseTo(end2)

        await report(start, end1, ethers.parseEther('1000'))
        await expect(report(start, end2, ethers.parseEther('1000')))
          .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
          .withArgs(start, end1)

        expect(await subject.getCumulativeRevenueUSD()).to.equal(ethers.parseEther('1000'))
        expect(await lastReportedPeriodEnd()).to.equal(end1)
      })
    })
  })

  describe('#setRevenueAllowance', function () {
    let snapshot: SnapshotRestorer

    beforeEach(async function () {
      snapshot = await takeSnapshot()
      subject = await deployWithReporter()
    })

    afterEach(async function () {
      await snapshot.restore()
    })

    describe('authorization:', function () {
      it('should revert when called by a stranger', async function () {
        const expiresAt = BigInt(await time.latest()) + ALLOWANCE_DURATION
        await expect(
          subject.connect(stranger).setRevenueAllowance(LINE, ALLOWANCE, expiresAt)
        ).to.be.revertedWith(missingRoleMessage(await stranger.getAddress(), DEFAULT_ADMIN_ROLE))
      })

      it('should revert when called by the reporter', async function () {
        const expiresAt = BigInt(await time.latest()) + ALLOWANCE_DURATION
        await expect(
          subject.connect(reporter).setRevenueAllowance(LINE, ALLOWANCE, expiresAt)
        ).to.be.revertedWith(missingRoleMessage(await reporter.getAddress(), DEFAULT_ADMIN_ROLE))
      })

      it('should let the admin set the allowance', async function () {
        await setAllowance(ALLOWANCE * 2n)
        expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(ALLOWANCE * 2n)
      })
    })

    describe('deadline checks:', function () {
      it('should revert with InvalidAllowanceExpiresAt when the deadline equals the block timestamp', async function () {
        const grantAt = BigInt(await time.latest()) + 1n
        await time.setNextBlockTimestamp(grantAt)
        await expect(subject.connect(admin).setRevenueAllowance(LINE, ALLOWANCE, grantAt))
          .to.be.revertedWithCustomError(subject, 'InvalidAllowanceExpiresAt')
          .withArgs(grantAt)
      })

      it('should revert with InvalidAllowanceExpiresAt when the deadline is in the past', async function () {
        const past = BigInt(await time.latest()) - ONE_DAY
        await expect(subject.connect(admin).setRevenueAllowance(LINE, ALLOWANCE, past))
          .to.be.revertedWithCustomError(subject, 'InvalidAllowanceExpiresAt')
          .withArgs(past)
      })

      it('should revert with InvalidAllowanceExpiresAt when the deadline is zero', async function () {
        await expect(subject.connect(admin).setRevenueAllowance(LINE, ALLOWANCE, 0n))
          .to.be.revertedWithCustomError(subject, 'InvalidAllowanceExpiresAt')
          .withArgs(0n)
      })

      it('should accept a deadline one second after the block timestamp', async function () {
        const grantAt = BigInt(await time.latest()) + 1n
        await time.setNextBlockTimestamp(grantAt)
        await expect(subject.connect(admin).setRevenueAllowance(LINE, ALLOWANCE, grantAt + 1n))
          .to.emit(subject, 'RevenueAllowanceSet')
          .withArgs(LINE, ALLOWANCE, grantAt + 1n)
        expect((await subject.revenueLines(LINE)).allowanceExpiresAt).to.equal(grantAt + 1n)
      })

      it('should check the deadline before the revenue line', async function () {
        await expect(subject.connect(admin).setRevenueAllowance(OTHER_LINE, ALLOWANCE, 0n))
          .to.be.revertedWithCustomError(subject, 'InvalidAllowanceExpiresAt')
          .withArgs(0n)
      })
    })

    it('should revert with UnknownRevenueLine for a revenue line that was not added', async function () {
      const expiresAt = BigInt(await time.latest()) + ALLOWANCE_DURATION
      await expect(subject.connect(admin).setRevenueAllowance(OTHER_LINE, ALLOWANCE, expiresAt))
        .to.be.revertedWithCustomError(subject, 'UnknownRevenueLine')
        .withArgs(OTHER_LINE)
    })

    it('should set the allowance and the deadline and keep the cursor and the cumulative', async function () {
      const [start, end] = await warpPeriod(1n)
      await report(start, end, ALLOWANCE / 4n)

      const expiresAt = end + 30n * ONE_DAY
      await setAllowance(ALLOWANCE * 2n, expiresAt)

      const line = await subject.revenueLines(LINE)
      expect(line.allowanceUSD).to.equal(ALLOWANCE * 2n)
      expect(line.allowanceExpiresAt).to.equal(expiresAt)
      expect(line.lastReportedPeriodEnd).to.equal(end)
      expect(line.cumulativeRevenueUSD).to.equal(ALLOWANCE / 4n)
      expect(await subject.getCumulativeRevenueUSD()).to.equal(ALLOWANCE / 4n)
    })

    it('should emit RevenueAllowanceSet with the allowance and the deadline', async function () {
      const expiresAt = BigInt(await time.latest()) + 30n * ONE_DAY
      await expect(subject.connect(admin).setRevenueAllowance(LINE, ALLOWANCE * 2n, expiresAt))
        .to.emit(subject, 'RevenueAllowanceSet')
        .withArgs(LINE, ALLOWANCE * 2n, expiresAt)
    })

    it('should replace what remains of the previous allowance', async function () {
      const [start, end] = await warpPeriod(1n)
      await report(start, end, ALLOWANCE / 4n)
      await setAllowance(ALLOWANCE / 2n)

      const [start2, end2] = await warpPeriod(1n)
      await expect(report(start2, end2, ALLOWANCE / 2n + 1n))
        .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
        .withArgs(ALLOWANCE / 2n + 1n, ALLOWANCE / 2n)
      await expect(report(start2, end2, ALLOWANCE / 2n))
        .to.emit(subject, 'RevenueReported')
        .withArgs(LINE, start2, end2, ALLOWANCE / 2n)
      expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(0n)
    })

    it('should let a pending report book up to the raised allowance', async function () {
      const [start, end] = await warpPeriod(10n)
      await setAllowance(ALLOWANCE * 2n)

      await expect(report(start, end, ALLOWANCE * 2n))
        .to.emit(subject, 'RevenueReported')
        .withArgs(LINE, start, end, ALLOWANCE * 2n)
    })

    it('should revert a pending report above the cut allowance', async function () {
      // An Easy Track motion created before the cut enacts after it.
      const [start, end] = await warpPeriod(10n)
      await setAllowance(ALLOWANCE / 2n)

      await expect(report(start, end, ALLOWANCE))
        .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
        .withArgs(ALLOWANCE, ALLOWANCE / 2n)
    })

    it('should extend the deadline of a report pending past the old one', async function () {
      const [start, end] = await warpPeriod(1n)
      const oldDeadline = end + 10n
      await setAllowance(ALLOWANCE, oldDeadline)
      await setAllowance(ALLOWANCE, oldDeadline + ONE_DAY)
      await time.setNextBlockTimestamp(oldDeadline + 1n)

      await expect(report(start, end, ALLOWANCE))
        .to.emit(subject, 'RevenueReported')
        .withArgs(LINE, start, end, ALLOWANCE)
    })

    it('should stop revenue reports with a zero allowance', async function () {
      const [start, end] = await warpPeriod(1n)
      await report(start, end, ALLOWANCE / 2n)
      await setAllowance(0n)

      const [start2, end2] = await warpPeriod(1n)
      await expect(report(start2, end2, 1n))
        .to.be.revertedWithCustomError(subject, 'RevenueExceedsAllowance')
        .withArgs(1n, 0n)
      await expect(report(start2, end2, 0n))
        .to.emit(subject, 'RevenueReported')
        .withArgs(LINE, start2, end2, 0n)
      expect(await subject.getCumulativeRevenueUSD()).to.equal(ALLOWANCE / 2n)
    })

    it('should restart a stopped line with a new grant', async function () {
      const [start, end] = await warpPeriod(1n)
      await setAllowance(0n)
      await setAllowance(ALLOWANCE)

      await expect(report(start, end, ALLOWANCE))
        .to.emit(subject, 'RevenueReported')
        .withArgs(LINE, start, end, ALLOWANCE)
    })
  })

  describe('multiple revenue lines:', function () {
    let snapshot: SnapshotRestorer
    let startA: bigint
    let startB: bigint
    let expiresAtA: bigint
    let expiresAtB: bigint
    const allowanceA = ALLOWANCE
    const allowanceB = ALLOWANCE * 3n

    beforeEach(async function () {
      snapshot = await takeSnapshot()
      const now = BigInt(await time.latest())
      startA = now - 10n * ONE_DAY
      startB = now - 4n * ONE_DAY
      expiresAtA = now + 30n * ONE_DAY
      expiresAtB = now + 60n * ONE_DAY
      subject = await deployWithReporter(startA)
      await setAllowance(allowanceA, expiresAtA, LINE)
      await addRevenueLine(OTHER_LINE, startB)
      await setAllowance(allowanceB, expiresAtB, OTHER_LINE)
    })

    afterEach(async function () {
      await snapshot.restore()
    })

    it('should keep cursors, allowances and cumulatives per revenue line and sum the cumulative', async function () {
      const endA = startA + 3n * ONE_DAY
      const revenueA = allowanceA / 2n
      await report(startA, endA, revenueA, LINE)

      expect(await lastReportedPeriodEnd(OTHER_LINE)).to.equal(startB)
      await expect(report(endA, endA + ONE_DAY, 0n, OTHER_LINE))
        .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
        .withArgs(endA, startB)

      const endB = BigInt(await time.latest())
      const revenueB = allowanceB
      await expect(report(startB, endB, revenueB, OTHER_LINE))
        .to.emit(subject, 'RevenueReported')
        .withArgs(OTHER_LINE, startB, endB, revenueB)
        .and.to.emit(subject, 'RevenueAdded')
        .withArgs(revenueB, revenueA + revenueB)

      const lineA = await subject.revenueLines(LINE)
      const lineB = await subject.revenueLines(OTHER_LINE)
      expect(lineA.allowanceUSD).to.equal(allowanceA - revenueA)
      expect(lineA.lastReportedPeriodEnd).to.equal(endA)
      expect(lineA.cumulativeRevenueUSD).to.equal(revenueA)
      expect(lineB.allowanceUSD).to.equal(0n)
      expect(lineB.lastReportedPeriodEnd).to.equal(endB)
      expect(lineB.cumulativeRevenueUSD).to.equal(revenueB)
      expect(await subject.getCumulativeRevenueUSD()).to.equal(revenueA + revenueB)
    })

    it('should return every revenue line with its state in the order added from getRevenueLines', async function () {
      const endA = startA + 3n * ONE_DAY
      const revenueA = allowanceA / 2n
      await report(startA, endA, revenueA, LINE)

      const lines = await subject.getRevenueLines()
      expect(lines.map((line) => [...line])).to.deep.equal([
        [LINE, allowanceA - revenueA, expiresAtA, endA, revenueA],
        [OTHER_LINE, allowanceB, expiresAtB, startB, 0n],
      ])
    })

    it('should apply an allowance change to its revenue line alone', async function () {
      await setAllowance(0n, expiresAtA + ONE_DAY, LINE)

      const lineA = await subject.revenueLines(LINE)
      expect(lineA.allowanceUSD).to.equal(0n)
      expect(lineA.allowanceExpiresAt).to.equal(expiresAtA + ONE_DAY)
      expect(lineA.lastReportedPeriodEnd).to.equal(startA)

      const lineB = await subject.revenueLines(OTHER_LINE)
      expect(lineB.allowanceUSD).to.equal(allowanceB)
      expect(lineB.allowanceExpiresAt).to.equal(expiresAtB)
      expect(lineB.lastReportedPeriodEnd).to.equal(startB)

      const endB = BigInt(await time.latest())
      await expect(report(startB, endB, allowanceB, OTHER_LINE))
        .to.emit(subject, 'RevenueReported')
        .withArgs(OTHER_LINE, startB, endB, allowanceB)
    })

    it('should subtract a report from its revenue line alone', async function () {
      const endB = BigInt(await time.latest())
      await report(startB, endB, allowanceB / 3n, OTHER_LINE)

      expect((await subject.revenueLines(LINE)).allowanceUSD).to.equal(allowanceA)
      expect((await subject.revenueLines(OTHER_LINE)).allowanceUSD).to.equal(
        allowanceB - allowanceB / 3n
      )
    })
  })

  describe('#supportsInterface', function () {
    let snapshot: SnapshotRestorer

    before(async function () {
      snapshot = await takeSnapshot()
      subject = await deploySubject()
    })

    after(async function () {
      await snapshot.restore()
    })

    it('should return true for IRevenueSource.interfaceId', async function () {
      const interfaceId = ethers.id('getCumulativeRevenueUSD()').substring(0, 10)
      expect(await subject.supportsInterface(interfaceId)).to.equal(true)
    })

    it('should return true for IERC165.interfaceId', async function () {
      expect(await subject.supportsInterface(IERC165_ID)).to.equal(true)
    })

    it('should return true for IAccessControl.interfaceId', async function () {
      expect(await subject.supportsInterface(IACCESS_CONTROL_ID)).to.equal(true)
    })

    it('should return true for IAccessControlEnumerable.interfaceId', async function () {
      expect(await subject.supportsInterface(IACCESS_CONTROL_ENUMERABLE_ID)).to.equal(true)
    })

    it('should return false for an unrelated interface id', async function () {
      expect(await subject.supportsInterface('0xdeadbeef')).to.equal(false)
    })
  })
})
