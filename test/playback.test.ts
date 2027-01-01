import assert from "node:assert/strict"
import { test } from "node:test"
import { initialState, isStale, stateAfterWrite } from "../src/playback.ts"

const at = (value: number, timestamp: number) => ({ value, timestamp })
const after = (moved: number, passed: number, state: "playing" | "paused") =>
  stateAfterWrite(at(50000, 0), at(50000 + moved, passed), state)

test("a full interval means playing", () => {
  assert.equal(after(10400, 10400, "playing").state, "playing")
})

test("an early write means paused", () => {
  assert.equal(after(2500, 2500, "playing").state, "paused")
})

test("an unmoved position means resumed", () => {
  assert.equal(after(0, 52700, "paused").state, "playing")
})

test("a seek keeps the state", () => {
  assert.deepEqual(after(31000, 5100, "playing"), { state: "playing", seeked: true })
  assert.deepEqual(after(34100, 3500, "paused"), { state: "paused", seeked: true })
  assert.deepEqual(after(-20000, 3000, "paused"), { state: "paused", seeked: true })
})

test("no recent write means paused", () => {
  assert.equal(isStale(at(0, 0), 12001), true)
  assert.equal(initialState(at(0, 0), 20000), "paused")
  assert.equal(initialState(at(0, 0), 5000), "playing")
})
