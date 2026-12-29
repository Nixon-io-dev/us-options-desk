import { allFunds, jointBooks, optimize, type Costs, type Fund } from './portfolio'
import type { Universe } from './sector'
import type { WheelFile } from './wheel'

type Job = { data: Universe; meta: WheelFile; amount: number; pool: Fund[]; costs: Costs }
self.onmessage = ({ data: { data, meta, amount, pool, costs } }: MessageEvent<Job>) => {
  const ids = pool.length ? pool : allFunds
  const books = jointBooks(data, meta, 5, ids)
  self.postMessage({ ids, ...optimize(books, amount, ids, costs) })
}
