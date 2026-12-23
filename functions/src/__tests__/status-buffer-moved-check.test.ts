import test from "node:test";
import assert from "node:assert/strict";

import {
  addStatusUpdate,
  discardPendingStatus,
  forgetWrittenState,
  reconcileWrittenState,
  setStatusUpdateHook,
  statusUpdateBuffer,
  type StatusUpdateData,
} from "../status-buffer";

// A check moves from Frankfurt to Boston while Frankfurt still has a probe of
// it running. That probe's result carries checkRegion "vps-eu-1" and used to
// be written over the move.

const late = (): StatusUpdateData => ({
  status: "online",
  checkRegion: "vps-eu-1",
  lastChecked: 1_800_000_000_000,
}) as StatusUpdateData;

/** Whether an update for the check would be written. Leaves the buffer empty. */
const accepts = async (id: string): Promise<boolean> => {
  await addStatusUpdate(id, late());
  return statusUpdateBuffer.delete(id);
};

test("a result that arrives after the check moved away is not written", async () => {
  assert.equal(await accepts("moved"), true);
  discardPendingStatus("moved");
  assert.equal(await accepts("moved"), false);
});

test("the runner still hears about the late result, so its slot is freed", async () => {
  const seen: string[] = [];
  setStatusUpdateHook((id) => { seen.push(id); });
  discardPendingStatus("slot");
  await addStatusUpdate("slot", late());
  setStatusUpdateHook(null);
  assert.deepEqual(seen, ["slot"]);
});

test("a check that moves back is written again, by edit or by resync", async () => {
  discardPendingStatus("back");
  forgetWrittenState("back");
  assert.equal(await accepts("back"), true);

  discardPendingStatus("resynced");
  reconcileWrittenState("resynced", {});
  assert.equal(await accepts("resynced"), true);
});
