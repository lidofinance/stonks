import { ethers } from 'hardhat'
import { expect } from 'chai'
import { Signer } from 'ethers'
import { takeSnapshot, SnapshotRestorer, time } from '@nomicfoundation/hardhat-network-helpers'
import fc from 'fast-check'

import { ReportedRevenueSource } from '../../typechain-types'

const ONE_DAY = 86400n
const REPORTER_ROLE = ethers.id('Buybacks.ReportedRevenueSource.REPORTER_ROLE')
const LINE = ethers.encodeBytes32String('LIDO_EARN')
const OTHER_LINE = ethers.encodeBytes32String('OTHER_LINE')
const LINES = [LINE, OTHER_LINE]

const INITIAL_CEILINGS = [ethers.parseEther('10000'), ethers.parseEther('2500')]
const MAX_CEILING = ethers.parseEther('100000')
const MAX_WARP_SECONDS = 30 * 86400
const MAX_INITIAL_AGE_SECONDS = 90 * 86400

// Seconds the first period starts before the revenue line is added. Zero starts it at addition.
const initialAgeGenerator = fc.oneof(
  fc.constant(0n),
  fc.bigInt({ min: 1n, max: BigInt(MAX_INITIAL_AGE_SECONDS) })
)

const ceilingGenerator = fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: MAX_CEILING }))

// `amount` picks a revenue relative to the limit at report time; `endPct` places the period end
// between the period start and now; `stale` reuses the period start before the current one.
const operationGenerator = fc.oneof(
  fc.record({
    kind: fc.constant('setCeiling' as const),
    line: fc.constantFrom(0, 1),
    ceiling: ceilingGenerator,
  }),
  fc.record({
    kind: fc.constant('warp' as const),
    seconds: fc.integer({ min: 1, max: MAX_WARP_SECONDS }),
  }),
  fc.record({
    kind: fc.constant('report' as const),
    line: fc.constantFrom(0, 1),
    reporter: fc.constantFrom(0, 1),
    amount: fc.constantFrom('zero', 'within', 'exact', 'above'),
    seed: fc.bigInt({ min: 0n, max: 2n ** 128n }),
    endPct: fc.integer({ min: 1, max: 100 }),
    stale: fc.boolean(),
  })
)

type Model = {
  maxDaily: bigint
  last: bigint
  previousStart: bigint | null
  cumulative: bigint
}

function pickAmount(kind: string, seed: bigint, limit: bigint): bigint {
  if (kind === 'zero') return 0n
  if (kind === 'exact') return limit
  if (kind === 'within') return seed % (limit + 1n)
  return limit + 1n + (seed % (limit + 1n))
}

describe('ReportedRevenueSource - Fuzz Tests', () => {
  let admin: Signer
  let reporters: Signer[]
  let revenueSource: ReportedRevenueSource

  let suiteSnapshot: SnapshotRestorer

  async function deploy(initialAges: bigint[]): Promise<bigint[]> {
    const factory = await ethers.getContractFactory('ReportedRevenueSource')
    const addAt = BigInt(await time.latest()) + 1n
    const initialPeriodStarts = initialAges.map((age) => addAt - age)
    await time.setNextBlockTimestamp(addAt)
    revenueSource = await factory.deploy(
      await admin.getAddress(),
      LINES.map((lineId, i) => ({
        lineId,
        maxDailyRevenueUSD: INITIAL_CEILINGS[i],
        initialPeriodStart: initialPeriodStarts[i],
      }))
    )
    await revenueSource.waitForDeployment()

    for (const reporter of reporters) {
      await revenueSource.connect(admin).grantRole(REPORTER_ROLE, await reporter.getAddress())
    }
    return initialPeriodStarts
  }

  async function readState() {
    const lines = []
    for (const lineId of LINES) {
      const line = await revenueSource.revenueLines(lineId)
      lines.push({
        maxDaily: line.maxDailyRevenueUSD,
        last: line.lastReportedPeriodEnd,
        cumulative: line.cumulativeRevenueUSD,
      })
    }
    return { lines, cumulative: await revenueSource.getCumulativeRevenueUSD() }
  }

  before(async () => {
    suiteSnapshot = await takeSnapshot()
    let reporterA: Signer
    let reporterB: Signer
    ;[admin, reporterA, reporterB] = await ethers.getSigners()
    reporters = [reporterA, reporterB]
  })

  after(async () => {
    await suiteSnapshot.restore()
  })

  it('should match the per-line model and sum line cumulatives across random sequences', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(initialAgeGenerator, initialAgeGenerator),
        fc.array(operationGenerator, { minLength: 1, maxLength: 20 }),
        async (initialAges, ops) => {
          const snap = await takeSnapshot()

          // Restored even on failure, so shrinking replays from the pre-deployment state.
          try {
            const models: Model[] = (await deploy(initialAges)).map((last, i) => ({
              maxDaily: INITIAL_CEILINGS[i],
              last,
              previousStart: null,
              cumulative: 0n,
            }))
            let previous = await readState()

            for (const op of ops) {
              let rejected = false
              if (op.kind === 'setCeiling') {
                const model = models[op.line]
                const lineId = LINES[op.line]
                const changeAt = BigInt(await time.latest()) + 1n
                await time.setNextBlockTimestamp(changeAt)
                await expect(revenueSource.connect(admin).setMaxDailyRevenueUSD(lineId, op.ceiling))
                  .to.emit(revenueSource, 'MaxDailyRevenueUSDSet')
                  .withArgs(lineId, op.ceiling, changeAt)
                model.maxDaily = op.ceiling
                model.previousStart = model.last
                model.last = changeAt
              } else if (op.kind === 'warp') {
                await time.increase(op.seconds)
              } else {
                const model = models[op.line]
                const lineId = LINES[op.line]
                const now = BigInt(await time.latest())
                const elapsed = now - model.last
                // Zero right after a ceiling change; the report's block is still a second later.
                const span = elapsed > 0n ? elapsed - 1n : 0n
                const end = model.last + 1n + (span * BigInt(op.endPct)) / 100n
                const limit = (model.maxDaily * (end - model.last)) / ONE_DAY
                const amount = pickAmount(op.amount, op.seed, limit)
                const useStale = op.stale && model.previousStart !== null
                const start = useStale ? model.previousStart! : model.last

                const tx = revenueSource
                  .connect(reporters[op.reporter])
                  .reportRevenue(lineId, start, end, amount)
                rejected = useStale || amount > limit
                if (useStale) {
                  await expect(tx)
                    .to.be.revertedWithCustomError(revenueSource, 'PeriodStartMismatch')
                    .withArgs(start, model.last)
                } else if (amount > limit) {
                  await expect(tx)
                    .to.be.revertedWithCustomError(revenueSource, 'RevenueExceedsLimit')
                    .withArgs(amount, limit)
                } else {
                  await expect(tx)
                    .to.emit(revenueSource, 'RevenueReported')
                    .withArgs(lineId, model.last, end, amount)
                  model.previousStart = model.last
                  model.last = end
                  model.cumulative += amount
                }
              }

              const current = await readState()
              if (rejected) expect(current).to.deep.equal(previous)
              for (let i = 0; i < LINES.length; i++) {
                expect(current.lines[i].maxDaily).to.equal(models[i].maxDaily)
                expect(current.lines[i].last).to.equal(models[i].last)
                expect(current.lines[i].cumulative).to.equal(models[i].cumulative)
                expect(current.lines[i].cumulative).to.be.gte(previous.lines[i].cumulative)
                expect(current.lines[i].last).to.be.gte(previous.lines[i].last)
              }
              expect(current.cumulative).to.equal(models[0].cumulative + models[1].cumulative)
              expect(current.cumulative).to.be.gte(previous.cumulative)
              const view = await revenueSource.getRevenueLines()
              expect(view.map((line) => line.lineId)).to.deep.equal(LINES)
              expect(
                view.map((line) => ({
                  maxDaily: line.maxDailyRevenueUSD,
                  last: line.lastReportedPeriodEnd,
                  cumulative: line.cumulativeRevenueUSD,
                }))
              ).to.deep.equal(current.lines)
              previous = current
            }
          } finally {
            await snap.restore()
          }
        }
      ),
      { numRuns: 100 }
    )
  })
})
