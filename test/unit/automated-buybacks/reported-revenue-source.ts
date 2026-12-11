import { ethers } from 'hardhat'
import { expect } from 'chai'
import { Signer } from 'ethers'
import { takeSnapshot, SnapshotRestorer, time } from '@nomicfoundation/hardhat-network-helpers'

import { ReportedRevenueSource, ReportedRevenueSource__factory } from '../../../typechain-types'
import { DEFAULT_ADMIN_ROLE, missingRoleMessage } from '../../helpers/buyback-executor'

const ONE_DAY = 86400n

const REPORTER_ROLE = ethers.id('Buybacks.ReportedRevenueSource.REPORTER_ROLE')

const CEILING = ethers.parseEther('10000') // $10k per day

const LINE = ethers.encodeBytes32String('LIDO_EARN')
const OTHER_LINE = ethers.encodeBytes32String('OTHER_LINE')

const IERC165_ID = '0x01ffc9a7'
const IACCESS_CONTROL_ID = '0x7965db0b'
const IACCESS_CONTROL_ENUMERABLE_ID = '0x5a05180f'

function limitFor(dailyCeiling: bigint, duration: bigint): bigint {
  return (dailyCeiling * duration) / ONE_DAY
}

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
  async function addRevenueLine(
    lineId: string = LINE,
    ceiling: bigint = CEILING,
    initialPeriodStart?: bigint
  ) {
    return subject
      .connect(admin)
      .addRevenueLine(lineId, ceiling, initialPeriodStart ?? BigInt(await time.latest()))
  }

  async function deployWithReporter(ceiling: bigint = CEILING, initialPeriodStart?: bigint) {
    subject = await deploySubject()
    await addRevenueLine(LINE, ceiling, initialPeriodStart)
    await subject.connect(admin).grantRole(REPORTER_ROLE, await reporter.getAddress())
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

  // Sets the revenue line's ceiling in the next second and returns that block's timestamp.
  async function setCeiling(ceiling: bigint, lineId: string = LINE): Promise<bigint> {
    const changeAt = BigInt(await time.latest()) + 1n
    await time.setNextBlockTimestamp(changeAt)
    await subject.connect(admin).setMaxDailyRevenueUSD(lineId, ceiling)
    return changeAt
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

      it('should add each revenue line with its ceiling and initial period start', async function () {
        const now = BigInt(await time.latest())
        const startA = now - 10n * ONE_DAY
        const startB = now - 4n * ONE_DAY
        subject = await deploySubject(undefined, [
          { lineId: LINE, maxDailyRevenueUSD: CEILING, initialPeriodStart: startA },
          { lineId: OTHER_LINE, maxDailyRevenueUSD: CEILING * 3n, initialPeriodStart: startB },
        ])

        await expect(subject.deploymentTransaction())
          .to.emit(subject, 'RevenueLineAdded')
          .withArgs(LINE, CEILING, startA)
          .and.to.emit(subject, 'RevenueLineAdded')
          .withArgs(OTHER_LINE, CEILING * 3n, startB)

        const lineA = await subject.revenueLines(LINE)
        expect(lineA.maxDailyRevenueUSD).to.equal(CEILING)
        expect(lineA.lastReportedPeriodEnd).to.equal(startA)
        expect(lineA.cumulativeRevenueUSD).to.equal(0n)

        const lineB = await subject.revenueLines(OTHER_LINE)
        expect(lineB.maxDailyRevenueUSD).to.equal(CEILING * 3n)
        expect(lineB.lastReportedPeriodEnd).to.equal(startB)
        expect(lineB.cumulativeRevenueUSD).to.equal(0n)

        expect(await subject.getCumulativeRevenueUSD()).to.equal(0n)
      })

      it('should revert with RevenueLineAlreadyExists for a duplicate line ID', async function () {
        const start = BigInt(await time.latest())
        await expect(
          deploySubject(undefined, [
            { lineId: LINE, maxDailyRevenueUSD: CEILING, initialPeriodStart: start },
            { lineId: LINE, maxDailyRevenueUSD: CEILING * 2n, initialPeriodStart: start },
          ])
        )
          .to.be.revertedWithCustomError(factory, 'RevenueLineAlreadyExists')
          .withArgs(LINE)
      })

      it('should revert with InvalidInitialPeriodStart when a start is zero', async function () {
        const start = BigInt(await time.latest())
        await expect(
          deploySubject(undefined, [
            { lineId: LINE, maxDailyRevenueUSD: CEILING, initialPeriodStart: start },
            { lineId: OTHER_LINE, maxDailyRevenueUSD: CEILING, initialPeriodStart: 0n },
          ])
        )
          .to.be.revertedWithCustomError(factory, 'InvalidInitialPeriodStart')
          .withArgs(0n)
      })

      it('should revert with InvalidInitialPeriodStart when a start is in the future', async function () {
        const future = BigInt(await time.latest()) + ONE_DAY
        await expect(
          deploySubject(undefined, [
            { lineId: LINE, maxDailyRevenueUSD: CEILING, initialPeriodStart: future },
          ])
        )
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
        await expect(
          subject.connect(stranger).addRevenueLine(LINE, CEILING, start)
        ).to.be.revertedWith(missingRoleMessage(await stranger.getAddress(), DEFAULT_ADMIN_ROLE))
      })

      it('should revert when called by the reporter', async function () {
        const start = BigInt(await time.latest())
        await expect(
          subject.connect(reporter).addRevenueLine(LINE, CEILING, start)
        ).to.be.revertedWith(missingRoleMessage(await reporter.getAddress(), DEFAULT_ADMIN_ROLE))
      })
    })

    it('should set maxDailyRevenueUSD to the initial ceiling', async function () {
      await addRevenueLine()
      const line = await subject.revenueLines(LINE)
      expect(line.maxDailyRevenueUSD).to.equal(CEILING)
      expect(line.cumulativeRevenueUSD).to.equal(0n)
    })

    it('should revert with InvalidInitialPeriodStart when the start is zero', async function () {
      await expect(addRevenueLine(LINE, CEILING, 0n))
        .to.be.revertedWithCustomError(subject, 'InvalidInitialPeriodStart')
        .withArgs(0n)
    })

    it('should revert with InvalidInitialPeriodStart when the start is in the future', async function () {
      const future = BigInt(await time.latest()) + ONE_DAY
      await expect(addRevenueLine(LINE, CEILING, future))
        .to.be.revertedWithCustomError(subject, 'InvalidInitialPeriodStart')
        .withArgs(future)
    })

    it('should accept a start equal to the block timestamp', async function () {
      const addAt = BigInt(await time.latest()) + 10n
      await time.setNextBlockTimestamp(addAt)
      await addRevenueLine(LINE, CEILING, addAt)
      expect(await lastReportedPeriodEnd()).to.equal(addAt)
    })

    it('should start the first period at initialPeriodStart', async function () {
      const start = BigInt(await time.latest()) - 30n * ONE_DAY
      await addRevenueLine(LINE, CEILING, start)
      expect(await lastReportedPeriodEnd()).to.equal(start)
    })

    it('should emit RevenueLineAdded with the ceiling and the initial period start', async function () {
      const start = BigInt(await time.latest()) - ONE_DAY
      await expect(addRevenueLine(LINE, CEILING, start))
        .to.emit(subject, 'RevenueLineAdded')
        .withArgs(LINE, CEILING, start)
    })

    it('should revert with RevenueLineAlreadyExists and keep the revenue line when added twice', async function () {
      const start = BigInt(await time.latest()) - 10n * ONE_DAY
      await addRevenueLine(LINE, CEILING, start)
      await report(start, start + ONE_DAY, CEILING)

      await expect(addRevenueLine(LINE, CEILING * 2n))
        .to.be.revertedWithCustomError(subject, 'RevenueLineAlreadyExists')
        .withArgs(LINE)

      const line = await subject.revenueLines(LINE)
      expect(line.maxDailyRevenueUSD).to.equal(CEILING)
      expect(line.lastReportedPeriodEnd).to.equal(start + ONE_DAY)
      expect(line.cumulativeRevenueUSD).to.equal(CEILING)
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
    })

    describe('limit:', function () {
      it('should accept revenue exactly at maxDaily × duration / 1 day', async function () {
        // One second past a day, so the limit rounds down.
        const start = await lastReportedPeriodEnd()
        const end = start + ONE_DAY + 1n
        await time.increaseTo(end)
        const limit = limitFor(CEILING, ONE_DAY + 1n)

        await expect(report(start, end, limit))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, limit)
        expect(await subject.getCumulativeRevenueUSD()).to.equal(limit)
      })

      it('should revert with RevenueExceedsLimit one wei above the limit', async function () {
        const start = await lastReportedPeriodEnd()
        const end = start + ONE_DAY + 1n
        await time.increaseTo(end)
        const limit = limitFor(CEILING, ONE_DAY + 1n)

        await expect(report(start, end, limit + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsLimit')
          .withArgs(limit + 1n, limit)
      })

      it('should bound a period shorter than a day pro rata', async function () {
        const start = await lastReportedPeriodEnd()
        const end = start + 3600n
        await time.increaseTo(end)
        const limit = limitFor(CEILING, 3600n)

        await expect(report(start, end, limit + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsLimit')
          .withArgs(limit + 1n, limit)
        await expect(report(start, end, limit)).to.not.be.reverted
      })
    })

    describe('past initial period start:', function () {
      let start: bigint
      let end: bigint

      beforeEach(async function () {
        end = BigInt(await time.latest())
        start = end - 30n * ONE_DAY
        subject = await deployWithReporter(CEILING, start)
      })

      it('should accept a first report from the past start exactly at the add-time ceiling × duration', async function () {
        const limit = limitFor(CEILING, end - start)

        await expect(report(start, end, limit))
          .to.emit(subject, 'RevenueReported')
          .withArgs(LINE, start, end, limit)
        expect(await subject.getCumulativeRevenueUSD()).to.equal(limit)
      })

      it('should revert with RevenueExceedsLimit one wei above the add-time ceiling × duration', async function () {
        const limit = limitFor(CEILING, end - start)

        await expect(report(start, end, limit + 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsLimit')
          .withArgs(limit + 1n, limit)
      })

      it('should forfeit the retroactive period on a ceiling change before the first report', async function () {
        const changeAt = await setCeiling(CEILING * 2n)

        await expect(report(start, end, 0n))
          .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
          .withArgs(start, changeAt)
        expect(await lastReportedPeriodEnd()).to.equal(changeAt)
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

  describe('#setMaxDailyRevenueUSD', function () {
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
        await expect(
          subject.connect(stranger).setMaxDailyRevenueUSD(LINE, CEILING * 2n)
        ).to.be.revertedWith(missingRoleMessage(await stranger.getAddress(), DEFAULT_ADMIN_ROLE))
      })

      it('should revert when called by the reporter', async function () {
        await expect(
          subject.connect(reporter).setMaxDailyRevenueUSD(LINE, CEILING * 2n)
        ).to.be.revertedWith(missingRoleMessage(await reporter.getAddress(), DEFAULT_ADMIN_ROLE))
      })

      it('should let the admin set the ceiling', async function () {
        await subject.connect(admin).setMaxDailyRevenueUSD(LINE, CEILING * 2n)
        expect((await subject.revenueLines(LINE)).maxDailyRevenueUSD).to.equal(CEILING * 2n)
      })
    })

    it('should revert with UnknownRevenueLine for a revenue line that was not added', async function () {
      await expect(subject.connect(admin).setMaxDailyRevenueUSD(OTHER_LINE, CEILING))
        .to.be.revertedWithCustomError(subject, 'UnknownRevenueLine')
        .withArgs(OTHER_LINE)
    })

    for (const [kind, newCeiling] of [
      ['raise', CEILING * 2n],
      ['cut', CEILING / 2n],
    ] as const) {
      describe(`${kind}:`, function () {
        it('should restart the period at the change and emit MaxDailyRevenueUSDSet with it', async function () {
          await warpPeriod(10n)
          const changeAt = BigInt(await time.latest()) + 1n
          await time.setNextBlockTimestamp(changeAt)

          await expect(subject.connect(admin).setMaxDailyRevenueUSD(LINE, newCeiling))
            .to.emit(subject, 'MaxDailyRevenueUSDSet')
            .withArgs(LINE, newCeiling, changeAt)
          const line = await subject.revenueLines(LINE)
          expect(line.maxDailyRevenueUSD).to.equal(newCeiling)
          expect(line.lastReportedPeriodEnd).to.equal(changeAt)
          expect(line.cumulativeRevenueUSD).to.equal(0n)
        })

        it('should revert a report from the previous cursor with PeriodStartMismatch', async function () {
          const [start, end] = await warpPeriod(10n)
          const changeAt = await setCeiling(newCeiling)

          await expect(report(start, end, 0n))
            .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
            .withArgs(start, changeAt)
        })

        it('should bound a report from the new cursor by the new ceiling', async function () {
          await warpPeriod(10n)
          const changeAt = await setCeiling(newCeiling)

          const [start, end] = await warpPeriod(3n)
          expect(start).to.equal(changeAt)
          const limit = limitFor(newCeiling, end - start)
          await expect(report(start, end, limit + 1n))
            .to.be.revertedWithCustomError(subject, 'RevenueExceedsLimit')
            .withArgs(limit + 1n, limit)
          await expect(report(start, end, limit))
            .to.emit(subject, 'RevenueReported')
            .withArgs(LINE, start, end, limit)
        })
      })
    }

    describe('zero ceiling:', function () {
      it('should allow only zero reports', async function () {
        await setCeiling(0n)

        const [start1, end1] = await warpPeriod(5n)
        await expect(report(start1, end1, 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsLimit')
          .withArgs(1n, 0n)
        await expect(report(start1, end1, 0n)).to.not.be.reverted

        const [start2, end2] = await warpPeriod(5n)
        await expect(report(start2, end2, 1n))
          .to.be.revertedWithCustomError(subject, 'RevenueExceedsLimit')
          .withArgs(1n, 0n)
        expect(await subject.getCumulativeRevenueUSD()).to.equal(0n)
      })
    })
  })

  describe('multiple revenue lines:', function () {
    let snapshot: SnapshotRestorer
    let startA: bigint
    let startB: bigint
    const ceilingA = CEILING
    const ceilingB = CEILING * 3n

    beforeEach(async function () {
      snapshot = await takeSnapshot()
      const now = BigInt(await time.latest())
      startA = now - 10n * ONE_DAY
      startB = now - 4n * ONE_DAY
      subject = await deployWithReporter(ceilingA, startA)
      await addRevenueLine(OTHER_LINE, ceilingB, startB)
    })

    afterEach(async function () {
      await snapshot.restore()
    })

    it('should keep cursors, ceilings and cumulatives per revenue line and sum the cumulative', async function () {
      const endA = startA + 3n * ONE_DAY
      const revenueA = limitFor(ceilingA, endA - startA)
      await report(startA, endA, revenueA, LINE)

      expect(await lastReportedPeriodEnd(OTHER_LINE)).to.equal(startB)
      await expect(report(endA, endA + ONE_DAY, 0n, OTHER_LINE))
        .to.be.revertedWithCustomError(subject, 'PeriodStartMismatch')
        .withArgs(endA, startB)

      const endB = BigInt(await time.latest())
      const revenueB = limitFor(ceilingB, endB - startB)
      await expect(report(startB, endB, revenueB, OTHER_LINE))
        .to.emit(subject, 'RevenueReported')
        .withArgs(OTHER_LINE, startB, endB, revenueB)
        .and.to.emit(subject, 'RevenueAdded')
        .withArgs(revenueB, revenueA + revenueB)

      const lineA = await subject.revenueLines(LINE)
      const lineB = await subject.revenueLines(OTHER_LINE)
      expect(lineA.lastReportedPeriodEnd).to.equal(endA)
      expect(lineA.cumulativeRevenueUSD).to.equal(revenueA)
      expect(lineB.lastReportedPeriodEnd).to.equal(endB)
      expect(lineB.cumulativeRevenueUSD).to.equal(revenueB)
      expect(await subject.getCumulativeRevenueUSD()).to.equal(revenueA + revenueB)
    })

    it('should return every revenue line with its state in the order added from getRevenueLines', async function () {
      const endA = startA + 3n * ONE_DAY
      const revenueA = limitFor(ceilingA, endA - startA)
      await report(startA, endA, revenueA, LINE)

      const lines = await subject.getRevenueLines()
      expect(lines.map((line) => [...line])).to.deep.equal([
        [LINE, ceilingA, endA, revenueA],
        [OTHER_LINE, ceilingB, startB, 0n],
      ])
    })

    it('should apply a ceiling change to its revenue line alone', async function () {
      const changeAt = await setCeiling(0n, LINE)

      expect(await lastReportedPeriodEnd(LINE)).to.equal(changeAt)
      const lineB = await subject.revenueLines(OTHER_LINE)
      expect(lineB.maxDailyRevenueUSD).to.equal(ceilingB)
      expect(lineB.lastReportedPeriodEnd).to.equal(startB)

      const limitB = limitFor(ceilingB, changeAt - startB)
      await expect(report(startB, changeAt, limitB, OTHER_LINE)).to.not.be.reverted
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
