import test from "node:test"
import assert from "node:assert/strict"
import { topNeighborRows } from "./neighbors"

test("topNeighborRows returns the closest other row and skips the source", () => {
  const dim = 2
  const vec = new Int8Array([127, 0, 100, 80, 0, 127, -127, 0])
  const nearest = topNeighborRows(vec, dim, 0, 2)
  assert.equal(nearest[0].row, 1)
  assert.ok(nearest[0].score > nearest[1].score)
  assert.equal(nearest.some((n) => n.row === 0), false)
})

test("topNeighborRows honours skip", () => {
  const vec = new Int8Array([127, 0, 120, 10, 0, 127])
  const nearest = topNeighborRows(vec, 2, 0, 2, (row) => row === 1)
  assert.equal(nearest[0].row, 2)
})
